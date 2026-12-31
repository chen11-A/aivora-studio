import {OperatorWorkerAuthority,runOperatorRequest,type OperatorWorkerRequest} from "./operator-worker";
import {SpeechAuditionSession} from "./speech-audition";
import { randomUUID } from "node:crypto";
import { unlink, readFile, copyFile, open, writeFile } from "node:fs/promises";
import {
  createProject, openProject, fixtureProjectInput,
  type ProjectRepository, type ProjectAsset, type ProjectCommand,
} from "../core";
import {
  compileTimeline, reorderVideoClips, trimClip, splitVideoClip, rollVideoCut, appendAudioClip, moveAudioClip, setDialogueDucking, setVideoAudio, setVideoRetime, setVideoTransition, isRetimed, type TimelineDocument,
} from "../timeline";
import { ExactFramePreviewCache, exportMp4, probeMedia, type MediaTools } from "../media";
import { prepareBatchReview } from "../production/batch-review";
import {hasWordHighlights,updateWordHighlightApproval} from "./word-highlight";
import { prepareProductionComposition } from "./production-composition";
import { importProjectBatch } from "./import-batch";
import {WorkerExtras,isExtraRequest} from "./worker-extras";
import {WorkerComfy,isComfyRequest} from "./worker-comfy";
import type {ExtraWorkerRequest} from "./extra-contracts";
import {validateShotGroup} from "./shot-group";
import { adoptedTimeline,asMixed,localTake,checkGuidedAudio,manualReferenceCandidate,editIndependentAudioMix } from "./worker-edits";
import { compileSubtitles, compileVoiceTracks, editPictureWithSubtitleVoices, withoutAppliedSubtitleVoices, exportSrt, isSubtitleVoiceTrack } from "../subtitles";
import { exportHandoff } from "./handoff";
import { inspectOutput } from "../qc";
import { currentDirectorProposal } from "../film";
import { proposeDirector, compileAnimatic } from "../director";
import { renderAnimatic } from "../animatic";
import {buildAnimaticInput} from "./worker-animatic";
import type { Snapshot, WorkerEnvelope, WorkerReply, WorkerRequest, WorkerResponse } from "./contracts";
type Repo = ProjectRepository<TimelineDocument>;
const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_V4_FFMPEG || "ffmpeg",
  ffprobePath: process.env.AIVORA_V4_FFPROBE || "ffprobe",
};
const emptyTimeline = (size?: "1080" | "360"): TimelineDocument => ({
  version: 1, frameRate: { num: 30, den: 1 }, width: size === "360" ? 640 : 1920, height: size === "360" ? 360 : 1080,
  audioMode: "native", tracks: [{ id: "video-main", kind: "video", clips: [] }],
});
let repository: Repo | undefined;
let directory = "";
let queue: Promise<unknown> = Promise.resolve();
const operator=new OperatorWorkerAuthority();
const extras=new WorkerExtras(),speechAudition=new SpeechAuditionSession();
const frameCache=new ExactFramePreviewCache();
const comfy=new WorkerComfy(process.env.AIVORA_V4_COMFY_LEDGER??"");
let activeRender: { kind: "frame" | "preview" | "export" | "animatic" | "handoff" | "extra"; controller: AbortController } | undefined;
function validateTimeline(timeline: TimelineDocument, assets: readonly ProjectAsset[]): void {
  const plan = compileTimeline(timeline);
  for (const span of [...plan.videoSpans, ...plan.audioSpans]) {
    const asset = assets.find((item) => item.id === span.assetId);
    if (!asset || asset.durationTick === undefined || span.sourceOutTick > asset.durationTick) {
      throw new Error("时间线引用了不存在或长度不足的素材。");
    }
  }
  for (const span of plan.videoSpans) {
    if (assets.find((item) => item.id === span.assetId)?.kind !== "video") {
      throw new Error("主画面轨必须由视频组成。");
    }
  }
}
function current(): Repo {
  if (!repository) throw new Error("请先打开或创建工程。");
  return repository;
}
function snapshotAt(projectId: string, revision: number): Snapshot {
  const snapshot = current().snapshot();
  if (snapshot.project.id !== projectId || snapshot.revision !== revision) throw new Error("工程已发生变化，请刷新后重试。");
  return snapshot;
}
function projectResponse(): WorkerResponse {
  const snapshot=current().snapshot();
  frameCache.setScope(snapshot.project.id,snapshot.revision);speechAudition.invalidate(snapshot);
  return { kind: "project", directory, snapshot };
}
function stopRender(): void { activeRender?.controller.abort(); }
function replaceRepository(next: Repo, nextDirectory: string): void {
  stopRender();
  frameCache.clear();
  operator.invalidate();extras.setDirectorAuthority(undefined);extras.reset();speechAudition.cancel();
  comfy.reset();
  repository?.close();
  repository = next;
  directory = nextDirectory;
}
async function editProject(request: Extract<WorkerRequest, { kind: "edit" }>): Promise<WorkerResponse> {
  const repository = current();
  let snapshot = snapshotAt(request.projectId, request.revision);
  const edit = request.edit;
  if (edit.type === "undo") {
    repository.undo(request.revision, request.operationId);
    return projectResponse();
  }
  if (edit.type === "redo") {
    repository.redo(request.revision, request.operationId);
    return projectResponse();
  }
  const editPicture = (edit: (timeline: TimelineDocument) => TimelineDocument) =>
    editPictureWithSubtitleVoices(snapshot.timeline,
      snapshot.production.subtitleDocuments.find(item=>item.episodeId===snapshot.production.activeEpisodeId)?.document,
      snapshot.assets, edit);
  async function adoption(take:Snapshot["production"]["takes"][number],subtitleReanchorReviewed?:true){
    await checkGuidedAudio(snapshot.timeline,take,async id=>!!(await probeMedia(repository.resolveAssetPath(id),tools)).audio);
    if(take.stageGuide)return {type:"adoptShotTake" as const,takeId:take.id,subtitleReanchorReviewed};
    const timeline=editPicture(picture=>adoptedTimeline({...snapshot,timeline:picture},take.shotId,take.assetId,take));
    return {type:"adoptShotTake" as const,takeId:take.id,timeline};
  }
  let command: ProjectCommand<TimelineDocument>;
  switch (edit.type) {
    case "editScript":
    case "renameProject":
      command = edit;
      break;
    case "setEpisodeSubtitles": {
      // Normal subtitle editing preserves approvals; only explicit review can add/remove them.
      const previous=snapshot.production.subtitleDocuments.find(item=>item.episodeId===edit.episodeId)?.document;
      const approvals=previous?.wordHighlightApprovals;
      if(JSON.stringify(approvals??[])!==JSON.stringify(edit.document.wordHighlightApprovals??[]))throw new Error("逐词高亮审批须在语音证据复核入口明确操作。");
      command=edit;break;
    }
    case "approveWordHighlight":case "clearWordHighlight": {
      const episodeId=snapshot.production.activeEpisodeId;if(!episodeId)throw new Error("没有当前分集。");
      const document=updateWordHighlightApproval(repository,snapshot,edit.type==="approveWordHighlight"?{kind:"approve",recordId:edit.recordId,characterId:edit.characterId}:{kind:"clear",lineId:edit.lineId,language:edit.language});
      command={type:"setEpisodeSubtitles",episodeId,document};break;
    }
    case "setEpisodeOverlay":
    case "setShotLock":
    case "setSceneStage":
    case "setStageBinding":
    case "setFilmOutline":
    case "adoptDirectorProposal":
    case "adoptAssetCandidate":
      command = edit;
      break;
    case "proposeDirector": {
      const outline = snapshot.film.outline;
      if (!outline || outline.scriptRevision !== snapshot.film.scriptRevision) throw new Error("请确认当前剧本的故事节拍。");
      command = { type: "addDirectorProposal", proposal: proposeDirector(outline, { id: randomUUID(), frameRate: snapshot.timeline.frameRate }) };
      break;
    }
    case "adjustProposal": {
      const prior = snapshot.film.proposals.find(item => item.id === edit.proposalId);
      const outline = snapshot.film.outline;
      if (!prior || !outline || prior.outlineId !== outline.id || prior.scriptRevision !== snapshot.film.scriptRevision || !prior.shots.some(shot => shot.id === edit.shotId)) throw new Error("导演计划已过期。");
      const proposal = { ...prior, id: randomUUID(), shots: prior.shots.map(shot => shot.id === edit.shotId ? { ...shot, durationTick: edit.durationTick } : shot) };
      compileAnimatic(outline, proposal, snapshot.timeline.frameRate);
      command = { type: "addDirectorProposal", proposal };
      break;
    }
    case "addAssetCandidate":
      command = { type: "addAssetCandidate", candidate: manualReferenceCandidate(snapshot,edit) };
      break;
    case "clearAppliedSubtitleVoiceTracks":
      command={type:"replaceTimeline",timeline:withoutAppliedSubtitleVoices(snapshot.timeline)};
      break;
    case "applySubtitleVoiceTracks": {
      const document=snapshot.production.subtitleDocuments.find(item=>item.episodeId===snapshot.production.activeEpisodeId)?.document;
      if(!document)throw new Error("当前分集没有字幕语种版本。");
      const voices=compileVoiceTracks(document,compileTimeline(snapshot.timeline),snapshot.assets);
      // Explicitly replace only subtitle-owned audio tracks; all unrelated audio and video are retained.
      const mixed=asMixed(snapshot.timeline);
      command={type:"replaceTimeline",timeline:{...mixed,tracks:[...mixed.tracks.filter(track=>!isSubtitleVoiceTrack(track.id)),...voices]}};
      break;
    }
    case "addFilmVariant": {
      const outline=snapshot.film.outline;
      if(!outline||outline.scriptRevision!==snapshot.film.scriptRevision)throw new Error("请确认当前提纲。");
      command={type:"addFilmVariant",variant:{id:randomUUID(),entityId:edit.entityId,name:edit.name.trim(),description:edit.description,scriptRevision: snapshot.film.scriptRevision,outlineId:outline.id}};
      break;
    }
    case "addEpisode":
      command={type:"addEpisode",episode:{id:randomUUID(),title:edit.title.trim()}};
      break;
    case "selectEpisode":
      command={type:"selectEpisode",episodeId:edit.episodeId,initialTimeline:{...snapshot.timeline,tracks:[{id:"video-main",kind:"video",clips:[]}],audioMode:"native"}};
      break;
    case "registerShotGroup": {
      if(edit.manualReviewed!==true)throw new Error("请先人工确认原片切点。");
      const mapped=validateShotGroup(snapshot,edit.assetId,edit.rows);
      command={type:"registerShotGroup",groupId:randomUUID(),sourceSha256:mapped.asset.sha256,takes:mapped.rows.map(row=>({...localTake(snapshot,row.shotId,mapped.asset.id),sourceInTick:row.sourceInTick,sourceOutTick:row.sourceOutTick}))};
      break;
    }
    case "addShotTake":
      command={type:"addShotTake",take:localTake(snapshot,edit.shotId,edit.assetId)};
      break;
    case "adoptShotTake": {
      const take=snapshot.production.takes.find(item=>item.id===edit.takeId);
      if(!take)throw new Error("候选不存在。");
      if(edit.fixedWindow!==undefined&&edit.fixedWindow!==true)throw Error("固定窗口采用必须明确确认。");
      command=edit.fixedWindow?{type:"adoptShotTake",takeId:take.id,fixedWindow:true,subtitleReanchorReviewed:edit.subtitleReanchorReviewed===true?true:undefined}:
        await adoption(take,edit.subtitleReanchorReviewed===true?true:undefined);
      break;
    }
    case "addScene": {
      const episode = snapshot.episodes.find(item=>item.id===snapshot.production.activeEpisodeId)??snapshot.episodes[0];
      if (!episode) throw new Error("工程缺少分集。");
      command = { type: "addScene", scene: { id: randomUUID(), episodeId: episode.id, title: edit.title.trim() } };
      break;
    }
    case "removeEmptyScene": command={type:"removeEmptyScene",sceneId:edit.sceneId};break;
    case "addShot":
      command = { type: "addShot", shot: { id: randomUUID(), sceneId: edit.sceneId, title: edit.title.trim() } };
      break;
    case "assignVideo": {
      if(snapshot.production.takeSelections.find(item=>item.shotId===edit.shotId)?.locked)throw new Error("镜头已锁定，请先解锁。");
      const proposal=currentDirectorProposal(snapshot.film);
      if(proposal?.shots.some(shot=>shot.id===edit.shotId)){
        let take=snapshot.production.takes.find(item=>!item.group&&item.shotId===edit.shotId&&item.assetId===edit.assetId&&item.proposalId===proposal.id&&item.scriptRevision===snapshot.film.scriptRevision);
        if(!take){
          take=localTake(snapshot,edit.shotId,edit.assetId);
          // Explicit local selection creates an inbox take before one atomic adoption+timeline change.
          snapshot=repository.execute({expectedRevision:snapshot.revision,operationId:request.operationId+":inbox",command:{type:"addShotTake",take}});
        }
        command=await adoption(take);
      }else command = { type: "replaceTimeline", timeline: editPicture(timeline=>adoptedTimeline({...snapshot,timeline},edit.shotId,edit.assetId)) };
      break;
    }
    case "split": {
      const track = snapshot.timeline.tracks.find(item => item.kind === "video");
      if (!track) throw new Error("没有主画面轨。");
      command = { type: "replaceTimeline", timeline: editPicture(timeline=>splitVideoClip(timeline, track.id, edit.clipId, edit.atFrame, randomUUID())) };
      break;
    }
    case "roll": {
      const track = snapshot.timeline.tracks.find(item => item.kind === "video");
      if (!track) throw new Error("没有主画面轨。");
      command = { type: "replaceTimeline", timeline: editPicture(timeline=>rollVideoCut(timeline, track.id, edit.leftClipId, edit.rightClipId, edit.deltaFrames)) };
      break;
    }
    case "setVideoTransition": {
      const track=snapshot.timeline.tracks.find(item=>item.kind==="video");
      if(!track)throw new Error("没有主画面轨。");
      command={type:"replaceTimeline",timeline:editPicture(timeline=>setVideoTransition(timeline,track.id,edit.rightClipId,edit.transition))};
      break;
    }
    case "setRetime": {
      const track=snapshot.timeline.tracks.find(item=>item.kind==="video");
      if(!track)throw new Error("没有主画面轨。");
      command={type:"replaceTimeline",timeline:editPicture(timeline=>{
        if(edit.audioPolicy)timeline=setVideoAudio(asMixed(timeline),track.id,edit.clipId,{participation:edit.audioPolicy,gain:0});
        return setVideoRetime(timeline,track.id,edit.clipId,edit.retime);
      })};
      break;
    }
    case "setDialogueDucking":
      command = {type:"replaceTimeline", timeline:setDialogueDucking(snapshot.timeline,edit.enabled)};
      break;
    case "setVideoAudio": {
      const track = snapshot.timeline.tracks.find(item => item.kind === "video");
      if (!track) throw new Error("没有主画面轨。");
      const mixed = asMixed(snapshot.timeline);
      command = { type: "replaceTimeline", timeline: setVideoAudio(mixed, track.id, edit.clipId, edit.audio) };
      break;
    }
    case "addAudio": {
      const asset = snapshot.assets.find(item => item.id === edit.assetId && item.kind === "audio");
      if (!asset?.durationTick) throw new Error("请选择已导入音频。");
      const plan = compileTimeline(snapshot.timeline);
      const duration = Math.min(asset.durationTick, plan.totalTicks - edit.timelineStartTick);
      if (duration <= 0) throw new Error("音频片段须在当前成片时长内。");
      command = { type: "replaceTimeline", timeline: appendAudioClip(asMixed(snapshot.timeline), randomUUID(), {
        id: randomUUID(), assetId: edit.assetId, sourceInTick: 0, sourceOutTick: duration, timelineStartTick: edit.timelineStartTick,
        audioRole: edit.audioRole, gain: edit.gain,
      }) };
      break;
    }
    case "setAudioGain": case "setAudioPan": case "setAudioClipMuted": case "setAudioTrackMuted":
      command = { type: "replaceTimeline", timeline: editIndependentAudioMix(snapshot.timeline,edit) };
      break;
    case "moveAudio":
      if(isSubtitleVoiceTrack(edit.trackId))throw new Error("字幕配音轨随原镜头时间自动对齐，请修改字幕依据后重新应用，不直接移动。");
      command = { type: "replaceTimeline", timeline: moveAudioClip(snapshot.timeline, edit.trackId, edit.clipId, edit.timelineStartTick) };
      break;
    case "trim": {
      const track = snapshot.timeline.tracks.find((item) => item.kind === "video");
      if (!track) throw new Error("没有主画面轨。");
      command = { type: "replaceTimeline", timeline: editPicture(timeline=>trimClip(timeline, track.id,
        edit.clipId, edit.sourceInTick, edit.sourceOutTick)) };
      break;
    }
    case "reorder": {
      const track = snapshot.timeline.tracks.find((item) => item.kind === "video");
      if (!track) throw new Error("没有主画面轨。");
      command = { type: "replaceTimeline", timeline: editPicture(timeline=>reorderVideoClips(timeline, track.id, edit.clipIds)) };
      break;
    }
    default:
      throw new Error("未知编辑操作。");
  }
  repository.execute({ expectedRevision: snapshot.revision, operationId: request.operationId, command });
  return projectResponse();
}
async function mutation(request: WorkerRequest): Promise<WorkerResponse> {
  if(isComfyRequest(request)){if(activeRender)throw Error("请先完成当前媒体操作。");return comfy.execute(request,current(),tools);}
  if(isExtraRequest(request))return runExtra(request);
  switch (request.kind) {
    case "new": {
      const input = request.fixture
        ? { ...fixtureProjectInput(emptyTimeline(request.size)), title: request.title }
        : { title: request.title, timeline: emptyTimeline(request.size), episodes: [{ id: randomUUID(), title: "第 1 集" }] };
      replaceRepository(createProject(request.directory, input, validateTimeline), request.directory);
      return projectResponse();
    }
    case "open": {
      const next=openProject(request.directory,validateTimeline);
      if(request.expectedProjectId&&next.snapshot().project.id!==request.expectedProjectId){next.close();throw new Error("最近工程目录的实际工程身份已改变，请手动确认打开。");}
      replaceRepository(next,request.directory);
      return projectResponse();
    }
    case "close":
      stopRender();frameCache.clear();operator.invalidate();extras.setDirectorAuthority(undefined);extras.reset();comfy.reset();speechAudition.cancel();
      repository?.close();
      repository = undefined;
      directory = "";
      return { kind: "closed" };
    case "snapshot":
      return repository ? projectResponse() : { kind: "closed" };
    case "edit":
      return editProject(request);
    case "prepareBatch": {
      const snapshot=snapshotAt(request.projectId,request.revision);
      return {kind:"batchReview",review:prepareBatchReview(snapshot,request.shotIds)};
    }
    case "authorizeBatch":
      snapshotAt(request.projectId,request.revision);
      throw new Error("赠金-only 资金与模型能力未验证，禁止派发；未创建远程任务。");
    case "subtitleExport": {
      const snapshot=snapshotAt(request.projectId,request.revision);
      const document=snapshot.production.subtitleDocuments.find(item=>item.episodeId===snapshot.production.activeEpisodeId)?.document;
      if(!document)throw new Error("当前分集尚无字幕。");
      const plan=compileSubtitles(document,compileTimeline(snapshot.timeline));
      if(plan.issues.some(issue=>issue.severity==="error"))throw new Error("字幕有未解决的锚点或时序错误，请先修正。");
      if(!plan.cues.length)throw new Error("当前分集没有可导出字幕。");
      await writeFile(request.outputPath,exportSrt(plan),{flag:"wx",encoding:"utf8"});
      return {kind:"subtitleExport",projectId:snapshot.project.id,revision:snapshot.revision,path:request.outputPath,cueCount:plan.cues.length};
    }
    case "importScript": {
      const repo = current();
      snapshotAt(request.projectId, request.revision);
      const bytes = await readFile(request.path);
      const scriptText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      repo.execute({ expectedRevision: request.revision, operationId: randomUUID(), command: { type: "editScript", scriptText } });
      return projectResponse();
    }
    case "reference": {
      const snapshot = snapshotAt(request.projectId, request.revision);
      if (!snapshot.assets.some(asset => asset.id === request.assetId && asset.kind === "image")) throw new Error("参考图片不存在。");
      const source = current().resolveAssetPath(request.assetId);
      const file = await open(source, "r");
      const head = Buffer.alloc(8);
      try { await file.read(head, 0, head.length, 0); } finally { await file.close(); }
      const mime = head.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? "image/png" : head[0] === 255 && head[1] === 216 ? "image/jpeg" : null;
      if (!mime) throw new Error("参考图片格式不支持。");
      await copyFile(source, request.outputPath);
      return { kind: "reference", projectId: snapshot.project.id, revision: snapshot.revision, assetId: request.assetId, path: request.outputPath, mime };
    }
    case "import": {
      const target = current();
      snapshotAt(request.projectId, request.revision);
      await importProjectBatch(target, request.paths, request.mediaKind, request.revision, randomUUID(), tools);
      return projectResponse();
    }
    default:
      throw new Error("不是工程命令。");
  }
}
async function render(request: Extract<WorkerRequest, { kind: "frame" | "preview" | "export" | "handoff" }>): Promise<WorkerResponse> {
  // Capture a complete immutable plan and resolved source paths after earlier edits.
  await queue.catch(() => {});
  const snapshot = snapshotAt(request.projectId, request.revision);
  const { plan, overlay, subtitles, options, assetIds, subtitleNotes } = prepareProductionComposition(snapshot, {
    speechEvidence:hasWordHighlights(snapshot)?current().listSpeechEvidence():undefined,
    subtitleFontPath: process.env.AIVORA_V4_SUBTITLE_FONT,
    validateAppliedVoice: request.kind !== "frame",
    normalizeAudio: (request.kind === "preview" || request.kind === "export") && request.normalizeAudio,
  });
  if (activeRender) {
    if (activeRender.kind === "frame") activeRender.controller.abort();
    else throw new Error("正在渲染整集，完成或取消后再试。");
  }
  const controller = new AbortController();
  const job = { kind: request.kind, controller };
  activeRender = job;
  const target = current();
  try {
    const paths = new Map<string, string>();
    for (const id of assetIds) paths.set(id, target.resolveAssetPath(id));
    const resolve = (id: string): string => {
      const path = paths.get(id);
      if (!path) throw new Error("渲染素材引用不存在。");
      return path;
    };
    if (request.kind === "frame") {
      await frameCache.preview({projectId:snapshot.project.id,revision:snapshot.revision,plan,frame:request.frame,
        resolveMedia:resolve,assets:snapshot.assets,outputPath:request.outputPath,tools,signal:controller.signal,options});
      if (controller.signal.aborted) throw new Error("已取消帧预览。");
      return { kind: "frame", projectId: snapshot.project.id, revision: snapshot.revision, frame: request.frame, path: request.outputPath, subtitleNotes };
    }
    // Integrity is checked for all referenced assets, not stale or unused candidates.
    const issues = await target.verifyAssets();
    if (issues.some(issue => paths.has(issue.assetId))) throw new Error("工程素材校验发现问题，请检查原始素材是否完整。");
    if(request.kind==="handoff"){
      const receipt=await exportHandoff({format:request.format===undefined?"otio":request.format,plan,resolveMedia:resolve,outputPath:request.outputPath,tools,assets:snapshot.assets,signal:controller.signal,options:{name:snapshot.project.title,revision:snapshot.revision,purpose:"production",unsupportedFeatures:[...(subtitles?.cues.length?["烧录字幕"]:[]),...(plan.videoSpans.some(span=>isRetimed(span.retime))?["变速/定格"]:[]),...(plan.transitions.length?["叠化"]:[]),...(overlay?.clips.length?["V2 画中画"]:[])]}});
      return receipt?{kind:"handoff",projectId:snapshot.project.id,revision:snapshot.revision,episodeId:snapshot.production.activeEpisodeId,...receipt}:{kind:"cancelled"};
    }
    const output = await exportMp4(plan, resolve, request.outputPath, tools, controller.signal,options);
    if (request.kind === "preview") {
      return { kind: "preview", projectId: snapshot.project.id, revision: snapshot.revision, path: output.path, durationTick: output.probe.durationTick, subtitleNotes };
    }
    let qc; let qcError: string | undefined;
    try {
      qc = await inspectOutput(output.path, tools, { purpose: "production", intentionalFreezes:plan.videoSpans.filter(span=>span.retime?.kind==="hold").map(span=>({startTick:span.timelineStartTick,endTick:span.timelineEndTick})), expected: { totalFrames: plan.totalFrames, totalTicks: plan.totalTicks, width: plan.width, height: plan.height, frameRate: plan.frameRate } }, controller.signal);
    } catch (error) { qcError = error instanceof Error ? error.message : String(error); }
    return { kind: "export", projectId: snapshot.project.id, revision: snapshot.revision, path: output.path,
      durationTick: output.probe.durationTick, sha256: output.sha256, qc, qcError,loudness:output.loudness,subtitleNotes };
  } finally {
    if (activeRender === job) activeRender = undefined;
    if (controller.signal.aborted && request.kind !== "export" && request.kind !== "handoff") {
      await unlink(request.outputPath).catch(() => {});
    }
  }
}

async function animatic(request: Extract<WorkerRequest, { kind: "animatic" }>): Promise<WorkerResponse> {
  await queue.catch(() => {});
  const snapshot = snapshotAt(request.projectId, request.revision);
  const prepared=buildAnimaticInput(snapshot,request.guideVoices);
  if (activeRender) {
    if (activeRender.kind === "frame") activeRender.controller.abort();
    else throw new Error("正在渲染，完成或取消后再试。");
  }
  const controller = new AbortController();
  const job = { kind: "animatic" as const, controller };
  activeRender = job;
  const repo = current();
  try {
    const {input,assetIds}=prepared;
    const paths=new Map(assetIds.map(id=>[id,repo.resolveAssetPath(id)]));
    const issues = await repo.verifyAssets();
    if (issues.some(issue => paths.has(issue.assetId))) throw new Error("预演所用参考或临时对白素材校验失败。");
    const output = await renderAnimatic(input, id => {
      const path = paths.get(id);
      if (!path) throw new Error("预演素材不存在。");
      return path;
    }, request.outputPath, tools, controller.signal);
    if (controller.signal.aborted) throw new Error("已取消故事卷预演。");
    return { kind: "animatic", projectId: snapshot.project.id, revision: snapshot.revision, path: output.path,
      receipt: { basisDigest: output.basisDigest, shots: output.shots, audio: output.audio } };
  } finally {
    if (activeRender === job) activeRender = undefined;
    if (controller.signal.aborted) await unlink(request.outputPath).catch(() => {});
  }
}

async function runExtra(request:ExtraWorkerRequest):Promise<WorkerResponse>{
  const snapshot=snapshotAt(request.projectId,request.revision);
  const context={repo:current(),directory,snapshot,tools};
  if(!["stageGuide","observe","continuityReference","continuityCheck","continuityOpen","inspectVfr","normalizeVfr","portableDelivery","referenceInspect","referenceSheet","dispatchOutlineChunk","dispatchDirectorCandidate","finalizeDirectorDraft"].includes(request.kind))return extras.execute(request,context);
  if(activeRender){
    if(activeRender.kind==="frame")activeRender.controller.abort();
    else throw new Error("正在渲染或处理媒体，请先完成或取消。");
  }
  const controller=new AbortController();const job={kind:"extra" as const,controller};activeRender=job;
  try{return await extras.execute(request,{...context,signal:controller.signal});}
  finally{if(activeRender===job)activeRender=undefined;}
}

const port = process.parentPort;
if (!port) throw new Error("必须从 Electron utilityProcess 启动。");
port.on("message", ({ data }: { data: WorkerEnvelope|{id:string;operator:OperatorWorkerRequest} }) => {
  const { id } = data;
  const reply = (message: WorkerReply): void => { port.postMessage(message); };
  let result: Promise<WorkerResponse>;
  if("operator" in data){
    const task=()=>runOperatorRequest(data.operator,operator,extras,snapshotAt,runExtra);
    result=data.operator.kind==="operatorInvalidate"?task():queue.catch(()=>{}).then(task);
    if(data.operator.kind!=="operatorInvalidate")queue=result;
  } else {const {request}=data;
    if (request.kind === "cancelRender") {
      stopRender();
      result = Promise.resolve({ kind: "cancelled" });
    } else if(request.kind==="releaseSpeechAudition"){speechAudition.cancel(request);result=Promise.resolve({kind:"cancelled"});
    } else if(request.kind==="speechAudition"){result=(async()=>speechAudition.run(current(),request,tools))();
    } else if(request.kind==="cancelOutlineChunk"||request.kind==="cancelDirectorCandidate"){result=runExtra(request); // Do not queue behind the request being cancelled.
    } else if(request.kind==="stageGuide"||request.kind==="observe"||request.kind==="continuityReference"||request.kind==="continuityCheck"||request.kind==="continuityOpen"||request.kind==="portableDelivery"||request.kind==="referenceInspect"||request.kind==="referenceSheet"){result=queue.catch(()=>{}).then(()=>runExtra(request));
    } else if (request.kind === "animatic") {
      result = animatic(request);
    } else if (request.kind === "frame" || request.kind === "preview" || request.kind === "export" || request.kind === "handoff") {
      result = render(request);
    } else {
      result = queue.catch(() => {}).then(() => mutation(request));
      queue = result;
  }}
  void result.then(
    (response) => reply({ id, ok: true, response }),
    (error: unknown) => reply({ id, ok: false, error: error instanceof Error ? error.message : String(error) }),
  );
});

// Accept requests only after all imports and the message listener are ready.
port.postMessage({ ready: true });
