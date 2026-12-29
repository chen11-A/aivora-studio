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
  // The normalized guide is measured in the real frame, not the 3D canvas.
  // Keep earlier marks readable, but ask the author to recheck missing data.
  travel:z.object({ aspect:z.number().finite().positive().max(10), from:pixelMark, to:pixelMark }).optional(),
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
  // Links to one authored observation on these exact source bytes. Never
  // copy a verdict or infer an attempt from the motion of the proxy.
  attempt: z.object({ id:z.string().min(1).max(64), revision:z.number().int().positive() }).optional(),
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

export function sameCalibrationSlot(a:PageAlignment,b:PageAlignment) {
  return a.shotId===b.shotId && a.takeId===b.takeId && a.phase===b.phase &&
    a.attempt?.id===b.attempt?.id;
}

/** Recompute from stored landmarks at both author confirmation and handoff.
 * All distances are fractions of source frame height. This is an authoring
 * tolerance, not evidence of physically continuous contact between the images. */
export function goalTravelIssue(witnesses: PagePoint[], mirrored: boolean, goal: GoalReview) {
  const [finger,a,b] = witnesses;
  const [end,paper,c,d] = goal.points;
  const start = goal.sourcePaper;
  const travel = goal.travel;
  if (!travel) return "目标图缺少本次预演的投影或旧标定未复核，请重新打开同机位目标图。";
  if (!finger || !start || !end || !paper || !c || !d || ![4,12].includes(goal.points.length))
    return "请完成底片和目标图的夹点、纸角和压页标记。";
  if (!a || !b || !visibleRetainingEdge(witnesses) || !visibleRetainingEdge([end,c,d]))
    return "无法核对压页漂移。请在底片和目标图标明同一条可见压边，画框不能代替。";
  const {aspect,from,to}=travel;
  const vector=(u:PagePoint,v:PagePoint):PagePoint=>[(v[0]-u[0])*aspect,v[1]-u[1]];
  const distance=(u:PagePoint,v:PagePoint)=>Math.hypot(...vector(u,v));
  if (distance(finger,start)<=.005 || distance(end,paper)<=.005)
    return "夹点和纸角共用同一位置，请分开标记。";
  const axis=vector(from,to);
  const hand=vector(finger,end), sheet=vector(start,paper);
  const span=Math.hypot(...axis), side=mirrored ? -1 : 1;
  if (span<.01 || axis[0]*side<=0) return "投影行程过短或方向和预演抽向相反，请重新标定。";
  for (const point of [hand,sheet]) {
    if (point[0]*side<=0 || (axis[0]*point[0]+axis[1]*point[1])/span<=.005)
      return "手指或纸角没有沿指定抽向移动，请核对底片和目标图标点。";
    if (Math.abs(axis[0]*point[1]-axis[1]*point[0])/span>.03)
      return "移动偏离预演方向超过画高 3%，请核对机位或重新标点。";
  }
  if (Math.hypot(hand[0]-sheet[0],hand[1]-sheet[1])>.03)
    return "手纸位移差超过画高 3%，请核对是否跟手并重新标点。";
  if (Math.max(distance(a,c),distance(b,d))>.03)
    return "压边漂移超过画高 3%，请核对同一条压边的标点顺序和机位。";
  // A forward movement in screen coordinates can be nothing more than
  // uncovering a page. The same visible paper corner must leave the edge.
  const beyond=(p:PagePoint,u:PagePoint,v:PagePoint) =>
    aspect*((p[0]-u[0])*(v[1]-u[1])-(p[1]-u[1])*(v[0]-u[0])) / distance(u,v);
  const first=beyond(start,a,b), last=beyond(paper,c,d);
  if (first*last<=0 || beyond(finger,a,b)*first<=0 || beyond(end,c,d)*last<=0 ||
      Math.abs(last)-Math.abs(first)<=.005)
    return "纸角未在同一可见侧远离压边。请核对是否只翻开了书页，或压边两点顺序相反。";
  return null;
}

export function contactBindingIssue(point: PageAlignment, lockedFrames: number, side?: "left"|"right", previewSec?:number) {
  if (point.phase !== "夹紧" || Math.floor(point.sourceSec * 24 + 1e-8) !== lockedFrames - 1)
    return "请在夹紧节点对照保留段最后一帧。";
  if (previewSec!==undefined && Math.abs(point.previewSec-previewSec)>0.5/24)
    return "请将预演停在末两拍起点，并核对夹住纸角的动作。";
  if (side !== (point.mirrored ? "left" : "right")) return "标定的预演抽向已变，请重新核对。";
  if (!point.witnesses.length) return "夹点未知，请在实帧标记后再带入。";
  if (point.gripObserved !== true) return "请看清指腹与纸角的夹持，再确认接触并保存。";
  if (!visibleRetainingEdge(point.witnesses)) return "实帧压页边缘未知，请标记可见的两端，不能以画框代替。";
  if (point.goalReview) {
    if (!point.goalReview.checked) return "请核对同机位目标图上的手、纸和压页边后重新保存。";
    return goalTravelIssue(point.witnesses, point.mirrored, point.goalReview);
  }
  return null;
}
