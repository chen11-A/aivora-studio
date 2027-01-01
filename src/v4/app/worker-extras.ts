import {heldReviewShots} from "../film/feedback";
import {generateLipPicture,includeSessionPicture,type SessionPicture} from "../lip-sync/candidate";
import {installedMuseTalk,museTalkRevision} from "../lip-sync/musetalk";
import {languagePictureBasis,languagePictureReviewSchema} from "../production/language-picture";
import {prepareFixedWindowAdoption} from "../production/guided-adoption";
import {currentDirectorProposal} from "../film";
import {canonicalJson} from "../core/json";
import {assertPlannedStageRangeCurrent} from "../stage/planning";
import {saveContinuityReference,reviewContinuity,openContinuityReference,continuityReceiptDigest} from "./continuity-reference";
import {listSpeechReview,suggestSpeechReview} from "./speech-review";
import {randomUUID,createHash} from "node:crypto";
import {mkdir,writeFile,readFile} from "node:fs/promises";
import {dirname,join,relative} from "node:path";
import {compileTimeline,isRetimed,type TimelineDocument} from "../timeline";
import {exportDeliveryBundle} from "../delivery-bundle";
import {inspectSelectedReferences,createReferenceContactSheet,inspectMultiAngleConsistency} from "../reference-qc";
import {exportEntityAssetBundle,importEntityAssetBundle} from "./asset-bundle";
import {selectSubtitleLanguage,compileVoiceTracks} from "../subtitles";
import {asMixed} from "./worker-edits";
import {exportStageGuide,type StageGuideOptions} from "../stage-export";
import {createObservationEvidence,readObservationManifest,readApprovedObservationEvidence,type ObservationBasis,type ObservationTarget,type ObservationManifest,type EvidenceApproval} from "../observations";
import {prepareVisionObservationJob} from "../production/vision-job";
import type {ModelCapability} from "../providers";
import {inspectVfrSource,mapVfrFrames,normalizeVfr,sourceDuration,type VfrSourceInspection} from "../vfr";
import {importMedia,detectVideoSceneCuts,renderTitleCardPng,type MediaTools} from "../media";
import {runExperimentalSpeech} from "../speech-align/qwen-local";
import {selectedSpeechSource} from "./speech-audition";
import {extractClipMonoWav,alignTranscriptLocallyByEnergy} from "../speech-align";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {segmentSource,approveSegmentation} from "../story";
import {OutlineSession,type OutlineAuthority} from "../production/outline-session";
import {DirectorSession} from "../production/director-job";
import {compileCurrentOverlay,type ProjectRepository} from "../core";
import {compileOverlay} from "../overlay/domain";
import type {Snapshot,WorkerResponse} from "./contracts";
import type {ExtraWorkerRequest,ObservationSelection,VfrReview} from "./extra-contracts";

type Repo=ProjectRepository<TimelineDocument>;
type Context={repo:Repo;directory:string;snapshot:Snapshot;tools:MediaTools;signal?:AbortSignal};
type PendingVfr={projectId:string;revision:number;path:string;inspection:VfrSourceInspection;review:VfrReview};
type PendingObservation={selection:ObservationSelection;manifest:ObservationManifest;directory:string};
const identity=(snapshot:Snapshot)=>({projectId:snapshot.project.id,revision:snapshot.revision});
export function isExtraRequest(request:{kind:string}):request is ExtraWorkerRequest {
 return [
  "stageGuide","observe","continuityReference","continuityCheck","continuityOpen",
  "recordHumanObservation","listObservations","listSpeechReview","suggestSpeechReview",
  "inspectVfr","normalizeVfr","storySegments","approveStorySegments",
  "previewOutlineRequest","dispatchOutlineChunk","cancelOutlineChunk","confirmOutlineCandidate",
  "previewDirectorRequest","dispatchDirectorCandidate","cancelDirectorCandidate","finalizeDirectorDraft",
  "generateLipPicture","portableDelivery","referenceInspect","referenceConsistency","referenceSheet",
  "exportAssetBundle","importAssetBundle","detectShotGroupCuts","extractClipWav",
  "localSpeechAlign","listGeneratedVoices","generateTitleCard",
 ].includes(request.kind);
}
export function observationBasis(snapshot:Snapshot,selection:ObservationSelection):ObservationBasis{
 const takeTarget=(takeId:string,role:ObservationTarget["role"],placement?:{id:string;sourceInTick:number;sourceOutTick:number;assetId:string},keyTicks?:number[]):ObservationTarget=>{
  const take=snapshot.production.takes.find(item=>item.id===takeId);
  const asset=snapshot.assets.find(item=>item.id===take?.assetId&&item.kind==="video");
  if(!take||!asset||(placement&&placement.assetId!==asset.id))throw new Error("观察对象不是当前工程内有效的视频候选。");
  return {takeId:take.id,shotId:take.shotId,assetId:asset.id,sha256:asset.sha256,byteLength:asset.byteLength,
   role,sourceInTick:placement?.sourceInTick??take.sourceInTick,sourceOutTick:placement?.sourceOutTick??take.sourceOutTick,
   ...(placement?{clipId:placement.id}:{}),...(keyTicks?.length?{keyTicks}:{}),
   referenceDigest:createHash("sha256").update(JSON.stringify(take.referenceCandidateIds)).digest("hex")};
 };
 const clips=snapshot.timeline.tracks.find(track=>track.kind==="video")?.clips??[];
 const placement=(takeId:string,clipId?:string)=>{
  const placed=clips.filter(item=>item.takeId===takeId);
  if(!clipId&&placed.length>1)throw Error("此候选在剪辑中有多处放置，请指定观察哪一段。");
  const clip=clipId?placed.find(item=>item.id===clipId):placed[0];
  if(clipId&&!clip)throw Error("观察放置已改变，请重新选择。");
  return clip;
 };
 let targets:ObservationTarget[];
 if(selection.purpose==="seam"){
  const left=clips.findIndex(item=>item.id===selection.previousClipId),next=clips[left+1];
  if(left<0||!next||next.id!==selection.nextClipId||!clips[left]?.takeId||!next.takeId)throw new Error("请选择时间线上相邻已采用的两个候选片段。");
  if(isRetimed(clips[left]?.retime)||isRetimed(next.retime)||next.transitionIn)throw new Error("本地源帧接缝证据仅适用于线性剪切，变速或定格请查看实际成片预览。");
  targets=[takeTarget(clips[left]!.takeId!,"previous",clips[left]),takeTarget(next.takeId,"next",next,selection.nextKeyTicks)];
 }else if(selection.purpose==="comparison"){
  const alternate=snapshot.production.takes.find(item=>item.id===selection.alternateTakeId);
  const adopted=snapshot.production.takeSelections.find(item=>item.shotId===alternate?.shotId)?.takeId;
  if(!alternate||!adopted||adopted===alternate.id)throw new Error("请选择与已采用版本不同的候选。");
  targets=[takeTarget(adopted,"adopted",placement(adopted,selection.clipId),selection.keyTicks),takeTarget(alternate.id,"alternate")];
 }else{
  const adopted=snapshot.production.takeSelections.some(item=>item.takeId===selection.takeId);
  if(selection.registeredWindow===true&&(selection.clipId!==undefined||adopted))
    throw Error("试排完整登记窗仅用于未采用的候选，不得混用当前放置。");
  const occurrence=selection.registeredWindow===true?undefined:placement(selection.takeId,selection.clipId);
  targets=[takeTarget(selection.takeId,adopted?"adopted":"alternate",occurrence,selection.keyTicks)];
 }
 return {...identity(snapshot),purpose:selection.purpose,targets};
}
export class WorkerExtras{
 private lipPictures=new Map<string,SessionPicture>();
 private discardLip(ticket:string){const p=this.lipPictures.get(ticket);if(p){this.lipPictures.delete(ticket);void rm(dirname(p.path),{recursive:true,force:true}).catch(()=>{});}}
 private vfr?:PendingVfr;
 private outlineSession?:OutlineSession;
 // Optional trusted backend composition only. The packaged Worker supplies none.
 private directorSession:DirectorSession;
 constructor(private readonly outlineAuthority?:OutlineAuthority,private directorAuthority=outlineAuthority){this.directorSession=new DirectorSession(directorAuthority);}
 /** Called only from the private main-to-Worker operator envelope. */
 setDirectorAuthority(authority?:OutlineAuthority){this.directorSession.invalidate();this.directorAuthority=authority;this.directorSession=new DirectorSession(authority);}
 private observations=new Map<string,PendingObservation>();
 getObservationSession(observationId:string){return this.observations.get(observationId);}
 private continuity=new Map<string,Awaited<ReturnType<typeof saveContinuityReference>>>();
 /** Backend integration only; no renderer/MCP dispatch command. The evidence source is the
  * observation session, never a caller-provided path. A future account authority must supply
  * the separate image-sharing consent and the grant-only monetary proof. */
 async prepareVisionObservation(repo:Repo,observationId:string,capability:ModelCapability,approval:EvidenceApproval|null,
  maxOutputTokens:number,signal?:AbortSignal,now=Date.now()){
  const entry=this.observations.get(observationId);
  if(!entry||entry.manifest.basis.projectId!==repo.snapshot().project.id)throw Error("观察证据已离开当前工程会话。");
  return prepareVisionObservationJob(repo,capability,entry,approval,maxOutputTokens,signal,now);
 }
 reset(){for(const ticket of this.lipPictures.keys())this.discardLip(ticket);this.vfr=undefined;this.outlineSession?.invalidate();this.outlineSession=undefined;this.directorSession.invalidate();this.directorSession=new DirectorSession(this.directorAuthority);this.observations.clear();this.continuity.clear();}
 async execute(request:ExtraWorkerRequest,ctx:Context):Promise<WorkerResponse>{
  const {snapshot,repo,directory,tools,signal}=ctx;
  const at=identity(snapshot);
  switch(request.kind){
   case "generateLipPicture":{
    const model=await installedMuseTalk();
    const picture=await generateLipPicture(snapshot,request.basis,id=>repo.resolveAssetPath(id),request.outputPath,model,tools,signal);
    let added=false;
    try{
     if(signal?.aborted)throw Error("口型生成已取消；未发布候选。");
     includeSessionPicture(repo.snapshot(),picture);
     for(const [key,p] of this.lipPictures)if(p.basis.revision!==snapshot.revision||p.basis.projectId!==at.projectId||(p.basis.language===picture.basis.language&&p.basis.shotId===picture.basis.shotId))this.discardLip(key);
     if(this.lipPictures.size>=16)throw Error("单次最多保留 16 个待复核语种镜头；先完成本批交付。");
     const ticket=randomUUID();this.lipPictures.set(ticket,picture);added=true;
     return {kind:"lipPicture",...at,ticket,language:picture.basis.language,shotId:picture.basis.shotId,imageId:picture.imageId,modelRevision:picture.modelRevision,path:picture.preview};
    }finally{if(!added)await rm(dirname(picture.path),{recursive:true,force:true});}
   }
   case "portableDelivery":{
    const tickets=request.reviewedLipTickets??[];
    if(!Array.isArray(tickets)||tickets.length>16||new Set(tickets).size!==tickets.length)throw Error("语种口型回片确认重复或无效。");
    let snapshot=ctx.snapshot;const session=new Map<string,SessionPicture>();
    const accepted=tickets.map(ticket=>{
     const p=this.lipPictures.get(ticket);if(!p||!request.languages.includes(p.basis.language))throw Error("语种口型候选不属于本次交付，请重新生成并核对。");
     snapshot=includeSessionPicture(snapshot,p);session.set(p.asset.id,p);
     return {...languagePictureBasis(snapshot,p.basis.language,p.take.id),localGeneration:{engine:"MuseTalk 1.5",imageId:p.imageId,revision:museTalkRevision} as const,manualReviewed:true as const};
    });
    const episodeId=snapshot.production.activeEpisodeId;
    const doc=snapshot.production.subtitleDocuments.find(item=>item.episodeId===episodeId)?.document;
    if(!episodeId||!doc||!doc.lines.length)throw new Error("请先为当前分集建立已锚定字幕。");
    if(!request.languages.length||new Set(request.languages).size!==request.languages.length)throw new Error("请选择有效语种。");
    const manual=languagePictureReviewSchema.array().parse(request.manualPictureReviews??[]);
    const reviews=[...manual,...accepted];
    if(new Set(reviews.map(r=>r.language+"\0"+r.shotId)).size!==reviews.length||new Set(reviews.map(r=>r.candidate.takeId)).size!==reviews.length||reviews.some(r=>!request.languages.includes(r.language)))throw Error("语种回片确认重复或不属于本次语种。");
    for(const review of manual)if(canonicalJson(review)!==canonicalJson({...languagePictureBasis(ctx.snapshot,review.language,review.candidate.takeId),manualReviewed:true}))throw Error("语种回片原片、配音或修订依据已变化，请重新确认。");
    const basePlan=compileTimeline(snapshot.timeline);
    // A stale V2 basis still blocks export. Recompile the same confirmed
    // picture document per language because native audio ownership may change.
    const currentOverlay=compileCurrentOverlay(snapshot);
    const voiceLines=doc.lines.filter(line=>line.variants.some(variant=>variant.voice));
    const existingVoice=snapshot.timeline.tracks.some(track=>track.kind==="audio"&&track.id.startsWith("subtitle-voice:"));
    if(snapshot.timeline.tracks.some(track=>track.kind==="audio"&&track.id.startsWith("subtitle-voice:")&&(track.muted||track.clips.some(clip=>clip.muted))))throw Error("字幕派生配音含不支持的静音设置；请先在字幕面板重新应用或移除。");
    const variants=request.languages.map(language=>{
      if(doc.lines.some(line=>!line.variants.some(variant=>variant.language===language)))throw new Error(`${language} 缺少人工字幕版本，未自动替换。`);
      if(voiceLines.some(line=>!line.variants.some(variant=>variant.language===language&&variant.voice)))throw new Error(`${language} 缺少已绑定的实际配音；不自动删除已有对白。`);
      let subtitles=selectSubtitleLanguage(doc,language);
      const voices=compileVoiceTracks(subtitles,basePlan,snapshot.assets);
      if(existingVoice&&!voices.length)throw new Error(`${language} 存在旧配音轨但无当前配音，未静默覆盖。`);
      const mixed=voices.length?asMixed(snapshot.timeline):snapshot.timeline;
      let timeline=voices.length?{...mixed,tracks:[...mixed.tracks.filter(track=>!track.id.startsWith("subtitle-voice:")),...voices]}:snapshot.timeline;
      const manualPictureReviews=reviews.filter(r=>r.language===language);
      for(const review of manualPictureReviews){
        const prior=snapshot.production.takes.find(t=>t.id===review.original.takeId)!,take=snapshot.production.takes.find(t=>t.id===review.candidate.takeId)!;
        const lines=currentDirectorProposal(snapshot.film)!.shots.find(s=>s.id===review.shotId)!.lines;
        const changed=prepareFixedWindowAdoption(timeline,subtitles,prior,take,lines,snapshot.assets,true);
        timeline=changed.timeline;subtitles=changed.document!;
      }
      if(heldReviewShots({...snapshot,timeline}).length)throw Error("该语种选版含尚未解决的退回意见，请先复核。");
      const plan=compileTimeline(timeline);
      return {language,plan,subtitles,...(currentOverlay?{overlay:compileOverlay(currentOverlay.document,plan)}:{}),...(manualPictureReviews.length?{manualPictureReviews}:{})};
    });
    const selected=new Set(variants.flatMap(variant=>[...variant.plan.videoSpans,...variant.plan.audioSpans,...(variant.overlay?.clips??[])].map(span=>span.assetId)));
    for(const v of variants)for(const s of v.plan.videoSpans)if(s.lockedSource)selected.add(s.lockedSource.assetId);
    for(const review of reviews)selected.add(review.original.assetId);
    const issues=await repo.verifyAssets();
    if(issues.some(issue=>selected.has(issue.assetId)))throw new Error("交付所用实际素材已改变。");
    const assets=snapshot.assets.filter(asset=>selected.has(asset.id)).map(({id,sha256,byteLength})=>({id,sha256,byteLength}));
    const manifest=await exportDeliveryBundle({projectId:snapshot.project.id,episodeId,revision:snapshot.revision,assets,variants},id=>session.get(id)?.path??repo.resolveAssetPath(id),request.outputPath,tools,signal);
    return {kind:"portableDelivery",...at,directory:request.outputPath,manifest};
   }
   case "referenceInspect":{
    const inspections=await inspectSelectedReferences(snapshot.film,snapshot.assets,id=>repo.resolveAssetPath(id),tools,{requireTransparency:request.requireTransparency},signal);
    return {kind:"referenceInspect",...at,inspections};
   }
   case "referenceConsistency":{
    const reports=await inspectMultiAngleConsistency(snapshot.film,snapshot.assets,id=>repo.resolveAssetPath(id),tools,signal);
    return {kind:"referenceConsistency",...at,reports};
   }
   case "exportAssetBundle":{
    const manifest=await exportEntityAssetBundle(repo,request.entityId,request.outputPath,request.rightsNote);
    return {kind:"assetBundleExported",...at,directory:request.outputPath,manifest};
   }
   case "importAssetBundle":{
    await importEntityAssetBundle(repo,request.sourcePath,tools);
    return {kind:"project",directory,snapshot:repo.snapshot()};
   }
   case "referenceSheet":{
    const inspections=await inspectSelectedReferences(snapshot.film,snapshot.assets,id=>repo.resolveAssetPath(id),tools,{requireTransparency:request.requireTransparency},signal);
    const selected=inspections.filter(item=>item.status==="valid"&&request.inspectionDigests.includes(item.inspectionDigest));
    if(!selected.length||selected.length!==new Set(request.inspectionDigests).size||selected.length>12)throw new Error("参考检查依据或选中有效素材已变化，请重新检查。");
    const sheet=await createReferenceContactSheet(selected,id=>repo.resolveAssetPath(id),request.outputPath,tools,signal);
    return {kind:"referenceSheet",...at,sheet,path:sheet.path};
   }
   case "stageGuide":{
    const plan=compileTimeline(snapshot.timeline),range=request.range;
    if(!Number.isSafeInteger(range.startFrame)||!Number.isSafeInteger(range.endFrame)||range.startFrame<0||range.endFrame>plan.totalFrames||range.endFrame<=range.startFrame)throw new Error("请选择有效指导片帧区间。");
    assertPlannedStageRangeCurrent(snapshot,plan,range);
    const selected=new Set(plan.videoSpans.filter(span=>span.outputStartFrame<range.endFrame&&span.outputStartFrame+span.outputFrames>range.startFrame).map(span=>span.assetId));
    const issues=await repo.verifyAssets();
    if(issues.some(issue=>selected.has(issue.assetId)))throw new Error("指导片关联的实际素材已改变。");
    // Use compact exact-aspect output; larger original project canvases remain unchanged.
    const candidateWidth=Math.min(plan.width,320),candidateHeight=candidateWidth*plan.height/plan.width;
    const options:StageGuideOptions={basisVersion:2,width:candidateWidth%2===0&&Number.isInteger(candidateHeight)&&candidateHeight%2===0?candidateWidth:plan.width,
      height:candidateWidth%2===0&&Number.isInteger(candidateHeight)&&candidateHeight%2===0?candidateHeight:plan.height,revision:`${snapshot.project.id}:${snapshot.revision}`};
    const result=await exportStageGuide(snapshot.stage,plan,range,request.outputPath,tools,options,signal);
    const {basisSha256,revision,frameRate,width,height,frameCount,durationTick,providerVerified,files}=result;
    return {kind:"stageGuide",...at,directory:request.outputPath,path:join(request.outputPath,"control.mp4"),guide:{basisSha256,revision,range,frameRate,width,height,frameCount,durationTick,providerVerified,files}};
   }
   case "continuityReference":{
    const referenceId=randomUUID(),entry=await saveContinuityReference(snapshot,()=>repo.snapshot(),request.shotId,id=>repo.resolveAssetPath(id),request.outputPath,tools,referenceId,signal);
    try{if(signal?.aborted)throw Error("已取消");
     repo.continuityReceipts().remember(referenceId,continuityReceiptDigest(entry.receipt));
    }catch{throw Error("导出文件可能已存在，但未登记本工程的尾帧校验凭据，无法恢复核对："+entry.directory);}
    this.continuity.set(referenceId,entry);
    if(this.continuity.size>24)this.continuity.delete(this.continuity.keys().next().value!);
    return {kind:"continuityReference",...at,referenceId,...entry,path:join(entry.directory,"tail.png")};
   }
   case "continuityOpen":{
    const opened=await openContinuityReference(request.manifestPath,request.shotId,()=>repo.snapshot(),id=>repo.continuityReceipts().digest(id),id=>repo.resolveAssetPath(id),signal);
    if("message" in opened)return {kind:"continuityOpen",...at,...opened};
    this.continuity.set(opened.referenceId,opened.entry);
    if(this.continuity.size>24)this.continuity.delete(this.continuity.keys().next().value!);
    return {kind:"continuityOpen",...at,status:opened.status,referenceId:opened.referenceId,...opened.entry,path:join(opened.entry.directory,"tail.png")};
   }
   case "continuityCheck":{
    const entry=this.continuity.get(request.referenceId);
    if(!entry||entry.receipt.basis.projectId!==snapshot.project.id)throw Error("参照已离开当前工程会话；已导出的文件仅作为历史记录。");
    const status=await reviewContinuity(entry,()=>repo.snapshot(),id=>repo.resolveAssetPath(id),signal);
    return status==="current"?{kind:"continuityCheck",...at,referenceId:request.referenceId,status,path:join(entry.directory,"tail.png"),png:entry.receipt.png}:
      {kind:"continuityCheck",...at,referenceId:request.referenceId,status};
   }
   case "observe":{
    const basis=observationBasis(snapshot,request.selection);
    const manifest=await createObservationEvidence(basis,id=>repo.resolveAssetPath(id),request.outputPath,tools,signal);
    const observationId=randomUUID();this.observations.set(observationId,{selection:request.selection,manifest,directory:request.outputPath});
    if(this.observations.size>24)this.observations.delete(this.observations.keys().next().value!);
    return {kind:"observation",...at,observationId,directory:request.outputPath,manifest,path:join(request.outputPath,"contact-sheet.jpg")};
   }
   case "listSpeechReview":return {kind:"speechReview",...at,records:listSpeechReview(repo,request.lineId)};
   case "suggestSpeechReview":return {kind:"speechSuggestion",...at,suggestion:suggestSpeechReview(repo,request.selection)};
   case "listObservations":return {kind:"observationHistory",...at,records:repo.listObservations()};
   case "recordHumanObservation":{
    const entry=this.observations.get(request.observationId);
    if(!entry||entry.manifest.basis.projectId!==snapshot.project.id)throw new Error("观察证据已离开当前会话，不能错绑其他工程。");
    const manifest=await readObservationManifest(entry.directory,signal);
    if(manifest.evidenceDigest!==entry.manifest.evidenceDigest)throw new Error("证据文件已改变，拒绝记录。");
    let currentBasis:ObservationBasis;
    try{currentBasis=observationBasis(snapshot,entry.selection);}catch{currentBasis={...manifest.basis,revision:snapshot.revision};}
    // This verifies selected local evidence bytes only; no external dispatch or upload.
    await readApprovedObservationEvidence(entry.directory,{projectId:manifest.basis.projectId,basisDigest:manifest.basisDigest,evidenceDigest:manifest.evidenceDigest,selection:{kind:"frames",frameIds:request.frameIds}},manifest.basis,signal);
    const record=repo.saveObservation(manifest,{evidenceDigest:manifest.evidenceDigest,basisDigest:manifest.basisDigest,observer:{kind:"human",observerId:"local-user"},findings:[{kind:request.findingKind,text:request.text,frameIds:request.frameIds}]},currentBasis);
    const path=join(entry.directory,`human-review-${record.recordId}.json`);await writeFile(path,JSON.stringify(record,null,2)+"\n",{flag:"wx"});
    return {kind:"recordHumanObservation",...at,record,path};
   }
   case "inspectVfr":{
    const inspection=await inspectVfrSource(request.sourcePath,tools,signal);
    const rate=snapshot.timeline.frameRate;
    const duration=sourceDuration(inspection.video);
    const count=Math.ceil(Number(duration.num)/Number(duration.den)*rate.num/rate.den)+1;
    if(!Number.isSafeInteger(count)||count>100000)throw new Error("工作副本预计太长，请先选择较短的原始片段。");
    const mapping=mapVfrFrames(inspection.video,{frameRate:rate,maxGapTick:inspection.video.maxGapTick,maxOutputFrames:count});
    const review:VfrReview={ticket:randomUUID(),name:inspection.name,sha256:inspection.sha256,byteLength:inspection.byteLength,sourceFrames:inspection.video.frames.length,variable:inspection.video.variable,maxGapTick:inspection.video.maxGapTick,outputFrames:mapping.length,outputRate:rate,sourceDurationSeconds:Number(duration.num)/Number(duration.den),audio:!!inspection.audio};
    this.vfr={...at,path:request.sourcePath,inspection,review};
    return {kind:"vfrReview",...at,review};
   }
   case "normalizeVfr":{
    const entry=this.vfr;
    if(!entry||entry.review.ticket!==request.ticket||entry.projectId!==snapshot.project.id||entry.revision!==snapshot.revision)throw new Error("VFR 检查依据已变化，请重新检查。");
    if(!entry.review.variable)throw new Error("已探测为固定帧率，请使用普通导入。");
    if(request.acceptedMaxGapTick!==entry.review.maxGapTick)throw new Error("必须确认已测量的最大原始持帧间隔。");
    this.vfr=undefined;
    const checked=await inspectVfrSource(entry.path,tools,signal);
    if(checked.sha256!==entry.inspection.sha256||checked.byteLength!==entry.inspection.byteLength)throw new Error("源文件在检查后改变，未生成工作副本。");
    const parent=join(directory,"vfr");await mkdir(parent,{recursive:true});
    const result=await normalizeVfr(entry.path,join(parent,randomUUID()),{frameRate:snapshot.timeline.frameRate,maxGapTick:request.acceptedMaxGapTick,maxOutputFrames:entry.review.outputFrames},tools,signal);
    if(result.manifest.original.sha256!==entry.review.sha256)throw new Error("工作副本原始摘要不一致，未注册素材。");
    const imported=await importMedia(result.derivativePath,directory,tools,signal);
    if(imported.kind!=="video"||imported.sha256!==result.manifest.derivative.sha256)throw new Error("CFR 副本摘要不一致，未注册素材。");
    const {id,kind,relativePath,sha256,byteLength,durationTick}=imported;
    // Name and the immutable package manifest survive reopen. The original is never a timeline asset.
    repo.execute({expectedRevision:snapshot.revision,operationId:randomUUID(),command:{type:"addAsset",asset:{id,kind,name:`${entry.review.name}（CFR 衍生）`,relativePath,sha256,byteLength,durationTick,provenance:{kind:"vfr-cfr",originalRelativePath:relative(directory,result.originalPath).replaceAll("\\","/"),originalSha256:entry.review.sha256,manifestRelativePath:relative(directory,result.manifestPath).replaceAll("\\","/"),manifestSha256:createHash("sha256").update(await readFile(result.manifestPath)).digest("hex")}}}});
    return {kind:"project",directory,snapshot:repo.snapshot()};
   }
   case "storySegments":
    return {kind:"storySegments",...at,manifest:segmentSource({text:snapshot.project.scriptText,scriptRevision:snapshot.film.scriptRevision,boundaries:request.boundaries})};
   case "approveStorySegments":{
    const manifest=segmentSource({text:snapshot.project.scriptText,scriptRevision:snapshot.film.scriptRevision,boundaries:request.boundaries});
    const approved=approveSegmentation(manifest,request);
    if(!this.outlineSession?.matches(snapshot,approved.scope.approvalId)){
      this.outlineSession?.invalidate();this.outlineSession=new OutlineSession(snapshot,approved,this.outlineAuthority);
    }
    return {kind:"storyApproved",...at,approved,progress:this.outlineSession.progress()};
   }
   case "previewOutlineRequest":case "dispatchOutlineChunk":case "cancelOutlineChunk":case "confirmOutlineCandidate":{
    const entry=this.outlineSession;
    if(!entry||request.projectId!==at.projectId||request.revision!==at.revision||!entry.matches(snapshot,request.approvalId))throw Error("分块确认或工程修订已变化。");
    if(request.kind==="previewOutlineRequest")return {kind:"outlineRequestPreview",...at,...entry.preview(repo,request.approvalId,request.chunkId)};
    if(request.kind==="dispatchOutlineChunk")return {kind:"outlineProgress",...at,progress:await entry.dispatch(repo,request.approvalId,request.requestId,request.preparationId,signal)};
    if(request.kind==="cancelOutlineChunk"){entry.cancel(repo,request.approvalId,request.requestId,request.preparationId);return {kind:"cancelled"};}
    return {kind:"project",directory,snapshot:entry.confirm(repo,request.approvalId,request.candidateId,request.confirmations)};
   }
   case "previewDirectorRequest":case "dispatchDirectorCandidate":case "cancelDirectorCandidate":case "finalizeDirectorDraft":{
    if(request.projectId!==at.projectId||request.revision!==at.revision)throw Error("导演请求工程修订已变化。");
    if(request.kind==="previewDirectorRequest")return {kind:"directorRequestPreview",...at,...this.directorSession.preview(repo)};
    if(request.kind==="cancelDirectorCandidate"){this.directorSession.cancel(repo,request.requestId,request.preparationId);return {kind:"cancelled"};}
    if(request.kind==="finalizeDirectorDraft")return {kind:"project",directory,snapshot:await this.directorSession.finalize(repo,request.draftId,signal)};
    const result=await this.directorSession.dispatch(repo,request.requestId,request.preparationId,signal);
    return "snapshot" in result?{kind:"project",directory,snapshot:result.snapshot}:{kind:"directorRequestPreview",...at,...result.preview};
   }
   case "detectShotGroupCuts":{
    const asset=snapshot.assets.find(item=>item.id===request.assetId&&item.kind==="video"&&item.durationTick!==undefined);
    if(!asset||!asset.durationTick)throw new Error("请先选择已导入并实测时长的多镜头源视频。");
    const issues=await repo.verifyAssets();
    if(issues.some(issue=>issue.assetId===asset.id))throw new Error("源视频文件校验失败。");
    const detection=await detectVideoSceneCuts(repo.resolveAssetPath(asset.id),snapshot.timeline.frameRate,asset.durationTick,request.shotIds,tools,{threshold:request.threshold},signal);
    return {kind:"detectedShotGroupCuts",...at,detection};
   }
   case "extractClipWav":{
    const asset=snapshot.assets.find(item=>item.id===request.assetId&&(item.kind==="audio"||item.kind==="video"));
    if(!asset)throw new Error("请选择工程内已登记的音视频素材。");
    const tempDir=await mkdtemp(join(tmpdir(),"aivora-clip-wav-"));
    try{
      const wavOut=join(tempDir,"extracted.wav");
      await extractClipMonoWav(repo.resolveAssetPath(asset.id),request.sourceInTick,request.sourceOutTick,wavOut,tools,signal);
      const imported=await importMedia(wavOut,directory,tools,signal);
      if(imported.kind!=="audio")throw new Error("提取的短段音频未能识别为 WAV。");
      const existing=snapshot.assets.find(a=>a.sha256===imported.sha256&&a.kind==="audio");
      if(!existing){
        repo.execute({expectedRevision:snapshot.revision,operationId:randomUUID(),command:{type:"addAsset",asset:{
          id:imported.id,kind:"audio",name:request.name?.trim()||`${asset.name}（对白短段 24kHz）`,
          relativePath:imported.relativePath,sha256:imported.sha256,byteLength:imported.byteLength,durationTick:imported.durationTick,
        }}});
      }
      return {kind:"project",directory,snapshot:repo.snapshot()};
    }finally{await rm(tempDir,{recursive:true,force:true});}
   }
   case "localSpeechAlign":{
    const {asset,line,variant,sourceInTick,sourceOutTick}=selectedSpeechSource(repo,snapshot,request.selection);
    const selected={...variant,voice:{assetId:asset.id,sourceInTick,sourceOutTick}};
    const tracks=compileVoiceTracks({version:1,language:variant.language,lines:[{...line,variants:[selected]}]},compileTimeline(snapshot.timeline),[asset]);
    const timelineStartTick=tracks[0]?.clips[0]?.timelineStartTick;
    if(timelineStartTick===undefined)throw Error("字幕没有可核对的主时间线位置。");
    if(request.experimentalQwen===true)return {kind:"experimentalSpeechAligned",...at,alignment:await runExperimentalSpeech(repo,snapshot,request.selection,variant.text,timelineStartTick,tools,signal)};
    const alignment=await alignTranscriptLocallyByEnergy(repo.resolveAssetPath(asset.id),variant.text,
      {sourceInTick,timelineStartTick,clipDurationTick:sourceOutTick-sourceInTick},signal,asset);
    if(repo.snapshot().revision!==snapshot.revision)throw Error("工程已变化，请重新核对字幕。");
    return {kind:"localSpeechAligned",...at,alignment};
   }
   case "listGeneratedVoices":
    return {kind:"generatedVoices",...at,candidates:repo.listGeneratedVoiceCandidates()};
   case "generateTitleCard":{
    const tempDir=await mkdtemp(join(tmpdir(),"aivora-titlecard-import-"));
    try{
      const pngOut=join(tempDir,"title-card.png");
      await renderTitleCardPng({
        title:request.title,
        ...(request.subtitle?{subtitle:request.subtitle}:{}),
        ...(request.style?{style:request.style}:{}),
        ...(request.width?{width:request.width}:{}),
        ...(request.height?{height:request.height}:{}),
        ...(process.env.AIVORA_V4_SUBTITLE_FONT?{fontPath:process.env.AIVORA_V4_SUBTITLE_FONT}:{}),
      },pngOut,tools,signal);
      const imported=await importMedia(pngOut,directory,tools,signal);
      if(imported.kind!=="image")throw new Error("生成的片头/名条未能识别为 PNG 图像。");
      const existing=snapshot.assets.find(a=>a.sha256===imported.sha256&&a.kind==="image");
      if(!existing){
        repo.execute({expectedRevision:snapshot.revision,operationId:randomUUID(),command:{type:"addAsset",asset:{
          id:imported.id,kind:"image",name:`名条：${request.title.trim().slice(0,24)}`,
          relativePath:imported.relativePath,sha256:imported.sha256,byteLength:imported.byteLength,
        }}});
      }
      return {kind:"project",directory,snapshot:repo.snapshot()};
    }finally{await rm(tempDir,{recursive:true,force:true});}
   }
  }
 }
}
