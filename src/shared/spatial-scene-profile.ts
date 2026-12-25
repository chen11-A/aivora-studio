import { evaluate180AxisContinuity } from "./spatial-camera-axis";
import {
  gateByEvidence,
  isSpatialEvidenceKind,
  isStrongSpatialEvidence,
  SPATIAL_EVIDENCE_LABELS,
  worstSpatialStatus,
  type SpatialCheckItem,
  type SpatialCheckStatus,
  type SpatialEvidenceKind,
} from "./spatial-evidence";
import type { ShotRelation } from "./shot-relations";
import type { Shot } from "./types/domain";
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
  shotId: string;
  reason: string;
};

export type SceneSpatialProfile = {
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

const clipText = (value: unknown, max: number) => String(value ?? "").trim().slice(0, max);

function normalizeTuple(raw: unknown): Vec3Tuple | null {
  if (!Array.isArray(raw) || raw.length !== 3) return null;
  const nums = raw.map((v) => Number(v));
  if (!nums.every((n) => Number.isFinite(n))) return null;
  return [
    Math.max(-60, Math.min(60, nums[0]!)),
    Math.max(-20, Math.min(40, nums[1]!)),
    Math.max(-60, Math.min(60, nums[2]!)),
  ];
}

function pickEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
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
    crossingMap.set(shotId, { shotId, reason: clipText(item?.reason, 400) });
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

type ShotLike = Pick<Shot, "id" | "title" | "sceneId" | "episodeId" | "orderIndex" | "visualPrompt"> & {
  spatialBlocking?: Shot["spatialBlocking"];
};

/** Distance from point P to 3D line segment AB, plus clamped parameter t in [0, 1]. */
function pointToSegmentDistance(
  p: Vec3Tuple,
  a: Vec3Tuple,
  b: Vec3Tuple,
): { dist: number; t: number } {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const lenSq = abx * abx + aby * aby + abz * abz;
  if (lenSq < 1e-6) {
    return { dist: Math.hypot(p[0] - a[0], p[1] - a[1], p[2] - a[2]), t: 0 };
  }
  const apx = p[0] - a[0];
  const apy = p[1] - a[1];
  const apz = p[2] - a[2];
  const rawT = (apx * abx + apy * aby + apz * abz) / lenSq;
  const t = Math.max(0, Math.min(1, rawT));
  const cx = a[0] + abx * t;
  const cy = a[1] + aby * t;
  const cz = a[2] + abz * t;
  return { dist: Math.hypot(p[0] - cx, p[1] - cy, p[2] - cz), t: rawT };
}

function isPointBetweenCameraAndActor(point: Vec3Tuple, cam: Vec3Tuple, actor: Vec3Tuple): boolean {
  const { dist, t } = pointToSegmentDistance(point, cam, actor);
  return t > 0.1 && t < 0.92 && dist < 0.85;
}

function hasDoorSidePromptConflict(prompt: string, door: DoorAxisEntry): string | null {
  if (!prompt || (door.screenSide !== "left" && door.screenSide !== "right")) return null;
  const mentionsDoor = prompt.includes(door.label) || /门|出入口/.test(prompt);
  if (!mentionsDoor) return null;
  if (door.screenSide === "left" && /(画面右侧.*门|右侧.*(木门|正门|大门|门轴|门口)|门在(画面)?右)/.test(prompt)) {
    return `提示词描述门位于右侧，与空间档案登记的「${door.label}：画面左侧」相反`;
  }
  if (door.screenSide === "right" && /(画面左侧.*门|左侧.*(木门|正门|大门|门轴|门口)|门在(画面)?左)/.test(prompt)) {
    return `提示词描述门位于左侧，与空间档案登记的「${door.label}：画面右侧」相反`;
  }
  return null;
}

/**
 * R52 multi-shot scene spatial continuity reviewer.
 * Evaluates door axis, occluders, reverse-angle / 180° axis continuity, and intentional axis crossings
 * across all shots in the same scene. Strictly read-only — never modifies shots or takes.
 * Weak/missing evidence (unknown / depth_preview) NEVER yields "pass" — always downgraded to "needs_review".
 */
export function reviewSceneSpatialContinuity(input: {
  profile: SceneSpatialProfile | null | undefined;
  sceneId: string;
  sceneTitle?: string;
  shots: ReadonlyArray<ShotLike>;
  relations?: ReadonlyArray<ShotRelation>;
}): SceneSpatialReviewReport {
  const sceneName = input.sceneTitle?.trim() || input.sceneId;
  const sceneShots = input.shots
    .filter((s) => s.sceneId === input.sceneId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const profile = input.profile ?? null;
  const evidenceKind: SpatialEvidenceKind = profile?.evidenceKind ?? "unknown";
  const evidenceLabel = SPATIAL_EVIDENCE_LABELS[evidenceKind];
  const relations = input.relations ?? [];
  const items: SpatialCheckItem[] = [];

  if (!profile) {
    items.push({
      code: "scene_profile_missing",
      status: "needs_review",
      reason: `场景「${sceneName}」尚未建立空间档案（缺少门轴、主要遮挡物、轴线与证据类型），不能自动判通过，需人工复核。`,
    });
  } else if (!isStrongSpatialEvidence(evidenceKind)) {
    items.push({
      code: "scene_evidence_weak",
      status: "needs_review",
      reason:
        evidenceKind === "depth_preview"
          ? `场景「${sceneName}」当前空间证据仅为「${evidenceLabel}」，简化点云/深度预览不等同真实三维几何与最终生成画面，所有通过项均降级为需人工复核。`
          : `场景「${sceneName}」当前空间证据为「${evidenceLabel}」，缺少实拍照片、三维网格或真实生成画面依据，所有通过项均降级为需人工复核。`,
    });
  } else {
    const basisHint =
      evidenceKind === "real_generation"
        ? "已依据实际生成画面复核"
        : evidenceKind === "mesh"
          ? "已依据导入的三维网格几何复核（仍建议与最终生成成片对照）"
          : "已依据实拍/参考照片复核";
    items.push({
      code: "scene_evidence_recorded",
      status: "pass",
      reason: `场景「${sceneName}」空间证据类型：「${evidenceLabel}」——${basisHint}${profile.evidenceNote ? `（${profile.evidenceNote}）` : ""}。`,
    });
  }

  // Helper to lookup intentional axis crossing reason from profile or shot_relations
  const findIntentionalCrossing = (
    prevShotId: string | null,
    currShotId: string,
  ): { marked: boolean; reason: string } => {
    const fromProfile = profile?.intentionalAxisCrossings.find((c) => c.shotId === currShotId);
    if (fromProfile) {
      return { marked: true, reason: fromProfile.reason.trim() };
    }
    if (prevShotId) {
      const rel = relations.find(
        (r) =>
          r.fromShotId === prevShotId &&
          r.toShotId === currShotId &&
          r.intentionalException,
      );
      if (rel) {
        return { marked: true, reason: rel.exceptionReason.trim() };
      }
    }
    return { marked: false, reason: "" };
  };

  // 1. Door axis / doorway checks
  if (profile) {
    if (profile.doors.length === 0) {
      items.push({
        code: "door_axis_unrecorded",
        status: "needs_review",
        reason: `场景「${sceneName}」空间档案未登记门轴/出入口方向，如涉及开关门或进出镜需人工复核。`,
      });
    } else {
      for (const door of profile.doors) {
        if (
          door.hingeSide === "unknown" ||
          door.opensDirection === "unknown" ||
          door.screenSide === "unknown"
        ) {
          items.push({
            code: "door_axis_incomplete",
            status: "needs_review",
            reason: `门/出入口「${door.label}」的门轴侧（${DOOR_HINGE_LABELS[door.hingeSide]}）、开启方向（${DOOR_OPEN_LABELS[door.opensDirection]}）或画面方位（${DOOR_SCREEN_LABELS[door.screenSide]}）存在未知项，需人工复核。`,
          });
          continue;
        }
        let doorConflictFound = false;
        for (let i = 0; i < sceneShots.length; i += 1) {
          const shot = sceneShots[i]!;
          const conflict = hasDoorSidePromptConflict(shot.visualPrompt, door);
          if (!conflict) continue;
          doorConflictFound = true;
          const prev = i > 0 ? sceneShots[i - 1]! : null;
          const crossing = findIntentionalCrossing(prev?.id ?? null, shot.id);
          if (crossing.marked && crossing.reason) {
            items.push({
              code: "door_axis_intentional_flip",
              shotId: shot.id,
              status: "exception",
              reason: `镜头「${shot.title}」${conflict}（已记录有意越轴/反打理由：${crossing.reason}）。`,
            });
          } else {
            items.push({
              code: "door_axis_direction_conflict",
              shotId: shot.id,
              status: "warning",
              reason: `镜头「${shot.title}」${conflict}，且未记录有意越轴理由，可能导致门轴左右方向穿帮。`,
            });
          }
        }
        if (!doorConflictFound) {
          items.push(
            gateByEvidence(
              {
                code: "door_axis_consistent",
                status: "pass",
                reason: `门/出入口「${door.label}」（${DOOR_HINGE_LABELS[door.hingeSide]} · ${DOOR_OPEN_LABELS[door.opensDirection]} · ${DOOR_SCREEN_LABELS[door.screenSide]}）在同场 ${sceneShots.length} 镜中未发现门轴方向冲突`,
              },
              evidenceKind,
            ),
          );
        }
      }
    }

    // 2. Occluder checks
    if (profile.occluders.length === 0) {
      items.push({
        code: "occluders_unrecorded",
        status: "needs_review",
        reason: `场景「${sceneName}」空间档案未登记主要遮挡物，无法核对前景/中景遮挡，需人工复核。`,
      });
    } else {
      for (const occ of profile.occluders) {
        if (occ.placement === "unknown") {
          items.push({
            code: "occluder_placement_unknown",
            status: "needs_review",
            reason: `主要遮挡物「${occ.label}」未标明前景/中景/背景层次，需人工复核遮挡关系。`,
          });
          continue;
        }
        let blockedDetected = false;
        for (const shot of sceneShots) {
          const blocking = shot.spatialBlocking;
          if (occ.position && blocking && blocking.actors.length > 0) {
            const blockedActors = blocking.actors.filter(
              (actor) =>
                isPointBetweenCameraAndActor(occ.position!, blocking.cameraStart.position, actor.startPos) ||
                isPointBetweenCameraAndActor(occ.position!, blocking.cameraEnd.position, actor.endPos),
            );
            if (blockedActors.length > 0) {
              blockedDetected = true;
              const actorNames = blockedActors.map((a) => a.label).join("、");
              items.push({
                code: "occluder_sightline_blocked",
                shotId: shot.id,
                status: isStrongSpatialEvidence(evidenceKind) ? "warning" : "needs_review",
                reason: isStrongSpatialEvidence(evidenceKind)
                  ? `镜头「${shot.title}」中遮挡物「${occ.label}」位于机位与角色（${actorNames}）视线之间，可能遮挡主体，请调整机位或确认遮挡构图。`
                  : `镜头「${shot.title}」中遮挡物「${occ.label}」位于机位与角色（${actorNames}）之间，但当前证据仅为「${evidenceLabel}」，无法确认真实网格遮挡，需人工复核。`,
              });
            }
          }
        }
        if (!blockedDetected && occ.blocksSightline) {
          blockedDetected = true;
          items.push({
            code: "occluder_marked_blocking",
            status: "needs_review",
            reason: `主要遮挡物「${occ.label}」（${OCCLUDER_PLACEMENT_LABELS[occ.placement]}）被标记为可能阻挡视线，同场换机位/反打时需人工复核主体露出。`,
          });
        }
        if (!blockedDetected) {
          items.push(
            gateByEvidence(
              {
                code: "occluder_clear",
                status: "pass",
                reason: `主要遮挡物「${occ.label}」（${OCCLUDER_PLACEMENT_LABELS[occ.placement]}）在同场 ${sceneShots.length} 镜中未见视线穿帮遮挡`,
              },
              evidenceKind,
            ),
          );
        }
      }
    }
  }

  // 3. Multi-shot 180° axis, reverse-angle & intentional crossing checks across all consecutive shots in the scene
  if (sceneShots.length >= 2) {
    for (let i = 1; i < sceneShots.length; i += 1) {
      const prev = sceneShots[i - 1]!;
      const curr = sceneShots[i]!;
      const pair = `同场镜头「${prev.title}」→「${curr.title}」`;
      const reverseRel = relations.find(
        (r) => r.fromShotId === prev.id && r.toShotId === curr.id && r.relationType === "reverse_angle",
      );
      const axisLabel = reverseRel ? "反打 180° 轴线" : "同场 180° 轴线";

      if (!prev.spatialBlocking || !curr.spatialBlocking) {
        items.push({
          code: "scene_pair_blocking_missing",
          shotId: curr.id,
          status: "needs_review",
          reason: `${pair} 缺少一侧 3D 沙盘站位，无法校验${axisLabel}，需人工复核。`,
        });
        continue;
      }

      const report = evaluate180AxisContinuity(curr.spatialBlocking, prev.spatialBlocking);
      if (report.status === "conflict") {
        const crossing = findIntentionalCrossing(prev.id, curr.id);
        if (crossing.marked && crossing.reason) {
          items.push({
            code: "scene_intentional_axis_crossing",
            shotId: curr.id,
            status: "exception",
            reason: `${pair} 越过${axisLabel}（上一镜 ${report.prevOrderLabel}，本镜 ${report.currentOrderLabel}）；已记录有意越轴理由：${crossing.reason}。`,
          });
        } else if (crossing.marked) {
          items.push({
            code: "scene_axis_crossing_missing_reason",
            shotId: curr.id,
            status: "warning",
            reason: `${pair} 越过${axisLabel}（上一镜 ${report.prevOrderLabel}，本镜 ${report.currentOrderLabel}）；虽标记为有意越轴但未填写理由，仍按警告处理。`,
          });
        } else {
          items.push({
            code: "scene_axis_violation",
            shotId: curr.id,
            status: "warning",
            reason: `${pair} 越过${axisLabel}（上一镜 ${report.prevOrderLabel}，本镜 ${report.currentOrderLabel}），且未登记有意越轴理由。`,
          });
        }
      } else if (report.status === "consistent") {
        items.push(
          gateByEvidence(
            {
              code: reverseRel ? "scene_reverse_angle_consistent" : "scene_axis_consistent",
              shotId: curr.id,
              status: "pass",
              reason: `${pair} 保持${axisLabel}同侧，角色画面左右顺序一致`,
            },
            evidenceKind,
          ),
        );
      } else {
        items.push({
          code: "scene_axis_unknown",
          shotId: curr.id,
          status: "needs_review",
          reason: `${pair} ${report.message || "无法判断轴线"}需人工复核。`,
        });
      }
    }
  } else if (sceneShots.length === 1) {
    items.push(
      gateByEvidence(
        {
          code: "scene_single_shot",
          shotId: sceneShots[0]!.id,
          status: "pass",
          reason: `场景「${sceneName}」当前仅 1 镜，待新增同场分镜后自动复核多镜轴线与反打`,
        },
        evidenceKind,
      ),
    );
  }

  const status = worstSpatialStatus(items);
  const warnCount = items.filter((i) => i.status === "warning").length;
  const reviewCount = items.filter((i) => i.status === "needs_review").length;
  const excCount = items.filter((i) => i.status === "exception").length;
  const summary =
    status === "warning"
      ? `场景「${sceneName}」（${sceneShots.length} 镜，证据：${evidenceLabel}）发现 ${warnCount} 项空间冲突警告，${reviewCount} 项需人工复核，${excCount} 项有意例外。`
      : status === "needs_review"
        ? `场景「${sceneName}」（${sceneShots.length} 镜，证据：${evidenceLabel}）有 ${reviewCount} 项缺少足够证据或站位信息，需人工复核。`
        : status === "exception"
          ? `场景「${sceneName}」（${sceneShots.length} 镜，证据：${evidenceLabel}）无未解释冲突，含 ${excCount} 项已登记理由的有意越轴/例外。`
          : `场景「${sceneName}」（${sceneShots.length} 镜，证据：${evidenceLabel}）空间档案与同场多镜复核通过。`;

  return {
    sceneId: input.sceneId,
    status,
    evidenceKind,
    evidenceLabel,
    shotCount: sceneShots.length,
    summary,
    items,
  };
}
