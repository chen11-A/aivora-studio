import { readShotByIdFromDb } from "./project-reader";
import { randomUUID } from "node:crypto";
import {
  checkShotRelations,
  shotRelationBasis,
  isShotRelationType,
  normalizeShotRelationInput,
  type SaveShotRelationInput,
  type ShotRelation,
  type ShotRelationType,
} from "../../shared/shot-relations";
import {
  isSpatialEvidenceKind,
  worstSpatialStatus,
  type SpatialCheckItem,
  type SpatialCheckStatus,
  type SpatialEvidenceKind,
} from "../../shared/spatial-evidence";
import type { ProjectStore } from "./project-store";

type ShotRelationRow = {
  id: string;
  project_id: string;
  from_shot_id: string;
  to_shot_id: string;
  relation_type: string;
  action_handoff: string;
  return_to_shot_id: string | null;
  time_jump_label: string;
  intentional_exception: number;
  exception_reason: string;
  evidence_kind: string;
  evidence_note: string;
  created_at: string;
  updated_at: string;
};

// Keep historical free-text rows readable. A legacy row cannot grant an exception on new footage.
function evidence(raw: string): Pick<ShotRelation, "evidenceNote" | "reviewBasis"> {
  if (raw.startsWith("spatial-v1:")) {
    try {
      const value = JSON.parse(raw.slice("spatial-v1:".length)) as { note?: unknown; basis?: unknown };
      if (typeof value.note === "string" && typeof value.basis === "string") {
        return { evidenceNote: value.note, reviewBasis: value.basis };
      }
    } catch { /* Preserve the original author note on malformed data. */ }
  }
  return { evidenceNote: raw };
}

function rowToRelation(row: ShotRelationRow): ShotRelation {
  const relationType: ShotRelationType = isShotRelationType(row.relation_type)
    ? row.relation_type
    : "continuous_action";
  const evidenceKind: SpatialEvidenceKind = isSpatialEvidenceKind(row.evidence_kind)
    ? row.evidence_kind
    : "unknown";
  return {
    id: row.id,
    projectId: row.project_id,
    fromShotId: row.from_shot_id,
    toShotId: row.to_shot_id,
    relationType,
    actionHandoff: row.action_handoff ?? "",
    returnToShotId: row.return_to_shot_id ?? null,
    timeJumpLabel: row.time_jump_label ?? "",
    intentionalException: Boolean(row.intentional_exception),
    exceptionReason: row.exception_reason ?? "",
    evidenceKind,
    ...evidence(row.evidence_note ?? ""),
    ...(!isShotRelationType(row.relation_type) ? { reviewBasis: undefined } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function workspaceShotRelations(db: import("./sqlite-driver").SqliteDriver, projectId: string) {
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shot_relations'")) return [];
  return db.all<ShotRelationRow>("SELECT * FROM shot_relations WHERE project_id=? ORDER BY created_at,id", projectId).map(rowToRelation);
}

export function listShotRelations(
  projects: ProjectStore,
  input: { projectId: string; shotId?: string; episodeId?: string },
): ShotRelation[] {
  const allRows = projects.withProjectDb(input.projectId, (db) => {
    if (input.shotId) {
      return db.all<ShotRelationRow>(
        `SELECT id, project_id, from_shot_id, to_shot_id, relation_type, action_handoff,
                return_to_shot_id, time_jump_label, intentional_exception, exception_reason,
                evidence_kind, evidence_note, created_at, updated_at
         FROM shot_relations
         WHERE project_id = ? AND (from_shot_id = ? OR to_shot_id = ? OR return_to_shot_id = ?)
         ORDER BY created_at ASC`,
        input.projectId,
        input.shotId,
        input.shotId,
        input.shotId,
      );
    }
    return db.all<ShotRelationRow>(
      `SELECT id, project_id, from_shot_id, to_shot_id, relation_type, action_handoff,
              return_to_shot_id, time_jump_label, intentional_exception, exception_reason,
              evidence_kind, evidence_note, created_at, updated_at
       FROM shot_relations
       WHERE project_id = ?
       ORDER BY created_at ASC`,
      input.projectId,
    );
  });
  const relations = allRows.map(rowToRelation);
  if (!input.episodeId) return relations;
  const ws = projects.openProject(input.projectId);
  const epShotIds = new Set(ws.shots.filter((s) => s.episodeId === input.episodeId).map((s) => s.id));
  return relations.filter((r) => epShotIds.has(r.fromShotId) || epShotIds.has(r.toShotId));
}

export function saveShotRelation(
  projects: ProjectStore,
  rawInput: SaveShotRelationInput,
): ShotRelation {
  const input = normalizeShotRelationInput(rawInput);
  const now = new Date().toISOString();
  return projects.withProjectDb(input.projectId, (db) =>
    db.transaction(() => {
      const existing = input.id
        ? db.get<ShotRelationRow>(
            `SELECT id, project_id, from_shot_id, to_shot_id, relation_type, action_handoff,
                    return_to_shot_id, time_jump_label, intentional_exception, exception_reason,
                    evidence_kind, evidence_note, created_at, updated_at
             FROM shot_relations
             WHERE project_id = ? AND id = ?`,
            input.projectId,
            input.id,
          )
        : undefined;
      if (input.id && !existing) throw new Error("原关系已移除或不属于当前作品，请刷新后再编辑。");
      const from = readShotByIdFromDb(db, input.fromShotId);
      const to = readShotByIdFromDb(db, input.toShotId);
      if (!from || !to || from.episodeId !== to.episodeId || from.orderIndex >= to.orderIndex ||
        !db.get("SELECT id FROM episodes WHERE id=? AND project_id=?", from.episodeId, input.projectId)) {
        throw new Error("请选择当前作品同一分集中顺序正确的前后镜。");
      }
      const returnId = input.relationType === "insert" ? input.returnToShotId : null;
      const back = returnId ? readShotByIdFromDb(db, returnId) : null;
      if (returnId && (!back || back.episodeId !== from.episodeId || back.orderIndex <= to.orderIndex)) {
        throw new Error("回主镜必须属于同一分集，且位于插镜之后。");
      }
      const basis = shotRelationBasis(back ? [from, to, back] : [from, to]);
      if (input.expectedBasis && input.expectedBasis !== basis) throw new Error("镜头或采用版本已变，请重新核对。");
      const id = existing?.id ?? `srel_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const createdAt = existing?.created_at ?? now;
      db.run(
        `INSERT OR REPLACE INTO shot_relations (
          id, project_id, from_shot_id, to_shot_id, relation_type, action_handoff,
          return_to_shot_id, time_jump_label, intentional_exception, exception_reason,
          evidence_kind, evidence_note, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.projectId,
        input.fromShotId,
        input.toShotId,
        input.relationType,
        input.actionHandoff,
        returnId,
        input.timeJumpLabel,
        input.intentionalException ? 1 : 0,
        input.exceptionReason,
        input.evidenceKind,
        "spatial-v1:" + JSON.stringify({ note: input.evidenceNote, basis }),
        createdAt,
        now,
      );
      const saved = db.get<ShotRelationRow>(
        `SELECT id, project_id, from_shot_id, to_shot_id, relation_type, action_handoff,
                return_to_shot_id, time_jump_label, intentional_exception, exception_reason,
                evidence_kind, evidence_note, created_at, updated_at
         FROM shot_relations
         WHERE project_id = ? AND id = ?`,
        input.projectId,
        id,
      );
      if (!saved) throw new Error("保存镜头关系失败。");
      return rowToRelation(saved);
    }),
  );
}

export function deleteShotRelation(
  projects: ProjectStore,
  input: { projectId: string; relationId: string },
): { deleted: boolean } {
  return projects.withProjectDb(input.projectId, (db) => {
    const res = db.run(
      `DELETE FROM shot_relations WHERE project_id = ? AND id = ?`,
      input.projectId,
      input.relationId,
    );
    return { deleted: Number(res.changes) > 0 };
  });
}

export function checkProjectShotRelations(
  projects: ProjectStore,
  input: { projectId: string; shotId?: string; episodeId?: string },
): { relations: ShotRelation[]; items: SpatialCheckItem[]; status: SpatialCheckStatus } {
  const ws = projects.openProject(input.projectId);
  const relations = listShotRelations(projects, input);
  const items = checkShotRelations(relations, ws.shots);
  return {
    relations,
    items,
    status: worstSpatialStatus(items),
  };
}
