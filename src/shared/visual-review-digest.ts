import { computeEpisodeExportSnapshotDigest, deterministicDigestHex } from "./studio-truth";
import type { ProjectWorkspace } from "./types/domain";
import type { ModelCenterSnapshot } from "./types/provider";

/**
 * Computes a deterministic digest binding a shot's visual review to its exact inputs:
 * episode export snapshot, shot title/prompt/dialogue/trims/selection, takes (ids/paths/SHA-256),
 * assets, and chosen vision destination. Any change marks the persisted review stale ("已过期").
 */
export function computeVisualReviewInputDigest(
  ws: ProjectWorkspace,
  shotId: string,
  models?: ModelCenterSnapshot | null,
): string {
  const shot = ws.shots.find((item) => item.id === shotId);
  if (!shot) return "";
  const binding = models?.routing.script ?? null;
  const provider =
    binding?.source === "provider"
      ? models?.providers.find((item) => item.id === binding.sourceId) ?? null
      : null;
  const epShots = ws.shots
    .filter((item) => item.episodeId === shot.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const epShotIds = new Set(epShots.map((item) => item.id));
  return deterministicDigestHex(
    JSON.stringify({
      episode: computeEpisodeExportSnapshotDigest(ws, shot.episodeId),
      shots: epShots.map((item) => ({
        id: item.id,
        title: item.title,
        sceneId: item.sceneId,
        visualPrompt: item.visualPrompt,
        dialogue: item.dialogue,
        subtitle: item.subtitle,
        durationSec: item.durationSec,
        trimInSec: item.trimInSec,
        trimOutSec: item.trimOutSec,
        playbackRate: item.playbackRate ?? 1,
        selectedVideoTakeId: item.selectedVideoTakeId,
        selectedImageTakeId: item.selectedImageTakeId,
      })),
      takes: ws.takes
        .filter((take) => epShotIds.has(take.shotId))
        .map((take) => ({
          id: take.id,
          shotId: take.shotId,
          kind: take.kind,
          path: take.mediaPath,
          sha: take.mediaSha256,
          isSelected: take.isSelected,
        })),
      assets: ws.assets,
      binding,
      provider: provider
        ? {
            protocol: provider.protocol,
            baseUrl: provider.baseUrl,
            enabled: provider.enabled,
            hasSecret: provider.hasSecret,
            updatedAt: provider.updatedAt,
          }
        : null,
    }),
  );
}
