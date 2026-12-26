import { z } from "zod";
import { resolveShotTrimWindow } from "./media-selection";
import type { Shot, ProjectWorkspace } from "./types/domain";

const coordinate = z.number().min(0).max(1);
export type PagePoint = [number, number];

export function validPage(points: PagePoint[]): boolean {
  if (points.length !== 4) return false;
  return points.every(([x, y], i) => {
    const [u,v] = points[(i+1)%4]!;
    const [s,t] = points[(i+2)%4]!;
    return (u-x)*(t-y)-(v-y)*(s-x) > 0.001;
  });
}

const corners = z.array(z.tuple([coordinate,coordinate])).length(4).refine(validPage);
const digest = z.string().regex(/^[a-f0-9]{64}$/i);

export const REVIEW_PHASES = ["入镜", "夹紧", "平移", "停留"] as const;
export const PageAlignmentSchema = z.object({
  shotId: z.string().min(1).max(120),
  takeId: z.string().min(1).max(120),
  mediaSha256: digest,
  basis: digest,
  mirrored: z.boolean(),
  phase: z.enum(REVIEW_PHASES),
  // Optional real-frame points: finger pad, first and second end of the retaining page edge.
  witnesses: z.array(z.tuple([coordinate, coordinate])).max(3),
  preserveThrough: z.boolean(),
  previewSec: z.number().min(0).max(30),
  sourceSec: z.number().min(0).max(120),
  stageAspect: z.number().positive().max(10),
  stage: corners,
  real: corners,
});
export type PageAlignment = z.infer<typeof PageAlignmentSchema>;

export function alignmentBasis(shot: Shot, workspace: ProjectWorkspace) {
  const sceneId = workspace.scenes.find(row => row.id === shot.sceneId)?.locationAssetId;
  const scene = workspace.assets.find(a => a.id === sceneId && a.kind === "scene") ??
    workspace.assets.find(a => a.kind === "scene" && shot.characterAssetIds.includes(a.id));
  // Camera kind and geometry version belong to the local book preview, not the film camera.
  return JSON.stringify(["book-ortho-v1", shot.sceneId, shot.id, shot.durationSec, resolveShotTrimWindow(shot),
    shot.reframe ?? null, shot.performanceSheet ?? null, shot.visualPrompt, shot.negativePrompt,
    shot.spatialBlocking?.cameraStart, shot.spatialBlocking?.cameraEnd, shot.spatialBlocking?.actors,
    workspace.project.aspectRatio, scene?.id, scene?.mediaSha256, scene?.updatedAt, scene?.spatialWorld]);
}

export function readPageAlignments(value: unknown): PageAlignment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(row => {
    const parsed = PageAlignmentSchema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
}
