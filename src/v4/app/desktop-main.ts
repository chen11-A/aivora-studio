import { desktopDirector } from "./director-desktop";
import { copyDialog, importDialog, replayUnclaimedReceipts } from "./project-dialogs";
import { exportDialog } from "./export-dialog";
import { renderSession } from "./render-session";
import { exportSeriesDialog } from "./series-main";
import { instanceKey } from "../core/instance";
import { bindRequest, ownsRequest } from "./request-owner";
import { executeOrder } from "./order-service";
import { confirmReviewedOrder } from "./order-dialog";
let activeInstance: string | undefined;
let sessionEpoch = 0;
let switching = false;
let pendingRequests = 0;
import { OperatorMain } from "./operator-main";
import { loadOperatorTrust, operatorLaunchEnabled, readSignedOperatorFile, assertProtectedOperatorRuntime } from "./operator-trust";
import { SpeechAuditionPreviewSession } from "./speech-audition-preview";
import { GroupCutPreviewSession } from "./group-cut-preview";
import { GroupSemanticPreviewSession } from "./group-semantic-preview";
import { localSemanticSupported } from "./group-semantic-adapter";
import { copyContinuityPreview } from "./continuity-preview";
import { finishLocalShutdown } from "./local-shutdown";
import { bundledSubtitleFontPath } from "./linux-fontconfig";
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { importSettingsDialog } from "./import-settings-dialog";
import { userInfo } from "node:os";
import { createRequire } from "node:module";
import { join, isAbsolute, basename } from "node:path";
import { mkdir, mkdtemp, rm, copyFile, writeFile } from "node:fs/promises";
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
import { installPreviewProtocol, invalidatePreviews, publishPreview, revokePreview } from "./preview-protocol";
import { executeMainCloudRequest, isCloudDesktopRequest } from "./main-cloud";
import { measureCurrentLetter } from "./letter-main";
import { VisionApprovalSession } from "./vision-review";
// Preserve com.aivora.studio app identity for OS shortcuts & safeStorage keyring,
// while physically isolating v4 runtime DB and projects under v4/ so v3 data/bills are untouched.
app.setAppUserModelId("com.aivora.studio");
app.setName("AIVORA Studio v4");
const testProfile = process.env.AIVORA_V4_USER_DATA;
const usingTestProfile = Boolean(testProfile && isAbsolute(testProfile));
app.setPath("userData", usingTestProfile ? testProfile! : join(app.getPath("appData"), "com.aivora.studio", "v4"));
const runtimeStore = new RuntimeStore(join(app.getPath("userData"), "runtime.v4.sqlite"));
const ownerRoot = join(app.getPath("userData"), "request-instances-v1");
function requireInstance() {
  if (!activeDirectory || !activeInstance || instanceKey(activeDirectory) !== activeInstance)
    throw Error("工程已移动或替换，请手动打开。");
  return activeInstance;
}
function scopedRuntime() {
  const epoch = sessionEpoch;
  const instance = requireInstance();
  const scoped = Object.create(runtimeStore) as RuntimeStore;
  scoped.authorizeRequest = (...args) => {
    if (epoch !== sessionEpoch || requireInstance() !== instance) throw Error("工程会话已失效。");
    bindRequest(ownerRoot,args[0].id,instance);
    return runtimeStore.authorizeRequest(...args);
  };
  return scoped;
}
const providers = new ProviderSettingsStore(runtimeStore);
const cloudStagingRoot = join(app.getPath("userData"), "staged-media");
let mainWindow: BrowserWindow | undefined;
let worker: WorkerClient | undefined;
let activeDirectory: string | undefined;
let lastProject: (LastProject & {instance:string}) | undefined;
let activeProjectId: string | undefined;
let activeRevision: number | undefined;
const speechAudition = new SpeechAuditionPreviewSession({ send, cancel: (req) => (worker?.connected ? worker.request(req) : undefined), publish: (p) => publishPreview(p, "audio/wav"), revoke: revokePreview });
const groupCuts = new GroupCutPreviewSession({ send, cancel: (req) => (worker?.connected ? worker.request(req) : undefined), publish: (p) => publishPreview(p, "image/png"), revoke: revokePreview });
const groupSemantics = new GroupSemanticPreviewSession({
  send, cancel: (req) => (worker?.connected ? worker.request(req) : undefined), publish: (p) => publishPreview(p, "image/png"), revoke: revokePreview,
  chooseModel: async () => {
    if (!localSemanticSupported()) throw Error("本地视频模型当前仅提供 Linux x64 实验运行器（完整推理未验收）；可继续手动登记。");
    const chosen = await dialog.showOpenDialog(mainWindow!, { title: "选择已安装的官方离线模型目录（不下载、不联网）", properties: ["openDirectory"] });
    return chosen.canceled ? undefined : chosen.filePaths[0];
  },
});
const lastProjectFile = join(app.getPath("userData"), "last-v4-project.json");
let previewRoot: string;
let quitting = false;
const mediaSettingsFile = join(app.getPath("userData"), "media-tools.v1.json");
let configuredMedia: MediaToolPaths | undefined;
let localComfyReview: ComfyReview | undefined;
let pendingBatchReview: BatchReview | undefined;
const vision = new VisionApprovalSession();
let activeCloudController: AbortController | undefined;
let mediaConfigError: string | undefined;
let externalSyncTimer: ReturnType<typeof setInterval> | undefined;
let pollingExternal = false;
function defaultProjectsRoot(): string {
  return usingTestProfile ? join(app.getPath("userData"), "projects") : join(app.getPath("documents"), "AIVORA Studio Projects v4");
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
    AIVORA_V4_SUBTITLE_FONT: bundledSubtitleFontPath(process.resourcesPath, __dirname),
    AIVORA_F10_BUNDLED_RUNNER: app.isPackaged ? join(process.resourcesPath,"speech/qwen-local.py") : join(app.getAppPath(),"resources/speech/qwen-local.py"),
  }, {
    onUnexpectedExit: () => {
      sessionEpoch++;
      vision.invalidate();
      localComfyReview = undefined;
      pendingBatchReview = undefined;
    },
  });
  return worker;
}
async function send(request: WorkerRequest): Promise<WorkerResponse> {
  const client = getWorker();
  if (!client.connected && activeDirectory && request.kind !== "open" && request.kind !== "new") {
    requireInstance(); await client.request({ kind: "open", directory: activeDirectory, expectedProjectId: activeProjectId });
  }
  return client.request(request);
}
const allowedOperatorDirs = new Set([
  join(userInfo().homedir, ".config", "AIVORA Studio v4"),
  join(app.getPath("appData"), "com.aivora.studio", "v4"),
]);
const operatorMain = new OperatorMain({
  enabled: operatorLaunchEnabled(process.platform, process.argv, testProfile, process.getuid?.(), process.env) && allowedOperatorDirs.has(app.getPath("userData")),
  trust: () => {
    const trust = loadOperatorTrust();
    assertProtectedOperatorRuntime(trust, app.isPackaged, process.execPath, app.getAppPath(), process.resourcesPath, createRequire(__filename)("original-fs") as typeof import("node:fs"));
    return trust;
  },
  credential: (trust) => providers.operatorCredential(trust),
  current: () => (activeProjectId && activeRevision !== undefined ? { projectId: activeProjectId, revision: activeRevision } : undefined),
  ledgerPath: join(app.getPath("userData"), "provider-dispatch.v1.sqlite"),
  send,
  internal: (req) => (req.kind === "operatorInvalidate" && !worker?.connected ? Promise.reject(Error("本地后端未连接。")) : getWorker().operator(req)),
  confirmRead: async (trust) =>
    (await dialog.showMessageBox(mainWindow!, {
      type: "warning", title: "独立操作员单次核证", message: "仅核对指定 OpenAI 项目官方模型目录，不生成。",
      detail: `操作员：${trust.operatorId}\n组织：${trust.organizationId}\n项目：${trust.projectId}\n模型：${trust.model.id}\n后续必须有同一个独立操作员的有效签名及人工确认；默认不派发。`,
      buttons: ["取消", "核对目录"], defaultId: 0, cancelId: 0,
    })).response === 1,
  readSigned: async (challenge) => {
    const saved = await dialog.showSaveDialog(mainWindow!, { title: "保存本次独立操作员核证挑战（不含密钥、不会覆盖）", defaultPath: "aivora-operator-challenge.json", filters: [{ name: "JSON", extensions: ["json"] }] });
    if (saved.canceled || !saved.filePath) return;
    await writeFile(saved.filePath, JSON.stringify(challenge, null, 2), { flag: "wx", mode: 0o600 });
    const selected = await dialog.showOpenDialog(mainWindow!, { title: "选择独立操作员核对官方账单后签发的文件（不是余额截图）", properties: ["openFile"], filters: [{ name: "JSON", extensions: ["json"] }] });
    if (selected.canceled || !selected.filePaths[0]) return;
    return readSignedOperatorFile(selected.filePaths[0]);
  },
  confirmDispatch: async (signed) => {
    const s = signed.statement; const c = s.challenge;
    return (await dialog.showMessageBox(mainWindow!, {
      type: "warning", title: "确认单次人工核证赠金导演请求", message: "独立操作员已签名核对当前官方赠金状态；这不是厂商机器资金证明。",
      detail: `组织：${c.scope.organizationId}\n项目：${c.scope.remoteProjectId}\n模型：${c.scope.model}（标准档位）\n赠金余量：$${(s.grantBalanceMicrosUsd / 1e6).toFixed(6)}\n本次保守上界：$${(c.boundMicrosUsd / 1e6).toFixed(6)}\n操作员：${s.operatorId}\n人工核对：${new Date(s.checkedAt).toISOString()}\n赠金到期：${new Date(s.grantExpiresAt).toISOString()}\n正文 SHA：${c.bodySha256}\n无购买额度、付款计划或其他消费；仅一次生成候选，不自动采用或重试。若账单或账户发生变化请取消。`,
      buttons: ["取消", "仅此一次"], defaultId: 0, cancelId: 0,
    })).response === 1;
  },
});
import { FineSession } from "./fine-session";
const fineSession=new FineSession();
async function dispatch(request: DesktopRequest): Promise<DesktopResponse> {
  if (!request || typeof request !== "object") throw new Error("无效操作。");
  const win = mainWindow!;
  if (["new", "open", "reopen", "close", "edit", "import", "importScript", "saveProviderAccount", "removeProviderAccount", "chooseProviderRoute", "clearProviderRoute", "configureMediaTools", "resetMediaTools"].includes(request.kind)) { operatorMain.invalidate(); pendingBatchReview = undefined; vision.invalidate(); }
  if (["new", "open", "reopen", "close"].includes(request.kind)) { speechAudition.release(); groupCuts.release(); groupSemantics.release(); }
  let response: WorkerResponse;
  if (request.kind==="listOrders" || request.kind==="reviewPaidOrder" || request.kind==="queryVideoOrder") {
    const order=await executeOrder(request,{
      ctx:{runtimeStore,providerSettings:providers,stagingRoot:cloudStagingRoot},tools:mediaTools(),send,
      instance:requireInstance, owns:id=>ownsRequest(ownerRoot,id,requireInstance()),confirm:o=>confirmReviewedOrder(win,o),
    });
    if(order.kind==="orderList")return order;
    response=order;
  } else if (isCloudDesktopRequest(request)) {
    const cloud = await executeMainCloudRequest(request, {
      vision, sessionEpoch, instanceKey:requireInstance(), currentInstance:requireInstance,
      ownsRequest:id=>ownsRequest(ownerRoot,id,requireInstance()),
      runtimeStore: scopedRuntime(), providers, stagingRoot: cloudStagingRoot, mediaTools, send,
      getPendingBatch: () => pendingBatchReview, setPendingBatch: (r) => { pendingBatchReview = r; },
      setActiveController: (c) => { activeCloudController = c; },
    });
    if (cloud.kind === "visionReview" || cloud.kind === "visionCached" || cloud.kind==="cloudReview") return cloud;
    response = cloud;
  } else {
    switch (request.kind) {
      case "directorCut": {
        const result=await fineSession.act(request,{send,instanceKey:requireInstance(),tools:mediaTools(),previewRoot,root:join(app.getPath("userData"),"fine-edits"),
          instance:()=>JSON.stringify([sessionEpoch,requireInstance()]),owns:id=>ownsRequest(ownerRoot,id,requireInstance()),
          publish:publishPreview,ctx:{runtimeStore:scopedRuntime(),providerSettings:providers,stagingRoot:cloudStagingRoot}});
        if(result.kind!=="project")return result;
        response=result;break;
      }
      case "renderPass": return renderSession.act(request,win,send,mediaTools(),previewRoot,()=>JSON.stringify([sessionEpoch,requireInstance()]),
        {runtimeStore:scopedRuntime(),providerSettings:providers,stagingRoot:cloudStagingRoot},id=>ownsRequest(ownerRoot,id,requireInstance()));
      case "letterMotion": return measureCurrentLetter(request,send,mediaTools(),()=>JSON.stringify([sessionEpoch,requireInstance()]));
      case "checkMediaTools": {
        const result = await checkMediaTools(mediaTools(), app.getPath("userData"));
        if (mediaConfigError) result.message = mediaConfigError + "；" + result.message;
        return { kind: "mediaDoctor", result };
      }
      case "configureMediaTools": {
        groupSemantics.release();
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
        groupSemantics.release();
        if (activeDirectory) throw new Error("请先关闭工程，再重置本地媒体工具。");
        await resetMediaSettings(mediaSettingsFile); await worker?.shutdown(); worker = undefined; configuredMedia = undefined; mediaConfigError = undefined;
        return { kind: "mediaDoctor", result: await checkMediaTools(mediaTools(), app.getPath("userData")) };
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
        const guideNote = review.guide ? `编辑 ${review.guide.endFrame - review.guide.startFrame} 帧，要求回片 ${review.guide.generationFrames} 帧；${review.guide.tailHoldFrames ? `生成尾部保持 ${review.guide.tailHoldFrames} 帧，完整回片保留，候选仅包含原编辑区间，不改变剪辑或音轨。` : "无额外生成尾帧。"}` : "";
        const approved = await dialog.showMessageBox(win, { type: "warning", title: "批准实际本地生成", message: `提交镜头「${review.shotTitle}」到 ${review.origin}？`,
          detail: `工作流：${review.workflowName}；摘要 ${review.workflowSha256}。实际上传：${review.bindings.map((b) => (b.role === "control-video" ? "动态控制 MP4 " + b.name : "参考图 " + b.name)).join("、") || "无"}。${guideNote}仅提交一次本机请求，可能使用本机 GPU/磁盘资源；软件仅连接本机回环、不会自动采用，请确认您信任 Worker 进程及安装环境。请求 ID：${review.requestId}`,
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
      case "importConnection":
        operatorMain.invalidate(); pendingBatchReview=undefined; vision.invalidate();
        return {kind:"providerSettings",settings:await importSettingsDialog(win,providers,request.origin,usingTestProfile)};
      case "providerSettings": case "saveProviderAccount": case "setAccountFundingPolicy": case "setRuntimePolicy": case "discoverProviderModels": case "chooseProviderRoute": case "clearProviderRoute": case "removeProviderAccount":
        if (request.kind !== "providerSettings") vision.invalidate();
        pendingBatchReview = undefined;
        return { kind: "providerSettings", settings: await providers.request(request) };
      case "new": {
        if (typeof request.title !== "string" || !request.title.trim()) throw new Error("请填写剧名。");
        worker?.resetSupervisor();
        const projectsRoot = defaultProjectsRoot();
        await mkdir(projectsRoot, { recursive: true });
        response = await send({ kind: "new", directory: join(projectsRoot, randomUUID()), title: request.title.trim(), fixture: request.fixture === true, size: request.size, aspectRatio: request.aspectRatio });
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
        if (activeDirectory) requireInstance();
        if (!activeDirectory && lastProject && lastProject.instance !== instanceKey(lastProject.directory)) throw Error("最近工程已被替换，请手动打开。");
        const reference = activeDirectory && activeProjectId ? { directory: activeDirectory, projectId: activeProjectId } : lastProject ?? await readLastProject(lastProjectFile);
        if (!reference) throw new Error("尚无可以恢复的工程。");
        worker?.resetSupervisor();
        response = await send({ kind: "open", directory: reference.directory, expectedProjectId: reference.projectId });
        break;
      }
      case "close": case "snapshot": case "edit":
        response = await send(request); break;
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
        response = await send({ ...request, path: selected.filePaths[0] }); break;
      }
      case "groupSemantic":
        if (request.projectId !== activeProjectId || request.revision !== activeRevision) throw Error("工程已发生变化，请刷新后重试。");
        return groupSemantics.prepare(request, previewRoot);
      case "releaseGroupSemantic": groupSemantics.release(request); return { kind: "cancelled" };
      case "groupCuts":
        if (request.projectId !== activeProjectId || request.revision !== activeRevision) throw Error("工程已发生变化，请刷新后重试。");
        return groupCuts.prepare(request, previewRoot);
      case "releaseGroupCuts": groupCuts.release(request); return { kind: "cancelled" };
      case "speechAudition":
        if (request.projectId !== activeProjectId || request.revision !== activeRevision) throw Error("工程已发生变化，请刷新后重试。");
        return speechAudition.prepare(request, previewRoot);
      case "releaseSpeechAudition": speechAudition.release(request); return { kind: "cancelled" };
      case "reference": response = await send({ ...request, outputPath: join(previewRoot, randomUUID()) }); break;
      case "animatic": case "preview": response = await send({ ...request, outputPath: join(previewRoot, `${randomUUID()}.mp4`) }); break;
      case "frame": response = await send({ ...request, outputPath: join(previewRoot, `${randomUUID()}.png`) }); break;
      case "backupProject": case "restoreProject": return copyDialog(win,request,activeDirectory,activeProjectId,activeRevision,requireInstance);
      case "exportSeries": return exportSeriesDialog(win,request,send);
      case "export": case "subtitleExport": case "handoff":
        return exportDialog(win,request,send,previewRoot,mediaTools(),()=>
          request.kind==="export" && request.projectId===activeProjectId && request.revision===activeRevision &&
          request.letterTrial?.session===JSON.stringify([sessionEpoch,requireInstance()])).then(r=>{
          if(request.kind==="export"&&request.letterTrial?.candidateTakeId&&r.kind==="export"&&r.trialReview?.status==="ready")
            renderSession.remember(r,request.letterTrial,r.trialReview.window);
          return r;
        });
      case "generateLipPicture":
        response=await send({kind:"generateLipPicture",projectId:request.projectId,revision:request.revision,basis:request.basis,outputPath:join(previewRoot,randomUUID())});break;
      case "stageGuide": case "observe": case "portableDelivery": case "continuityReference": case "exportAssetBundle": {
        const titles = { stageGuide: "选择本地 3D 指导片的输出父目录", portableDelivery: "选择多语言交付包的父目录", continuityReference: "选择前镜末帧参照输出父目录", observe: "选择实际观察证据的输出父目录", exportAssetBundle: "选择共享资产包输出父目录" } as const;
        const prefixes = { stageGuide: "AIVORA-3D-guide", portableDelivery: "AIVORA-delivery", continuityReference: "AIVORA-continuity", observe: "AIVORA-observation", exportAssetBundle: "AIVORA-asset-bundle" } as const;
        const selected = await dialog.showOpenDialog(win, { title: titles[request.kind], properties: ["openDirectory"] });
        if (selected.canceled || !selected.filePaths[0]) return { kind: "cancelled" };
        response = await send({ ...request, outputPath: join(selected.filePaths[0], `${prefixes[request.kind]}-${randomUUID()}`) });
        break;
      }
      case "importAssetBundle": response = await importDialog(win,request,previewRoot,send); break;
      case "referenceSheet": {
        const selected = await dialog.showSaveDialog(win, { title: "导出已选有效参考的接触表（不覆盖）", defaultPath: "参考接触表.png", filters: [{ name: "PNG", extensions: ["png"] }] });
        if (selected.canceled || !selected.filePath) return { kind: "cancelled" };
        response = await send({ ...request, outputPath: selected.filePath }); break;
      }
      case "continuityOpen": {
        const selected = await dialog.showOpenDialog(win, { title: "打开已保存尾帧校验记录（manifest.json）", properties: ["openFile"], filters: [{ name: "JSON", extensions: ["json"] }] });
        if (selected.canceled || !selected.filePaths[0]) return { kind: "cancelled" };
        if (basename(selected.filePaths[0]) !== "manifest.json") throw Error("请选择原尾帧参照目录中的 manifest.json。");
        response = await send({ ...request, manifestPath: selected.filePaths[0] }); break;
      }
      case "inspectVfr": {
        const selected = await dialog.showOpenDialog(win, { title: "检查原始视频的时间戳（不导入、不修改）", properties: ["openFile"], filters: [{ name: "视频", extensions: ["mp4", "mov", "mkv", "webm", "avi", "m4v"] }] });
        if (selected.canceled || !selected.filePaths[0]) return { kind: "cancelled" };
        response = await send({ ...request, sourcePath: selected.filePaths[0] }); break;
      }
      case "previewDirectorRequest": response = await operatorMain.preview(request); break;
      case "dispatchDirectorCandidate": response = await operatorMain.dispatch(request); break;
      case "cancelDirectorCandidate": response = await operatorMain.cancel(request); break;
      case "referenceInspect": case "continuityCheck": case "referenceConsistency": case "detectShotGroupCuts": case "extractClipWav": case "localSpeechAlign": case "listGeneratedVoices": case "generateTitleCard":
      case "normalizeVfr": case "storySegments": case "approveStorySegments": case "previewOutlineRequest": case "dispatchOutlineChunk": case "cancelOutlineChunk": case "confirmOutlineCandidate": case "finalizeDirectorDraft": case "recordHumanObservation": case "listObservations": case "listSpeechReview": case "suggestSpeechReview":
        response = await send(request); break;
      case "cancelRender":
        if(request.experimentalSpeechRequestId===undefined)activeCloudController?.abort();
        response = await send(request); break;
      default:
        throw new Error("不支持的 v4 操作。");
    }
  }
  if (response.kind === "project") {
    if (activeProjectId !== response.snapshot.project.id || activeRevision !== response.snapshot.revision) { speechAudition.release(); groupCuts.release(); groupSemantics.release(); }
    const nextInstance = instanceKey(response.directory);
    if (!["new","open","reopen"].includes(request.kind) && activeInstance && activeInstance!==nextInstance)
      throw Error("活动数据库已替换，请手动打开。");
    if (activeInstance!==nextInstance) {
      invalidatePreviews(); localComfyReview=undefined; pendingBatchReview=undefined;
    }
    activeDirectory = response.directory;
    activeProjectId = response.snapshot.project.id;
    if (activeRevision !== response.snapshot.revision) { pendingBatchReview = undefined; vision.invalidate(); }
    activeInstance = nextInstance;
    activeRevision = response.snapshot.revision;
    try { response = await replayUnclaimedReceipts(runtimeStore,ownerRoot,requireInstance,send,response); }
    catch {
      const fresh = await send({kind:"snapshot"});
      if (fresh.kind !== "project" || fresh.directory !== activeDirectory || fresh.snapshot.project.id !== activeProjectId)
        throw Error("回执恢复中断，请重新打开工程。");
      activeRevision = fresh.snapshot.revision;
      return {...fresh,instanceKey:activeInstance,lastProjectWarning:"回执未全部恢复，已重读工程。请先核对原单，不要重新提交。"};
    }
    activeRevision = response.snapshot.revision;
    if (lastProject?.directory !== activeDirectory || lastProject.projectId !== activeProjectId || lastProject.instance !== activeInstance) {
      const next = { directory: activeDirectory, projectId: activeProjectId, instance:activeInstance };
      try { await persistLastProject(lastProjectFile, next); lastProject = next; } catch { lastProject = next; return { ...response, instanceKey:activeInstance, lastProjectWarning: "工程仍已保存，但最近项目记录未能写入；重新启动后请手动打开。" }; }
    }
  } else if (response.kind === "closed") {
    activeInstance = undefined; activeDirectory = undefined; activeProjectId = undefined; activeRevision = undefined; localComfyReview = undefined; pendingBatchReview = undefined;
    speechAudition.release(); groupCuts.release(); groupSemantics.release(); invalidatePreviews();
  } else if (response.kind === "lipPicture") {
    const {path,...rest}=response;
    const cache=join(previewRoot,randomUUID()+".mp4");await copyFile(path,cache);
    return {...rest,url:publishPreview(cache,"video/mp4")};
  } else if (response.kind === "continuityReference") {
    const { path, ...rest } = response; const cache = join(previewRoot, randomUUID() + ".png");
    await copyContinuityPreview(path, cache, response.receipt.png);
    return { ...rest, url: publishPreview(cache, "image/png") };
  } else if (response.kind === "continuityOpen" && "path" in response) {
    const { path, ...rest } = response; const cache = join(previewRoot, randomUUID() + ".png");
    try { await copyContinuityPreview(path, cache, response.receipt.png); }
    catch { return { kind: "continuityOpen", status: "damaged", projectId: response.projectId, revision: response.revision, message: "尾帧参照预览复制件校验失败。" }; }
    return { ...rest, url: publishPreview(cache, "image/png") };
  } else if (response.kind === "continuityCheck" && response.status === "current") {
    const { path, png, ...rest } = response; const cache = join(previewRoot, randomUUID() + ".png");
    try { await copyContinuityPreview(path, cache, png); } catch { return { ...rest, status: "damaged" }; }
    return { ...rest, url: publishPreview(cache, "image/png") };
  } else if (response.kind === "stageGuide" || response.kind === "observation" || response.kind === "referenceSheet") {
    const { path, ...rest } = response; const cache = join(previewRoot, randomUUID() + (response.kind === "stageGuide" ? ".mp4" : response.kind === "referenceSheet" ? ".png" : ".jpg"));
    await copyFile(path, cache);
    return { ...rest, url: publishPreview(cache, response.kind === "stageGuide" ? "video/mp4" : response.kind === "referenceSheet" ? "image/png" : "image/jpeg") };
  } else if (response.kind === "reference") {
    const { path, mime, ...rest } = response; return { ...rest, url: publishPreview(path, mime) };
  } else if (response.kind === "animatic") {
    const { path, ...rest } = response; return { ...rest, url: publishPreview(path, "video/mp4") };
  } else if (response.kind === "frame" || response.kind === "preview") {
    const { path, ...rest } = response; return { ...rest, url: publishPreview(path, response.kind === "frame" ? "image/png" : "video/mp4", response.kind === "preview" && !(request.kind === "preview" && request.roomCut)) };
  } else if (response.kind === "receiptsIngested") {
    return { kind: "project", directory: response.directory, snapshot: response.snapshot, instanceKey:requireInstance() };
  } else if (response.kind === "externalUnchanged" || response.kind === "observationSession" || response.kind==="seriesValidated") {
    throw new Error("内部状态响应不直接暴露到桌面前端。");
  }
  if (response.kind === "groupSemantic") throw Error("剧情匹配回执缺少当前预览会话。");
  if (response.kind === "groupCuts") throw Error("切点回执缺少当前预览会话。");
  if (response.kind === "speechAudition") throw Error("试听回执缺少当前预览会话。");
  if (response.kind === "project") return {...response,instanceKey:activeInstance};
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
    const change = ["new","open","reopen","close"].includes(request.kind);
    if (switching || (change && pendingRequests)) throw Error("工程操作尚未完成，请稍后切换。");
    if (change) { switching = true; sessionEpoch++; }
    pendingRequests++;
    return desktopDirector(request,dispatch,runtimeStore,mainWindow!,()=>JSON.stringify([requireInstance(),sessionEpoch,quitting]),pendingRequests>1).finally(() => { pendingRequests--; if (change) switching = false; });
  });
  await mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
  externalSyncTimer = setInterval(() => {
    if (switching || quitting || pollingExternal || !activeDirectory || !worker?.connected || !mainWindow || mainWindow.isDestroyed()) return;
    const epoch = sessionEpoch; pollingExternal = true;
    void worker.request({ kind: "pollExternalChanges" }).then((res) => {
      if (epoch === sessionEpoch && res.kind === "project" && res.directory === activeDirectory && res.snapshot.project.id === activeProjectId && !mainWindow?.isDestroyed()) mainWindow?.webContents.send("v4:external-update", { directory: res.directory, snapshot: res.snapshot, instanceKey:requireInstance() });
    }).catch(() => { /* ignore transient render lock */ }).finally(() => { pollingExternal = false; });
  }, 1500);
});

app.on("window-all-closed", () => app.quit());
app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  if (externalSyncTimer) clearInterval(externalSyncTimer);
  speechAudition.release(); groupCuts.release(); groupSemantics.release(); operatorMain.invalidate(); vision.invalidate();
  void finishLocalShutdown(
    async () => { await worker?.shutdown(); try { runtimeStore.close(); } catch { /* ignore */ } },
    () => (previewRoot ? rm(previewRoot, { recursive: true, force: true }) : undefined),
    () => app.quit(),
    (step, error) => console.error(`[AIVORA] 退出清理失败 (${step})`, error),
  );
});


