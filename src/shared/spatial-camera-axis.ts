import { suppressFaceDirection } from "./prompt-compiler-focus";
import type {
  ShotSpatialBlocking,
  SpatialCameraPose,
  Vec3Tuple,
} from "./types/spatial-stage";

export type CameraRigPresetId =
  | "wide_symmetric"
  | "ots_left_to_right"
  | "ots_right_to_left"
  | "low_angle_hero"
  | "high_angle_tactical"
  | "push_in_focus";

export const CAMERA_RIG_PRESETS: ReadonlyArray<{ id: CameraRigPresetId; label: string }> = [
  { id: "wide_symmetric", label: "双人对峙全景" },
  { id: "ots_left_to_right", label: "左越肩拍右（守轴）" },
  { id: "ots_right_to_left", label: "右越肩拍左（守轴）" },
  { id: "low_angle_hero", label: "低机位仰拍压迫" },
  { id: "high_angle_tactical", label: "俯拍全局调度" },
  { id: "push_in_focus", label: "中近景缓推聚焦" },
];

export function projectActorScreenNdcX(point: Vec3Tuple, camera: SpatialCameraPose): number {
  const fx0 = camera.target[0] - camera.position[0];
  const fy0 = camera.target[1] - camera.position[1];
  const fz0 = camera.target[2] - camera.position[2];
  const fLen = Math.hypot(fx0, fy0, fz0) || 1;
  const fx = fx0 / fLen;
  const fz = fz0 / fLen;
  // Right vector = normalize(forward x worldUp(0,1,0)) = (-fz, 0, fx)
  const rLen = Math.hypot(-fz, fx) || 1;
  const rx = -fz / rLen;
  const rz = fx / rLen;

  const vx = point[0] - camera.position[0];
  const vy = point[1] - camera.position[1];
  const vz = point[2] - camera.position[2];
  const depth = Math.max(0.25, vx * fx + vy * (fy0 / fLen) + vz * fz);
  const rightProj = vx * rx + vz * rz;
  return rightProj / depth;
}

export type AxisContinuityReport = {
  status: "unknown" | "consistent" | "conflict";
  violated: boolean;
  prevOrderLabel: string;
  currentOrderLabel: string;
  message: string;
};

function isInFrontOfCamera(point: Vec3Tuple, camera: SpatialCameraPose): boolean {
  const direction = camera.target.map((value, i) => value - camera.position[i]!);
  if (![...direction, ...point, ...camera.position].every(Number.isFinite)) return false;
  const length = Math.hypot(...direction);
  if (length < 1e-6 || Math.hypot(direction[0]!, direction[2]!) < 1e-6) return false;
  return point.reduce((sum, value, i) => sum + (value - camera.position[i]!) * direction[i]!, 0) / length > 0.25;
}

export function evaluate180AxisContinuity(
  current: ShotSpatialBlocking,
  prev: ShotSpatialBlocking | null | undefined,
): AxisContinuityReport {
  if (!prev || current.actors.length < 2 || prev.actors.length < 2) {
    return { status: "unknown", violated: false, prevOrderLabel: "", currentOrderLabel: "", message: "缺少前镜或两名角色站位，无法检查轴线。" };
  }
  const sharedIds = current.actors
    .map((a) => a.assetId)
    .filter((id) => prev.actors.some((p) => p.assetId === id));
  if (sharedIds.length < 2) {
    return { status: "unknown", violated: false, prevOrderLabel: "", currentOrderLabel: "", message: "两镜缺少相同角色的站位，无法检查轴线。" };
  }
  const [idA, idB] = [sharedIds[0]!, sharedIds[1]!];
  const prevA = prev.actors.find((a) => a.assetId === idA)!;
  const prevB = prev.actors.find((a) => a.assetId === idB)!;
  const currA = current.actors.find((a) => a.assetId === idA)!;
  const currB = current.actors.find((a) => a.assetId === idB)!;

  if (![prevA.endPos, prevB.endPos].every((point) => isInFrontOfCamera(point, prev.cameraEnd)) ||
      ![currA.startPos, currB.startPos].every((point) => isInFrontOfCamera(point, current.cameraStart))) {
    return { status: "unknown", violated: false, prevOrderLabel: "", currentOrderLabel: "", message: "角色位于机位后方或机位方向无效，无法判断轴线；遮挡及实际画面仍需人工复核。" };
  }

  const prevDiff =
    projectActorScreenNdcX(prevB.endPos, prev.cameraEnd) -
    projectActorScreenNdcX(prevA.endPos, prev.cameraEnd);
  const currDiff =
    projectActorScreenNdcX(currB.startPos, current.cameraStart) -
    projectActorScreenNdcX(currA.startPos, current.cameraStart);

  if (Math.abs(prevDiff) < 0.03 || Math.abs(currDiff) < 0.03) {
    return { status: "unknown", violated: false, prevOrderLabel: "", currentOrderLabel: "", message: "角色投影过近，无法判断左右顺序。" };
  }
  if (prevDiff * currDiff > 0) {
    return { status: "consistent", violated: false, prevOrderLabel: "", currentOrderLabel: "", message: "沙盘角色左右顺序未见反转，实际画面仍需复核。" };
  }
  const prevOrderLabel =
    prevDiff > 0 ? `左：${prevA.label} / 右：${prevB.label}` : `左：${prevB.label} / 右：${prevA.label}`;
  const currentOrderLabel =
    currDiff > 0 ? `左：${currA.label} / 右：${currB.label}` : `左：${currB.label} / 右：${currA.label}`;
  return {
    status: "conflict",
    violated: true,
    prevOrderLabel,
    currentOrderLabel,
    message: `检测到机位跨过 180° 轴线：本场已建立轴线为「${prevOrderLabel}」，当前机位翻转为「${currentOrderLabel}」，易导致画面左右跳轴穿帮。`,
  };
}

export function mirrorCameraBackToSafeAxis(
  current: ShotSpatialBlocking,
  prev: ShotSpatialBlocking | null | undefined,
): ShotSpatialBlocking {
  const shared = prev
    ? current.actors.filter((a) => prev.actors.some((p) => p.assetId === a.assetId))
    : current.actors;
  const actA = shared[0] ?? current.actors[0];
  const actB = shared[1] ?? current.actors[1];
  const ax = actA ? actA.startPos[0] : -1.5;
  const az = actA ? actA.startPos[2] : 0;
  const bx = actB ? actB.startPos[0] : 1.5;
  const bz = actB ? actB.startPos[2] : 0;
  const len = Math.hypot(bx - ax, bz - az);
  const ux = len > 0.05 ? (bx - ax) / len : 1;
  const uz = len > 0.05 ? (bz - az) / len : 0;

  const reflectPoint = (pt: Vec3Tuple): Vec3Tuple => {
    const vx = pt[0] - ax;
    const vz = pt[2] - az;
    const dot = vx * ux + vz * uz;
    return [
      Number((ax + 2 * dot * ux - vx).toFixed(2)),
      pt[1],
      Number((az + 2 * dot * uz - vz).toFixed(2)),
    ];
  };

  return {
    ...current,
    cameraStart: {
      ...current.cameraStart,
      position: reflectPoint(current.cameraStart.position),
      target: reflectPoint(current.cameraStart.target),
    },
    cameraEnd: {
      ...current.cameraEnd,
      position: reflectPoint(current.cameraEnd.position),
      target: reflectPoint(current.cameraEnd.target),
    },
  };
}

export function applyCameraRigPreset(
  blocking: ShotSpatialBlocking,
  presetId: CameraRigPresetId,
): ShotSpatialBlocking {
  const sorted = [...blocking.actors].sort((a, b) => a.startPos[0] - b.startPos[0]);
  const left = sorted[0];
  const right = sorted[sorted.length - 1];
  const lx = left?.startPos[0] ?? -1.6;
  const lz = left?.startPos[2] ?? 0;
  const rx = right?.startPos[0] ?? 1.6;
  const rz = right?.startPos[2] ?? 0;
  const midX = Number(((lx + rx) / 2).toFixed(2));
  const midZ = Number(((lz + rz) / 2).toFixed(2));

  switch (presetId) {
    case "wide_symmetric":
      return {
        ...blocking,
        cameraStart: { position: [midX, 1.85, midZ + 6.4], target: [midX, 1.3, midZ], fovDeg: 44 },
        cameraEnd: { position: [midX, 1.8, midZ + 5.8], target: [midX, 1.3, midZ], fovDeg: 44 },
      };
    case "ots_left_to_right":
      return {
        ...blocking,
        cameraStart: { position: [lx - 0.85, 1.68, lz + 1.55], target: [rx, 1.38, rz], fovDeg: 40 },
        cameraEnd: { position: [lx - 0.72, 1.66, lz + 1.35], target: [rx, 1.4, rz], fovDeg: 40 },
      };
    case "ots_right_to_left":
      return {
        ...blocking,
        cameraStart: { position: [rx + 0.85, 1.68, rz + 1.55], target: [lx, 1.38, lz], fovDeg: 40 },
        cameraEnd: { position: [rx + 0.72, 1.66, rz + 1.35], target: [lx, 1.4, lz], fovDeg: 40 },
      };
    case "low_angle_hero":
      return {
        ...blocking,
        cameraStart: { position: [midX, 0.68, midZ + 4.4], target: [midX, 1.58, midZ], fovDeg: 46 },
        cameraEnd: { position: [midX, 0.62, midZ + 3.7], target: [midX, 1.62, midZ], fovDeg: 46 },
      };
    case "high_angle_tactical":
      return {
        ...blocking,
        cameraStart: { position: [midX, 5.2, midZ + 6.2], target: [midX, 0.9, midZ], fovDeg: 46 },
        cameraEnd: { position: [midX, 4.6, midZ + 5.3], target: [midX, 1.0, midZ], fovDeg: 46 },
      };
    case "push_in_focus":
      return {
        ...blocking,
        cameraStart: { position: [midX, 1.55, midZ + 4.5], target: [midX, 1.38, midZ], fovDeg: 42 },
        cameraEnd: { position: [midX, 1.5, midZ + 2.85], target: [midX, 1.42, midZ], fovDeg: 38 },
      };
  }
}

/**
 * Computes human-readable facing direction relative to the active camera from actor's true `yawDeg`.
 */
function describeActorFacingForCamera(yawDeg: number, actorPos: Vec3Tuple, camera: SpatialCameraPose): string {
  const rad = (yawDeg * Math.PI) / 180;
  const fwdX = Math.sin(rad);
  const fwdZ = Math.cos(rad);
  const toCamX = camera.position[0] - actorPos[0];
  const toCamZ = camera.position[2] - actorPos[2];
  const cLen = Math.hypot(toCamX, toCamZ) || 1;
  const nx = toCamX / cLen;
  const nz = toCamZ / cLen;

  // toCam is the inverse sightline. Looking toward -Z, screen right is +X.
  const camRightX = nz;
  const camRightZ = -nx;
  const dotFront = fwdX * nx + fwdZ * nz;
  const dotRight = fwdX * camRightX + fwdZ * camRightZ;

  if (dotFront > 0.72) return "正面朝向镜头";
  if (dotFront < -0.72) return "背对镜头";
  if (dotRight > 0.45) return dotFront > 0.2 ? "四分之三侧朝向画面右侧" : "面朝画面右侧";
  if (dotRight < -0.45) return dotFront > 0.2 ? "四分之三侧朝向画面左侧" : "面朝画面左侧";
  return dotFront >= 0 ? "侧身面向镜头" : "背侧朝外";
}

/**
 * Translates 3D camera start->end transform delta into standard cinematography motion phrases
 * so visual control and text prompt reinforce each other.
 */
export function describeCameraTrajectoryPrompt(blocking: ShotSpatialBlocking): string {
  const s = blocking.cameraStart;
  const e = blocking.cameraEnd;
  const fx = s.target[0] - s.position[0];
  const fy = s.target[1] - s.position[1];
  const fz = s.target[2] - s.position[2];
  const fLen = Math.hypot(fx, fy, fz) || 1;
  const ux = fx / fLen;
  const uz = fz / fLen;
  const rx = -uz;
  const rz = ux;

  const dx = e.position[0] - s.position[0];
  const dy = e.position[1] - s.position[1];
  const dz = e.position[2] - s.position[2];
  const dolly = dx * ux + dz * uz;
  const truck = dx * rx + dz * rz;
  const yawStart = Math.atan2(fx, fz);
  const yawEnd = Math.atan2(e.target[0] - e.position[0], e.target[2] - e.position[2]);
  let yawDelta = yawEnd - yawStart;
  while (yawDelta > Math.PI) yawDelta -= Math.PI * 2;
  while (yawDelta < -Math.PI) yawDelta += Math.PI * 2;

  const parts: string[] = [];
  if (Math.abs(dolly) > 0.25) parts.push(dolly > 0 ? `缓慢前推 ${Math.abs(dolly).toFixed(1)}m` : `缓慢拉远 ${Math.abs(dolly).toFixed(1)}m`);
  if (Math.abs(truck) > 0.25) parts.push(truck > 0 ? `向右横移轨 ${Math.abs(truck).toFixed(1)}m` : `向左横移轨 ${Math.abs(truck).toFixed(1)}m`);
  if (Math.abs(dy) > 0.25) parts.push(dy > 0 ? `升降升高 ${Math.abs(dy).toFixed(1)}m` : `升降压低 ${Math.abs(dy).toFixed(1)}m`);
  const yawDeg = (yawDelta * 180) / Math.PI;
  if (Math.abs(yawDeg) > 6) parts.push(yawDeg > 0 ? `左摇 ${Math.abs(Math.round(yawDeg))}°` : `右摇 ${Math.abs(Math.round(yawDeg))}°`);
  const fovDelta = e.fovDeg - s.fovDeg;
  if (Math.abs(fovDelta) > 2.5) parts.push(fovDelta < 0 ? "光学长焦推进变焦" : "广角拉出变焦");
  return parts.length > 0 ? parts.join("，") : "固定机位稳定取景";
}

/**
 * Generates an anti-albedo-leakage decoupling instruction for multi-reference video models.
 */
export function buildAntiClayLeakageInstruction(renderPass: ShotSpatialBlocking["renderPass"]): string {
  if (renderPass === "depth") {
    return "参考视频仅提供前景/背景深度层次与运镜轨迹，严禁保留黑白灰度画面。";
  }
  return "首帧精修图提供真实皮肤、服饰材质与光影质感；3D 参考视频仅提供摄影机运镜轨迹、构图比例与角色动作节奏，严禁继承灰模/素体塑料质感或平光色块。";
}

/**
 * Exact OTS (Over-The-Shoulder) & Reverse OTS vector geometry keeping cameras
 * strictly on the same world side of the 180-degree action axis.
 */
export function computeOtsReversePair(
  blocking: ShotSpatialBlocking,
  sideSign?: 1 | -1,
): { otsAtoB: SpatialCameraPose; otsBtoA: SpatialCameraPose } | null {
  if (blocking.actors.length < 2) return null;
  const sorted = [...blocking.actors].sort((a, b) => a.startPos[0] - b.startPos[0]);
  const actA = sorted[0]!;
  const actB = sorted[sorted.length - 1]!;
  const ax = actA.startPos[0];
  const ay = actA.startPos[1] + 1.52;
  const az = actA.startPos[2];
  const bx = actB.startPos[0];
  const by = actB.startPos[1] + 1.52;
  const bz = actB.startPos[2];
  const len = Math.hypot(bx - ax, bz - az);
  if (len < 0.05 || actA.assetId === actB.assetId) return null;
  const ux = (bx - ax) / len;
  const uz = (bz - az) / len;
  // Side perpendicular on XZ plane (worldUp x u)
  const sx = uz;
  const sz = -ux;
  const [cx, , cz] = blocking.cameraStart.position;
  sideSign ??= (cx - ax) * sx + (cz - az) * sz < 0 ? -1 : 1;

  const makeOts = (
    fg: [number, number, number],
    bg: [number, number, number],
    fwdX: number,
    fwdZ: number,
    side: number,
  ): SpatialCameraPose => ({
    position: [
      Number((fg[0] - fwdX * 0.85 + side * 0.42 * sx).toFixed(2)),
      Number(Math.max(0.6, fg[1] - 0.04).toFixed(2)),
      Number((fg[2] - fwdZ * 0.85 + side * 0.42 * sz).toFixed(2)),
    ],
    target: [
      Number((fg[0] * 0.22 + bg[0] * 0.78 - side * 0.1 * sx).toFixed(2)),
      Number((fg[1] * 0.22 + bg[1] * 0.78).toFixed(2)),
      Number((fg[2] * 0.22 + bg[2] * 0.78 - side * 0.1 * sz).toFixed(2)),
    ],
    fovDeg: 36,
  });

  // sx/sz are a fixed world-space normal. Reverse the sightline only.
  return {
    otsAtoB: makeOts([ax, ay, az], [bx, by, bz], ux, uz, sideSign),
    otsBtoA: makeOts([bx, by, bz], [ax, ay, az], -ux, -uz, sideSign),
  };
}

export function compileSpatialBlockingPromptLine(
  blocking: ShotSpatialBlocking | null | undefined,
  visualPrompt = "",
  visibleIds?: readonly string[],
): string {
  if (!blocking || blocking.actors.length === 0) return "";
  const ordered = blocking.actors.filter(actor => !visibleIds || visibleIds.includes(actor.assetId))
    .map((actor) => ({
      actor,
      ndcX: projectActorScreenNdcX(actor.startPos, blocking.cameraStart),
    }))
    .sort((a, b) => a.ndcX - b.ndcX);

  const slotLabel = (idx: number, total: number): string => {
    if (total === 1) return "画面中心";
    if (idx === 0) return "画面左侧";
    if (idx === total - 1) return "画面右侧";
    return "画面中景";
  };
  const actorParts = ordered.map(({ actor }, idx) => {
    const slot = slotLabel(idx, ordered.length);
    const moved = Math.hypot(actor.endPos[0] - actor.startPos[0], actor.endPos[2] - actor.startPos[2]) > 0.35;
    const dirHint = describeActorFacingForCamera(actor.yawDeg, actor.startPos, blocking.cameraStart);
    const moveHint = moved ? "，并向目标位置推进" : "";
    return `${slot}固定为${actor.label}（${dirHint}${moveHint}）`;
  });
  const moveDesc = describeCameraTrajectoryPrompt(blocking);
  const lightSide =
    blocking.lightAzimuthDeg < -20 ? "左方" : blocking.lightAzimuthDeg > 20 ? "右方" : "正面";
  if (!ordered.length || suppressFaceDirection(visualPrompt)) {
    return `3D空间与轴线锁定：运镜为「${moveDesc}」；主光源自空间${lightSide}入射，保持原构图、轴线和透视关系`;
  }
  return `3D空间与轴线锁定：${actorParts.join("，")}；运镜为「${moveDesc}」；主光源自空间${lightSide}入射，全程保持左右轴线与透视恒定，严禁角色左右位置互换`;
}
