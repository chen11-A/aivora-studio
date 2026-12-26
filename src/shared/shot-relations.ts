import { evaluate180AxisContinuity } from "./spatial-camera-axis";
import {
  gateByEvidence,
  isSpatialEvidenceKind,
  type SpatialCheckItem,
  type SpatialEvidenceKind,
} from "./spatial-evidence";
import type { Shot } from "./types/domain";

/** R54 shot relation types (镜头关系). */
export const SHOT_RELATION_TYPES = ["continuous_action", "reverse_angle", "insert", "time_jump", "match_cut"] as const;
export type ShotRelationType = (typeof SHOT_RELATION_TYPES)[number];

export const SHOT_RELATION_LABELS: Record<ShotRelationType, string> = {
  continuous_action: "连续动作",
  reverse_angle: "反打",
  insert: "插镜",
  time_jump: "跳时",
  match_cut: "匹配剪辑",
};

export function isShotRelationType(value: unknown): value is ShotRelationType {
  return typeof value === "string" && (SHOT_RELATION_TYPES as readonly string[]).includes(value);
}

export type ShotRelation = {
  id: string;
  projectId: string;
  fromShotId: string;
  toShotId: string;
  relationType: ShotRelationType;
  /** 动作衔接说明（连续动作必填） */
  actionHandoff: string;
  /** 插镜后回到主镜的镜头 ID（插镜必填） */
  returnToShotId: string | null;
  /** 跳时标记，例如「三天后」（跳时必填） */
  timeJumpLabel: string;
  intentionalException: boolean;
  exceptionReason: string;
  evidenceKind: SpatialEvidenceKind;
  evidenceNote: string;
  createdAt: string;
  updatedAt: string;
  /** Frozen source IDs, cut windows and states captured at review. */
  reviewBasis?: string;
};

export type SaveShotRelationInput = {
  expectedBasis?: string;
  projectId: string;
  /** Omit to create; provide to update an existing relation. */
  id?: string;
  fromShotId: string;
  toShotId: string;
  relationType: ShotRelationType;
  actionHandoff?: string;
  returnToShotId?: string | null;
  timeJumpLabel?: string;
  intentionalException?: boolean;
  exceptionReason?: string;
  evidenceKind?: SpatialEvidenceKind;
  evidenceNote?: string;
};

export function normalizeShotRelationInput(input: SaveShotRelationInput): Required<Omit<SaveShotRelationInput, "id">> & { id?: string } {
  if (!input || typeof input !== "object") throw new Error("镜头关系参数无效。");
  const projectId = String(input.projectId ?? "").trim();
  const fromShotId = String(input.fromShotId ?? "").trim();
  const toShotId = String(input.toShotId ?? "").trim();
  if (!projectId || !fromShotId || !toShotId) throw new Error("请选择关系的前后两个镜头。");
  if (fromShotId === toShotId) throw new Error("镜头关系的前后镜头不能是同一个镜头。");
  if (!isShotRelationType(input.relationType)) throw new Error("未知的镜头关系类型。");
  const evidenceKind = input.evidenceKind ?? "unknown";
  if (!isSpatialEvidenceKind(evidenceKind)) throw new Error("未知的证据类型。");
  const clip = (value: unknown, max: number) => String(value ?? "").trim().slice(0, max);
  return {
    id: input.id ? String(input.id) : undefined,
    expectedBasis: String(input.expectedBasis ?? ""),
    projectId,
    fromShotId,
    toShotId,
    relationType: input.relationType,
    actionHandoff: clip(input.actionHandoff, 400),
    returnToShotId: input.returnToShotId ? String(input.returnToShotId).trim() || null : null,
    timeJumpLabel: clip(input.timeJumpLabel, 120),
    intentionalException: input.intentionalException === true,
    exceptionReason: clip(input.exceptionReason, 400),
    evidenceKind,
    evidenceNote: clip(input.evidenceNote, 400),
  };
}

type ShotLike = Pick<Shot, "id" | "title" | "episodeId" | "sceneId" | "orderIndex"> & {
  spatialBlocking?: Shot["spatialBlocking"];
} & Partial<Pick<Shot, "updatedAt" | "selectedVideoTakeId" | "selectedImageTakeId" | "trimInSec" |
  "trimOutSec" | "durationSec" | "playbackRate" | "freezeTailSec" | "performanceSheet">>;

export function shotRelationBasis(shots: ReadonlyArray<ShotLike | null | undefined>): string {
  return JSON.stringify(shots.map(s => s && [
    s.id, s.episodeId, s.sceneId, s.orderIndex, s.updatedAt, s.selectedVideoTakeId, s.selectedImageTakeId,
    s.trimInSec, s.trimOutSec, s.durationSec, s.playbackRate, s.freezeTailSec,
    s.spatialBlocking?.cameraStart, s.spatialBlocking?.cameraEnd, s.spatialBlocking?.actors,
  ]));
}

export function relationMatches(relation: ShotRelation, shots: ReadonlyArray<ShotLike>): boolean {
  const ids = [relation.fromShotId, relation.toShotId];
  if (relation.relationType === "insert" && relation.returnToShotId) ids.push(relation.returnToShotId);
  return relation.reviewBasis === shotRelationBasis(ids.map(id => shots.find(shot => shot.id === id)));
}

function distance3(a: readonly number[], b: readonly number[]): number {
  return Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
}

/** Max believable position jump (meters on the sandbox floor) between a continuous action's tail and head. */
export const CONTINUOUS_ACTION_MAX_JUMP_M = 1.5;

/**
 * Explainable check of a single relation. Never mutates shots. A violation with a recorded
 * intentional-exception reason becomes status "exception"; without reason it stays a warning.
 */
export function checkShotRelation(relation: ShotRelation, shots: ReadonlyArray<ShotLike>): SpatialCheckItem[] {
  const from = shots.find((s) => s.id === relation.fromShotId);
  const to = shots.find((s) => s.id === relation.toShotId);
  const label = SHOT_RELATION_LABELS[relation.relationType];
  const base = { relationId: relation.id, shotId: relation.toShotId };
  if (!from || !to) {
    return [{ ...base, code: "relation_missing_shot", status: "warning", reason: `「${label}」关系引用的镜头已不存在，请重新指定（不会自动删除该关系）。` }];
  }
  const pair = `「${from.title}」→「${to.title}」`;
  const violations: SpatialCheckItem[] = [];
  const passes: SpatialCheckItem[] = [];
  const reviews: SpatialCheckItem[] = [];

  if (from.episodeId !== to.episodeId || from.orderIndex >= to.orderIndex) {
    return [{ ...base, code: "relation_invalid_pair", status: "warning", reason: `${pair} 前后顺序或分集已变化，请重新指定关系。` }];
  }
  const current = relationMatches(relation, shots);
  if (!current) {
    reviews.push({ ...base, code: "relation_stale", status: "needs_review",
      reason: `${pair} 缺少原版本或镜头已有改动，原证据与例外暂停生效。请重新核对并保存。` });
  }
  if (!relation.evidenceNote.trim() || !["photo", "mesh", "real_generation"].includes(relation.evidenceKind)) {
    reviews.push({ ...base, code: "relation_evidence_missing", status: "needs_review",
      reason: `${pair} 仅能核对标记与结构，实际画面接缝证据不足，请人工复核。` });
  }
  switch (relation.relationType) {
    case "continuous_action": {
      if (!relation.actionHandoff) {
        violations.push({ ...base, code: "continuous_action_no_handoff", status: "warning", reason: `${pair} 标记为连续动作，但未说明动作衔接（上一镜结束动作与本镜起始动作）。` });
      } else {
        passes.push({ ...base, code: "continuous_action_handoff", status: "pass", reason: `${pair} 已记录动作衔接：${relation.actionHandoff}` });
      }
      const a = from.spatialBlocking, b = to.spatialBlocking;
      if (a && b && from.sceneId === to.sceneId) {
        if (!b.actors.some(actor => a.actors.some(prev => prev.assetId === actor.assetId))) {
          reviews.push({ ...base, code: "continuous_action_no_actor", status: "needs_review",
            reason: `${pair} 没有同一角色的出入站位，位置衔接未知。` });
        }
        for (const actor of b.actors) {
          const prev = a.actors.find((p) => p.assetId === actor.assetId);
          if (!prev) continue;
          const jump = distance3(prev.endPos, actor.startPos);
          if (jump > CONTINUOUS_ACTION_MAX_JUMP_M) {
            violations.push({ ...base, code: "continuous_action_position_jump", status: "warning", reason: `${pair} 连续动作中「${actor.label}」沙盘站位跳变约 ${jump.toFixed(1)} 米，动作可能接不上。` });
          }
        }
      } else {
        reviews.push({ ...base, code: "continuous_action_no_blocking", status: "needs_review", reason: `${pair} 不在同一场景或站位不全，无法核对角色位置衔接，需人工复核。` });
      }
      break;
    }
    case "reverse_angle": {
      const a = from.spatialBlocking, b = to.spatialBlocking;
      if (!a || !b || from.sceneId !== to.sceneId) {
        reviews.push({ ...base, code: "reverse_angle_no_blocking", status: "needs_review", reason: `${pair} 为反打，但场景不同或缺少沙盘站位，无法检查 180° 轴线，需人工复核。` });
        break;
      }
      const report = evaluate180AxisContinuity(b, a);
      if (report.status === "conflict") {
        violations.push({ ...base, code: "reverse_angle_axis_crossed", status: "warning", reason: `${pair} 反打越过 180° 轴线：上一镜 ${report.prevOrderLabel}，本镜 ${report.currentOrderLabel}。` });
      } else if (report.status === "consistent") {
        passes.push({ ...base, code: "reverse_angle_axis_ok", status: "pass", reason: `${pair} 反打保持 180° 轴线一侧（沙盘角色左右顺序一致）` });
      } else {
        reviews.push({ ...base, code: "reverse_angle_axis_unknown", status: "needs_review", reason: `${pair} ${report.message || "无法判断轴线"}需人工复核。` });
      }
      break;
    }
    case "insert": {
      if (!relation.returnToShotId) {
        violations.push({ ...base, code: "insert_no_return", status: "warning", reason: `${pair} 为插镜，但未指定插镜之后回到主镜的镜头。` });
        break;
      }
      const back = shots.find((s) => s.id === relation.returnToShotId);
      if (!back) {
        violations.push({ ...base, code: "insert_return_missing", status: "warning", reason: `${pair} 插镜指定的回主镜镜头已不存在。` });
      } else if (back.episodeId !== to.episodeId || back.orderIndex <= to.orderIndex) {
        violations.push({ ...base, code: "insert_return_order", status: "warning", reason: `${pair} 插镜的回主镜镜头「${back.title}」不在插镜之后，观众无法回到主镜。` });
      } else {
        passes.push({ ...base, code: "insert_return_ok", status: "pass", reason: `${pair} 已指定插镜后返回「${back.title}」` });
        if (back.sceneId !== from.sceneId) {
          reviews.push({ ...base, code: "insert_return_scene", status: "needs_review",
            reason: `${pair} 返回镜与原主镜场景不同，请复核回切依据。` });
        }
      }
      break;
    }
    case "time_jump": {
      if (!relation.timeJumpLabel) {
        violations.push({ ...base, code: "time_jump_unmarked", status: "warning", reason: `${pair} 为跳时，但未明确标记时间变化（例如「三天后」「当晚」）。` });
      } else {
        passes.push({ ...base, code: "time_jump_marked", status: "pass", reason: `${pair} 已标记跳时：${relation.timeJumpLabel}` });
      }
      break;
    }
    case "match_cut": {
      if (!relation.evidenceNote) {
        reviews.push({ ...base, code: "match_cut_no_basis", status: "needs_review", reason: `${pair} 为匹配剪辑，但未写明匹配依据（形状/动作/构图），需人工复核。` });
      } else {
        passes.push({ ...base, code: "match_cut_basis", status: "pass", reason: `${pair} 匹配依据：${relation.evidenceNote}` });
      }
      break;
    }
  }

  if (violations.length > 0) {
    const annotated = violations.map(v => {
      const exceptionAllowed = v.code === "continuous_action_position_jump" || v.code === "reverse_angle_axis_crossed";
      if (exceptionAllowed && current && relation.intentionalException && relation.exceptionReason.trim()) {
        return { ...v, status: "exception" as const, reason: `${v.reason}（有意例外，理由：${relation.exceptionReason}）` };
      }
      if (relation.intentionalException && !relation.exceptionReason.trim()) {
        return { ...v, reason: `${v.reason}（有意例外缺少理由，仍按警告处理）` };
      }
      return v;
    });
    return [...annotated, ...reviews];
  }
  const gated = passes.map(p => gateByEvidence(p, current && relation.evidenceNote.trim() ? relation.evidenceKind : "unknown"));
  return [...gated, ...reviews];
}

export function checkShotRelations(relations: ReadonlyArray<ShotRelation>, shots: ReadonlyArray<ShotLike>): SpatialCheckItem[] {
  return relations.flatMap((r) => checkShotRelation(r, shots));
}
