import type { PersistenceQueue, SaveState } from "../lib/persistence-queue";
import type {
  Asset,
  Episode,
  ProjectWorkspace,
  Shot,
  UpdateAssetInput,
  UpdateEpisodeInput,
  UpdateShotInput,
} from "../../shared/types/domain";
import { overlayPendingOptimisticPatches } from "./workspace-optimistic-merge";

type ShotPatch = Omit<UpdateShotInput, "projectId">;
type AssetPatch = Omit<UpdateAssetInput, "projectId">;

export interface EntitySyncClient {
  updateEpisode(input: UpdateEpisodeInput): Promise<Episode>;
  updateShot(input: UpdateShotInput): Promise<Shot>;
  updateAsset(input: UpdateAssetInput): Promise<Asset>;
}

export type EntitySyncStoreSlice = {
  workspace: ProjectWorkspace | null;
  saveState: SaveState;
  saveError: string | null;
};

export function createEntitySyncController(params: {
  queue: PersistenceQueue;
  client: EntitySyncClient;
  getState: () => EntitySyncStoreSlice;
  setState: (
    partial:
      | Partial<EntitySyncStoreSlice>
      | ((state: EntitySyncStoreSlice) => Partial<EntitySyncStoreSlice>),
  ) => void;
  onBeforeShotPatch?: (info: { projectId: string; prevShot: Shot; patch: ShotPatch }) => void;
  formatError?: (err: unknown, fallback: string) => string;
}) {
  const { queue, client, getState, setState, onBeforeShotPatch, formatError } = params;
  const toErrMsg = (err: unknown, fallback: string) =>
    formatError ? formatError(err, fallback) : err instanceof Error ? err.message : fallback;

  const pendingShotPatches = new Map<string, ShotPatch>();
  const lastShotPayloads = new Map<string, ShotPatch>();
  const pendingAssetPatches = new Map<string, AssetPatch>();
  const lastAssetPayloads = new Map<string, AssetPatch>();
  const pendingEpisodeScripts = new Map<string, string>();
  const lastEpisodeScripts = new Map<string, string>();

  let latestSaveError: string | null = null;

  const resetAllBuffers = () => {
    pendingShotPatches.clear();
    lastShotPayloads.clear();
    pendingAssetPatches.clear();
    lastAssetPayloads.clear();
    pendingEpisodeScripts.clear();
    lastEpisodeScripts.clear();
    latestSaveError = null;
  };

  const resolveSettledSaveSlice = (): Partial<EntitySyncStoreSlice> => {
    if (queue.hasPending()) return {};
    if (queue.hasErrors?.() ?? false) {
      return {
        saveState: "error",
        saveError: latestSaveError ?? getState().saveError ?? "部分修改保存失败，请点击重试",
      };
    }
    latestSaveError = null;
    return { saveState: "saved", saveError: null };
  };

  const overlayIncomingWorkspace = (incoming: ProjectWorkspace): ProjectWorkspace => {
    const cur = getState().workspace;
    if (cur && cur.project.id !== incoming.project.id) return incoming;
    return overlayPendingOptimisticPatches(incoming, {
      pendingShotPatches,
      lastShotPayloads,
      pendingAssetPatches,
      lastAssetPayloads,
      pendingEpisodeScripts,
      lastEpisodeScripts,
    });
  };

  const editEpisodeScript = (episodeId: string, scriptText: string) => {
    const ws = getState().workspace;
    if (!ws) return;
    const projectId = ws.project.id;
    const key = `episode:${episodeId}`;
    pendingEpisodeScripts.set(episodeId, scriptText);
    setState({
      saveState: "saving",
      saveError: null,
      workspace: {
        ...ws,
        episodes: ws.episodes.map((ep) => (ep.id === episodeId ? { ...ep, scriptText } : ep)),
      },
    });
    void queue
      .enqueueLatest(key, () => {
        const nextText = pendingEpisodeScripts.get(episodeId);
        pendingEpisodeScripts.delete(episodeId);
        if (nextText !== undefined) lastEpisodeScripts.set(episodeId, nextText);
        const toSend = nextText ?? lastEpisodeScripts.get(episodeId) ?? scriptText;
        return client.updateEpisode({ projectId, episodeId, scriptText: toSend });
      })
      .then((savedEp) => {
        lastEpisodeScripts.delete(episodeId);
        setState((cur) => {
          const canSync =
            cur.workspace?.project.id === projectId &&
            !pendingEpisodeScripts.has(episodeId) &&
            !queue.hasPendingKey(key);
          return {
            ...(canSync && cur.workspace && savedEp && typeof savedEp === "object" && "id" in savedEp
              ? {
                  workspace: {
                    ...cur.workspace,
                    episodes: cur.workspace.episodes.map((ep) =>
                      ep.id === savedEp.id ? { ...ep, ...savedEp } : ep,
                    ),
                  },
                }
              : {}),
            ...resolveSettledSaveSlice(),
          };
        });
      })
      .catch((err: unknown) => {
        latestSaveError = toErrMsg(err, "剧本写入失败");
        setState({ saveState: "error", saveError: latestSaveError });
      });
  };

  const editShot = (patch: ShotPatch) => {
    const ws = getState().workspace;
    if (!ws) return;
    const projectId = ws.project.id;
    const { shotId, ...fields } = patch;
    const key = `shot:${shotId}`;
    const prevShot = ws.shots.find((s) => s.id === shotId);
    if (prevShot) onBeforeShotPatch?.({ projectId, prevShot, patch });
    const prevMerged = pendingShotPatches.get(shotId);
    pendingShotPatches.set(shotId, prevMerged ? { ...prevMerged, ...patch } : { ...patch });

    setState({
      saveState: "saving",
      saveError: null,
      workspace: {
        ...ws,
        shots: ws.shots.map((s) => (s.id === shotId ? { ...s, ...fields } : s)),
      },
    });

    void queue
      .enqueueLatest(key, () => {
        const merged = pendingShotPatches.get(shotId);
        pendingShotPatches.delete(shotId);
        const prevDirty = lastShotPayloads.get(shotId);
        const combined = merged ? { ...(prevDirty ?? {}), ...merged } : (prevDirty ?? patch);
        lastShotPayloads.set(shotId, combined);
        return client.updateShot({ projectId, ...combined });
      })
      .then((savedShot) => {
        lastShotPayloads.delete(shotId);
        setState((cur) => {
          const canSync =
            cur.workspace?.project.id === projectId &&
            !pendingShotPatches.has(shotId) &&
            !queue.hasPendingKey(key);
          return {
            ...(canSync && cur.workspace && savedShot && typeof savedShot === "object" && "id" in savedShot
              ? {
                  workspace: {
                    ...cur.workspace,
                    shots: cur.workspace.shots.map((s) => (s.id === savedShot.id ? savedShot : s)),
                  },
                }
              : {}),
            ...resolveSettledSaveSlice(),
          };
        });
      })
      .catch((err: unknown) => {
        latestSaveError = toErrMsg(err, "镜头写入失败");
        setState({ saveState: "error", saveError: latestSaveError });
      });
  };

  const editAsset = (patch: AssetPatch) => {
    const ws = getState().workspace;
    if (!ws) return;
    const projectId = ws.project.id;
    const { assetId, ...fields } = patch;
    const key = `asset:${assetId}`;
    const prevMerged = pendingAssetPatches.get(assetId);
    pendingAssetPatches.set(assetId, prevMerged ? { ...prevMerged, ...patch } : { ...patch });

    setState({
      saveState: "saving",
      saveError: null,
      workspace: {
        ...ws,
        assets: ws.assets.map((a) => (a.id === assetId ? { ...a, ...fields } : a)),
      },
    });

    void queue
      .enqueueLatest(key, () => {
        const merged = pendingAssetPatches.get(assetId);
        pendingAssetPatches.delete(assetId);
        const prevDirty = lastAssetPayloads.get(assetId);
        const combined = merged ? { ...(prevDirty ?? {}), ...merged } : (prevDirty ?? patch);
        lastAssetPayloads.set(assetId, combined);
        return client.updateAsset({ projectId, ...combined });
      })
      .then((savedAsset) => {
        lastAssetPayloads.delete(assetId);
        setState((cur) => {
          const canSync =
            cur.workspace?.project.id === projectId &&
            !pendingAssetPatches.has(assetId) &&
            !queue.hasPendingKey(key);
          return {
            ...(canSync && cur.workspace && savedAsset && typeof savedAsset === "object" && "id" in savedAsset
              ? {
                  workspace: {
                    ...cur.workspace,
                    assets: cur.workspace.assets.map((a) => (a.id === savedAsset.id ? savedAsset : a)),
                  },
                }
              : {}),
            ...resolveSettledSaveSlice(),
          };
        });
      })
      .catch((err: unknown) => {
        latestSaveError = toErrMsg(err, "资产写入失败");
        setState({ saveState: "error", saveError: latestSaveError });
      });
  };

  return {
    editEpisodeScript,
    editShot,
    editAsset,
    resetAllBuffers,
    overlayIncomingWorkspace,
  };
}
