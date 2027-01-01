import { applyRoomCut } from "../film/room-cut-apply";
import { candidateTrialRender,verifyTrial } from "./letter-trial-worker";
import { heldReviewShots } from "../film/feedback";
import { OperatorWorkerAuthority, runOperatorRequest, type OperatorWorkerRequest } from "./operator-worker";
import { LocalPreviewJobs, isLocalPreviewRequest } from "./local-preview-jobs";
import { randomUUID } from "node:crypto";
import { unlink, readFile, copyFile, open, writeFile } from "node:fs/promises";
import {
  createProject, openProject, fixtureProjectInput, assertWritableDiskSpace, wrapWriteError,
  type ProjectRepository, type ProjectAsset,
} from "../core";
import { compileTimeline, isRetimed, type TimelineDocument } from "../timeline";
import { ExactFramePreviewCache, exportMp4, probeMedia, type MediaTools } from "../media";
import { prepareBatchReview } from "../production/batch-review";
import { hasWordHighlights } from "./word-highlight";
import { prepareProductionComposition } from "./production-composition";
import { importProjectBatch } from "./import-batch";
import { WorkerExtras, isExtraRequest } from "./worker-extras";
import { WorkerComfy, isComfyRequest } from "./worker-comfy";
import type { ExtraWorkerRequest } from "./extra-contracts";
import { compileRevisionCommand } from "./worker-edits";
import { compileSubtitles, exportSrt } from "../subtitles";
import { exportHandoff } from "./handoff";
import { inspectOutput } from "../qc";
import { renderAnimatic } from "../animatic";
import { buildAnimaticInput } from "./worker-animatic";
import { ingestProjectReceipts } from "./receipt-ingestor";
import type { Snapshot, WorkerEnvelope, WorkerReply, WorkerRequest, WorkerResponse } from "./contracts";

type Repo = ProjectRepository<TimelineDocument>;
const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_V4_FFMPEG || "ffmpeg",
  ffprobePath: process.env.AIVORA_V4_FFPROBE || "ffprobe",
};
const emptyTimeline = (size?: "1080" | "360", aspectRatio: "16:9" | "9:16" = "16:9"): TimelineDocument => {
  const longSide = size === "360" ? 640 : 1920;
  const shortSide = size === "360" ? 360 : 1080;
  return {
    version: 1,
    frameRate: { num: 30, den: 1 },
    width: aspectRatio === "9:16" ? shortSide : longSide,
    height: aspectRatio === "9:16" ? longSide : shortSide,
    audioMode: "native",
    tracks: [{ id: "video-main", kind: "video", clips: [] }],
  };
};

let repository: Repo | undefined;
let directory = "";
let queue: Promise<unknown> = Promise.resolve();
const operator = new OperatorWorkerAuthority();
const extras = new WorkerExtras();
const localPreviews = new LocalPreviewJobs();
const frameCache = new ExactFramePreviewCache();
const comfy = new WorkerComfy(process.env.AIVORA_V4_COMFY_LEDGER ?? "");
let activeRender: { kind: "frame" | "preview" | "export" | "animatic" | "handoff" | "extra"; controller: AbortController; experimentalSpeechRequestId?:string } | undefined;
let lastDataVersion = -1;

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
  const repo = current();
  lastDataVersion = repo.dataVersion();
  const snapshot = repo.snapshot();
  frameCache.setScope(snapshot.project.id, snapshot.revision);
  localPreviews.invalidate(snapshot);
  return { kind: "project", directory, snapshot };
}

function stopRender(): void {
  activeRender?.controller.abort();
}

function replaceRepository(next: Repo, nextDirectory: string): void {
  stopRender();
  frameCache.clear();
  operator.invalidate();
  extras.setDirectorAuthority(undefined);
  extras.reset();
  localPreviews.cancelAll();
  comfy.reset();
  repository?.close();
  repository = next;
  directory = nextDirectory;
  lastDataVersion = next.dataVersion();
}

async function editProject(request: Extract<WorkerRequest, { kind: "edit" }>): Promise<WorkerResponse> {
  const repo = current();
  const snapshot = snapshotAt(request.projectId, request.revision);
  const edit = request.edit;
  if (edit.type === "undo") {
    repo.undo(request.revision, request.operationId);
    return projectResponse();
  }
  if (edit.type === "redo") {
    repo.redo(request.revision, request.operationId);
    return projectResponse();
  }
  const command = await compileRevisionCommand(
    repo,
    snapshot,
    edit,
    async (assetId) => !!(await probeMedia(repo.resolveAssetPath(assetId), tools)).audio,
  );
  repo.execute({ expectedRevision: snapshot.revision, operationId: request.operationId, command });
  return projectResponse();
}

async function mutation(request: WorkerRequest): Promise<WorkerResponse> {
  try {
    if (isComfyRequest(request)) {
      if (activeRender) throw Error("请先完成当前媒体操作。");
      return await comfy.execute(request, current(), tools);
    }
    if (isExtraRequest(request)) return await runExtra(request);
    switch (request.kind) {
      case "new": {
        assertWritableDiskSpace(request.directory);
        const aspect = request.aspectRatio ?? "16:9";
        const timeline = emptyTimeline(request.size, aspect);
        const input = request.fixture
          ? { ...fixtureProjectInput(timeline), title: request.title }
          : { title: request.title, timeline, episodes: [{ id: randomUUID(), title: "第 1 集" }] };
        const repo = createProject(request.directory, input, validateTimeline);
        if (aspect === "9:16") {
          const snap = repo.snapshot();
          repo.execute({
            expectedRevision: snap.revision,
            operationId: randomUUID(),
            command: {
              type: "setProjectIntent",
              intent: { aspectRatio: "9:16", primaryLanguage: "zh-CN", visualStyle: "", seriesMode: false, seriesFacts: [] },
            },
          });
        }
        replaceRepository(repo, request.directory);
        return projectResponse();
      }
      case "open": {
        const next = openProject(request.directory, validateTimeline, request.expectedProjectId);
        if (request.expectedProjectId && next.snapshot().project.id !== request.expectedProjectId) {
          next.close();
          throw new Error("最近工程目录的实际工程身份已改变，请手动确认打开。");
        }
        replaceRepository(next, request.directory);
        return projectResponse();
      }
      case "close":
        stopRender();
        frameCache.clear();
        operator.invalidate();
        extras.setDirectorAuthority(undefined);
        extras.reset();
        comfy.reset();
        localPreviews.cancelAll();
        repository?.close();
        repository = undefined;
        directory = "";
        lastDataVersion = -1;
        return { kind: "closed" };
      case "snapshot":
        return repository ? projectResponse() : { kind: "closed" };
      case "pollExternalChanges": {
        if (!repository) return { kind: "externalUnchanged" };
        const dv = repository.dataVersion();
        if (dv === lastDataVersion) return { kind: "externalUnchanged" };
        return projectResponse();
      }
      case "observationSession": {
        const repo = current();
        if (repo.snapshot().project.id !== request.projectId) throw new Error("工程已变更。");
        const entry = extras.getObservationSession(request.observationId);
        if (!entry || entry.manifest.basis.projectId !== request.projectId) {
          throw new Error("本地观察证据会话不存在或已过期，请先生成实际帧观察证据。");
        }
        return { kind: "observationSession", directory: entry.directory, manifest: entry.manifest, existing: repo.listObservations() };
      }
      case "edit":
        assertWritableDiskSpace(directory, 8 * 1024 * 1024);
        return await editProject(request);
      case "prepareBatch": {
        const snapshot = snapshotAt(request.projectId, request.revision);
        return { kind: "batchReview", review: prepareBatchReview(snapshot, request.shotIds) };
      }
      case "authorizeBatch":
        snapshotAt(request.projectId, request.revision);
        throw new Error("赠金-only 资金与模型能力未验证，禁止派发；未创建远程任务。");
      case "subtitleExport": {
        assertWritableDiskSpace(request.outputPath, 4 * 1024 * 1024);
        const snapshot = snapshotAt(request.projectId, request.revision);
        const document = snapshot.production.subtitleDocuments.find((item) => item.episodeId === snapshot.production.activeEpisodeId)?.document;
        if (!document) throw new Error("当前分集尚无字幕。");
        const plan = compileSubtitles(document, compileTimeline(snapshot.timeline));
        if (plan.issues.some((issue) => issue.severity === "error")) throw new Error("字幕有未解决的锚点或时序错误，请先修正。");
        if (!plan.cues.length) throw new Error("当前分集没有可导出字幕。");
        await writeFile(request.outputPath, exportSrt(plan), { flag: "wx", encoding: "utf8" });
        return { kind: "subtitleExport", projectId: snapshot.project.id, revision: snapshot.revision, path: request.outputPath, cueCount: plan.cues.length };
      }
      case "importScript": {
        assertWritableDiskSpace(directory, 8 * 1024 * 1024);
        const repo = current();
        snapshotAt(request.projectId, request.revision);
        const bytes = await readFile(request.path);
        const scriptText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        repo.execute({ expectedRevision: request.revision, operationId: randomUUID(), command: { type: "editScript", scriptText } });
        return projectResponse();
      }
      case "reference": {
        const snapshot = snapshotAt(request.projectId, request.revision);
        if (!snapshot.assets.some((asset) => asset.id === request.assetId && asset.kind === "image")) throw new Error("参考图片不存在。");
        const source = current().resolveAssetPath(request.assetId);
        const file = await open(source, "r");
        const head = Buffer.alloc(8);
        try { await file.read(head, 0, head.length, 0); } finally { await file.close(); }
        const mime = head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? "image/png" : head[0] === 255 && head[1] === 216 ? "image/jpeg" : null;
        if (!mime) throw new Error("参考图片格式不支持。");
        await copyFile(source, request.outputPath);
        return { kind: "reference", projectId: snapshot.project.id, revision: snapshot.revision, assetId: request.assetId, path: request.outputPath, mime };
      }
      case "import": {
        assertWritableDiskSpace(directory);
        const target = current();
        snapshotAt(request.projectId, request.revision);
        await importProjectBatch(target, request.paths, request.mediaKind, request.revision, randomUUID(), tools);
        return projectResponse();
      }
      case "ingestReceipts": {
        assertWritableDiskSpace(directory, 8 * 1024 * 1024);
        const repo = current();
        if (repo.snapshot().project.id !== request.projectId) throw new Error("待认领回执与当前打开工程身份不匹配。");
        const claimedIds = await ingestProjectReceipts(repo, request.receipts, tools);
        const snapshot = repo.snapshot();
        frameCache.setScope(snapshot.project.id, snapshot.revision);
        return { kind: "receiptsIngested", directory, snapshot, claimedIds };
      }
      default:
        throw new Error("不是工程命令。");
    }
  } catch (error) {
    throw wrapWriteError(error);
  }
}

async function render(request: Extract<WorkerRequest, { kind: "frame" | "preview" | "export" | "handoff" }>): Promise<WorkerResponse> {
  await queue.catch(() => {});
  assertWritableDiskSpace(request.outputPath, request.kind === "frame" ? 4 * 1024 * 1024 : 32 * 1024 * 1024);
  let snapshot = snapshotAt(request.projectId, request.revision);
  if (request.kind === "preview" && request.roomCut) applyRoomCut(snapshot,request.roomCut);
  if(request.kind==="export" && request.episodeId && request.episodeId!==snapshot.production.activeEpisodeId) {
    const {episodeTimelines}=snapshot.production;
    const record=episodeTimelines.find(e=>e.episodeId===request.episodeId);
    if(!record)throw Error("目标分集尚无时间线。");
    snapshot={...snapshot,timeline:record.timeline,production:{...snapshot.production,activeEpisodeId:request.episodeId,
      episodeTimelines:episodeTimelines.filter(e=>e!==record)}};
  }
  if (request.kind === "export" || request.kind === "handoff") {
    const held = heldReviewShots(snapshot);
    if (held.length) throw new Error("当前使用的镜头仍有未解决的退回意见，请先复核再交付：" + held.join("、"));
  }
  const { plan, options, assetIds, subtitleNotes } = prepareProductionComposition(snapshot, {
    speechEvidence: hasWordHighlights(snapshot) ? current().listSpeechEvidence() : undefined,
    subtitleFontPath: process.env.AIVORA_V4_SUBTITLE_FONT,
    validateAppliedVoice: request.kind !== "frame",
    delivery:request.kind==="export"||request.kind==="handoff",
    normalizeAudio: request.kind !== "frame" && request.normalizeAudio,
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
    if(request.kind==="export"&&request.letterTrial?.candidateTakeId!==undefined){
      const id=request.letterTrial.candidateTakeId;
      const take=snapshot.production.takes.find(t=>t.id===id);
      if(!take)throw Error("试剪候选已失效。");
      paths.set(take.assetId,target.resolveAssetPath(take.assetId));
    }
    const resolve = (id: string): string => {
      const path = paths.get(id);
      if (!path) throw new Error("渲染素材引用不存在。");
      return path;
    };
    if (request.kind === "frame") {
      await frameCache.preview({
        projectId: snapshot.project.id, revision: snapshot.revision, plan, frame: request.frame,
        resolveMedia: resolve, assets: snapshot.assets, outputPath: request.outputPath, tools, signal: controller.signal, options,
      });
      if (controller.signal.aborted) throw new Error("已取消帧预览。");
      return { kind: "frame", projectId: snapshot.project.id, revision: snapshot.revision, frame: request.frame, path: request.outputPath, subtitleNotes };
    }
    const issues = await target.verifyAssets();
    if (issues.some((issue) => paths.has(issue.assetId))) throw new Error("工程素材校验发现问题，请检查原始素材是否完整。");
    if(request.kind==="export"&&request.validateOnly)return {kind:"seriesValidated"};
    if (request.kind === "handoff") {
      const receipt = await exportHandoff({
        format: request.format === undefined ? "otio" : request.format,
        plan,
        resolveMedia: resolve,
        outputPath: request.outputPath,
        tools,
        assets: snapshot.assets,
        signal: controller.signal,
        renderOptions: options,
        options: {
          name: snapshot.project.title,
          revision: snapshot.revision,
          purpose: "production",
          unsupportedFeatures: [
            ...(options.subtitles ? ["烧录字幕"] : []),
            ...(plan.videoSpans.some((span) => isRetimed(span.retime)) ? ["变速/定格"] : []),
            ...(plan.transitions.length ? ["叠化"] : []),
            ...(options.overlay?.clips.length ? ["V2 画中画"] : []),
          ],
        },
      });
      return receipt
        ? { kind: "handoff", projectId: snapshot.project.id, revision: snapshot.revision, episodeId: snapshot.production.activeEpisodeId, ...receipt }
        : { kind: "cancelled" };
    }
    const renderOpts = request.kind === "preview" ? { ...options, preferHardwareEncode: true } : options;
    let trialWindow: import("./letter-output").TrialWindow | undefined;
    let outputPlan=plan;
    if (request.kind === "export" && request.letterTrial) {
      if (request.normalizeAudio || request.episodeId) throw Error("节拍试剪仅支持当前集原声。");
      const checked=await verifyTrial(snapshot,request.letterTrial,resolve,tools);
      renderOpts.letterTrial = checked.mapping;
      if(request.letterTrial.shadowOverlaySha)renderOpts.shadowOverlaySha=request.letterTrial.shadowOverlaySha;
      const span = plan.videoSpans.find(item => item.clipId === renderOpts.letterTrial?.clipId);
      if (!span || span.outputFrames !== renderOpts.letterTrial.outputFrames) throw Error("试剪渲染区间已变化。");
      if(request.letterTrial.candidateTakeId){
        const comparison=candidateTrialRender(plan,checked.span,renderOpts.overlay);
        outputPlan=comparison.plan;
        if(comparison.overlay)renderOpts.overlay=comparison.overlay;
      }
      trialWindow = { mapping: renderOpts.letterTrial, first: span.outputStartFrame, rate: plan.frameRate, total: plan.totalFrames };
      if (controller.signal.aborted) throw Error("试剪已取消。");
    }
    const output = await exportMp4(outputPlan, resolve, request.outputPath, tools, controller.signal, renderOpts);
    if (request.kind === "preview") {
      return { kind: "preview", projectId: snapshot.project.id, revision: snapshot.revision, path: output.path, durationTick: output.probe.durationTick, subtitleNotes };
    }
    let qc; let qcError: string | undefined;
    try {
      qc = await inspectOutput(output.path, tools, {
        purpose: "production",
        intentionalFreezes: plan.videoSpans.filter((span) => span.retime?.kind === "hold").map((span) => ({ startTick: span.timelineStartTick, endTick: span.timelineEndTick })),
        expected: { totalFrames: plan.totalFrames, totalTicks: plan.totalTicks, width: plan.width, height: plan.height, frameRate: plan.frameRate },
      }, controller.signal);
    } catch (error) { qcError = error instanceof Error ? error.message : String(error); }
    return {
      kind: "export", projectId: snapshot.project.id, revision: snapshot.revision, path: output.path,
      durationTick: output.probe.durationTick, sha256: output.sha256, qc, qcError, loudness: output.loudness, subtitleNotes,
      ...(trialWindow ? {trialWindow} : {}),
    };
  } catch (error) {
    throw wrapWriteError(error);
  } finally {
    if (activeRender === job) activeRender = undefined;
    if (controller.signal.aborted && request.kind !== "export" && request.kind !== "handoff") {
      await unlink(request.outputPath).catch(() => {});
    }
  }
}

async function animatic(request: Extract<WorkerRequest, { kind: "animatic" }>): Promise<WorkerResponse> {
  await queue.catch(() => {});
  assertWritableDiskSpace(request.outputPath);
  const snapshot = snapshotAt(request.projectId, request.revision);
  const prepared = buildAnimaticInput(snapshot, request.guideVoices);
  if (activeRender) {
    if (activeRender.kind === "frame") activeRender.controller.abort();
    else throw new Error("正在渲染，完成或取消后再试。");
  }
  const controller = new AbortController();
  const job = { kind: "animatic" as const, controller };
  activeRender = job;
  const repo = current();
  try {
    const { input, assetIds } = prepared;
    const paths = new Map(assetIds.map((id) => [id, repo.resolveAssetPath(id)]));
    const issues = await repo.verifyAssets();
    if (issues.some((issue) => paths.has(issue.assetId))) throw new Error("预演所用参考或临时对白素材校验失败。");
    const output = await renderAnimatic(input, (id) => {
      const path = paths.get(id);
      if (!path) throw new Error("预演素材不存在。");
      return path;
    }, request.outputPath, tools, controller.signal);
    if (controller.signal.aborted) throw new Error("已取消故事卷预演。");
    return { kind: "animatic", projectId: snapshot.project.id, revision: snapshot.revision, path: output.path, receipt: { basisDigest: output.basisDigest, shots: output.shots, audio: output.audio } };
  } catch (error) {
    throw wrapWriteError(error);
  } finally {
    if (activeRender === job) activeRender = undefined;
    if (controller.signal.aborted) await unlink(request.outputPath).catch(() => {});
  }
}

const cancellableExtras = new Set([
  "stageGuide", "observe", "continuityReference", "continuityCheck", "continuityOpen",
  "inspectVfr", "normalizeVfr", "generateLipPicture", "portableDelivery", "referenceInspect", "referenceConsistency",
  "referenceSheet", "detectShotGroupCuts", "localSpeechAlign", "dispatchOutlineChunk", "dispatchDirectorCandidate", "finalizeDirectorDraft",
]);
const nonMutatingExtras = new Set([
  "stageGuide", "observe", "continuityReference", "continuityCheck", "continuityOpen",
  "portableDelivery", "referenceInspect", "referenceConsistency", "referenceSheet", "detectShotGroupCuts",
]);

async function runExtra(request: ExtraWorkerRequest): Promise<WorkerResponse> {
  const snapshot = snapshotAt(request.projectId, request.revision);
  const context = { repo: current(), directory, snapshot, tools };
  if (!cancellableExtras.has(request.kind)) return extras.execute(request, context);
  if (activeRender) {
    if (activeRender.kind === "frame") activeRender.controller.abort();
    else throw new Error("正在渲染或处理媒体，请先完成或取消。");
  }
  const controller = new AbortController();
  const job = { kind: "extra" as const, controller, experimentalSpeechRequestId:request.kind==="localSpeechAlign"&&request.experimentalQwen===true?request.experimentalSpeechRequestId:undefined };
  activeRender = job;
  try { return await extras.execute(request, { ...context, signal: controller.signal }); }
  finally { if (activeRender === job) activeRender = undefined; }
}

const port = process.parentPort;
if (!port) throw new Error("必须从 Electron utilityProcess 启动。");
port.on("message", ({ data }: { data: WorkerEnvelope | { id: string; operator: OperatorWorkerRequest } }) => {
  const { id } = data;
  const reply = (message: WorkerReply): void => { port.postMessage(message); };
  let result: Promise<WorkerResponse>;
  if ("operator" in data) {
    const task = () => runOperatorRequest(data.operator, operator, extras, snapshotAt, runExtra);
    result = data.operator.kind === "operatorInvalidate" ? task() : queue.catch(() => {}).then(task);
    if (data.operator.kind !== "operatorInvalidate") queue = result;
  } else {
    const { request } = data;
    if (request.kind === "cancelRender") {
      if(request.experimentalSpeechRequestId===undefined||activeRender?.experimentalSpeechRequestId===request.experimentalSpeechRequestId)stopRender();
      result = Promise.resolve({ kind: "cancelled" });
    } else if (isLocalPreviewRequest(request)) {
      result = localPreviews.dispatch(request, current, tools);
    } else if (request.kind === "cancelOutlineChunk" || request.kind === "cancelDirectorCandidate") {
      result = runExtra(request);
    } else if (nonMutatingExtras.has(request.kind)) {
      result = queue.catch(() => {}).then(() => runExtra(request as ExtraWorkerRequest));
    } else if (request.kind === "animatic") {
      result = animatic(request);
    } else if (request.kind === "frame" || request.kind === "preview" || request.kind === "export" || request.kind === "handoff") {
      result = render(request);
    } else {
      result = queue.catch(() => {}).then(() => mutation(request));
      queue = result;
    }
  }
  void result.then(
    (response) => reply({ id, ok: true, response }),
    (error: unknown) => reply({ id, ok: false, error: error instanceof Error ? error.message : String(error) }),
  );
});

port.postMessage({ ready: true });
