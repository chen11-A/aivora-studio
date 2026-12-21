import type {
  ProjectWorkspace,
  UpdateAssetInput,
  UpdateShotInput,
} from "../../shared/types/domain";

export type ShotOptimisticPatch = Omit<UpdateShotInput, "projectId">;
export type AssetOptimisticPatch = Omit<UpdateAssetInput, "projectId">;

export type OptimisticPatchBuffers = {
  pendingShotPatches: ReadonlyMap<string, ShotOptimisticPatch>;
  lastShotPayloads: ReadonlyMap<string, ShotOptimisticPatch>;
  pendingAssetPatches: ReadonlyMap<string, AssetOptimisticPatch>;
  lastAssetPayloads: ReadonlyMap<string, AssetOptimisticPatch>;
  pendingEpisodeScripts: ReadonlyMap<string, string>;
  lastEpisodeScripts: ReadonlyMap<string, string>;
};

/**
 * Overlays any in-flight or unacknowledged optimistic user edits (script typing, shot dialogue/prompt/trim,
 * asset description/variants) onto an incoming `ProjectWorkspace` snapshot returned by background polling,
 * take completion, or MCP external sync so background refreshes NEVER wipe out active user typing.
 */
export function overlayPendingOptimisticPatches(
  incoming: ProjectWorkspace,
  buffers: OptimisticPatchBuffers,
): ProjectWorkspace {
  const hasEpDirty =
    buffers.pendingEpisodeScripts.size > 0 || buffers.lastEpisodeScripts.size > 0;
  const hasShotDirty =
    buffers.pendingShotPatches.size > 0 || buffers.lastShotPayloads.size > 0;
  const hasAssetDirty =
    buffers.pendingAssetPatches.size > 0 || buffers.lastAssetPayloads.size > 0;

  if (!hasEpDirty && !hasShotDirty && !hasAssetDirty) return incoming;

  const episodes = hasEpDirty
    ? incoming.episodes.map((ep) => {
        const dirtyText =
          buffers.pendingEpisodeScripts.get(ep.id) ?? buffers.lastEpisodeScripts.get(ep.id);
        return dirtyText !== undefined ? { ...ep, scriptText: dirtyText } : ep;
      })
    : incoming.episodes;

  const shots = hasShotDirty
    ? incoming.shots.map((sh) => {
        const inFlight = buffers.lastShotPayloads.get(sh.id);
        const queued = buffers.pendingShotPatches.get(sh.id);
        if (!inFlight && !queued) return sh;
        const merged = { ...(inFlight ?? {}), ...(queued ?? {}) };
        const { shotId: _ignore, ...fields } = merged;
        void _ignore;
        return { ...sh, ...fields };
      })
    : incoming.shots;

  const assets = hasAssetDirty
    ? incoming.assets.map((as) => {
        const inFlight = buffers.lastAssetPayloads.get(as.id);
        const queued = buffers.pendingAssetPatches.get(as.id);
        if (!inFlight && !queued) return as;
        const merged = { ...(inFlight ?? {}), ...(queued ?? {}) };
        const { assetId: _ignore, ...fields } = merged;
        void _ignore;
        return { ...as, ...fields };
      })
    : incoming.assets;

  return {
    ...incoming,
    episodes,
    shots,
    assets,
  };
}
