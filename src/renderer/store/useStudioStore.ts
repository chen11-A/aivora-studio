import type { ManualSplitUndo } from "@shared/types/v24-ipc";
import { hasRepair } from "@shared/repair-triage";
import { assertVideoAdoption, migrateLocalFailures } from "../lib/candidate-review";
import { create } from "zustand";
import type { ExportEpisodeResult, ExportProgressEvent, FfmpegStatus } from "../../shared/ipc-contract";
import type { AssetKind, CreateProjectInput, ProjectSummary, ProjectWorkspace, StageId, TakeKind, UpdateAssetInput, UpdateProjectSettingsInput, UpdateShotInput } from "../../shared/types/domain";
import type { ModelCenterSnapshot, ModelRouting, SaveProviderConfigInput } from "../../shared/types/provider";
import { getDesktopClient } from "../lib/desktop-client";
import { createPersistenceQueue, type SaveState } from "../lib/persistence-queue";
import { createStudioSessionActions } from "./studio-session-actions";
import { createEntitySyncController } from "./studio-entity-sync";
import { loadTransitionJournal } from "./transition-journal";
import { loadSelections } from "./video-selection-journal";
import { useEditHistoryStore } from "./useEditHistoryStore";
import { recordImportedSelection } from "./import-shot-history";
import { discardFailedDrafts } from "./discard-failed-saves";
import { readResumePosition, saveResumePosition } from "./resume-position";
import { cancelPlayheadRestore, preparePlayheadRestore } from "./resume-playhead";
import { advanceStudioSession, beginStudioOpen, cleanIpcError, isCurrentStudioSession, isLatestStudioOpen, studioSessionToken } from "./studio-session";
export { studioSessionToken, isCurrentStudioSession } from "./studio-session";
let queue = createPersistenceQueue();
let toastSeq = 0;
export async function flushPendingSaves(): Promise<boolean> {
  const activeQueue = queue;
  const res = await activeQueue.flushAll();
  return activeQueue === queue && res.ok;
}
export interface StudioStore {
  projects: ProjectSummary[];
  workspace: ProjectWorkspace | null;
  activeStage: StageId;
  activeEpisodeId: string | null;
  activeShotId: string | null;
  navigationTarget: "script" | "episodeSubtitle" | null;
  sidebarCollapsed: boolean;
  modelCenterOpen: boolean;
  exportModalOpen: boolean;
  modelCenter: ModelCenterSnapshot | null;
  ffmpegStatus: FfmpegStatus | null;
  exporting: boolean;
  exportProgress: ExportProgressEvent | null;
  lastExportResult: ExportEpisodeResult | null;
  saveState: SaveState;
  saveError: string | null;
  toast: string | null;
  sqliteEngine: string;
  appVersion: string;
  bootstrap: () => Promise<void>;
  refreshProjects: () => Promise<void>;
  createProject: (input: CreateProjectInput, start?: "script" | "image" | "video") => Promise<void>;
  openDemoProject: () => Promise<void>;
  openProject: (projectId: string) => Promise<void>;
  deleteProject: (projectId: string) => Promise<void>;
  returnHome: () => Promise<boolean>;
  setStage: (stage: StageId) => Promise<boolean>;
  jumpToShot: (shotId: string) => Promise<boolean>;
  selectEpisode: (episodeId: string) => Promise<boolean>;
  selectShot: (shotId: string) => void;
  clearNavigationTarget: () => void;
  toggleSidebar: () => void;
  setModelCenterOpen: (open: boolean) => void;
  setExportModalOpen: (open: boolean) => void;
  showToast: (message: string, durationMs?: number) => void;
  clearToast: () => void;
  retryFailedSaves: () => Promise<boolean>;
  discardFailedSaves: () => Promise<void>;
  applyIncomingWorkspace: (incoming: ProjectWorkspace) => void;
  createEpisode: (title?: string) => Promise<void>;
  editEpisodeScript: (episodeId: string, scriptText: string) => void;
  createAsset: (input: { kind: AssetKind; name: string; description?: string; voiceId?: string | null }) => Promise<void>;
  editAsset: (patch: Omit<UpdateAssetInput, "projectId">) => void;
  toggleAssetLock: (assetId: string) => Promise<void>;
  importAssetImage: (assetId: string, sourceFilePath?: string) => Promise<void>;
  selectAssetCandidate: (assetId: string, mediaPath: string) => Promise<void>;
  createShot: (sceneId: string, beforeShotId?: string | null) => Promise<void>;
  moveShot: (shotId: string, direction: "up" | "down") => Promise<void>;
  deleteShot: (shotId: string) => Promise<void>;
  editShot: (patch: Omit<UpdateShotInput, "projectId">) => void;
  selectTake: (shotId: string, takeId: string, kind: TakeKind, options?: { keepOriginalAudio?: boolean; candidateTiming?: import("../../shared/candidate-video-timing").CandidateVideoTiming }) => Promise<void>;
  addSyntheticTake: (shotId: string, kind: TakeKind, label?: string) => Promise<void>;
  importShotTake: (shotId: string, kind: TakeKind, sourceFilePath?: string, adoptImmediately?: boolean, flowReturnEpisodeId?: string) => Promise<void>;
  importProjectBgm: (sourceFilePath?: string) => Promise<void>;
  clearProjectBgm: () => Promise<void>;
  exportCurrentEpisode: (options?: { runQc?: boolean; exportMode?: "formal" | "preview"; encoderPreference?: "auto" | "cpu_only" }) => Promise<void>;
  revealPath: (filePath: string) => Promise<void>;
  updateProjectSettings: (patch: Omit<UpdateProjectSettingsInput, "projectId">) => Promise<void>;
  exportArchive: () => Promise<void>;
  importArchive: () => Promise<{ ok: boolean; canceled?: boolean; message: string }>;
  cleanUnreferencedAssets: (approved?: import("../../shared/ipc-contract").AssetCleanupCandidate[]) => Promise<void>;
  saveProvider: (input: SaveProviderConfigInput) => Promise<void>;
  deleteProvider: (providerId: string) => Promise<void>;
  updateRouting: (routing: Partial<ModelRouting>, revision?: string, suggestions?: boolean) => Promise<void>;
}
export const useStudioStore = create<StudioStore>((set, get) => {
  const client = getDesktopClient();
  const makeEntitySync = () => createEntitySyncController({
    queue,
    client,
    getState: get,
    setState: set,
    onBeforeShotPatch: (info) => useEditHistoryStore.getState().recordShotPatch(info),
    formatError: cleanIpcError,
  });
  let entitySync = makeEntitySync();
  let projectListVersion = 0;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  const flashToast = (message: string, durationMs = 3400) => {
    const id = ++toastSeq;
    if (toastTimer) clearTimeout(toastTimer);
    set({ toast: message });
    toastTimer = setTimeout(() => {
      toastTimer = null;
      if (toastSeq === id && get().toast === message) set({ toast: null });
    }, durationMs);
    if (typeof toastTimer === "object" && toastTimer && "unref" in toastTimer) toastTimer.unref();
  };
  const guardFlush = async (): Promise<boolean> => {
    const session = studioSessionToken();
    const res = await queue.flushAll();
    if (session !== studioSessionToken()) return false;
    if (!res.ok) {
      set({
        saveState: "error",
        saveError: `保存失败（${res.error.message}），已阻止切换以防丢稿，请重试保存。`,
      });
      return false;
    }
    set({ saveError: null });
    return true;
  };
  const runGuarded = async (fallback: string, fn: () => Promise<void>) => {
    const session = studioSessionToken();
    try {
      await fn();
    } catch (err) {
      if (session === studioSessionToken()) flashToast(cleanIpcError(err, fallback));
    }
  };
  const enterWorkspace = (ws: ProjectWorkspace, restore = false, splits: ManualSplitUndo[] = []) => {
    advanceStudioSession();
    useEditHistoryStore.getState().clear();
    // Detach outstanding work even on a same-ID reopen. An old write must
    // neither block this workspace's flush nor settle its save indicator.
    entitySync.resetAllBuffers();
    queue = createPersistenceQueue();
    entitySync = makeEntitySync();
    const firstEp = ws.episodes[0]?.id ?? null;
    const firstShot = ws.shots.find((s) => s.episodeId === firstEp)?.id ?? ws.shots[0]?.id ?? null;
    const saved = restore ? readResumePosition(ws) : null;
    preparePlayheadRestore(ws.project.id, saved?.episodeId ?? null, saved?.shotId ?? null, saved?.stage === "editor" && !saved.warning);
    set({ exportModalOpen: false, toast: null, exporting: false, lastExportResult: null, exportProgress: null, workspace: ws, activeStage: saved?.stage ?? "script", activeEpisodeId: saved?.episodeId ?? firstEp, activeShotId: saved ? saved.shotId : firstShot, navigationTarget: null, saveState: "saved", saveError: null });
    const history = loadTransitionJournal(ws, loadSelections(ws));
    const active = splits.filter(item => item.projectId === ws.project.id);
    if (active.length) {
      history.undoStack = [...history.undoStack, ...active].sort((a, b) => a.timestampMs - b.timestampMs).slice(-50);
      history.redoStack = history.redoStack.filter(cmd =>
        !active.some(item => item.episodeId === cmd.episodeId && item.timestampMs >= cmd.timestampMs));
    }
    useEditHistoryStore.setState(history);
    if (saved?.warning) flashToast(saved.warning);
  };
  return {
    projects: [],
    workspace: null,
    activeStage: "script",
    activeEpisodeId: null,
    activeShotId: null,
    navigationTarget: null,
    sidebarCollapsed: false,
    modelCenterOpen: false,
    exportModalOpen: false,
    modelCenter: null,
    ffmpegStatus: null,
    exporting: false,
    exportProgress: null,
    lastExportResult: null,
    saveState: "idle",
    saveError: null,
    toast: null,
    sqliteEngine: "node:sqlite",
    appVersion: "",
    async bootstrap() {
      const version = ++projectListVersion;
      const [projects, modelCenter, info, ffmpegStatus] = await Promise.all([
        client.listProjects(),
        client.getModelCenter(),
        client.getAppInfo(),
        client.checkFfmpegStatus(),
      ]);
      set({ ...(version === projectListVersion ? { projects } : {}), modelCenter, sqliteEngine: info.sqliteEngine, appVersion: info.version, ffmpegStatus });
    },
    async refreshProjects() {
      const version = ++projectListVersion;
      const projects = await client.listProjects();
      if (version === projectListVersion) set({ projects });
    },
    async createProject(input, start = "script") {
      const request = beginStudioOpen();
      const ws = await client.createProject(input);
      if (!isLatestStudioOpen(request)) return;
      enterWorkspace(ws);
      const target = get().activeShotId;
      if (start !== "script" && target) {
        set({ activeStage: "storyboard" });
        // Only the newly created workspace owns this file picker. Never adopt on import.
        if (!isLatestStudioOpen(request) || get().workspace?.project.id !== ws.project.id) return;
        await get().importShotTake(target, start);
        if (isLatestStudioOpen(request)) await get().refreshProjects();
        return;
      }
      await get().refreshProjects();
      if (!isLatestStudioOpen(request)) return;
      flashToast(`已新建作品「${ws.project.name}」`);
    },
    async openDemoProject() {
      const request = beginStudioOpen();
      const ws = await client.openDemoProject();
      if (!isLatestStudioOpen(request)) return;
      enterWorkspace(ws);
      await get().refreshProjects();
    },
    async openProject(projectId) {
      const request = beginStudioOpen();
      const { manualSplitUndo, ...ws } = await client.openProject(projectId, { restoreManualSplits: true });
      if (!isLatestStudioOpen(request)) return;
      if (ws.project.id !== projectId) throw new Error("作品与打开请求不匹配，已停止切换。");
      const migrated = await migrateLocalFailures(ws, client, () => isLatestStudioOpen(request));
      if (!isLatestStudioOpen(request)) return;
      enterWorkspace(migrated.workspace, true, manualSplitUndo);
      if (migrated.incomplete) flashToast("部分旧审片意见未能转存到作品，请在 A/B 对比篮重新核对。");
    },
    async deleteProject(projectId) {
      const session = studioSessionToken();
      await client.deleteProject(projectId);
      await get().refreshProjects();
      if (session === studioSessionToken()) flashToast("作品已移除");
    },

    async returnHome() {
      if (!(await guardFlush())) return false;
      beginStudioOpen();
      advanceStudioSession();
      cancelPlayheadRestore();
      set({ workspace: null, activeEpisodeId: null, activeShotId: null, navigationTarget: null,
        exportModalOpen: false, toast: null, exporting: false, lastExportResult: null, exportProgress: null });
      await get().refreshProjects();
      return true;
    },

    async setStage(stage) {
      if (!(await guardFlush())) return false;
      cancelPlayheadRestore();
      set({ activeStage: stage });
      return true;
    },

    async jumpToShot(shotId) {
      if (!(await guardFlush())) return false;
      cancelPlayheadRestore();
      if (shotId === "__script_stale__") { set({ activeStage: "script", navigationTarget: "script" }); return true; }
      if (shotId === "__episode_srt_stale__") { set({ activeStage: "editor", navigationTarget: "episodeSubtitle" }); return true; }
      const shot = get().workspace?.shots.find((item) => item.id === shotId);
      if (!shot) { flashToast("原镜头已移除，无法定位"); return false; }
      set({ activeStage: "storyboard", activeEpisodeId: shot.episodeId, activeShotId: shot.id });
      return true;
    },

    async selectEpisode(episodeId) {
      if (!(await guardFlush())) return false;
      cancelPlayheadRestore();
      const ws = get().workspace;
      if (!ws?.episodes.some((ep) => ep.id === episodeId)) return false;
      const firstShot = ws.shots.find((s) => s.episodeId === episodeId)?.id ?? null;
      set({ activeEpisodeId: episodeId, activeShotId: firstShot });
      return true;
    },

    selectShot(shotId) { cancelPlayheadRestore(); set({ activeShotId: shotId }); },
    clearNavigationTarget() { set({ navigationTarget: null }); },

    toggleSidebar() { set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })); },

    setModelCenterOpen(open) {
      set({ modelCenterOpen: open });
      if (open) {
        void client.getModelCenter().then((mc) => set({ modelCenter: mc }));
      }
    },

    setExportModalOpen(open) {
      set({ exportModalOpen: open });
    },

    showToast(message, durationMs) {
      flashToast(message, durationMs);
    },

    clearToast() { ++toastSeq; set({ toast: null }); },

    async retryFailedSaves() {
      const session = studioSessionToken();
      set({ saveState: "saving", saveError: null });
      const res = await queue.retryFailed();
      if (session !== studioSessionToken() || queue.hasPending()) return false;
      if (!res.ok) {
        set({ saveState: "error", saveError: `重试保存仍失败（${res.error.message}）` });
        return false;
      }
      set({ saveState: "saved", saveError: null });
      flashToast("已重新保存成功");
      return true;
    },

    discardFailedSaves() {
      const session = studioSessionToken();
      return discardFailedDrafts({ workspace: get().workspace, currentWorkspace: () => session === studioSessionToken() ? get().workspace : null,
        reload: (id) => client.openProject(id), reset: entitySync.resetAllBuffers,
        clearErrors: () => queue.clearErrors(), set: (patch) => { if (session === studioSessionToken()) set(patch); },
        formatError: (err) => cleanIpcError(err, "读取失败") });
    },
    applyIncomingWorkspace(incoming) {
      const current = get().workspace;
      if (!current || current.project.id !== incoming.project.id) return;
      if (Date.parse(incoming.project.updatedAt) < Date.parse(current.project.updatedAt)) return;
      const merged = entitySync.overlayIncomingWorkspace(incoming);
      const keepDirtyState = queue.hasPending() || queue.hasErrors();
      set((cur) => ({
        workspace: merged,
        ...(keepDirtyState ? {} : { saveState: cur.saveState === "error" ? "error" : "saved" }),
      }));
    },

    ...createStudioSessionActions(client, get, set, guardFlush),
    editEpisodeScript(episodeId, scriptText) { entitySync.editEpisodeScript(episodeId, scriptText); },

    editShot(patch) {
      const ws = get().workspace;
      if (ws?.shots.find(shot => shot.id === patch.shotId)?.locked && patch.locked !== false) {
        flashToast("当前镜头已锁定，请先解锁后再编辑。");
        return;
      }
      if (ws && patch.selectedVideoTakeId) {
        try { assertVideoAdoption(ws, ws.project.id, patch.shotId, patch.selectedVideoTakeId); }
        catch (err) { flashToast(cleanIpcError(err, "切换候选版本失败")); return; }
      }
      entitySync.editShot(patch);
    },
    async selectTake(shotId, takeId, kind, options) {
      const ws = get().workspace;
      if (!ws) return;
      const session = studioSessionToken();
      const curShot = ws.shots.find((s) => s.id === shotId);
      const prevTakeId = kind === "video" ? curShot?.selectedVideoTakeId ?? null : kind === "speech" ? curShot?.selectedSpeechTakeId ?? null : curShot?.selectedImageTakeId ?? null;
      await runGuarded("切换候选版本失败", async () => {
        if (kind === "video") assertVideoAdoption(get().workspace, ws.project.id, shotId, takeId);
        const repairLock = kind === "video" && curShot && hasRepair(ws.project.id, curShot, ws.takes);
        if (repairLock && prevTakeId === takeId) return;
        const keepOriginalAudio = repairLock || options?.keepOriginalAudio;
        const fresh = await client.selectTake({ projectId: ws.project.id, shotId, takeId, kind, keepOriginalAudio, candidateTiming: options?.candidateTiming });
        if (!isCurrentStudioSession(session, ws.project.id)) return;
        get().applyIncomingWorkspace(fresh);
        useEditHistoryStore.getState().recordTakeSelect({ projectId: ws.project.id, shotId, takeKind: kind, beforeTakeId: prevTakeId, afterTakeId: takeId, beforeShot: curShot, afterShot: fresh.shots.find((shot) => shot.id === shotId) });
        if (kind === "video" && keepOriginalAudio) flashToast("已只换画面并保留原声（新画面底噪已自动静音）");
      });
    },
    async addSyntheticTake(shotId, kind, label) {
      const ws = get().workspace;
      if (!ws) return;
      const session = studioSessionToken();
      await runGuarded("新增候选版本失败", async () => {
        const fresh = await client.addSyntheticTake({ projectId: ws.project.id, shotId, kind, label });
        if (!isCurrentStudioSession(session, ws.project.id)) return;
        get().applyIncomingWorkspace(fresh);
        flashToast("已新增候选版本，请选择是否采用");
      });
    },
    editAsset(patch) { entitySync.editAsset(patch); },
    async importShotTake(shotId, kind, sourceFilePath, adoptImmediately = false, flowReturnEpisodeId) {
      const ws = get().workspace;
      if (!ws || !(await guardFlush())) return;
      const session = studioSessionToken();
      await runGuarded("导入本地素材失败", async () => {
        const res = await client.importShotTake({ projectId: ws.project.id, shotId, kind, sourceFilePath, adoptImmediately, ...(flowReturnEpisodeId ? { flowReturnEpisodeId } : {}) });
        if (!isCurrentStudioSession(session, ws.project.id)) return;
        if (res.ok && res.workspace) {
          if (adoptImmediately) recordImportedSelection(ws, res.workspace, shotId, kind);
          get().applyIncomingWorkspace(res.workspace);
        }
        flashToast(res.message);
      });
    },
    async exportCurrentEpisode(options) {
      const ws = get().workspace;
      const epId = get().activeEpisodeId ?? ws?.episodes[0]?.id;
      if (!ws || !epId || get().exporting || !(await guardFlush())) return;
      const session = studioSessionToken();
      const active = () => isCurrentStudioSession(session, ws.project.id);
      set({ exporting: true, lastExportResult: null, exportProgress: { percent: 2, stage: "准备导出", detail: "请选择 MP4 成片保存路径…" } });
      const progressId = crypto.randomUUID();
      const unsub = client.onExportProgress((ev) => { if (active() && ev.progressId === progressId) set({ exportProgress: ev }); });
      try {
        const v3Flags = (await import("./useExportV3Store")).useExportV3Store.getState();
        if (!active()) return;
        const res = await client.exportEpisodeVideo({
          progressId,
          projectId: ws.project.id,
          episodeId: epId,
          runQc: options?.runQc,
          exportMode: options?.exportMode,
          ...(v3Flags.projectId === ws.project.id && v3Flags.record ? v3Flags.record.options : {}),
          ...(options?.encoderPreference ? { encoderPreference: options.encoderPreference } : {}),
        });
        if (!active()) return;
        const refreshed = await client.openProject(ws.project.id).catch(() => null);
        if (!active()) return;
        if (refreshed) get().applyIncomingWorkspace(refreshed);
        set({ lastExportResult: res, exporting: false });
        if (!res.canceled) flashToast(res.message);
      } catch (err) {
        if (!active()) return;
        const msg = cleanIpcError(err, "导出失败");
        set({ exporting: false, lastExportResult: { ok: false, message: msg } });
        flashToast(msg);
      } finally {
        unsub();
      }
    },

    async revealPath(filePath) { await client.revealPathInFolder(filePath); },
    async exportArchive() {
      const ws = get().workspace;
      if (!ws || !(await guardFlush())) return;
      await runGuarded("导出工程备份包失败", async () => {
        const token = studioSessionToken();
        const res = await client.exportProjectArchive(ws.project.id);
        if (isCurrentStudioSession(token, ws.project.id)) flashToast(res.message);
      });
    },
    async importArchive() {
      const request = beginStudioOpen();
      try {
        const res = await client.importProjectArchive();
        if (!isLatestStudioOpen(request)) return { ok: false, canceled: true, message: "当前作品已切换" };
        if (res.ok && res.project) { enterWorkspace(res.project); await get().refreshProjects(); }
        if (isLatestStudioOpen(request) && !res.canceled) flashToast(res.message);
        return { ok: res.ok, canceled: res.canceled, message: res.message };
      } catch (err) {
        const message = `导入备份包失败：${cleanIpcError(err, "请检查备份包文件")}`;
        if (isLatestStudioOpen(request)) flashToast(message);
        return { ok: false, canceled: false, message };
      }
    },
    async cleanUnreferencedAssets(approved) {
      const ws = get().workspace;
      if (!ws || !(await guardFlush())) return;
      const token = studioSessionToken();
      const res = await client.cleanUnreferencedAssets(ws.project.id, approved);
      if (isCurrentStudioSession(token, ws.project.id)) flashToast(res.message);
    },
    async saveProvider(input) {
      try {
        const saved = await client.saveProviderConfig(input);
        set({ modelCenter: await client.getModelCenter() });
        flashToast(`已保存「${saved.name}」，请刷新目录并确认任务分配。`);
      } catch (err) {
        const cleanMsg = cleanIpcError(err, "保存厂家配置失败");
        flashToast(`保存厂家配置失败：${cleanMsg}`);
        throw new Error(cleanMsg);
      }
    },
    async deleteProvider(providerId) {
      await client.deleteProviderConfig(providerId);
      set({ modelCenter: await client.getModelCenter() });
      flashToast("已移除厂家配置");
    },
    async updateRouting(routing, revision, suggestions) {
      try { await client.updateModelRouting(routing, revision, suggestions); }
      catch (error) { set({ modelCenter: await client.getModelCenter() }); throw error; }
      set({ modelCenter: await client.getModelCenter() });
      flashToast("默认模型已更新");
    },
  };
});

useStudioStore.subscribe((state, previous) => {
  if (!state.workspace) return;
  if (state.workspace !== previous.workspace || state.activeStage !== previous.activeStage || state.activeEpisodeId !== previous.activeEpisodeId || state.activeShotId !== previous.activeShotId) {
    saveResumePosition(state.workspace, state.activeEpisodeId, state.activeShotId, state.activeStage);
  }
});
