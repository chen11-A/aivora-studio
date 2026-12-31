import {compileTimeline,type RenderPlan,type TimelineClip,type TimelineDocument} from "./document";
import {isRetimed} from "./retime";
import {ticksPerFrame,audioSampleAtOrAfterTick} from "./time";
import {firstNativeSample,originalSpan,solveSourceWindow,type WindowEdit} from "./window";

type Take={id:string;shotId:string;assetId:string;sourceInTick:number;sourceOutTick:number;staleReason?:string;stageGuide?:unknown};
type Asset={id:string;kind:string;sha256?:string;durationTick?:number};
type Decision={revoked?:boolean;disposition?:string;evidence?:{targetIndex:number;basis:{targets:readonly {
  sha256:string;sourceInTick:number;sourceOutTick:number
}[]}}};

/** A renamed or freshly registered duplicate cannot discard a negative review. */
export function assertWindowSourceAllowed(cards:readonly Decision[]|undefined,take:Take,assets:readonly Asset[],takes:readonly Take[]){
  const hash=assets.find(a=>a.id===take.assetId)?.sha256;
  if(!hash)throw Error("候选原片缺失。");
  const conflicts=(range:{sourceInTick:number;sourceOutTick:number})=>
    range.sourceInTick<take.sourceOutTick&&take.sourceInTick<range.sourceOutTick;
  if(cards?.some(c=>{
    const target=c.evidence?.basis.targets[c.evidence.targetIndex];
    return c.disposition==="reject"&&!c.revoked&&target?.sha256===hash&&conflicts(target);
  }))throw Error("该内容有未撤回的否决记录。");
  if(takes.some(other=>other.staleReason&&conflicts(other)&&assets.some(a=>a.id===other.assetId&&a.sha256===hash)))
    throw Error("同内容有失效记录，请先核对。");
}

/** The renderer must not expose unreviewed handles before a registered source segment. */
export function validateRegisteredWindows(document:TimelineDocument,takes:readonly Take[],assets:readonly Asset[]){
  const video=document.tracks.find(t=>t.kind==="video");
  if(!video?.clips.some(c=>c.lockedSource||c.transitionIn))return;
  const plan=compileTimeline(document),byId=new Map(takes.map(t=>[t.id,t]));
  for(const span of plan.videoSpans){
    const take=span.takeId?byId.get(span.takeId):undefined;
    if(span.transitionIn&&span.takeId){
      const start=span.sourceInTick-ticksPerFrame(plan.frameRate)*span.transitionIn.frames;
      if(!take||take.assetId!==span.assetId||take.shotId!==(span.shotId??span.clipId)||
         start<take.sourceInTick||span.sourceOutTick>take.sourceOutTick)throw Error("叠化预滚会露出候选登记范围外的画面。");
    }
    const lock=span.lockedSource;
    if(!lock)continue;
    const sound=byId.get(lock.takeId);
    if(!sound||sound.assetId!==lock.assetId||sound.shotId!==span.shotId||
        lock.sourceInTick<sound.sourceInTick||lock.sourceOutTick>sound.sourceOutTick||
        !assets.some(a=>a.id===sound.assetId&&a.kind==="video"&&a.sha256===lock.sha256&&
          a.durationTick!==undefined&&a.durationTick>=lock.sourceOutTick))
      throw Error("保留原片已经更换、缺失或越界。");
    if(!take||take.assetId!==span.assetId||take.shotId!==span.shotId||
       span.sourceInTick<take.sourceInTick||span.sourceOutTick>take.sourceOutTick||span.transitionIn)
      throw Error("局部换画片段已越过登记窗或带有未经确认的叠化。");
  }
}

/** All geometry is recomputed on the authoritative timeline before commit.
 * Original clips remain the source of timing for native audio and subtitles.
 * Every picture occurrence remains a real, independent clip for subsequent inspection. */
export function replaceWindow(original:TimelineDocument,prior:Pick<Take,"id"|"assetId">,take:Take,
  assets:readonly Asset[],edit:WindowEdit):TimelineDocument{
  const track=original.tracks.find(t=>t.kind==="video");
  const clip=track?.clips.find(c=>c.id===edit.clipId);
  const priorAsset=assets.find(a=>a.id===prior.assetId),asset=assets.find(a=>a.id===take.assetId);
  if(!track||!clip||clip.takeId!==prior.id||clip.assetId!==prior.assetId||edit.priorTakeId!==prior.id||
     (clip.shotId??clip.id)!==take.shotId||prior.id===take.id||take.stageGuide||take.staleReason)
    throw Error("原片或候选已更换，请回到当前镜头重新选窗。");
  if(!priorAsset||priorAsset.kind!=="video"||!asset||asset.kind!=="video"||
      !/^[0-9a-f]{64}$/.test(edit.takeSha256)||!/^[0-9a-f]{64}$/.test(edit.priorSha256)||
      priorAsset.sha256!==edit.priorSha256||asset.sha256!==edit.takeSha256||
      !asset.durationTick||take.sourceOutTick>asset.durationTick||take.sourceInTick<0)
    throw Error("旧版或候选的素材依据已经变化。");
  if(edit.sourceApproved!==true||!(edit.contact==="none"&&!edit.attempt||edit.contact==="reviewed"&&edit.attempt))
    throw Error("请先核对授权、有效区间和同一次动作。");
  const before=compileTimeline(original),step=ticksPerFrame(before.frameRate);
  if(edit.join!==undefined)return replacePair(original,before,take,assets,edit);
  if(isRetimed(clip.retime)||before.transitions.some(t=>t.leftClipId===clip.id||t.rightClipId===clip.id))
    throw Error("局部换画要求原速且不含相邻叠化，原剪辑保留。");
  const total=(clip.sourceOutTick-clip.sourceInTick)/step;
  const {targetStart:start,targetEnd:end,sourceStart:source}=edit;
  if(![start,end,source].every(Number.isSafeInteger)||start<0||end<=start||end>total)
    throw Error("解锁区间或源起帧无效。");
  const solution=solveSourceWindow({...edit,length:end-start,available:Math.floor((take.sourceOutTick-take.sourceInTick)/step)});
  if(!solution.ok)throw Error(solution.reason);
  if(source<solution.min||source>solution.max||edit.cut&&!solution.splice)
    throw Error("所选源窗不满足原速、保声或完整动作要求。");
  const kept=originalSpan(clip);
  const sha256=clip.lockedSource?.sha256??edit.priorSha256;
  if(!assets.some(a=>a.id===kept.assetId&&a.sha256===sha256&&a.kind==="video"&&
      a.durationTick!==undefined&&a.durationTick>=kept.sourceOutTick))throw Error("保声音源已变化。");
  const pieces:TimelineClip[]=[];
  function piece(base:TimelineClip,a:number,b:number,newSource?:number){
    if(a===b)return;
    const firstTick=a*step,interval=(b-a)*step;
    const sourceInTick=newSource===undefined?base.sourceInTick+firstTick:take.sourceInTick+newSource*step;
    const timelineStartTick=base.timelineStartTick+firstTick;
    const originalSourceTick=kept.sourceInTick+firstTick;
    pieces.push({...base,shotId:take.shotId,originClipId:base.originClipId??base.id,
      id:pieces.length?`edit-${base.id}-${take.id}-${a}`:base.id,
      timelineStartTick,sourceInTick,sourceOutTick:sourceInTick+interval,
      ...(newSource===undefined?{}:{assetId:take.assetId,takeId:take.id}),
      lockedSource:{
        assetId:kept.assetId,takeId:kept.takeId!,sha256,
        sourceInTick:originalSourceTick,sourceOutTick:originalSourceTick+interval,pictureInTick:sourceInTick,
        originalStartTick:timelineStartTick,
        firstSample:firstNativeSample(base)+audioSampleAtOrAfterTick(timelineStartTick)-audioSampleAtOrAfterTick(base.timelineStartTick),
      }});
  }
  piece(clip,0,start);
  if(solution.splice){
    piece(clip,start,start+solution.splice.at,source);
    piece(clip,start+solution.splice.at,end,source+solution.splice.at+solution.splice.skip);
  }else piece(clip,start,end,source);
  piece(clip,end,total);
  const changed={...original,tracks:original.tracks.map(t=>t!==track?t:{...t,clips:t.clips.flatMap(c=>c===clip?pieces:[c])})};
  const after=compileTimeline(changed);
  if(after.totalTicks!==before.totalTicks||after.totalAudioSamples48k!==before.totalAudioSamples48k)
    throw Error("剪辑点或声音长度发生变化，已停止采用。");
  return changed;
}

/** Joining is allowed only for one original placement with an unbroken native audio clock. */
function replacePair(original:TimelineDocument,before:RenderPlan,take:Take,assets:readonly Asset[],edit:WindowEdit){
  const pair=before.videoSpans.filter(s=>(s.shotId??s.clipId)===take.shotId);
  const [a,b]=pair,join=edit.join;
  if(!a||!b||pair.length!==2||join?.reviewed!==true||a.clipId!==join.firstId||b.clipId!==join.secondId||
    a.timelineEndTick!==b.timelineStartTick||(a.originClipId??a.clipId)!==(b.originClipId??b.clipId))
    throw Error("须为同一镜头同一放置的两个相邻片段。");
  if(pair.some(s=>isRetimed(s.retime)||before.transitions.some(t=>t.leftClipId===s.clipId||t.rightClipId===s.clipId)))
    throw Error("合并换画不支持变速、定格或相邻叠化。");
  const left=originalSpan(a),right=originalSpan(b);
  const sound=assets.find(v=>v.id===left.assetId);
  const firstSample=firstNativeSample(a);
  if(!left.takeId||left.takeId!==right.takeId||left.assetId!==right.assetId||left.sourceOutTick!==right.sourceInTick||
    !sound||sound.kind!=="video"||!sound.sha256||!sound.durationTick||right.sourceOutTick>sound.durationTick||
    !a.nativeAudio?.gain||a.nativeAudio.gain!==b.nativeAudio?.gain||a.nativeAudio.participation!==b.nativeAudio.participation||
    firstNativeSample(b)!==firstSample+audioSampleAtOrAfterTick(b.timelineStartTick)-audioSampleAtOrAfterTick(a.timelineStartTick)||
    pair.some(s=>s.lockedSource&&(s.lockedSource.sha256!==sound.sha256||
      s.lockedSource.originalStartTick+s.sourceInTick-s.lockedSource.pictureInTick!==s.timelineStartTick)))
    throw Error("原声来源、位置、采样或混音设置不连续，保留原剪辑。");
  const length=a.outputFrames+b.outputFrames,step=ticksPerFrame(before.frameRate);
  if(edit.targetStart!==0||edit.targetEnd!==length||edit.cut!==undefined||edit.contact!=="reviewed"||
    !edit.attempt||edit.attempt.first<edit.sourceStart||edit.attempt.end>edit.sourceStart+length)
    throw Error("合并须整镜采用同一条原速连续源窗，不可内切。");
  const solution=solveSourceWindow({...edit,length,available:Math.floor((take.sourceOutTick-take.sourceInTick)/step)});
  if(!solution.ok)throw Error(solution.reason);
  if(!Number.isSafeInteger(edit.sourceStart)||edit.sourceStart<solution.min||edit.sourceStart>solution.max)
    throw Error("整镜候选源窗不足。");
  const sourceInTick=take.sourceInTick+edit.sourceStart*step;
  const changed={...original,tracks:original.tracks.map(track=>track.kind!=="video"?track:{...track,
    clips:track.clips.filter(c=>c.id!==b.clipId).map(c=>c.id!==a.clipId?c:{
      ...c,shotId:take.shotId,takeId:take.id,assetId:take.assetId,sourceInTick,sourceOutTick:sourceInTick+length*step,
      lockedSource:{assetId:left.assetId,takeId:left.takeId!,sha256:sound.sha256!,
        sourceInTick:left.sourceInTick,sourceOutTick:right.sourceOutTick,pictureInTick:sourceInTick,
        originalStartTick:a.timelineStartTick,firstSample},
    })})};
  const after=compileTimeline(changed);
  if(before.totalTicks!==after.totalTicks||before.totalAudioSamples48k!==after.totalAudioSamples48k)
    throw Error("合并会改变剪点或声音长度，已停止采用。");
  return changed;
}
