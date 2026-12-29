import type { AspectRatio } from "./types/domain";
import type { ShotSpatialBlocking, SpatialActorPose, SpatialCameraPose } from "./types/spatial-stage";

/**
 * 35mm 全画幅等效焦段 ↔ three.js 垂直 FOV 换算。
 * 以全画幅 36mm 长边为基准：横屏(16:9) 长边为水平方向，竖屏(9:16) 长边为垂直方向。
 */
const FULL_FRAME_LONG_EDGE_MM = 36;

export const CINE_LENS_PRESETS_MM = [24, 35, 50, 85] as const;

function aspectNumber(aspectRatio: AspectRatio): number {
  const [w, h] = aspectRatio.split(":").map(Number);
  return w && h ? w / h : 16 / 9;
}

/** 垂直方向的等效片幅高度（mm）。 */
function verticalFilmHeightMm(aspectRatio: AspectRatio): number {
  const aspect = aspectNumber(aspectRatio);
  return aspect >= 1 ? FULL_FRAME_LONG_EDGE_MM / aspect : FULL_FRAME_LONG_EDGE_MM;
}

export function fovDegToEquivFocalMm(fovDeg: number, aspectRatio: AspectRatio): number {
  const half = (Math.max(1, Math.min(170, fovDeg)) * Math.PI) / 360;
  return verticalFilmHeightMm(aspectRatio) / 2 / Math.tan(half);
}

export function equivFocalMmToFovDeg(focalMm: number, aspectRatio: AspectRatio): number {
  const f = Math.max(8, Math.min(300, focalMm));
  const fov = (2 * Math.atan(verticalFilmHeightMm(aspectRatio) / 2 / f) * 180) / Math.PI;
  // 与 SpatialCameraPoseSchema 的 fovDeg 取值范围保持一致
  return Math.round(Math.max(8, Math.min(95, fov)) * 10) / 10;
}

/**
 * 横竖画幅适配同一机位（R48）：保持完全相同的相机世界坐标与目标点，
 * 按 35mm 等效焦段换算垂直 FOV，便于在同一机位下切换 16:9 / 9:16 校验构图。
 */
export function adaptCameraPoseForAspectRatio(
  pose: SpatialCameraPose,
  fromAspect: AspectRatio,
  toAspect: AspectRatio,
): SpatialCameraPose {
  if (fromAspect === toAspect) return pose;
  const equivMm = fovDegToEquivFocalMm(pose.fovDeg, fromAspect);
  return {
    position: [...pose.position],
    target: [...pose.target],
    fovDeg: equivFocalMmToFovDeg(equivMm, toAspect),
  };
}

function samePose(a: SpatialCameraPose, b: SpatialCameraPose): boolean {
  return (
    a.fovDeg === b.fovDeg &&
    a.position.every((v, i) => v === b.position[i]) &&
    a.target.every((v, i) => v === b.target[i])
  );
}

const STATIC_POSES: ReadonlySet<SpatialActorPose> = new Set(["idle", "cast_spell"]);

/**
 * 编辑「起镜」时的联动规则（审计 P1）：
 * - 机位：若编辑前起止机位完全一致（固定镜头），则收镜机位跟随起镜同步；
 * - 角色：若姿态为原地类（伫立/施法）且编辑前起止站位一致，则收镜站位跟随同步。
 * 一旦用户单独改过收镜，起止不再相同，便不会被覆盖。
 */
export function syncStaticEndKeyframes(
  prev: ShotSpatialBlocking,
  next: ShotSpatialBlocking,
): ShotSpatialBlocking {
  const cameraWasFixed = samePose(prev.cameraStart, prev.cameraEnd)
    && samePose(prev.cameraEnd, next.cameraEnd);
  const actors = next.actors.map((actor) => {
    const before = prev.actors.find((a) => a.assetId === actor.assetId);
    if (!before || !STATIC_POSES.has(actor.actionPose)) return actor;
    const wasStatic = before.startPos.every((v, i) => v === before.endPos[i]);
    return wasStatic ? { ...actor, endPos: [...actor.startPos] as typeof actor.startPos } : actor;
  });
  return {
    ...next,
    actors,
    ...(cameraWasFixed ? { cameraEnd: { ...next.cameraStart } } : {}),
  };
}
