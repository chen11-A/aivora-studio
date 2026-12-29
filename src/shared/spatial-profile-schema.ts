import type { PageAlignment } from "./spatial-calibration";
import { isSpatialEvidenceKind, type SpatialCheckItem, type SpatialCheckStatus, type SpatialEvidenceKind } from "./spatial-evidence";

import type { Vec3Tuple } from "./types/spatial-stage";

export const DOOR_HINGE_SIDES = ["left", "right", "sliding", "double", "unknown"] as const;
export type DoorHingeSide = (typeof DOOR_HINGE_SIDES)[number];

export const DOOR_HINGE_LABELS: Record<DoorHingeSide, string> = {
  left: "左合页（左侧为轴）",
  right: "右合页（右侧为轴）",
  sliding: "推拉门",
  double: "对开门",
  unknown: "未知",
};

export const DOOR_OPEN_DIRECTIONS = ["inward", "outward", "sliding", "unknown"] as const;
export type DoorOpenDirection = (typeof DOOR_OPEN_DIRECTIONS)[number];

export const DOOR_OPEN_LABELS: Record<DoorOpenDirection, string> = {
  inward: "向室内推开",
  outward: "向室外拉开",
  sliding: "横向推拉",
  unknown: "未知",
};

export const DOOR_SCREEN_SIDES = ["left", "right", "center", "background", "unknown"] as const;
export type DoorScreenSide = (typeof DOOR_SCREEN_SIDES)[number];

export const DOOR_SCREEN_LABELS: Record<DoorScreenSide, string> = {
  left: "画面左侧",
  right: "画面右侧",
  center: "画面中央",
  background: "背景纵深处",
  unknown: "未知",
};

export const OCCLUDER_PLACEMENTS = [
  "foreground",
  "midground",
  "background",
  "between_actors",
  "unknown",
] as const;
export type OccluderPlacement = (typeof OCCLUDER_PLACEMENTS)[number];

export const OCCLUDER_PLACEMENT_LABELS: Record<OccluderPlacement, string> = {
  foreground: "前景遮挡",
  midground: "中景遮挡",
  background: "背景构筑物",
  between_actors: "角色之间遮挡物",
  unknown: "位置未知",
};

export const CAMERA_AXIS_SIDES = [
  "south_positive_z",
  "north_negative_z",
  "east_positive_x",
  "west_negative_x",
  "custom",
  "unknown",
] as const;
export type CameraAxisSide = (typeof CAMERA_AXIS_SIDES)[number];

export const CAMERA_AXIS_SIDE_LABELS: Record<CameraAxisSide, string> = {
  south_positive_z: "轴线南侧（+Z，标准正打侧）",
  north_negative_z: "轴线北侧（-Z）",
  east_positive_x: "轴线东侧（+X）",
  west_negative_x: "轴线西侧（-X）",
  custom: "自定义机位侧",
  unknown: "未知",
};

export type DoorAxisEntry = {
  id: string;
  label: string;
  hingeSide: DoorHingeSide;
  opensDirection: DoorOpenDirection;
  screenSide: DoorScreenSide;
  position?: Vec3Tuple | null;
  notes?: string;
};

export type SceneOccluderEntry = {
  id: string;
  label: string;
  placement: OccluderPlacement;
  position?: Vec3Tuple | null;
  blocksSightline?: boolean;
  notes?: string;
};

export type ScenePrimaryAxis = {
  label: string;
  leftAnchor: string;
  rightAnchor: string;
  cameraSide: CameraAxisSide;
  notes?: string;
};

export type IntentionalAxisCrossing = {
  reviewBasis?: string;
  shotId: string;
  reason: string;
};

export type SceneSpatialProfile = {
  pageAlignments?: PageAlignment[];
  sceneId: string;
  projectId: string;
  doors: DoorAxisEntry[];
  occluders: SceneOccluderEntry[];
  primaryAxis: ScenePrimaryAxis;
  intentionalAxisCrossings: IntentionalAxisCrossing[];
  evidenceKind: SpatialEvidenceKind;
  evidenceNote: string;
  version: number;
  updatedAt: string;
};

export type SaveSceneSpatialProfileInput = {
  expectedVersion?: number;
  /** Update only this take's local planar correspondence, preserving the rest of the scene. */
  pageAlignment?: PageAlignment;
  projectId: string;
  sceneId: string;
  doors?: DoorAxisEntry[];
  occluders?: SceneOccluderEntry[];
  primaryAxis?: Partial<ScenePrimaryAxis>;
  intentionalAxisCrossings?: IntentionalAxisCrossing[];
  evidenceKind?: SpatialEvidenceKind;
  evidenceNote?: string;
};

export type SceneSpatialReviewReport = {
  sceneId: string;
  status: SpatialCheckStatus;
  evidenceKind: SpatialEvidenceKind;
  evidenceLabel: string;
  shotCount: number;
  summary: string;
  items: SpatialCheckItem[];
};

export const clipText = (value: unknown, max: number) => String(value ?? "").trim().slice(0, max);

export function normalizeTuple(raw: unknown): Vec3Tuple | null {
  if (!Array.isArray(raw) || raw.length !== 3) return null;
  const nums = raw.map((v) => Number(v));
  if (!nums.every((n) => Number.isFinite(n))) return null;
  return [
    Math.max(-60, Math.min(60, nums[0]!)),
    Math.max(-20, Math.min(40, nums[1]!)),
    Math.max(-60, Math.min(60, nums[2]!)),
  ];
}

export function pickEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

export function createEmptySceneSpatialProfile(projectId: string, sceneId: string): SceneSpatialProfile {
  return {
    sceneId,
    projectId,
    doors: [],
    occluders: [],
    primaryAxis: {
      label: "",
      leftAnchor: "",
      rightAnchor: "",
      cameraSide: "unknown",
      notes: "",
    },
    intentionalAxisCrossings: [],
    evidenceKind: "unknown",
    evidenceNote: "",
    version: 0,
    updatedAt: "",
  };
}

export function normalizeSceneSpatialProfileInput(input: SaveSceneSpatialProfileInput): {
  projectId: string;
  sceneId: string;
  doors: DoorAxisEntry[];
  occluders: SceneOccluderEntry[];
  primaryAxis: ScenePrimaryAxis;
  intentionalAxisCrossings: IntentionalAxisCrossing[];
  evidenceKind: SpatialEvidenceKind;
  evidenceNote: string;
} {
  if (!input || typeof input !== "object") throw new Error("场景空间档案参数无效。");
  const projectId = clipText(input.projectId, 120);
  const sceneId = clipText(input.sceneId, 120);
  if (!projectId || !sceneId) throw new Error("请指定有效的作品 ID 与场景 ID。");
  const evidenceKind = input.evidenceKind ?? "unknown";
  if (!isSpatialEvidenceKind(evidenceKind)) throw new Error("未知的空间证据类型。");

  const doors: DoorAxisEntry[] = (Array.isArray(input.doors) ? input.doors : [])
    .slice(0, 24)
    .map((d, idx) => ({
      id: clipText(d?.id, 64) || `door_${idx + 1}`,
      label: clipText(d?.label, 80) || `出入口 ${idx + 1}`,
      hingeSide: pickEnum(d?.hingeSide, DOOR_HINGE_SIDES, "unknown"),
      opensDirection: pickEnum(d?.opensDirection, DOOR_OPEN_DIRECTIONS, "unknown"),
      screenSide: pickEnum(d?.screenSide, DOOR_SCREEN_SIDES, "unknown"),
      position: normalizeTuple(d?.position),
      notes: clipText(d?.notes, 240),
    }));

  const occluders: SceneOccluderEntry[] = (Array.isArray(input.occluders) ? input.occluders : [])
    .slice(0, 32)
    .map((o, idx) => ({
      id: clipText(o?.id, 64) || `occ_${idx + 1}`,
      label: clipText(o?.label, 80) || `遮挡物 ${idx + 1}`,
      placement: pickEnum(o?.placement, OCCLUDER_PLACEMENTS, "unknown"),
      position: normalizeTuple(o?.position),
      blocksSightline: Boolean(o?.blocksSightline),
      notes: clipText(o?.notes, 240),
    }));

  const rawAxis = input.primaryAxis ?? {};
  const primaryAxis: ScenePrimaryAxis = {
    label: clipText(rawAxis.label, 120),
    leftAnchor: clipText(rawAxis.leftAnchor, 80),
    rightAnchor: clipText(rawAxis.rightAnchor, 80),
    cameraSide: pickEnum(rawAxis.cameraSide, CAMERA_AXIS_SIDES, "unknown"),
    notes: clipText(rawAxis.notes, 240),
  };

  const crossingMap = new Map<string, IntentionalAxisCrossing>();
  for (const item of Array.isArray(input.intentionalAxisCrossings) ? input.intentionalAxisCrossings : []) {
    const shotId = clipText(item?.shotId, 120);
    if (!shotId) continue;
    crossingMap.set(shotId, { shotId, reason: clipText(item?.reason, 400),
      reviewBasis: typeof item?.reviewBasis === "string" ? item.reviewBasis : undefined });
  }

  return {
    projectId,
    sceneId,
    doors,
    occluders,
    primaryAxis,
    intentionalAxisCrossings: [...crossingMap.values()].slice(0, 64),
    evidenceKind,
    evidenceNote: clipText(input.evidenceNote, 400),
  };
}
