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

const pixelMark = z.tuple([coordinate,coordinate]);
// The PNG stays on disk. A digest identifies it on a later explicit re-open.
// Points are observations by the editor, not a detector result or export consent.
const GoalReviewSchema = z.object({
  sha256:digest,
  sourcePaper:pixelMark.optional(),
  points:z.array(pixelMark).max(12),
  checked:z.boolean(),
});
export type GoalReview = z.infer<typeof GoalReviewSchema>;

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
  // Only visible, author-selected reference points. Old profiles have no track.
  motion: z.object({ spine: pixelMark.optional(), paper: pixelMark.optional() }).optional(),
  preserveThrough: z.boolean(),
  gripObserved: z.boolean().optional(),
  goalReview: GoalReviewSchema.optional(),
  // Two opposing corners of one local no-change area. Never sent with images.
  protectedRect: z.tuple([z.tuple([coordinate, coordinate]),z.tuple([coordinate, coordinate])])
    .refine(([[x,y],[u,v]])=>u-x>=0.01 && v-y>=0.01).optional(),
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

export function visibleRetainingEdge(witnesses: PagePoint[]) {
  const [,a,b] = witnesses;
  return Boolean(a && b && Math.hypot(a[0]-b[0],a[1]-b[1]) > 0.025 &&
    [a,b].every(([x,y])=>x>0.01 && x<0.99 && y>0.01 && y<0.99));
}

export function calibrationIdentity(point: PageAlignment) {
  return JSON.stringify(PageAlignmentSchema.parse(point));
}

export function contactBindingIssue(point: PageAlignment, lockedFrames: number, side?: "left"|"right", previewSec?:number) {
  if (point.phase !== "夹紧" || Math.floor(point.sourceSec * 24 + 1e-8) !== lockedFrames - 1)
    return "请在夹紧节点对照保留段最后一帧。";
  if (previewSec!==undefined && Math.abs(point.previewSec-previewSec)>0.5/24)
    return "请将预演停在末两拍起点，并核对夹住纸角的动作。";
  if (side !== (point.mirrored ? "left" : "right")) return "标定的预演抽向已变，请重新核对。";
  if (!point.witnesses.length) return "夹点未知，请在实帧标记后再带入。";
  if (point.gripObserved !== true) return "请看清指腹与纸角的夹持，再确认接触并保存。";
  if (point.goalReview && (!point.goalReview.checked || !point.goalReview.sourcePaper ||
      point.goalReview.points.length < 4 || !visibleRetainingEdge([point.goalReview.points[0]!,...point.goalReview.points.slice(2,4)])))
    return "请核对同机位目标图上的手、纸和压页边，或移除目标对照后重新保存。";
  return null;
}
