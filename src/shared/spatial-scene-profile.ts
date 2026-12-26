import { evaluate180AxisContinuity } from "./spatial-camera-axis";
import {
  gateByEvidence,
  isStrongSpatialEvidence,
  SPATIAL_EVIDENCE_LABELS,
  worstSpatialStatus,
  type SpatialCheckItem,
  type SpatialEvidenceKind,
} from "./spatial-evidence";
import { relationMatches, shotRelationBasis, type ShotRelation } from "./shot-relations";
import type { Shot } from "./types/domain";
import type { Vec3Tuple } from "./types/spatial-stage";
import {
  DOOR_HINGE_LABELS,
  DOOR_OPEN_LABELS,
  DOOR_SCREEN_LABELS,
  OCCLUDER_PLACEMENT_LABELS,
  type DoorAxisEntry,
  type SceneSpatialProfile,
  type SceneSpatialReviewReport,
} from "./spatial-profile-schema";
export {
  DOOR_HINGE_SIDES,
  type DoorHingeSide,
  DOOR_HINGE_LABELS,
  DOOR_OPEN_DIRECTIONS,
  type DoorOpenDirection,
  DOOR_OPEN_LABELS,
  DOOR_SCREEN_SIDES,
  type DoorScreenSide,
  DOOR_SCREEN_LABELS,
  OCCLUDER_PLACEMENTS,
  type OccluderPlacement,
  OCCLUDER_PLACEMENT_LABELS,
  CAMERA_AXIS_SIDES,
  type CameraAxisSide,
  CAMERA_AXIS_SIDE_LABELS,
  type DoorAxisEntry,
  type SceneOccluderEntry,
  type ScenePrimaryAxis,
  type IntentionalAxisCrossing,
  type SceneSpatialProfile,
  type SaveSceneSpatialProfileInput,
  type SceneSpatialReviewReport,
  createEmptySceneSpatialProfile,
  normalizeSceneSpatialProfileInput,
} from "./spatial-profile-schema";

type ShotLike = Pick<Shot, "id" | "title" | "sceneId" | "episodeId" | "orderIndex" | "visualPrompt"> & {
  spatialBlocking?: Shot["spatialBlocking"];
  selectedImageTakeId?: string | null;
  selectedVideoTakeId?: string | null;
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
  const declared = profile?.evidenceKind ?? "unknown";
  const evidenceKind: SpatialEvidenceKind = isStrongSpatialEvidence(declared) && !profile?.evidenceNote.trim()
    ? "unknown" : declared;
  const evidenceLabel = SPATIAL_EVIDENCE_LABELS[evidenceKind];
  const relations = input.relations ?? [];
  const items: SpatialCheckItem[] = [];

  if (sceneShots.length === 0 || !profile || !profile.primaryAxis.leftAnchor || !profile.primaryAxis.rightAnchor ||
    profile.primaryAxis.cameraSide === "unknown") {
    items.push({ code: "scene_axis_incomplete", status: "needs_review", reason: "缺少本场镜头、轴线锚点或机位侧，轴线依据不足。" });
  }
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
        ? "作者登记实际生成画面，系统未核对实片像素"
        : evidenceKind === "mesh"
          ? "作者登记三维网格，仍需与成片对照"
          : "作者登记实拍或参考照片";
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
      const before = sceneShots.find(s => s.id === prevShotId);
      const after = sceneShots.find(s => s.id === currShotId);
      if (fromProfile.reviewBasis === shotRelationBasis([before, after])) {
        return { marked: true, reason: fromProfile.reason.trim() };
      }
    }
    if (prevShotId) {
      const rel = relations.find(
        (r) =>
          r.fromShotId === prevShotId &&
          r.toShotId === currShotId &&
          r.relationType === "reverse_angle" && relationMatches(r, sceneShots) && r.intentionalException,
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
        const insufficient = !occ.position || sceneShots.some(s => !s.spatialBlocking?.actors.length);
        if (insufficient) items.push({ code: "occluder_uncertain", status: "needs_review",
          reason: `「${occ.label}」缺少中心点、机位或角色站位。实际遮挡程度未知，请人工复核。` });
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
        if (!blockedDetected && !insufficient) {
          items.push(
            gateByEvidence(
              {
                code: "occluder_clear",
                status: "pass",
                reason: `主要遮挡物「${occ.label}」（${OCCLUDER_PLACEMENT_LABELS[occ.placement]}）在同场 ${sceneShots.length} 镜的起末中心点连线未命中，运动中段与实际遮挡仍需看片`,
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
      const discontinuity = relations.some(r => r.fromShotId === prev.id && r.toShotId === curr.id &&
        ((r.relationType === "time_jump" && r.timeJumpLabel) || (r.relationType === "insert" && r.returnToShotId)) &&
        relationMatches(r, sceneShots));
      if (discontinuity) {
        items.push({ code: "scene_pair_discontinuous", shotId: curr.id, status: "needs_review",
          reason: `${pair} 已标记跳时或插镜，请按时间变化或回主镜关系复核，不推断轴线连续。` });
        continue;
      }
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

  for (const mark of profile?.intentionalAxisCrossings ?? []) {
    const i = sceneShots.findIndex(s => s.id === mark.shotId);
    if (i < 0 || shotRelationBasis([sceneShots[i - 1], sceneShots[i]]) !== mark.reviewBasis) {
      items.push({ code: "scene_stale_exception", shotId: mark.shotId, status: "needs_review",
        reason: `「${sceneShots[i]?.title ?? mark.shotId}」越轴依据缺失或镜头已变化。请重新勾选并核对：${mark.reason}` });
    }
  }
  if (profile?.evidenceKind === "real_generation") {
    for (const shot of sceneShots) {
      if (!shot.selectedImageTakeId && !shot.selectedVideoTakeId) {
        items.push({ code: "scene_missing_picture", shotId: shot.id, status: "needs_review",
          reason: `「${shot.title}」没有采用画面，实际生成证据未知，请核对选版。` });
      }
    }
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
