import {createHash} from "node:crypto";
import {currentAssetCandidates,currentDirectorProposal} from "../film";
import {probeMedia,type MediaTools,type ResolveMedia} from "../media";
import {LOCAL_INPUT_OPTIONS,runMediaBuffer} from "../media/process";
import {videoSampling} from "../media/video-render";
import {findPlan,shotStudio} from "../stage/studio";
import {assertWindowSourceAllowed,compileTimeline,firstNativeSample,isRetimed,originalSpan,TICKS_PER_SECOND,type VideoRenderSpan} from "../timeline";
import type {Snapshot} from "./contracts";
import {displayEndpoint} from "./continuity-basis";
import {withRegularContinuityFile,readContinuityChunks} from "./continuity-files";
import {measureLetterBand,bandBytes,bandHeight,bandWidth} from "./letter-motion-edge";
import {measureMainPull} from "./letter-main-pull";

export type LetterRequest={kind:"letterMotion";projectId:string;revision:number;clipId:string;candidateTakeId?:string};
export type LetterResponse=LetterRequest & {
  shotId:string;takeId:string;assetId:string;sha256:string;
  sourceInTick:number;sourceOutTick:number;first:number;last:number;fps:number;width:number;height:number;
  motion:ReturnType<typeof measureLetterBand>;
  mainPull?:ReturnType<typeof measureMainPull>;
  rehearsal?:{startSec:number;stopSec:number;touchSec?:number};
  comparisonNote:string;
  session?:string;
  observeSec:number[];
};

export function selectedLetterSource(snapshot:Snapshot,request:LetterRequest){
  if(request.kind!=="letterMotion"||request.projectId!==snapshot.project.id||request.revision!==snapshot.revision||
     !request.clipId||typeof request.clipId!=="string")throw Error("作品、修订或剪辑已变化。");
  const plan=compileTimeline(snapshot.timeline);
  const span=plan.videoSpans.find(s=>s.clipId===request.clipId);
  const shot=currentDirectorProposal(snapshot.film)?.shots.find(s=>s.id===span?.shotId);
  if(!span||!shot||isRetimed(span.retime)||plan.videoSpans.filter(s=>s.shotId===shot.id).length!==1||
     plan.transitions.some(t=>t.leftClipId===span.clipId||t.rightClipId===span.clipId))
    throw Error("请选择当前单段、单源、原速且无叠化的已采用镜头。");
  const point=displayEndpoint(snapshot,shot.id,"first");
  const end=displayEndpoint(snapshot,shot.id,"last");
  const asset=snapshot.assets.find(a=>a.id===point.assetId);
  const take=snapshot.production.takes.find(t=>t.id===point.takeId);
  if(!take||!asset||point.clipId!==span.clipId||end.clipId!==span.clipId||end.takeId!==take.id||
    !snapshot.production.takeSelections.some(s=>s.shotId===shot.id&&s.takeId===take.id))
    throw Error("当前采用版本与源窗不匹配。");
  if(request.candidateTakeId===undefined)return {plan,span,shot,take,asset};
  // A comparison is never a placement. Only substitute the picture on the
  // private render span. The original sound, editorial clock and V2 stay put.
  const matches=snapshot.production.takes.filter(t=>t.id===request.candidateTakeId);
  const candidate=matches[0];
  const picture=snapshot.assets.find(a=>a.id===candidate?.assetId&&a.kind==="video");
  if(!request.candidateTakeId||matches.length!==1||!candidate||!picture||
    candidate.id===take.id||candidate.stageGuide||candidate.staleReason||picture.sha256===asset.sha256||candidate.shotId!==shot.id||
    candidate.scriptRevision!==take.scriptRevision||candidate.proposalId!==take.proposalId||
    candidate.outlineId!==take.outlineId||snapshot.production.takeSelections.some(s=>s.shotId===shot.id&&s.locked)||
    candidate.sourceInTick!==span.sourceInTick||candidate.sourceOutTick!==span.sourceOutTick||
    take.sourceInTick!==span.sourceInTick||take.sourceOutTick!==span.sourceOutTick||
    (picture.durationTick??0)<candidate.sourceOutTick)
    throw Error("仅可对照同镜、同稿、同源时窗的完整等长视频候选，锁镜不能替换。");
  assertWindowSourceAllowed(snapshot.film.revisionCards,candidate,snapshot.assets,snapshot.production.takes);
  if(candidate.referenceCandidateIds.some(id=>!currentAssetCandidates(snapshot.film)
      .some(c=>c.id===id&&shot.referenceEntityIds.includes(c.entityId))))
    throw Error("本镜候选的定妆依据已变化。");
  const sound=originalSpan(span);
  const audio=snapshot.assets.find(a=>a.id===sound.assetId&&a.kind==="video");
  if(!sound.takeId||!audio||!snapshot.production.takes.some(t=>t.id===sound.takeId&&t.shotId===shot.id&&t.assetId===audio.id)||
    (span.lockedSource&&span.lockedSource.sha256!==audio.sha256)||(audio.durationTick??0)<sound.sourceOutTick)
    throw Error("既有保声音源不可核对，保留当前选版。");
  const trial:VideoRenderSpan={...span,takeId:candidate.id,assetId:picture.id,lockedSource:{
    assetId:sound.assetId,takeId:sound.takeId,sha256:audio.sha256,pictureInTick:span.sourceInTick,
    sourceInTick:sound.sourceInTick,sourceOutTick:sound.sourceOutTick,
    originalStartTick:span.timelineStartTick,firstSample:firstNativeSample(span),
  }};
  return {plan,span:trial,shot,take:candidate,asset:picture};
}

export async function analyzeLetter(snapshot:Snapshot,request:LetterRequest,resolve:ResolveMedia,tools:MediaTools):Promise<LetterResponse>{
  const {plan,span,shot,take,asset}=selectedLetterSource(snapshot,request);
  const path=await resolve(asset.id);
  return withRegularContinuityFile(path,asset.byteLength,async(file,size)=>{
    const hash=createHash("sha256");
    await readContinuityChunks(file,size,chunk=>{hash.update(chunk);});
    if(size!==asset.byteLength||hash.digest("hex")!==asset.sha256)throw Error("原片内容已变化，停止测量。");
    const probe=await probeMedia(path,tools),v=probe.video;
    if(!v||probe.kind!=="video"||v.startTick!==0||span.sourceOutTick>probe.durationTick)
      throw Error("需要从零开始、时长覆盖所选源窗的恒帧率视频。");
    const {first,last,sourceTicks}=videoSampling(v,span,plan);
    const n=last-first+1,fps=TICKS_PER_SECOND/sourceTicks;
    if(n>720||n/fps>20)throw Error("请选不超过 20 秒、720 源帧的局部动作。");
    // Sample x 0–43%, y 43–66% of the actual picture. No project padding.
    const vf=["trim=start_frame="+first+":end_frame="+(last+1),"scale=640:360:flags=area",
      "format=gray","crop="+bandWidth+":"+bandHeight+":0:156"].join(",");
    const bytes=await runMediaBuffer(tools.ffmpegPath,["-nostdin","-v","error",...LOCAL_INPUT_OPTIONS,
      "-i",path,"-map","0:"+v.streamIndex,"-an","-sn","-dn","-vf",vf,"-fps_mode","passthrough",
      "-pix_fmt","gray","-f","rawvideo","pipe:1"],undefined,n*bandBytes);
    if(bytes.length!==n*bandBytes)throw Error("原片解码帧数与源窗不符。");
    const motion=measureLetterBand(bytes,fps);
    const mainPull=motion.status==="unknown"?measureMainPull(bytes,fps):undefined;
    const stage=findPlan(snapshot,shot);
    let rehearsal:LetterResponse["rehearsal"];
    let comparisonNote="缺本镜有效平抽排练，仅报告原片。";
    if(stage?.plan.action==="pull"){
      const start=take.sourceInTick/TICKS_PER_SECOND+stage.plan.startSec;
      const stop=take.sourceInTick/TICKS_PER_SECOND+stage.plan.stopSec;
      if(shotStudio(snapshot,shot).issues.length||stage.durationTick!==shot.durationTick)
        comparisonNote="排练或裁点依据待核，未比较。";
      else if(start*TICKS_PER_SECOND<span.sourceInTick||stop*TICKS_PER_SECOND>=span.sourceOutTick)
        comparisonNote="排练动作未完整落在当前源窗，未比较。";
      else {
        const touch=stage.plan.contactMode==="first-touch" && stage.plan.touchSec!==undefined
          ? take.sourceInTick/TICKS_PER_SECOND+stage.plan.touchSec : undefined;
        rehearsal={startSec:start,stopSec:stop,
          ...(touch!==undefined && touch*TICKS_PER_SECOND>span.sourceInTick && touch<start ? {touchSec:touch} : {})};
        comparisonNote="排练按候选起点换算到原片秒钟，纸边越过阈值与手指接触不是同一事件。";
      }
    }
    const frames=motion.status==="measured"?[motion.start-1,motion.start,motion.stable-1,motion.stable,n-1]:
      mainPull?.status==="measured"?[mainPull.earlyFrame,mainPull.start-1,mainPull.start,mainPull.stable,n-1]:
      [0,Math.floor(n/2),n-1];
    return {kind:"letterMotion" as const,projectId:snapshot.project.id,revision:snapshot.revision,clipId:span.clipId,
      shotId:shot.id,takeId:take.id,assetId:asset.id,sha256:asset.sha256,sourceInTick:span.sourceInTick,
      sourceOutTick:span.sourceOutTick,first,last,fps,width:v.width,height:v.height,motion,comparisonNote,
      ...(request.candidateTakeId?{candidateTakeId:request.candidateTakeId}:{}),...(mainPull?{mainPull}:{}),
      ...(rehearsal?{rehearsal}:{}),observeSec:[...new Set(frames.map(i=>(i+first)/fps))]};
  });
}
