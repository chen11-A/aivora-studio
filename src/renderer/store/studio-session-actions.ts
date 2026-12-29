import type { AivoraDesktopApi } from "../../shared/ipc-contract";
import type { Asset, ProjectWorkspace } from "../../shared/types/domain";
import { cleanIpcError, isCurrentStudioSession, studioSessionToken } from "./studio-session";
import { useEditHistoryStore } from "./useEditHistoryStore";
import type { StudioStore } from "./useStudioStore";

type Actions = Pick<StudioStore,
  "createEpisode" | "createAsset" | "toggleAssetLock" | "importAssetImage" | "selectAssetCandidate" |
  "createShot" | "moveShot" | "deleteShot" | "importProjectBgm" | "clearProjectBgm" | "updateProjectSettings"
>;

export function createStudioSessionActions(
  client: AivoraDesktopApi,
  get: () => StudioStore,
  set: (patch: Partial<StudioStore>) => void,
  guardFlush: () => Promise<boolean>,
): Actions {
  // Only intents for the same target supersede one another. Session tokens
  // also invalidate requests when the same project is reopened.
  const latest = new Map<string, symbol>();
  function capture(key: string) {
    const { workspace, activeEpisodeId, activeShotId } = get();
    if (!workspace) return null;
    const projectId = workspace.project.id;
    const session = studioSessionToken();
    const request = Symbol();
    latest.set(key, request);
    const active = () => latest.get(key) === request && isCurrentStudioSession(session, projectId);
    const sameSelection = () => active() && activeEpisodeId === get().activeEpisodeId && activeShotId === get().activeShotId;
    const flash = (message: string) => { if (active()) get().showToast(message); };
    async function guarded(fallback: string, action: () => Promise<void>) {
      try { await action(); }
      catch (error) { flash(cleanIpcError(error, fallback)); }
    }
    async function sync(snapshot?: ProjectWorkspace) {
      if (!active()) return false;
      // A full IPC response created before an intervening workspace update
      // can overwrite newer selections, newly imported takes or local edits.
      const fresh = snapshot && workspace === get().workspace ? snapshot : await client.openProject(projectId);
      if (!active() || fresh.project.id !== projectId) return false;
      const current = get().workspace!;
      if (Date.parse(fresh.project.updatedAt) < Date.parse(current.project.updatedAt)) return false;
      get().applyIncomingWorkspace(fresh);
      return active();
    }
    function patchAsset(id: string, asset: Asset, fields: Array<keyof Asset>) {
      if (!active() || asset.id !== id || asset.projectId !== projectId) return false;
      const current = get().workspace!;
      const row = current.assets.find((item) => item.id === id);
      if (!row || Date.parse(asset.updatedAt) < Date.parse(row.updatedAt)) return false;
      const changes = Object.fromEntries(fields.map((field) => [field, asset[field]]));
      const assets = current.assets.map((item) =>
        item.id === id ? { ...item, ...changes, updatedAt: asset.updatedAt } : item);
      get().applyIncomingWorkspace({ ...current, assets });
      return true;
    }
    return { projectId, activeEpisodeId, active, sameSelection, flash, guarded, sync, patchAsset };
  }

  return {
    async createEpisode(title) {
      const req = capture("episodes");
      if (!req || !(await guardFlush()) || !req.active()) return;
      const ep = await client.createEpisode(req.projectId, title);
      if (!(await req.sync())) return;
      if (req.sameSelection() && get().workspace?.episodes.some((e) => e.id === ep.id))
        set({ activeEpisodeId: ep.id, activeShotId: null });
      req.flash(`已新建「${ep.title}」`);
    },
    async createAsset(input) {
      const req = capture("assets");
      if (!req) return;
      await client.createAsset({ projectId: req.projectId, ...input });
      if (await req.sync()) req.flash(`已添加「${input.name}」`);
    },
    async toggleAssetLock(assetId) {
      const req = capture("lock:" + assetId);
      if (!req) return;
      await req.guarded("切换资产锁定失败", async () => {
        const updated = await client.toggleAssetLock(req.projectId, assetId);
        req.patchAsset(assetId, updated, ["lockedRef"]);
      });
    },
    async importAssetImage(assetId, sourceFilePath) {
      const req = capture("image:" + assetId);
      if (!req || !(await guardFlush()) || !req.active()) return;
      await req.guarded("导入定妆参考图失败", async () => {
        const res = await client.importAssetImage({ projectId: req.projectId, assetId, sourceFilePath });
        if (res.ok && res.asset && !req.patchAsset(assetId, res.asset, ["mediaPath", "mediaSha256", "candidatePaths"])) return;
        req.flash(res.message);
      });
    },
    async selectAssetCandidate(assetId, mediaPath) {
      const req = capture("image:" + assetId);
      if (!req) return;
      await req.guarded("切换定妆参考图失败", async () => {
        const updated = await client.selectAssetCandidate({ projectId: req.projectId, assetId, mediaPath });
        if (req.patchAsset(assetId, updated, ["mediaPath", "mediaSha256", "lockedRef"]))
          req.flash(`已将所选定妆图设为「${updated.name}」的已确认参考`);
      });
    },
    async createShot(sceneId, beforeShotId) {
      const req = capture("shots:" + get().activeEpisodeId);
      const episodeId = req?.activeEpisodeId;
      if (!req || !episodeId || !(await guardFlush()) || !req.active()) return;
      await req.guarded("新增镜头失败", async () => {
        const shot = await client.createShot({ projectId: req.projectId, episodeId, sceneId, beforeShotId });
        if (await req.sync() && req.sameSelection() && get().workspace?.shots.some((s) => s.id === shot.id && s.episodeId === episodeId))
          set({ activeShotId: shot.id });
      });
    },
    async moveShot(shotId, direction) {
      const req = capture("shots:" + get().activeEpisodeId);
      if (!req || !(await guardFlush()) || !req.active()) return;
      await req.guarded("调整镜头顺序失败", async () => {
        const input = { projectId: req.projectId, shotId, direction };
        if (!(await req.sync(await client.moveShot(input))) || !req.active()) return;
        const shot = get().workspace?.shots.find((s) => s.id === shotId);
        if (!shot) return;
        if (req.sameSelection() && shot.episodeId === req.activeEpisodeId) set({ activeShotId: shotId });
        useEditHistoryStore.getState().recordShotMove(input);
      });
    },
    async deleteShot(shotId) {
      const req = capture("shots:" + get().activeEpisodeId);
      if (!req || !(await guardFlush()) || !req.active()) return;
      await req.guarded("删除镜头失败", async () => {
        const fresh = await client.deleteShot({ projectId: req.projectId, shotId });
        if (!(await req.sync(fresh)) || !req.active() || get().activeShotId !== shotId) return;
        const next = get().workspace!.shots.filter((s) => s.episodeId === get().activeEpisodeId)
          .sort((a, b) => a.orderIndex - b.orderIndex)[0];
        set({ activeShotId: next?.id ?? null });
      });
    },
    async importProjectBgm(sourceFilePath) {
      const req = capture("bgm");
      if (!req || !(await guardFlush()) || !req.active()) return;
      await req.guarded("导入背景音乐失败", async () => {
        const res = await client.importProjectBgm(req.projectId, sourceFilePath);
        if (res.ok && res.workspace && !(await req.sync(res.workspace))) return;
        req.flash(res.message);
      });
    },
    async clearProjectBgm() {
      const req = capture("bgm");
      if (!req || !(await guardFlush()) || !req.active()) return;
      await req.guarded("移除背景音乐失败", async () => {
        if (await req.sync(await client.clearProjectBgm(req.projectId))) req.flash("已移除背景音乐");
      });
    },
    async updateProjectSettings(patch) {
      const req = capture("settings");
      if (req) await req.sync(await client.updateProjectSettings({ projectId: req.projectId, ...patch }));
    },
  };
}
