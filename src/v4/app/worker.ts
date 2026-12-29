import { randomUUID, createHash } from "node:crypto";
import { unlink, readFile, copyFile, open, writeFile } from "node:fs/promises";
import {
  createProject, openProject, fixtureProjectInput, compileCurrentOverlay,
  type ProjectRepository, type ProjectAsset, type ProjectCommand,
} from "../core";
import {
  compileTimeline, reorderVideoClips, trimClip, splitVideoClip, rollVideoCut, appendAudioClip, moveAudioClip, setVideoAudio, setVideoRetime, setVideoTransition, isRetimed, type TimelineDocument,
} from "../timeline";
import { importMedia, previewFrame, exportMp4, type MediaTools, type MediaRenderOptions } from "../media";
import {WorkerExtras,isExtraRequest} from "./worker-extras";
import type {ExtraWorkerRequest} from "./extra-contracts";
import { adoptedTimeline,asMixed,localTake } from "./worker-edits";
import { compileSubtitles, compileVoiceTracks, editPictureWithSubtitleVoices, exportSrt, isSubtitleVoiceTrack } from "../subtitles";
import { exportOtioPackage } from "../delivery";
import { inspectOutput } from "../qc";
import { currentDirectorProposal,currentAssetCandidates } from "../film";
import { proposeDirector, compileAnimatic } from "../director";
import { renderAnimatic, type AnimaticInput } from "../animatic";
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
const extras=new WorkerExtras();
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
  return { kind: "project", directory, snapshot: current().snapshot() };
}
function stopRender(): void { activeRender?.controller.abort(); }

function replaceRepository(next: Repo, nextDirectory: string): void {
  stopRender();
  extras.reset();
  repository?.close();
  repository = next;
  directory = nextDirectory;
}

function editProject(request: Extract<WorkerRequest, { kind: "edit" }>): WorkerResponse {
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
  let command: ProjectCommand<TimelineDocument>;
  switch (edit.type) {
    case "editScript":
    case "renameProject":
      command = edit;
      break;
    case "setEpisodeOverlay":
    case "setEpisodeSubtitles":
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
    case "addAssetCandidate": {
      const outline = snapshot.film.outline;
      if (!outline || outline.scriptRevision !== snapshot.film.scriptRevision) throw new Error("请确认当前剧本的故事节拍。");
      if (!snapshot.assets.some(asset => asset.id === edit.assetId && asset.kind === "image")) throw new Error("请选择导入的参考图片。");
      command = { type: "addAssetCandidate", candidate: { id: randomUUID(), entityId: edit.entityId, assetId: edit.assetId, scriptRevision: snapshot.film.scriptRevision, outlineId: outline.id, role: "primary",variantId:edit.variantId } };
      break;
    }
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
    case "addShotTake":
      command={type:"addShotTake",take:localTake(snapshot,edit.shotId,edit.assetId)};
      break;
    case "adoptShotTake": {
      const take=snapshot.production.takes.find(item=>item.id===edit.takeId);
      if(!take)throw new Error("候选不存在。");
      command={type:"adoptShotTake",takeId:take.id,timeline:editPicture(timeline=>adoptedTimeline({...snapshot,timeline},take.shotId,take.assetId,take))};
      break;
    }
    case "addScene": {
      const episode = snapshot.episodes.find(item=>item.id===snapshot.production.activeEpisodeId)??snapshot.episodes[0];
      if (!episode) throw new Error("工程缺少分集。");
      command = { type: "addScene", scene: { id: randomUUID(), episodeId: episode.id, title: edit.title.trim() } };
      break;
    }
    case "addShot":
      command = { type: "addShot", shot: { id: randomUUID(), sceneId: edit.sceneId, title: edit.title.trim() } };
      break;
    case "assignVideo": {
      if(snapshot.production.takeSelections.find(item=>item.shotId===edit.shotId)?.locked)throw new Error("镜头已锁定，请先解锁。");
      const proposal=currentDirectorProposal(snapshot.film);
      if(proposal?.shots.some(shot=>shot.id===edit.shotId)){
        let take=snapshot.production.takes.find(item=>item.shotId===edit.shotId&&item.assetId===edit.assetId&&item.proposalId===proposal.id&&item.scriptRevision===snapshot.film.scriptRevision);
        if(!take){
          take=localTake(snapshot,edit.shotId,edit.assetId);
          // Explicit local selection creates an inbox take before one atomic adoption+timeline change.
          snapshot=repository.execute({expectedRevision:snapshot.revision,operationId:request.operationId+":inbox",command:{type:"addShotTake",take}});
        }
        command={type:"adoptShotTake",takeId:take.id,timeline:editPicture(timeline=>adoptedTimeline({...snapshot,timeline},take.shotId,take.assetId,take))};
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
      stopRender();extras.reset();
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
      const proposal=currentDirectorProposal(snapshot.film);
      const outline=snapshot.film.outline;
      if(!proposal||!outline)throw new Error("请先采用当前导演计划。");
      const ids=new Set(request.shotIds);
      if(!ids.size||ids.size!==request.shotIds.length)throw new Error("请选择有效、无重复的镜头。");
      const references=currentAssetCandidates(snapshot.film);
      const jobs=proposal.shots.filter(shot=>ids.has(shot.id)).map(shot=>{
       if(snapshot.production.takeSelections.some(item=>item.shotId===shot.id&&item.locked))throw new Error("批次包含已锁定镜头。");
       if(snapshot.scenes.find(scene=>scene.id===shot.sceneId)?.episodeId!==snapshot.production.activeEpisodeId)throw new Error("批次包含其他分集镜头。");
       return {id:randomUUID(),shotId:shot.id,scriptRevision:snapshot.film.scriptRevision,outlineId:outline.id,proposalId:proposal.id,referenceCandidateIds:references.filter(candidate=>shot.referenceEntityIds.includes(candidate.entityId)).map(candidate=>candidate.id)};
      });
      if(jobs.length!==ids.size)throw new Error("镜头已失效。");
      const digest=createHash("sha256").update(JSON.stringify({projectId:request.projectId,revision:snapshot.revision,jobs})).digest("hex");
      return {kind:"batchReview",review:{projectId:request.projectId,revision:snapshot.revision,digest,jobs,funding:"unverified",canDispatch:false}};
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
      let snapshot = snapshotAt(request.projectId, request.revision);
      for (const path of request.paths) {
        const imported = await importMedia(path, directory, tools);
        if (request.mediaKind === "reference" ? imported.kind !== "image" : request.mediaKind === "audio" ? imported.kind !== "audio" : imported.kind !== "video") throw new Error("请导入所选类型的本地素材。");
        const { id, kind, name, relativePath, sha256, byteLength, durationTick } = imported;
        snapshot = target.execute({
          expectedRevision: snapshot.revision, operationId: randomUUID(),
          command: { type: "addAsset", asset: { id, kind, name, relativePath, sha256, byteLength, durationTick } },
        });
      }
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
  const plan = compileTimeline(snapshot.timeline);
  const subtitleDocument=snapshot.production.subtitleDocuments.find(item=>item.episodeId===snapshot.production.activeEpisodeId)?.document;
  const subtitles=subtitleDocument?compileSubtitles(subtitleDocument,plan):undefined;
  const options:MediaRenderOptions={};
  const overlay=compileCurrentOverlay(snapshot);
  if(overlay?.clips.length)options.overlay=overlay;
  if(subtitles?.issues.some(issue=>issue.severity==="error"))throw new Error("字幕语种或时序有错误，先修正。");
  if(subtitles?.cues.length){
    const fontPath=process.env.AIVORA_V4_SUBTITLE_FONT;if(!fontPath)throw new Error("字幕字体未配置。");
    options.subtitles={plan:subtitles,fontPath,fontName:"Noto Sans CJK SC"};
  }
  if((request.kind==="preview"||request.kind==="export")&&request.normalizeAudio)options.loudness={targetLufs:-16,truePeakDb:-1.5,lra:11};
  if (!plan.videoSpans.length || !plan.totalFrames) throw new Error("请先采用至少一个视频镜头。");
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
    for (const span of [...plan.videoSpans, ...plan.audioSpans]) {
      if (!paths.has(span.assetId)) paths.set(span.assetId, target.resolveAssetPath(span.assetId));
    }
    for(const span of overlay?.clips??[])if(!paths.has(span.assetId))paths.set(span.assetId,target.resolveAssetPath(span.assetId));
    const resolve = (id: string): string => {
      const path = paths.get(id);
      if (!path) throw new Error("渲染素材引用不存在。");
      return path;
    };
    if (request.kind === "frame") {
      await previewFrame(plan, request.frame, resolve, request.outputPath, tools, controller.signal,options);
      if (controller.signal.aborted) throw new Error("已取消帧预览。");
      return { kind: "frame", projectId: snapshot.project.id, revision: snapshot.revision, frame: request.frame, path: request.outputPath };
    }
    // Integrity is checked for all referenced assets, not stale or unused candidates.
    const issues = await target.verifyAssets();
    if (issues.some(issue => paths.has(issue.assetId))) throw new Error("工程素材校验发现问题，请检查原始素材是否完整。");
    if(request.kind==="handoff"){
      const result=await exportOtioPackage(plan,resolve,request.outputPath,tools,{name:snapshot.project.title,revision:snapshot.revision,purpose:"production",unsupportedFeatures:[...(subtitles?.cues.length?["烧录字幕"]:[]),...(plan.videoSpans.some(span=>isRetimed(span.retime))?["变速/定格"]:[]),...(plan.transitions.length?["叠化"]:[]),...(overlay?.clips.length?["V2 画中画"]:[])]},controller.signal);
      return {kind:"handoff",projectId:snapshot.project.id,revision:snapshot.revision,result};
    }
    const output = await exportMp4(plan, resolve, request.outputPath, tools, controller.signal,options);
    if (request.kind === "preview") {
      return { kind: "preview", projectId: snapshot.project.id, revision: snapshot.revision, path: output.path, durationTick: output.probe.durationTick };
    }
    let qc; let qcError: string | undefined;
    try {
      qc = await inspectOutput(output.path, tools, { purpose: "production", intentionalFreezes:plan.videoSpans.filter(span=>span.retime?.kind==="hold").map(span=>({startTick:span.timelineStartTick,endTick:span.timelineEndTick})), expected: { totalFrames: plan.totalFrames, totalTicks: plan.totalTicks, width: plan.width, height: plan.height, frameRate: plan.frameRate } }, controller.signal);
    } catch (error) { qcError = error instanceof Error ? error.message : String(error); }
    return { kind: "export", projectId: snapshot.project.id, revision: snapshot.revision, path: output.path,
      durationTick: output.probe.durationTick, sha256: output.sha256, qc, qcError,loudness:output.loudness };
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
  const outline = snapshot.film.outline;
  const proposal = snapshot.film.proposals.find(item => item.id === snapshot.film.adoptedProposalId);
  if (!outline || !proposal || proposal.outlineId !== outline.id || proposal.scriptRevision !== snapshot.film.scriptRevision || outline.scriptRevision !== snapshot.film.scriptRevision) throw new Error("请采用当前故事节拍的导演计划。");
  compileAnimatic(outline, proposal, snapshot.timeline.frameRate);
  if (activeRender) {
    if (activeRender.kind === "frame") activeRender.controller.abort();
    else throw new Error("正在渲染，完成或取消后再试。");
  }
  const controller = new AbortController();
  const job = { kind: "animatic" as const, controller };
  activeRender = job;
  const repo = current();
  try {
    const paths = new Map<string,string>();
    const input: AnimaticInput = { frameRate: snapshot.timeline.frameRate, width: snapshot.timeline.width, height: snapshot.timeline.height,
      shots: proposal.shots.filter(shot=>snapshot.scenes.find(scene=>scene.id===shot.sceneId)?.episodeId===snapshot.production.activeEpisodeId).map(shot => {
        const reference = shot.referenceEntityIds.map(entityId => {
          const adoption = snapshot.film.adoptions.find(item => item.entityId === entityId && item.role === "primary" && item.variantId===undefined);
          const candidate = snapshot.film.candidates.find(item => item.id === adoption?.candidateId && item.outlineId === outline.id && item.scriptRevision === snapshot.film.scriptRevision);
          const asset = snapshot.assets.find(item => item.id === candidate?.assetId && item.kind === "image");
          return asset;
        }).find(asset => asset !== undefined);
        if (reference) paths.set(reference.id, repo.resolveAssetPath(reference.id));
        return { sceneId: shot.sceneId, shotId: shot.id, durationTick: shot.durationTick,
          dialogue: shot.lines.map(line => ({ speakerId: line.speakerId, text: line.text })),
          ...(reference ? { reference: { assetId: reference.id, sha256: reference.sha256 } } : {}) };
      }) };
    const issues = await repo.verifyAssets();
    if (issues.some(issue => paths.has(issue.assetId))) throw new Error("参考素材校验失败。");
    const output = await renderAnimatic(input, id => {
      const path = paths.get(id);
      if (!path) throw new Error("参考素材不存在。");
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
  if(!["stageGuide","observe","inspectVfr","normalizeVfr","portableDelivery","referenceInspect","referenceSheet"].includes(request.kind))return extras.execute(request,context);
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
port.on("message", ({ data }: { data: WorkerEnvelope }) => {
  const { id, request } = data;
  const reply = (message: WorkerReply): void => { port.postMessage(message); };
  let result: Promise<WorkerResponse>;
  if (request.kind === "cancelRender") {
    stopRender();
    result = Promise.resolve({ kind: "cancelled" });
  } else if(request.kind==="stageGuide"||request.kind==="observe"||request.kind==="portableDelivery"||request.kind==="referenceInspect"||request.kind==="referenceSheet"){result=queue.catch(()=>{}).then(()=>runExtra(request));
  } else if (request.kind === "animatic") {
    result = animatic(request);
  } else if (request.kind === "frame" || request.kind === "preview" || request.kind === "export" || request.kind === "handoff") {
    result = render(request);
  } else {
    result = queue.catch(() => {}).then(() => mutation(request));
    queue = result;
  }
  void result.then(
    (response) => reply({ id, ok: true, response }),
    (error: unknown) => reply({ id, ok: false, error: error instanceof Error ? error.message : String(error) }),
  );
});

// Accept requests only after all imports and the message listener are ready.
port.postMessage({ ready: true });
