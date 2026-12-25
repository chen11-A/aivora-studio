import { create } from "zustand";
import type { ExportEpisodeResult, ExportProgressEvent, FfmpegStatus } from "../../shared/ipc-contract";
import type { AssetKind, CreateProjectInput, ProjectSummary, ProjectWorkspace, StageId, TakeKind, UpdateAssetInput, UpdateProjectSettingsInput, UpdateShotInput } from "../../shared/types/domain";
import type { ModelCenterSnapshot, ModelRouting, SaveProviderConfigInput } from "../../shared/types/provider";
import { getDesktopClient } from "../lib/desktop-client";
import { createPersistenceQueue, type SaveState } from "../lib/persistence-queue";
import { CAPABILITY_LABELS, computeAutoFillRouting } from "../lib/provider-auto-route";
import { createEntitySyncController } from "./studio-entity-sync";
import { useEditHistoryStore } from "./useEditHistoryStore";
import { recordImportedSelection } from "./import-shot-history";
import { discardFailedDrafts } from "./discard-failed-saves";
import { readResumePosition, saveResumePosition } from "./resume-position";
import { cancelPlayheadRestore, preparePlayheadRestore } from "./resume-playhead";
import { advanceStudioSession, beginStudioOpen, cleanIpcError, isCurrentStudioSession, isLatestStudioOpen, studioSessionToken } from "./studio-session";
export { studioSessionToken, isCurrentStudioSession } from "./studio-session";
const queue = createPersistenceQueue();
let toastSeq = 0;
export async function flushPendingSaves(): Promise<boolean> {
  const res = await queue.flushAll();
  return res.ok;
}
interface StudioStore {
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
  createProject: (input: CreateProjectInput) => Promise<void>;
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
  importShotTake: (shotId: string, kind: TakeKind, sourceFilePath?: string, adoptImmediately?: boolean) => Promise<void>;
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
  updateRouting: (routing: ModelRouting) => Promise<void>;
}
export const useStudioStore = create<StudioStore>((set, get) => {
  const client = getDesktopClient();
  const entitySync = createEntitySyncController({
    queue,
    client,
    getState: get,
    setState: set,
    onBeforeShotPatch: (info) => useEditHistoryStore.getState().recordShotPatch(info),
    formatError: cleanIpcError,
  });
  const flashToast = (message: string, durationMs = 3400) => {
    const id = ++toastSeq;
    set({ toast: message });
    setTimeout(() => {
      if (toastSeq === id) set({ toast: null });
    }, durationMs);
  };
  const guardFlush = async (): Promise<boolean> => {
    const res = await queue.flushAll();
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
    try {
      await fn();
    } catch (err) {
      flashToast(cleanIpcError(err, fallback));
    }
  };
  const enterWorkspace = (ws: ProjectWorkspace, restore = false) => {
    advanceStudioSession();
    useEditHistoryStore.getState().clear();
    entitySync.resetAllBuffers();
    queue.clearErrors();
    const firstEp = ws.episodes[0]?.id ?? null;
    const firstShot = ws.shots.find((s) => s.episodeId === firstEp)?.id ?? ws.shots[0]?.id ?? null;
    const saved = restore ? readResumePosition(ws) : null;
    preparePlayheadRestore(ws.project.id, saved?.episodeId ?? null, saved?.shotId ?? null, saved?.stage === "editor");
    set({ workspace: ws, activeStage: saved?.stage ?? "script", activeEpisodeId: saved?.episodeId ?? firstEp, activeShotId: saved ? saved.shotId : firstShot, navigationTarget: null, saveState: "saved", saveError: null });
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
      const [projects, modelCenter, info, ffmpegStatus] = await Promise.all([
        client.listProjects(),
        client.getModelCenter(),
        client.getAppInfo(),
        client.checkFfmpegStatus(),
      ]);
      set({ projects, modelCenter, sqliteEngine: info.sqliteEngine, appVersion: info.version, ffmpegStatus });
    },
    async refreshProjects() {
      const projects = await client.listProjects();
      set({ projects });
    },
    async createProject(input) {
      const request = beginStudioOpen();
      const ws = await client.createProject(input);
      if (!isLatestStudioOpen(request)) return;
      enterWorkspace(ws);
      await get().refreshProjects();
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
      const ws = await client.openProject(projectId);
      if (!isLatestStudioOpen(request)) return;
      enterWorkspace(ws, true);
    },
    async deleteProject(projectId) {
      await client.deleteProject(projectId);
      await get().refreshProjects();
      flashToast("作品已移除");
    },

    async returnHome() {
      if (!(await guardFlush())) return false;
      beginStudioOpen();
      advanceStudioSession();
      set({ workspace: null, activeEpisodeId: null, activeShotId: null, navigationTarget: null, lastExportResult: null });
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
      const firstShot = ws?.shots.find((s) => s.episodeId === episodeId)?.id ?? null;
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
      set({ saveState: "saving", saveError: null });
      const res = await queue.retryFailed();
      if (!res.ok) {
        set({ saveState: "error", saveError: `重试保存仍失败（${res.error.message}）` });
        return false;
      }
      set({ saveState: "saved", saveError: null });
      flashToast("已重新保存成功");
      return true;
    },

    discardFailedSaves() {
      return discardFailedDrafts({ workspace: get().workspace, currentWorkspace: () => get().workspace,
        reload: (id) => client.openProject(id), reset: entitySync.resetAllBuffers,
        clearErrors: () => queue.clearErrors(), set, formatError: (err) => cleanIpcError(err, "读取失败") });
    },
    applyIncomingWorkspace(incoming) {
      const current = get().workspace;
      if (!current || current.project.id !== incoming.project.id) return;
      const merged = entitySync.overlayIncomingWorkspace(incoming);
      const keepDirtyState = queue.hasPending() || queue.hasErrors();
      set((cur) => ({
        workspace: merged,
        ...(keepDirtyState ? {} : { saveState: cur.saveState === "error" ? "error" : "saved" }),
      }));
    },

    async createEpisode(title) {
      const ws = get().workspace;
      if (!ws || !(await guardFlush())) return;
      const ep = await client.createEpisode(ws.project.id, title);
      const fresh = await client.openProject(ws.project.id);
      set({ workspace: fresh, activeEpisodeId: ep.id, activeShotId: null });
      flashToast(`已新建「${ep.title}」`);
    },

    editEpisodeScript(episodeId, scriptText) { entitySync.editEpisodeScript(episodeId, scriptText); },

    async createAsset(input) {
      const ws = get().workspace;
      if (!ws) return;
      await client.createAsset({ projectId: ws.project.id, ...input });
      get().applyIncomingWorkspace(await client.openProject(ws.project.id));
      flashToast(`已添加「${input.name}」`);
    },

    async toggleAssetLock(assetId) {
      const ws = get().workspace;
      if (!ws) return;
      const updated = await client.toggleAssetLock(ws.project.id, assetId);
      set({ workspace: { ...ws, assets: ws.assets.map((a) => (a.id === assetId ? updated : a)) } });
    },

    async createShot(sceneId, beforeShotId) {
      const ws = get().workspace;
      const epId = get().activeEpisodeId;
      if (!ws || !epId || !(await guardFlush())) return;
      await runGuarded("新增镜头失败", async () => {
        const shot = await client.createShot({ projectId: ws.project.id, episodeId: epId, sceneId, beforeShotId });
        set({ workspace: await client.openProject(ws.project.id), activeShotId: shot.id });
      });
    },
    async moveShot(shotId, direction) {
      const ws = get().workspace;
      if (!ws || !(await guardFlush())) return;
      await runGuarded("调整镜头顺序失败", async () => {
        set({ workspace: await client.moveShot({ projectId: ws.project.id, shotId, direction }), activeShotId: shotId });
        useEditHistoryStore.getState().recordShotMove({ projectId: ws.project.id, shotId, direction });
      });
    },
    async deleteShot(shotId) {
      const ws = get().workspace; const epId = get().activeEpisodeId;
      if (!ws || !(await guardFlush())) return;
      await runGuarded("删除镜头失败", async () => {
        const fresh = await client.deleteShot({ projectId: ws.project.id, shotId });
        const nextShot = fresh.shots.filter((s) => s.episodeId === epId).sort((a, b) => a.orderIndex - b.orderIndex)[0]?.id ?? null;
        set({ workspace: fresh, activeShotId: nextShot });
      });
    },
    editShot(patch) { entitySync.editShot(patch); },
    async selectTake(shotId, takeId, kind, options) {
      const ws = get().workspace;
      if (!ws) return;
      const curShot = ws.shots.find((s) => s.id === shotId);
      const prevTakeId = kind === "video" ? curShot?.selectedVideoTakeId ?? null : kind === "speech" ? curShot?.selectedSpeechTakeId ?? null : curShot?.selectedImageTakeId ?? null;
      await runGuarded("切换候选版本失败", async () => {
        const fresh = await client.selectTake({ projectId: ws.project.id, shotId, takeId, kind, keepOriginalAudio: options?.keepOriginalAudio, candidateTiming: options?.candidateTiming });
        get().applyIncomingWorkspace(fresh);
        useEditHistoryStore.getState().recordTakeSelect({ projectId: ws.project.id, shotId, takeKind: kind, beforeTakeId: prevTakeId, afterTakeId: takeId, beforeShot: curShot, afterShot: fresh.shots.find((shot) => shot.id === shotId) });
        if (kind === "video" && options?.keepOriginalAudio) flashToast("已只换画面并保留原声（新画面底噪已自动静音）");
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
    async importAssetImage(assetId, sourceFilePath) {
      const ws = get().workspace;
      if (!ws || !(await guardFlush())) return;
      await runGuarded("导入定妆参考图失败", async () => {
        const res = await client.importAssetImage({ projectId: ws.project.id, assetId, sourceFilePath });
        if (res.ok && res.asset) set({ workspace: { ...ws, assets: ws.assets.map((a) => (a.id === assetId ? res.asset! : a)) }, saveState: "saved" });
        flashToast(res.message);
      });
    },
    async selectAssetCandidate(assetId, mediaPath) {
      const ws = get().workspace;
      if (!ws) return;
      await runGuarded("切换定妆参考图失败", async () => {
        const updated = await client.selectAssetCandidate({ projectId: ws.project.id, assetId, mediaPath });
        set({ workspace: { ...ws, assets: ws.assets.map((a) => (a.id === assetId ? updated : a)) }, saveState: "saved" });
        flashToast(`已将所选定妆图设为「${updated.name}」的已确认参考`);
      });
    },
    async importShotTake(shotId, kind, sourceFilePath, adoptImmediately = false) {
      const ws = get().workspace;
      if (!ws || !(await guardFlush())) return;
      const session = studioSessionToken();
      await runGuarded("导入本地素材失败", async () => {
        const res = await client.importShotTake({ projectId: ws.project.id, shotId, kind, sourceFilePath, adoptImmediately });
        if (!isCurrentStudioSession(session, ws.project.id)) return;
        if (res.ok && res.workspace) {
          if (adoptImmediately) recordImportedSelection(ws, res.workspace, shotId, kind);
          get().applyIncomingWorkspace(res.workspace);
        }
        flashToast(res.message);
      });
    },
    async importProjectBgm(sourceFilePath) {
      const ws = get().workspace;
      if (!ws || !(await guardFlush())) return;
      await runGuarded("导入背景音乐失败", async () => {
        const res = await client.importProjectBgm(ws.project.id, sourceFilePath);
        if (res.ok && res.workspace) set({ workspace: res.workspace, saveState: "saved" });
        flashToast(res.message);
      });
    },
    async clearProjectBgm() {
      const ws = get().workspace;
      if (!ws || !(await guardFlush())) return;
      await runGuarded("移除背景音乐失败", async () => {
        set({ workspace: await client.clearProjectBgm(ws.project.id), saveState: "saved" });
        flashToast("已移除背景音乐");
      });
    },

    async exportCurrentEpisode(options) {
      const ws = get().workspace;
      const epId = get().activeEpisodeId ?? ws?.episodes[0]?.id;
      if (!ws || !epId || get().exporting || !(await guardFlush())) return;
      set({ exporting: true, lastExportResult: null, exportProgress: { percent: 2, stage: "准备导出", detail: "请选择 MP4 成片保存路径…" } });
      const unsub = client.onExportProgress((ev) => set({ exportProgress: ev }));
      try {
        const v3Flags = (await import("./useExportV3Store")).useExportV3Store.getState();
        const res = await client.exportEpisodeVideo({
          projectId: ws.project.id,
          episodeId: epId,
          runQc: options?.runQc,
          exportMode: options?.exportMode,
          encoderPreference: options?.encoderPreference,
          aigcLabeling: v3Flags.aigcLabeling,
          autoRoomTone: v3Flags.autoRoomTone,
        });
        const refreshed = await client.openProject(ws.project.id).catch(() => null);
        set({ lastExportResult: res, exporting: false, ...(refreshed ? { workspace: refreshed } : {}) });
        if (!res.canceled) flashToast(res.message);
      } catch (err) {
        const msg = cleanIpcError(err, "导出失败");
        set({ exporting: false, lastExportResult: { ok: false, message: msg } });
        flashToast(msg);
      } finally {
        unsub();
      }
    },

    async revealPath(filePath) { await client.revealPathInFolder(filePath); },
    async updateProjectSettings(patch) {
      const ws = get().workspace;
      if (!ws) return;
      set({ workspace: await client.updateProjectSettings({ projectId: ws.project.id, ...patch }), saveState: "saved" });
    },
    async exportArchive() {
      const ws = get().workspace;
      if (!ws || !(await guardFlush())) return;
      await runGuarded("导出工程备份包失败", async () => {
        flashToast((await client.exportProjectArchive(ws.project.id)).message);
      });
    },
    async importArchive() {
      try {
        const res = await client.importProjectArchive();
        if (res.ok && res.project) { enterWorkspace(res.project); await get().refreshProjects(); }
        if (!res.canceled) flashToast(res.message);
        return { ok: res.ok, canceled: res.canceled, message: res.message };
      } catch (err) {
        const message = `导入备份包失败：${cleanIpcError(err, "请检查备份包文件")}`;
        flashToast(message);
        return { ok: false, canceled: false, message };
      }
    },
    async cleanUnreferencedAssets(approved) {
      const ws = get().workspace;
      if (!ws || !(await guardFlush())) return;
      flashToast((await client.cleanUnreferencedAssets(ws.project.id, approved)).message);
    },
    async saveProvider(input) {
      try {
        const saved = await client.saveProviderConfig(input);
        let mc = await client.getModelCenter();
        const { next, filledCaps } = computeAutoFillRouting(mc.routing, saved);
        if (filledCaps.length > 0) {
          await client.updateModelRouting(next);
          mc = await client.getModelCenter();
          flashToast(`已保存「${saved.name}」，并自动设为${filledCaps.map((c) => CAPABILITY_LABELS[c]).join("、")}默认模型`);
        } else {
          flashToast(`已保存「${saved.name}」`);
        }
        set({ modelCenter: mc });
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
    async updateRouting(routing) {
      await client.updateModelRouting(routing);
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
