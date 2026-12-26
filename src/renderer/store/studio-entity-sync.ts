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

type EditBasis = Record<string, unknown>;
export interface EntitySyncClient {
  updateEpisode(input: UpdateEpisodeInput): Promise<Episode>;
  updateShot(input: UpdateShotInput & { expectedFields?: EditBasis }): Promise<Shot>;
  updateAsset(input: UpdateAssetInput & { expectedFields?: EditBasis }): Promise<Asset>;
}

export type EntitySyncStoreSlice = {
  workspace: ProjectWorkspace | null;
  saveState: SaveState;
  saveError: string | null;
};

type Entity = Shot | Asset | Episode;

function newer(a: Entity, b: Entity) {
  return Date.parse(a.updatedAt) > Date.parse(b.updatedAt);
}

function preferNewerRows<T extends Entity>(current: T[], incoming: T[]): T[] {
  if (current === incoming) return current;
  const previous = new Map(current.map((row) => [row.id, row]));
  return incoming.map((row) => {
    const old = previous.get(row.id);
    return old && newer(old, row) ? old : row;
  });
}

// Preserve simultaneous changes (e.g. locking an asset during a description write)
// while still applying server normalization such as derived speaker and trim values.
function mergeReceipt<T extends Entity>(rows: T[], base: T | undefined, saved: T) {
  return rows.map((row) => {
    if (!base || row.id !== base.id || saved.id !== row.id || newer(row, saved)) return row;
    if (row === base) return { ...row, ...saved };
    const result = { ...row };
    for (const field of Object.keys(saved) as Array<keyof T>) {
      if (Object.is(row[field], base[field])) result[field] = saved[field];
    }
    return result;
  });
}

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

  // The first pre-edit value stays frozen through retries, including MCP refreshes.
  const bases = new Map<string, EditBasis>();
  function remember(key: string, row: Entity | undefined, fields: object) {
    const base = bases.get(key) ?? {};
    for (const field of Object.keys(fields)) {
      if (!Object.hasOwn(base, field)) base[field] = row ? Reflect.get(row, field) ?? null : null;
    }
    bases.set(key, base);
  }

  let generation = 0;
  let latestSaveError: string | null = null;

  const resetAllBuffers = () => {
    generation += 1;
    bases.clear();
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
    if (!cur || cur.project.id !== incoming.project.id) return incoming;
    const fresh = {
      ...incoming,
      episodes: preferNewerRows(cur.episodes, incoming.episodes),
      shots: preferNewerRows(cur.shots, incoming.shots),
      assets: preferNewerRows(cur.assets, incoming.assets),
    };
    return overlayPendingOptimisticPatches(fresh, {
      pendingShotPatches,
      lastShotPayloads,
      pendingAssetPatches,
      lastAssetPayloads,
      pendingEpisodeScripts,
      lastEpisodeScripts,
    });
  };

  // retryFailed replays the task, not the original enqueue promise. Every
  // successful attempt must acknowledge its own payload inside that task.
  function persist<P, T extends Entity>(
    projectId: string, key: string, id: string, fallback: string,
    pending: Map<string, P>, unconfirmed: Map<string, P>,
    combine: (previous: P | undefined, next: P) => P,
    rows: (workspace: ProjectWorkspace) => T[],
    write: (payload: P, expectedFields: EditBasis) => Promise<T>,
    update: (workspace: ProjectWorkspace, saved: T[]) => ProjectWorkspace,
    acknowledge?: (payload: P, expected: EditBasis, saved: T) => void,
  ) {
    const token = generation;
    const active = () => token === generation && getState().workspace?.project.id === projectId;
    void queue.enqueueLatest(JSON.stringify([token, projectId, key]), async () => {
      if (!active()) return;
      const previous = unconfirmed.get(id);
      const next = pending.get(id);
      // A newer save may already have drained both maps before a queued retry.
      const payload = next === undefined ? previous : combine(previous, next);
      if (payload === undefined) return;
      pending.delete(id);
      unconfirmed.set(id, payload);
      const base = rows(getState().workspace!).find((row) => row.id === id);
      const expected = { ...bases.get(key) };
      let saved: T;
      try {
        saved = await write(payload, expected);
        if (!saved || saved.id !== id) throw new Error("保存回执与编辑对象不符，请重读或重试");
      } catch (error) {
        if (active()) throw error;
        return;
      }
      if (!active() || unconfirmed.get(id) !== payload) return;
      acknowledge?.(payload, expected, saved);
      unconfirmed.delete(id);
      const waiting = pending.get(id);
      const basis = bases.get(key);
      if (waiting === undefined) bases.delete(key);
      else if (basis) {
        for (const field of Object.keys(expected)) {
          if (typeof waiting === "string" || Object.hasOwn(waiting as object, field)) {
            basis[field] = Reflect.get(saved, field) ?? null;
          } else delete basis[field];
        }
      }
      const current = getState().workspace!;
      const refreshed = update(current, mergeReceipt(rows(current), base, saved));
      setState({ workspace: overlayIncomingWorkspace(refreshed) });
    }).then(() => {
      if (active()) setState(resolveSettledSaveSlice());
    }).catch((err: unknown) => {
      if (!active()) return;
      latestSaveError = toErrMsg(err, fallback);
      setState({ saveState: "error", saveError: latestSaveError });
    });
  }

  const editEpisodeScript = (episodeId: string, scriptText: string) => {
    const ws = getState().workspace;
    if (!ws) return;
    const projectId = ws.project.id;
    const key = `episode:${episodeId}`;
    remember(key, ws.episodes.find(ep => ep.id === episodeId), { scriptText });
    pendingEpisodeScripts.set(episodeId, scriptText);
    setState({
      saveState: "saving",
      saveError: null,
      workspace: {
        ...ws,
        episodes: ws.episodes.map((ep) => (ep.id === episodeId ? { ...ep, scriptText } : ep)),
      },
    });
    persist(projectId, key, episodeId, "剧本写入失败", pendingEpisodeScripts, lastEpisodeScripts,
      (_, next) => next, (current) => current.episodes,
      (text, expected) => client.updateEpisode({ projectId, episodeId, scriptText: text, expectedScriptText: expected.scriptText as string }),
      (current, episodes) => ({ ...current, episodes }));
  };

  const editShot = (patch: ShotPatch) => {
    const ws = getState().workspace;
    if (!ws) return;
    const projectId = ws.project.id;
    const { shotId, ...fields } = patch;
    const key = `shot:${shotId}`;
    const prevShot = ws.shots.find((s) => s.id === shotId);
    remember(key, prevShot, fields);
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

    persist(projectId, key, shotId, "镜头写入失败", pendingShotPatches, lastShotPayloads,
      (previous, next) => ({ ...previous, ...next }), (current) => current.shots,
      (payload, expectedFields) => client.updateShot({ projectId, ...payload, expectedFields }),
      (current, shots) => ({ ...current, shots }),
      (payload, expected, saved) => {
        if (!prevShot) return;
        const before = { ...prevShot }, after = { ...payload };
        for (const field of Object.keys(payload)) {
          if (field === "shotId") continue;
          if (Object.hasOwn(expected, field)) Reflect.set(before, field, expected[field]);
          if (Object.hasOwn(saved, field)) Reflect.set(after, field, Reflect.get(saved, field));
        }
        onBeforeShotPatch?.({ projectId, prevShot: before, patch: after });
      });
  };

  const editAsset = (patch: AssetPatch) => {
    const ws = getState().workspace;
    if (!ws) return;
    const projectId = ws.project.id;
    const { assetId, ...fields } = patch;
    const key = `asset:${assetId}`;
    remember(key, ws.assets.find(asset => asset.id === assetId), fields);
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

    persist(projectId, key, assetId, "资产写入失败", pendingAssetPatches, lastAssetPayloads,
      (previous, next) => ({ ...previous, ...next }), (current) => current.assets,
      (payload, expectedFields) => client.updateAsset({ projectId, ...payload, expectedFields }),
      (current, assets) => ({ ...current, assets }));
  };

  return {
    editEpisodeScript,
    editShot,
    editAsset,
    resetAllBuffers,
    overlayIncomingWorkspace,
  };
}
