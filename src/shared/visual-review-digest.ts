import { computeEpisodeExportSnapshotDigest, deterministicDigestHex } from "./studio-truth";
import type { ProjectWorkspace } from "./types/domain";
import type { ModelCenterSnapshot } from "./types/provider";

/** The persisted review is only current for the project, shot inputs and chosen vision destination. */
export function computeVisualReviewInputDigest(ws: ProjectWorkspace, shotId: string, models?: ModelCenterSnapshot | null): string {
  const shot = ws.shots.find((item) => item.id === shotId);
  if (!shot) return "";
  const binding = models?.routing.script ?? null;
  const provider = binding?.source === "provider" ? models?.providers.find((item) => item.id === binding.sourceId) : null;
  return deterministicDigestHex(JSON.stringify({
    episode: computeEpisodeExportSnapshotDigest(ws, shot.episodeId),
    shots: ws.shots.filter((item) => item.episodeId === shot.episodeId).map((item) => ({ id: item.id, title: item.title, sceneId: item.sceneId, visualPrompt: item.visualPrompt })),
    takes: ws.takes.filter((take) => ws.shots.some((item) => item.episodeId === shot.episodeId && item.id === take.shotId)).map((take) => ({ id: take.id, kind: take.kind, path: take.mediaPath, sha: take.mediaSha256 })),
    visualSpecs: (ws.visualSpecs ?? []).filter((item) => item.projectId === ws.project.id && ((item.scope === "project" && item.scopeId === ws.project.id) || (item.scope === "scene" && item.scopeId === shot.sceneId) || (item.scope === "shot" && item.scopeId === shot.id))),
    assets: ws.assets, binding,
    provider: provider ? { protocol: provider.protocol, baseUrl: provider.baseUrl, enabled: provider.enabled, hasSecret: provider.hasSecret, updatedAt: provider.updatedAt } : null,
  }));
}
