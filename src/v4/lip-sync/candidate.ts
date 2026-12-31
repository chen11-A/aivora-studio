import {constants} from "node:fs";
import {copyFile,lstat,mkdir,mkdtemp,rm,statfs} from "node:fs/promises";
import {dirname,join} from "node:path";
import {randomUUID} from "node:crypto";
import type {Snapshot} from "../app/contracts";
import type {ProjectAsset} from "../core/types";
import type {ShotTake} from "../production/types";
import {languagePictureInput,type LanguagePictureInput} from "../production/language-picture";
import {canonicalJson} from "../core/json";
import {compileTimeline,ticksPerFrame,type TimelineDocument} from "../timeline";
import {probeMedia,renderPcm,type MediaTools} from "../media";
import {checkAbort,fingerprint,LOCAL_INPUT_OPTIONS,runMedia,runMediaBuffer} from "../media/process";
import {verifyManualPicture} from "../delivery-bundle";
import {type LipRunner,museTalkRevision} from "./musetalk";

export interface SessionPicture {basis:LanguagePictureInput;asset:ProjectAsset;take:ShotTake;path:string;preview:string;imageId:string;modelRevision:string}
export function includeSessionPicture(snapshot:Snapshot,p:SessionPicture):Snapshot{
 if(canonicalJson(languagePictureInput(snapshot,p.basis.language,p.basis.shotId))!==canonicalJson(p.basis))throw Error("已生成口型的原片、工程修订或语种配音已变化，请重新生成。");
 return {...snapshot,assets:[...snapshot.assets,p.asset],production:{...snapshot.production,takes:[...snapshot.production.takes,p.take]}};
}
/** Only returned on complete verification. No project or active movie is mutated. */
export async function generateLipPicture(s:Snapshot,b:LanguagePictureInput,resolve:(id:string)=>string|Promise<string>,out:string,model:LipRunner,tools:MediaTools,signal?:AbortSignal):Promise<SessionPicture>{
 if(canonicalJson(languagePictureInput(s,b.language,b.shotId))!==canonicalJson(b))throw Error("原片或语种配音依据已变化。");
 const plan=compileTimeline(s.timeline),step=ticksPerFrame(plan.frameRate),fps=plan.frameRate.num/plan.frameRate.den;
 const duration=b.timelineEndTick-b.timelineStartTick,frames=duration/step;
 if(![24,25,30].includes(fps)||!Number.isSafeInteger(frames)||frames<2||duration>15*240000)throw Error("此本地模型只接受 24/25/30 整数帧率、2 帧至 15 秒的单人镜头，不会改速或补帧。");
 const shot=s.film.proposals.find(p=>p.id===s.film.adoptedProposalId)?.shots.find(x=>x.id===b.shotId);
 if(!shot||new Set(shot.lines.map(l=>l.speakerId)).size!==1)throw Error("此模型仅支持镜头内一个说话角色。");
 const sorted=[...b.voices].sort((a,c)=>a.timelineStartTick-c.timelineStartTick);
 if(sorted.some((v,i)=>v.timelineStartTick<b.timelineStartTick||v.timelineStartTick+v.sourceOutTick-v.sourceInTick>b.timelineEndTick||
   (i&&sorted[i-1]!.timelineStartTick+sorted[i-1]!.sourceOutTick-sorted[i-1]!.sourceInTick>v.timelineStartTick)))throw Error("不支持重叠或跨镜配音，不会截断。");
 const staging=await mkdtemp(join(dirname(out),".aivora-lip-job-")),input=join(staging,"input"),output=join(staging,"output");
 let published=false,owned=false;
 try{
  await mkdir(input);await mkdir(output);
  const pinned=new Map<string,string>();
  const local=(id:string)=>{const p=pinned.get(id);if(!p)throw Error("语种回片缺少素材摘要。");return p;};
  const expected=[b.original,...b.voices];
  for(const v of expected){if(pinned.has(v.assetId))continue;checkAbort(signal);
    const asset=s.assets.find(a=>a.id===v.assetId)!;const path=join(staging,"source-"+pinned.size);
    await copyFile(await resolve(v.assetId),path,constants.COPYFILE_EXCL);
    const actual=await fingerprint(path,signal);
    if(actual.sha256!==v.sha256||actual.byteLength!==asset.byteLength)throw Error("已登记原片或实际配音内容已变化。");
    pinned.set(v.assetId,path);
  }
  const original=local(b.original.assetId),probe=await probeMedia(original,tools,signal,{requireUniformVideoDimensions:true}),v=probe.video;
  if(!v||v.startTick!==0||ticksPerFrame(v.frameRate)!==step||b.original.sourceInTick%step||b.original.sourceOutTick%step||b.original.sourceOutTick>probe.durationTick)throw Error("本地口型源视频需要准确匹配的完整源帧，不会重采样。");
  const free=await statfs(staging);
  if(v.width*v.height>1920*1080||Math.min(v.width,v.height)<32||v.width%2||v.height%2||free.bavail*free.bsize<frames*v.width*v.height*14+96*1024*1024)throw Error("源画幅或临时磁盘空间不满足离线逐帧处理条件。");
  // Inspect original geometry BEFORE extracting or respecifying any aspect.
  await runMedia(tools.ffprobePath,["-v","error",...LOCAL_INPUT_OPTIONS,"-select_streams",String(v.streamIndex),"-show_frames","-show_streams","-show_entries","frame=sample_aspect_ratio,pix_fmt,color_transfer,color_primaries,color_space:frame_side_data=side_data_type,rotation:stream=sample_aspect_ratio:stream_tags=rotate:stream_side_data=side_data_type,rotation","-of","compact=p=1:nk=0",original],signal,line=>{
   if(line.startsWith("frame|")&&(!/(?:^|\|)pix_fmt=yuv420p(?:\||$)/.test(line)||/=(?:smpte2084|arib-std-b67|bt2020\w*)(?:\||$)/i.test(line)))throw Error("此模型仅支持 8 位 SDR YUV420p 原片，不降位或改变 HDR 色彩。");
   if(/Display Matrix|(?:^|[|:])(?:rotate|rotation)=/i.test(line)||(/^(?:frame|stream)\|/.test(line)&&!/(?:^|\|)sample_aspect_ratio=1:1(?:\||$)/.test(line)))throw Error("源画面有显示矩阵或不是方形像素。");
  });
  const base=["-loglevel","error","-nostdin","-n","-threads","1"] as const;
  await runMedia(tools.ffmpegPath,[...base,...LOCAL_INPUT_OPTIONS,"-i",original,"-map",`0:${v.streamIndex}`,"-an","-sn","-dn","-map_metadata","-1","-vf",`trim=start_frame=${b.original.sourceInTick/step}:end_frame=${b.original.sourceOutTick/step},setpts=PTS-STARTPTS`,"-c:v","libx264","-threads","1","-crf","0","-pix_fmt","yuv420p","-video_track_timescale","240000",join(input,"source.mp4")],signal);
  const mini:TimelineDocument={version:1,frameRate:plan.frameRate,width:v.width,height:v.height,audioMode:"tracks",tracks:[
    {id:"picture",kind:"video",clips:[{id:"window",assetId:b.original.assetId,sourceInTick:b.original.sourceInTick,sourceOutTick:b.original.sourceOutTick,timelineStartTick:0}]},
    ...b.voices.map((voice,i)=>({id:"v"+i,kind:"audio" as const,clips:[{id:"c"+i,assetId:voice.assetId,sourceInTick:voice.sourceInTick,sourceOutTick:voice.sourceOutTick,timelineStartTick:voice.timelineStartTick-b.timelineStartTick,audioRole:"dialogue" as const,gain:1}]}))]};
  const voice=join(input,"voice.wav");await renderPcm(compileTimeline(mini),local,voice,tools,signal);
  // Only nonzero 48 kHz approved voice frames are eligible for face modification.
  // This is NOT speech recognition: noise, wrong words or actors require listening.
  const mono=await runMediaBuffer(tools.ffmpegPath,[...base,...LOCAL_INPUT_OPTIONS,"-i",voice,"-map","0:a:0","-ar","48000","-ac","1","-f","f32le","pipe:1"],signal,4*48000*15);
  if(mono.length!==duration/5*4)throw Error("实际语音样本数与镜头时钟不匹配。");
  const spoken:[number,number][]=[];
  for(let f=0;f<frames;f++){
   const start=Math.ceil(f*step/5),end=Math.ceil((f+1)*step/5);
   let active=false;for(let sample=start;sample<end;sample++){const level=mono.readFloatLE(sample*4);if(!Number.isFinite(level))throw Error("配音样本无效。");if(level!==0)active=true;}
   if(active){const last=spoken.at(-1);if(last?.[1]===f)last[1]=f+1;else spoken.push([f,f+1]);}
  }
  if(!spoken.length)throw Error("已批准配音窗口实际为全静音，未派发模型。");
  await model.run({input,output,frames,fps,spoken},signal);checkAbort(signal);
  const produced=join(output,"picture.mp4");if(!(await lstat(produced)).isFile())throw Error("模型未产生普通本地视频。");
  const id="lip-"+randomUUID();
  const prior=s.production.takes.find(t=>t.id===b.original.takeId)!;
  const take:ShotTake={id:id+"-take",assetId:id,shotId:b.shotId,scriptRevision:prior.scriptRevision,outlineId:prior.outlineId,proposalId:prior.proposalId,referenceCandidateIds:[...prior.referenceCandidateIds],sourceInTick:0,sourceOutTick:duration};
  pinned.set(id,produced);
  const verify=async(path:string)=>{
   pinned.set(id,path);
   const actual=await fingerprint(path,signal);
   await verifyManualPicture({...b,candidate:{takeId:take.id,assetId:id,sha256:actual.sha256,sourceInTick:0,sourceOutTick:duration},manualReviewed:true},plan,local,tools,signal);
   return actual;
  };
  // Same strict decoded geometry/frame/copy-only checks as manual delivery; not a claim of perceptual sync.
  await verify(produced);
  // OpenCV PNG BGR↔YUV conversion changes pixels even without a model edit.
  // Only accept prediction on voiced frames; all others come directly from decoded
  // source YUV. Validate again so changes exclusively in silence cannot pass.
  const picture=join(staging,"bound-picture.mp4");
  const when=spoken.map(([a,b])=>`between(n,${a},${b-1})`).join("+");
  await runMedia(tools.ffmpegPath,[...base,...LOCAL_INPUT_OPTIONS,"-i",join(input,"source.mp4"),...LOCAL_INPUT_OPTIONS,"-i",produced,
   "-filter_complex_threads","1","-filter_complex",`[0:v][1:v]blend=all_expr=B:enable='${when}'[out]`,"-map","[out]","-an","-sn","-dn","-c:v","libx264","-threads","1","-crf","0","-pix_fmt","yuv420p","-video_track_timescale","240000",picture],signal);
  const actual=await verify(picture),asset:ProjectAsset={kind:"video",id,name:b.language+" · MuseTalk 候选",relativePath:"session/"+id,...actual,durationTick:duration};
  for(const v of expected)if((await fingerprint(await resolve(v.assetId),signal)).sha256!==v.sha256)throw Error("推理期间原片或配音已修改。");
  await mkdir(out,{mode:0o700});owned=true;
  const path=join(out,"picture.mp4"),preview=join(out,"review.mp4");await copyFile(picture,path,constants.COPYFILE_EXCL);
  // The model's audio is never used in playback or export, only the approved local PCM.
  await runMedia(tools.ffmpegPath,[...base,...LOCAL_INPUT_OPTIONS,"-i",path,...LOCAL_INPUT_OPTIONS,"-i",voice,"-map","0:v:0","-map","1:a:0","-c:v","copy","-c:a","aac","-ar","48000","-video_track_timescale","240000","-movflags","+faststart",preview],signal);
  checkAbort(signal);published=true;
  return {basis:b,asset,take,path,preview,imageId:model.imageId,modelRevision:museTalkRevision};
 }finally{await rm(staging,{recursive:true,force:true});if(owned&&!published)await rm(out,{recursive:true,force:true});}
}
