import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import {
  createProject, openProject, fixtureProjectInput,
  type ProjectRepository, type ProjectAsset, type ProjectCommand,
} from "../core";
import {
  compileTimeline, frameToTick, reorderVideoClips, trimClip, type TimelineDocument,
} from "../timeline";
import { importMedia, previewFrame, exportMp4, type MediaTools } from "../media";
import type { Snapshot, WorkerEnvelope, WorkerReply, WorkerRequest, WorkerResponse } from "./contracts";

type Repo = ProjectRepository<TimelineDocument>;
const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_V4_FFMPEG || "ffmpeg",
  ffprobePath: process.env.AIVORA_V4_FFPROBE || "ffprobe",
};
const emptyTimeline = (): TimelineDocument => ({
  version: 1, frameRate: { num: 30, den: 1 }, width: 1920, height: 1080,
  audioMode: "native", tracks: [{ id: "video-main", kind: "video", clips: [] }],
});
let repository: Repo | undefined;
let directory = "";
let queue: Promise<unknown> = Promise.resolve();
let activeRender: { kind: "frame" | "preview" | "export"; controller: AbortController } | undefined;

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
  repository?.close();
  repository = next;
  directory = nextDirectory;
}

function adoptedTimeline(snapshot: Snapshot, shotId: string, assetId: string): TimelineDocument {
  if (!snapshot.shots.some((shot) => shot.id === shotId)) throw new Error("镜头不存在。");
  const asset = snapshot.assets.find((item) => item.id === assetId);
  const track = snapshot.timeline.tracks.find((item) => item.kind === "video");
  if (!asset || asset.kind !== "video" || asset.durationTick === undefined || !track) {
    throw new Error("请先导入有效的视频素材。");
  }
  const frameTick = frameToTick(1, snapshot.timeline.frameRate);
  const sourceOutTick = Math.floor(asset.durationTick / frameTick) * frameTick;
  if (sourceOutTick < frameTick) throw new Error("视频不足一帧。");
  const adopted = { id: shotId, assetId, sourceInTick: 0, sourceOutTick, timelineStartTick: 0 };
  const existing = track.clips.findIndex((clip) => clip.id === shotId);
  let clips = track.clips.slice();
  if (existing >= 0) {
    clips[existing] = adopted;
  } else {
    const shotIndex = snapshot.shots.findIndex((shot) => shot.id === shotId);
    const later = clips.findIndex((clip) => snapshot.shots.findIndex((shot) => shot.id === clip.id) > shotIndex);
    clips.splice(later < 0 ? clips.length : later, 0, adopted);
  }
  let cursor = 0;
  clips = clips.map((clip) => {
    const positioned = { ...clip, timelineStartTick: cursor };
    cursor += clip.sourceOutTick - clip.sourceInTick;
    return positioned;
  });
  return { ...snapshot.timeline, tracks: snapshot.timeline.tracks.map((item) => item.id === track.id ? { ...item, clips } : item) };
}

function editProject(request: Extract<WorkerRequest, { kind: "edit" }>): WorkerResponse {
  const repository = current();
  const snapshot = snapshotAt(request.projectId, request.revision);
  const edit = request.edit;
  if (edit.type === "undo") {
    repository.undo(request.revision, request.operationId);
    return projectResponse();
  }
  if (edit.type === "redo") {
    repository.redo(request.revision, request.operationId);
    return projectResponse();
  }
  let command: ProjectCommand<TimelineDocument>;
  switch (edit.type) {
    case "editScript":
    case "renameProject":
      command = edit;
      break;
    case "addScene": {
      const episode = snapshot.episodes[0];
      if (!episode) throw new Error("工程缺少分集。");
      command = { type: "addScene", scene: { id: randomUUID(), episodeId: episode.id, title: edit.title.trim() } };
      break;
    }
    case "addShot":
      command = { type: "addShot", shot: { id: randomUUID(), sceneId: edit.sceneId, title: edit.title.trim() } };
      break;
    case "assignVideo":
      command = { type: "replaceTimeline", timeline: adoptedTimeline(snapshot, edit.shotId, edit.assetId) };
      break;
    case "trim": {
      const track = snapshot.timeline.tracks.find((item) => item.kind === "video");
      if (!track) throw new Error("没有主画面轨。");
      command = { type: "replaceTimeline", timeline: trimClip(snapshot.timeline, track.id,
        edit.clipId, edit.sourceInTick, edit.sourceOutTick) };
      break;
    }
    case "reorder": {
      const track = snapshot.timeline.tracks.find((item) => item.kind === "video");
      if (!track) throw new Error("没有主画面轨。");
      command = { type: "replaceTimeline", timeline: reorderVideoClips(snapshot.timeline, track.id, edit.clipIds) };
      break;
    }
    default:
      throw new Error("未知编辑操作。");
  }
  repository.execute({ expectedRevision: request.revision, operationId: request.operationId, command });
  return projectResponse();
}

async function mutation(request: WorkerRequest): Promise<WorkerResponse> {
  switch (request.kind) {
    case "new": {
      const input = request.fixture
        ? { ...fixtureProjectInput(emptyTimeline()), title: request.title }
        : { title: request.title, timeline: emptyTimeline(), episodes: [{ id: randomUUID(), title: "第 1 集" }] };
      replaceRepository(createProject(request.directory, input, validateTimeline), request.directory);
      return projectResponse();
    }
    case "open": {
      if (request.directory === directory && repository) {
        stopRender();
        repository.close();
        repository = undefined;
      }
      replaceRepository(openProject<TimelineDocument>(request.directory, validateTimeline), request.directory);
      return projectResponse();
    }
    case "close":
      stopRender();
      repository?.close();
      repository = undefined;
      directory = "";
      return { kind: "closed" };
    case "snapshot":
      return repository ? projectResponse() : { kind: "closed" };
    case "edit":
      return editProject(request);
    case "import": {
      const target = current();
      let snapshot = snapshotAt(request.projectId, request.revision);
      for (const path of request.paths) {
        const imported = await importMedia(path, directory, tools);
        if (imported.kind !== "video") throw new Error("基础版仅导入视频素材。");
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

async function render(request: Extract<WorkerRequest, { kind: "frame" | "preview" | "export" }>): Promise<WorkerResponse> {
  // Capture a complete immutable plan and resolved source paths after earlier edits.
  await queue.catch(() => {});
  const snapshot = snapshotAt(request.projectId, request.revision);
  const plan = compileTimeline(snapshot.timeline);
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
    const resolve = (id: string): string => {
      const path = paths.get(id);
      if (!path) throw new Error("渲染素材引用不存在。");
      return path;
    };
    if (request.kind === "frame") {
      await previewFrame(plan, request.frame, resolve, request.outputPath, tools, controller.signal);
      if (controller.signal.aborted) throw new Error("已取消帧预览。");
      return { kind: "frame", projectId: snapshot.project.id, revision: snapshot.revision, frame: request.frame, path: request.outputPath };
    }
    // Integrity is checked for all referenced assets, not stale or unused candidates.
    const issues = await target.verifyAssets();
    if (issues.some(issue => paths.has(issue.assetId))) throw new Error("工程素材校验发现问题，请检查原始素材是否完整。");
    const output = await exportMp4(plan, resolve, request.outputPath, tools, controller.signal);
    if (request.kind === "preview") {
      return { kind: "preview", projectId: snapshot.project.id, revision: snapshot.revision, path: output.path, durationTick: output.probe.durationTick };
    }
    return { kind: "export", projectId: snapshot.project.id, revision: snapshot.revision, path: output.path,
      durationTick: output.probe.durationTick, sha256: output.sha256 };
  } finally {
    if (activeRender === job) activeRender = undefined;
    if (controller.signal.aborted && request.kind !== "export") {
      await unlink(request.outputPath).catch(() => {});
    }
  }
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
  } else if (request.kind === "frame" || request.kind === "preview" || request.kind === "export") {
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
