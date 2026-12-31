import { finishLocalShutdown } from "./local-shutdown";
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { join, isAbsolute, basename } from "node:path";
import { mkdir, mkdtemp, rm, copyFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { BatchReview, DesktopRequest, DesktopResponse, WorkerRequest, WorkerResponse } from "./contracts";
import { inspectComfy } from "../comfy";
import { loopback } from "../comfy/network";
import type { ComfyReview } from "./comfy-contract";
import { RuntimeStore } from "../providers";
import { ProviderSettingsStore } from "./provider-settings";
import { checkMediaTools, loadMediaSettings, storeMediaSettings, resetMediaSettings } from "./media-settings";
import type { MediaToolPaths } from "./media-settings-contract";
import { readLastProject, persistLastProject, type LastProject } from "./last-project";
import { WorkerClient } from "./worker-client";
import { installPreviewProtocol, invalidatePreviews, publishPreview } from "./preview-protocol";
import { executeMainCloudRequest, isCloudDesktopRequest } from "./main-cloud";

// Preserve com.aivora.studio app identity for OS shortcuts & safeStorage keyring,
// while physically isolating v4 runtime DB and projects under v4/ so v3 data/bills are untouched.
app.setAppUserModelId("com.aivora.studio");
app.setName("AIVORA Studio v4");
const testProfile = process.env.AIVORA_V4_USER_DATA;
const usingTestProfile = Boolean(testProfile && isAbsolute(testProfile));
app.setPath("userData", usingTestProfile
  ? testProfile! : join(app.getPath("appData"), "com.aivora.studio", "v4"));
const runtimeStore = new RuntimeStore(join(app.getPath("userData"), "runtime.v4.sqlite"));
const providers = new ProviderSettingsStore(runtimeStore);
const cloudStagingRoot = join(app.getPath("userData"), "staged-media");
let mainWindow: BrowserWindow | undefined;
let worker: WorkerClient | undefined;
let activeDirectory: string | undefined;
let lastProject: LastProject | undefined;
let activeProjectId: string | undefined;
const lastProjectFile = join(app.getPath("userData"), "last-v4-project.json");
let previewRoot: string;
let quitting = false;
const mediaSettingsFile = join(app.getPath("userData"), "media-tools.v1.json");
let configuredMedia: MediaToolPaths | undefined;
let localComfyReview: ComfyReview | undefined;
let pendingBatchReview: BatchReview | undefined;
let activeCloudController: AbortController | undefined;
let mediaConfigError: string | undefined;
let externalSyncTimer: ReturnType<typeof setInterval> | undefined;
let pollingExternal = false;

function defaultProjectsRoot(): string {
  return usingTestProfile
    ? join(app.getPath("userData"), "projects")
    : join(app.getPath("documents"), "AIVORA Studio Projects v4");
}

function toolPath(name: "ffmpeg" | "ffprobe"): string {
  const configured = configuredMedia?.[name === "ffmpeg" ? "ffmpegPath" : "ffprobePath"];
  if (configured) return configured;
  const env = process.env[`AIVORA_V4_${name.toUpperCase()}`];
  if (env) return env;
  const binary = process.platform === "win32" ? `${name}.exe` : name;
  const packaged = join(process.resourcesPath, "media", binary);
  return existsSync(packaged) ? packaged : binary;
}
function mediaTools() {
  return { ffmpegPath: toolPath("ffmpeg"), ffprobePath: toolPath("ffprobe") };
}
function getWorker(): WorkerClient {
  if (!worker) worker = new WorkerClient(join(__dirname, "worker.js"), {
    ...process.env, AIVORA_V4_FFMPEG: toolPath("ffmpeg"), AIVORA_V4_FFPROBE: toolPath("ffprobe"),
    AIVORA_V4_COMFY_LEDGER: join(app.getPath("userData"), "comfy-jobs.v1.sqlite"),
    AIVORA_V4_SUBTITLE_FONT: existsSync(join(process.resourcesPath, "fonts", "NotoSansCJK-Regular.ttc"))
      ? join(process.resourcesPath, "fonts", "NotoSansCJK-Regular.ttc")
      : join(__dirname, "../../resources/fonts/NotoSansCJK-Regular.ttc"),
  }, {
    onUnexpectedExit: () => {
      localComfyReview = undefined;
      pendingBatchReview = undefined;
    },
  });
  return worker;
}

async function send(request: WorkerRequest): Promise<WorkerResponse> {
  const client = getWorker();
  if (!client.connected && activeDirectory && request.kind !== "open" && request.kind !== "new") {
    await client.request({ kind: "open", directory: activeDirectory, expectedProjectId: activeProjectId });
  }
  return client.request(request);
}

async function replayUnclaimedReceipts(response: Extract<WorkerResponse, { kind: "project" }>): Promise<Extract<WorkerResponse, { kind: "project" }>> {
  const unclaimed = runtimeStore.listUnclaimedReceipts(response.snapshot.project.id);
  if (!unclaimed.length) return response;
  const ingested = await send({ kind: "ingestReceipts", projectId: response.snapshot.project.id, receipts: unclaimed });
  if (ingested.kind === "receiptsIngested") {
    for (const receiptId of ingested.claimedIds) runtimeStore.markReceiptClaimed(receiptId);
    return { kind: "project", directory: ingested.directory, snapshot: ingested.snapshot };
  }
  return response;
}

async function dispatch(request: DesktopRequest): Promise<DesktopResponse> {
  if (!request || typeof request !== "object") throw new Error("无效操作。");
  const win = mainWindow!;
  let response: WorkerResponse;
  if (isCloudDesktopRequest(request)) {
    response = await executeMainCloudRequest(request, {
      runtimeStore,
      providers,
      stagingRoot: cloudStagingRoot,
      mediaTools,
      send,
      getPendingBatch: () => pendingBatchReview,
      setPendingBatch: (r) => { pendingBatchReview = r; },
      setActiveController: (c) => { activeCloudController = c; },
    });
  } else {
    switch (request.kind) {
      case "checkMediaTools": {
        const result = await checkMediaTools({ ffmpegPath: toolPath("ffmpeg"), ffprobePath: toolPath("ffprobe") }, app.getPath("userData"));
        if (mediaConfigError) result.message = mediaConfigError + "；" + result.message;
        return { kind: "mediaDoctor", result };
      }
      case "configureMediaTools": {
        if (activeDirectory) throw new Error("请先关闭工程，再更换本地媒体工具。");
        const ffmpeg = await dialog.showOpenDialog(win, { title: "选择已安装的 FFmpeg 可执行文件", properties: ["openFile"] });
        if (ffmpeg.canceled || !ffmpeg.filePaths[0]) return { kind: "cancelled" };
        const ffprobe = await dialog.showOpenDialog(win, { title: "选择已安装的 FFprobe 可执行文件", properties: ["openFile"] });
        if (ffprobe.canceled || !ffprobe.filePaths[0]) return { kind: "cancelled" };
        const paths = { ffmpegPath: ffmpeg.filePaths[0], ffprobePath: ffprobe.filePaths[0] };
        if (!["ffmpeg", "ffmpeg.exe"].includes(basename(paths.ffmpegPath).toLowerCase()) || !["ffprobe", "ffprobe.exe"].includes(basename(paths.ffprobePath).toLowerCase())) throw new Error("请选择 ffmpeg 与 ffprobe 可执行文件。");
        const result = await checkMediaTools(paths, app.getPath("userData"));
        if (result.status === "ready") { if (activeDirectory) throw new Error("工程已打开，未更换媒体工具。"); await storeMediaSettings(mediaSettingsFile, paths); await worker?.shutdown(); worker = undefined; configuredMedia = paths; mediaConfigError = undefined; }
        return { kind: "mediaDoctor", result };
      }
      case "resetMediaTools": {
        if (activeDirectory) throw new Error("请先关闭工程，再重置本地媒体工具。");
        await resetMediaSettings(mediaSettingsFile); await worker?.shutdown(); worker = undefined; configuredMedia = undefined; mediaConfigError = undefined;
        return { kind: "mediaDoctor", result: await checkMediaTools({ ffmpegPath: toolPath("ffmpeg"), ffprobePath: toolPath("ffprobe") }, app.getPath("userData")) };
      }
      case "comfyChooseWorkflow": {
        if (request.projectId !== activeProjectId) throw Error("当前工程已变化。");
        localComfyReview = undefined;
        const selected = await dialog.showOpenDialog(win, { title: "选择可信本机的 ComfyUI API 工作流", properties: ["openFile"], filters: [{ name: "API JSON", extensions: ["json"] }] });
        if (selected.canceled || !selected.filePaths[0]) return { kind: "cancelled" };
        response = await send({ ...request, path: selected.filePaths[0] }); break;
      }
      case "comfyPrepare": {
        if (request.projectId !== activeProjectId) throw Error("当前工程已变化。");
        localComfyReview = undefined;
        loopback({ origin: request.origin, instanceId: "review", revision: "review" });
        const trusted = await dialog.showMessageBox(win, { type: "warning", title: "审查本地 ComfyUI", message: "只在您信任并管理的本机 ComfyUI 使用此功能。",
          detail: `地址：${request.origin}。将读取已安装节点/模型目录并根据选择生成本地控制素材；此步骤不上传、不提交工作流、不启动 GPU、不下载模型。`, buttons: ["取消", "审查本机实例"], defaultId: 0, cancelId: 0 });
        if (trusted.response !== 1) return { kind: "cancelled" };
        response = await send(request);
        if (response.kind === "comfyPrepared") localComfyReview = response.review;
        break;
      }
      case "comfyDispatch": {
        const review = localComfyReview;
        if (!review || review.projectId !== activeProjectId || review.projectId !== request.projectId || review.revision !== request.revision || review.requestId !== request.requestId) throw Error("当前本地请求尚未完成审查。");
        const approved = await dialog.showMessageBox(win, { type: "warning", title: "批准实际本地生成", message: `提交镜头「${review.shotTitle}」到 ${review.origin}？`,
          detail: `工作流：${review.workflowName}；摘要 ${review.workflowSha256}。实际上传：${review.bindings.map(b => b.role === "control-video" ? "动态控制 MP4 " + b.name : "参考图 " + b.name).join("、") || "无"}。仅提交一次本机请求，可能使用本机 GPU/磁盘资源；软件仅连接本机回环、不会自动采用，请确认您信任 Worker 进程及安装环境。请求 ID：${review.requestId}`,
          buttons: ["取消", "批准本地生成"], defaultId: 0, cancelId: 0 });
        if (approved.response !== 1) return { kind: "cancelled" };
        if (localComfyReview !== review) throw Error("本地审查请求已改变。");
        localComfyReview = undefined; response = await send(request); break;
      }
      case "comfyPoll": case "comfyCancel": {
        if (request.projectId !== activeProjectId) throw Error("当前工程已变化。");
        loopback({ origin: request.origin, instanceId: "review", revision: "review" });
        const approved = await dialog.showMessageBox(win, { type: "warning", title: request.kind === "comfyPoll" ? "查询原本机任务" : "仅取消指定本机任务",
          message: `信任并连接原任务地址 ${request.origin}？`, detail: `请求 ID：${request.requestId}。仅操作此工程已有的确切原生任务，不重新提交、不清理其他任务。`,
          buttons: ["取消", request.kind === "comfyPoll" ? "查询" : "定向取消"], defaultId: 0, cancelId: 0 });
        if (approved.response !== 1) return { kind: "cancelled" };
        response = await send(request); break;
      }
      case "comfyList": response = await send(request); break;
      case "inspectComfy": {
        const instance = { origin: request.origin, instanceId: randomUUID(), revision: randomUUID() };
        const result = await inspectComfy(instance, { currentInstance: () => instance, timeoutMs: 8000 });
        return { kind: "comfyDoctor", origin: instance.origin, version: result.version, devices: result.devices, nodeCount: Object.keys(result.objectInfo).length, status: "metadata-only" };
      }
      case "providerSettings": case "saveProviderAccount": case "setAccountFundingPolicy": case "setRuntimePolicy": case "discoverProviderModels": case "chooseProviderRoute": case "clearProviderRoute": case "removeProviderAccount":
        pendingBatchReview = undefined;
        return { kind: "providerSettings", settings: await providers.request(request) };
      case "new": {
        if (typeof request.title !== "string" || !request.title.trim()) throw new Error("请填写剧名。");
        worker?.resetSupervisor();
        const projectsRoot = defaultProjectsRoot();
        await mkdir(projectsRoot, { recursive: true });
        const directory = join(projectsRoot, randomUUID());
        response = await send({ kind: "new", directory, title: request.title.trim(), fixture: request.fixture === true, size: request.size, aspectRatio: request.aspectRatio });
        break;
      }
      case "open": {
        const selected = await dialog.showOpenDialog(win, { title: "打开 v4 工程目录", properties: ["openDirectory"] });
        if (selected.canceled || !selected.filePaths[0]) return { kind: "cancelled" };
        worker?.resetSupervisor();
        response = await send({ kind: "open", directory: selected.filePaths[0] });
        break;
      }
      case "reopen": {
        const reference = activeDirectory && activeProjectId ? { directory: activeDirectory, projectId: activeProjectId } : lastProject ?? await readLastProject(lastProjectFile);
        if (!reference) throw new Error("尚无可以恢复的工程。");
        worker?.resetSupervisor();
        response = await send({ kind: "open", directory: reference.directory, expectedProjectId: reference.projectId });
        break;
      }
      case "close":
      case "snapshot":
      case "edit":
        response = await send(request);
        break;
      case "import": {
        const selected = await dialog.showOpenDialog(win, {
          title: request.mediaKind === "reference" ? "导入参考图片" : request.mediaKind === "audio" ? "导入独立音频" : "导入本地视频", properties: ["openFile", "multiSelections"],
          filters: request.mediaKind === "reference" ? [{ name: "参考图片", extensions: ["png", "jpg", "jpeg"] }] : request.mediaKind === "audio" ? [{ name: "音频", extensions: ["wav", "mp3", "m4a", "aac", "flac", "ogg"] }] : [{ name: "视频", extensions: ["mp4", "mov", "mkv", "webm", "avi", "m4v"] }],
        });
        if (selected.canceled || !selected.filePaths.length) return { kind: "cancelled" };
        response = await send({ kind: "import", projectId: request.projectId, revision: request.revision, paths: selected.filePaths, mediaKind: request.mediaKind });
        break;
      }
      case "importScript": {
        const selected = await dialog.showOpenDialog(win, { title: "导入 UTF-8 剧本", properties: ["openFile"], filters: [{ name: "文本", extensions: ["txt", "md"] }] });
        if (selected.canceled || !selected.filePaths[0]) return { kind: "cancelled" };
        response = await send({ ...request, path: selected.filePaths[0] });
        break;
      }
      case "reference":
        response = await send({ ...request, outputPath: join(previewRoot, randomUUID()) });
        break;
      case "animatic":
      case "preview":
        response = await send({ ...request, outputPath: join(previewRoot, `${randomUUID()}.mp4`) });
        break;
      case "frame":
        response = await send({ ...request, outputPath: join(previewRoot, `${randomUUID()}.png`) });
        break;
      case "export": {
        const selected = await dialog.showSaveDialog(win, { title: "导出成片（不会覆盖已存在文件）", defaultPath: "成片.mp4", filters: [{ name: "MP4 视频", extensions: ["mp4"] }] });
        if (selected.canceled || !selected.filePath) return { kind: "cancelled" };
        response = await send({ ...request, outputPath: selected.filePath });
        break;
      }
      case "subtitleExport": {
        const selected = await dialog.showSaveDialog(win, { title: "导出当前语言字幕 SRT（不覆盖）", defaultPath: "字幕.srt", filters: [{ name: "字幕", extensions: ["srt"] }] });
        if (selected.canceled || !selected.filePath) return { kind: "cancelled" };
        response = await send({ ...request, outputPath: selected.filePath }); break;
      }
      case "handoff": {
        const selected = await dialog.showOpenDialog(win, { title: "选择可编辑素材包的父目录", properties: ["openDirectory"] });
        if (selected.canceled || !selected.filePaths[0]) return { kind: "cancelled" };
        response = await send({ ...request, outputPath: join(selected.filePaths[0], `AIVORA-OTIO-${randomUUID()}`) });
        break;
      }
      case "stageGuide": case "observe": case "portableDelivery": case "exportAssetBundle": {
        const titleMap = { stageGuide: "选择本地 3D 指导片的输出父目录", portableDelivery: "选择多语言交付包的父目录", observe: "选择实际观察证据的输出父目录", exportAssetBundle: "选择共享资产包输出父目录" } as const;
        const prefixMap = { stageGuide: "AIVORA-3D-guide", portableDelivery: "AIVORA-delivery", observe: "AIVORA-observation", exportAssetBundle: "AIVORA-asset-bundle" } as const;
        const selected = await dialog.showOpenDialog(win, { title: titleMap[request.kind], properties: ["openDirectory"] });
        if (selected.canceled || !selected.filePaths[0]) return { kind: "cancelled" };
        response = await send({ ...request, outputPath: join(selected.filePaths[0], `${prefixMap[request.kind]}-${randomUUID()}`) });
        break;
      }
      case "importAssetBundle": {
        const selected = await dialog.showOpenDialog(win, { title: "选择要导入的跨工程共享资产包目录", properties: ["openDirectory"] });
        if (selected.canceled || !selected.filePaths[0]) return { kind: "cancelled" };
        response = await send({ ...request, sourcePath: selected.filePaths[0] });
        break;
      }
      case "referenceSheet": {
        const selected = await dialog.showSaveDialog(win, { title: "导出已选有效参考的接触表（不覆盖）", defaultPath: "参考接触表.png", filters: [{ name: "PNG", extensions: ["png"] }] });
        if (selected.canceled || !selected.filePath) return { kind: "cancelled" };
        response = await send({ ...request, outputPath: selected.filePath }); break;
      }
      case "inspectVfr": {
        const selected = await dialog.showOpenDialog(win, { title: "检查原始视频的时间戳（不导入、不修改）", properties: ["openFile"], filters: [{ name: "视频", extensions: ["mp4", "mov", "mkv", "webm", "avi", "m4v"] }] });
        if (selected.canceled || !selected.filePaths[0]) return { kind: "cancelled" };
        response = await send({ ...request, sourcePath: selected.filePaths[0] }); break;
      }
      case "referenceInspect": case "referenceConsistency": case "detectShotGroupCuts": case "extractClipWav": case "localSpeechAlign": case "listGeneratedVoices": case "generateTitleCard":
      case "normalizeVfr": case "storySegments": case "approveStorySegments": case "previewOutlineRequest": case "previewDirectorRequest": case "recordHumanObservation": case "listObservations": case "listSpeechReview": case "suggestSpeechReview":
        response = await send(request); break;
      case "cancelRender":
        activeCloudController?.abort();
        response = await send(request);
        break;
      default:
        throw new Error("不支持的 v4 操作。");
    }
  }
  if (response.kind === "project") {
    if (activeDirectory !== response.directory) { invalidatePreviews(); localComfyReview = undefined; pendingBatchReview = undefined; }
    activeDirectory = response.directory;
    activeProjectId = response.snapshot.project.id;
    response = await replayUnclaimedReceipts(response);
    if (lastProject?.directory !== activeDirectory || lastProject.projectId !== activeProjectId) {
      const next = { directory: activeDirectory, projectId: activeProjectId };
      try { await persistLastProject(lastProjectFile, next); lastProject = next; } catch { lastProject = next; return { ...response, lastProjectWarning: "工程仍已保存，但最近项目记录未能写入；重新启动后请手动打开。" }; }
    }
  } else if (response.kind === "closed") {
    activeDirectory = undefined; activeProjectId = undefined; localComfyReview = undefined; pendingBatchReview = undefined;
    invalidatePreviews();
  } else if (response.kind === "stageGuide" || response.kind === "observation" || response.kind === "referenceSheet") {
    const { path, ...rest } = response; const cache = join(previewRoot, randomUUID() + (response.kind === "stageGuide" ? ".mp4" : response.kind === "referenceSheet" ? ".png" : ".jpg"));
    await copyFile(path, cache);
    return { ...rest, url: publishPreview(cache, response.kind === "stageGuide" ? "video/mp4" : response.kind === "referenceSheet" ? "image/png" : "image/jpeg") };
  } else if (response.kind === "reference") {
    const { path, mime, ...rest } = response;
    return { ...rest, url: publishPreview(path, mime) };
  } else if (response.kind === "animatic") {
    const { path, ...rest } = response;
    return { ...rest, url: publishPreview(path, "video/mp4") };
  } else if (response.kind === "frame" || response.kind === "preview") {
    const { path, ...rest } = response;
    return { ...rest, url: publishPreview(path, response.kind === "frame" ? "image/png" : "video/mp4", response.kind === "preview") };
  } else if (response.kind === "receiptsIngested") {
    return { kind: "project", directory: response.directory, snapshot: response.snapshot };
  } else if (response.kind === "externalUnchanged" || response.kind === "observationSession") {
    throw new Error("内部状态响应不直接暴露到桌面前端。");
  }
  return response;
}

void app.whenReady().then(async () => {
  await mkdir(app.getPath("userData"), { recursive: true });
  try { configuredMedia = await loadMediaSettings(mediaSettingsFile); } catch { mediaConfigError = "已保存的媒体工具配置无法读取，当前使用默认路径"; }
  previewRoot = await mkdtemp(join(app.getPath("userData"), "preview-session-"));
  installPreviewProtocol();
  mainWindow = new BrowserWindow({
    width: 1280, height: 800, minWidth: 360, minHeight: 540,
    backgroundColor: "#111318", title: "AIVORA Studio v4",
    webPreferences: { preload: join(__dirname, "../preload/index.js"), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  ipcMain.handle("v4:request", (event, request: DesktopRequest) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error("不允许此窗口执行工程操作。");
    }
    return dispatch(request);
  });
  await mainWindow.loadFile(join(__dirname, "../renderer/index.html"));

  // Poll SQLite PRAGMA data_version every 1.5s when an external MCP client edits the open project.
  externalSyncTimer = setInterval(() => {
    if (quitting || pollingExternal || !activeDirectory || !worker?.connected || !mainWindow || mainWindow.isDestroyed()) return;
    pollingExternal = true;
    void worker.request({ kind: "pollExternalChanges" }).then((res) => {
      if (res.kind === "project" && !mainWindow?.isDestroyed()) {
        mainWindow?.webContents.send("v4:external-update", { directory: res.directory, snapshot: res.snapshot });
      }
    }).catch(() => { /* ignore transient render lock */ }).finally(() => {
      pollingExternal = false;
    });
  }, 1500);
});

app.on("window-all-closed", () => app.quit());
app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  if (externalSyncTimer) clearInterval(externalSyncTimer);
  void finishLocalShutdown(
    async () => {
      await worker?.shutdown();
      try { runtimeStore.close(); } catch { /* ignore already closed */ }
    },
    () => previewRoot ? rm(previewRoot, { recursive: true, force: true }) : undefined,
    () => app.quit(),
    (step, error) => console.error(`[AIVORA] 退出清理失败 (${step})`, error),
  );
});
