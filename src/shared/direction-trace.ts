import type { Job, ProjectWorkspace, Shot } from "./types/domain";
import type { ShotPerformanceSheet } from "./types/performance-sheet";
import type { SpatialRenderPass } from "./types/spatial-stage";
import { publishedUses } from "./delivery-learning";
import { sourceWindows, type SourceSpan } from "./retake-credit";

type Technique = NonNullable<ShotPerformanceSheet["technique"]>;
export type DirectionTrace = {
  eventId?: string;
  purpose?: Technique["purpose"];
  backdrop?: "card_25d" | "depth_mesh" | "glb_model" | "gaussian_splat";
  actors: number;
  renderPass?: SpatialRenderPass;
};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const sha = /^[a-f0-9]{64}$/i;

// Local provenance only. Do not add references, lesson text or identifiers to the provider request.
export function directionTrace(ws: ProjectWorkspace, shot: Shot, used?: boolean): DirectionTrace | undefined {
  const t = used && shot.performanceSheet?.technique;
  const event = t && t.projectId === ws.project.id && t.shotId === shot.id && t.eventId && uuid.test(t.eventId)
    ? { eventId: t.eventId, purpose: t.purpose } : undefined;
  const layout = shot.spatialBlocking;
  if (!layout && !event) return;
  const scene = layout && ws.scenes.find(s => s.id === shot.sceneId && s.episodeId === shot.episodeId);
  const world = scene && (ws.assets.find(a => a.id === scene.locationAssetId && a.kind === "scene") ??
    ws.assets.find(a => a.kind === "scene" && shot.characterAssetIds.includes(a.id)))?.spatialWorld;
  return { ...event, actors: layout?.actors.length ?? 0, backdrop: world?.backdropMode, renderPass: layout?.renderPass };
}

export function spatialRoles(trace: DirectionTrace) {
  const roles: string[] = [];
  if (trace.backdrop === "card_25d") roles.push("平面场景板");
  if (trace.backdrop === "depth_mesh") roles.push("单图深度浮雕");
  if (trace.backdrop === "glb_model") roles.push("三维网格");
  if (trace.backdrop === "gaussian_splat") roles.push("简化点云");
  if (trace.actors > 0) roles.push("动作代理 " + trace.actors + " 个");
  if (trace.renderPass) {
    const passLabel =
      trace.renderPass === "depth" ? "深度预览"
        : trace.renderPass === "openpose" ? "OpenPose 骨架"
          : trace.renderPass === "canny" ? "Canny 线稿"
            : trace.renderPass === "clay_color" ? "灰模预览"
              : "底板合成预览";
    roles.push(passLabel);
  }
  return roles;
}

const names = { prop: "道具", reaction: "反应", glance: "视线", animation: "姿态", sound: "声音" };
function originFor(ws: ProjectWorkspace, job: Job, shot: Shot) {
  if (job.kind !== "video" || job.projectId !== ws.project.id || job.shotId !== shot.id ||
    !sha.test(job.inputSha256)) return;
  try {
    const snap = JSON.parse(job.providerSnapshot);
    const origin = snap?.taskOrigin, control = snap?.controlPlan;
    const t = control?.direction as DirectionTrace | undefined;
    if (origin?.projectId !== ws.project.id || origin.shotId !== shot.id || origin.episodeId !== shot.episodeId ||
        origin.kind !== "video" || !t || typeof t.eventId !== "string" || !uuid.test(t.eventId) ||
        !t.purpose || !Object.hasOwn(names, t.purpose) || !sha.test(control?.prompt ?? "")) return;
    return { id: t.eventId, name: names[t.purpose], live: t.eventId === shot.performanceSheet?.technique?.eventId,
      spatial: spatialRoles(t), promptSha: String(control.prompt) };
  } catch { return; }
}

// Reselecting a different version changes today's status, never the evidence on a prior export.
export function directionHistory(ws: ProjectWorkspace) {
  const shots = new Map(ws.shots.map(s => [s.id, s]));
  const versions = new Map<string, typeof ws.takes>();
  const published = publishedUses(ws);
  const byId = new Map(ws.takes.map(t => [t.id, t]));
  const contributions = new Map<string, SourceSpan[]>();
  for (const [shotId, use] of published) {
    if (shots.get(shotId)?.episodeId !== use.episodeId) continue;
    for (const span of sourceWindows(ws.project.id, use.item, byId)) {
      const previous = contributions.get(span.source) ?? [];
      previous.push(span);
      contributions.set(span.source, previous);
    }
  }
  for (const t of ws.takes) {
    if (!t.jobId || t.kind !== "video") continue;
    const group = versions.get(t.jobId) ?? [];
    group.push(t);
    versions.set(t.jobId, group);
  }
  return (ws.jobs ?? []).flatMap(job => {
    const shot = job.shotId && shots.get(job.shotId);
    if (!shot) return [];
    const origin = originFor(ws, job, shot);
    if (!origin) return [];
    const candidates = versions.get(job.id);
    const t = candidates?.length === 1 && job.status === "succeeded" ? candidates[0] : undefined;
    const take = t && t.shotId === shot.id && sha.test(t.mediaSha256 ?? "") ? t : undefined;
    const entry = published.get(shot.id);
    const u = entry?.item;
    const clip = take && entry?.episodeId === shot.episodeId && u && u.takeId === take.id && u.hash === take.mediaSha256 &&
      u.from >= 0 && u.to > u.from && u.rate > 0 && u.end > u.start ? u : undefined;
    return [{ ...origin, shot: shot.title, job: job.id, taskAccepted: !!job.remoteTaskId,
      version: take?.versionNumber, selected: !!take && take.id === shot.selectedVideoTakeId,
      pieces: take ? contributions.get(take.id) : undefined,
      declined: take?.rejected || take?.candidateReview?.blocked, clip }];
  });
}
