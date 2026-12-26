import { createHash } from "node:crypto";
import { z } from "zod";
import { latestWithFieldRevisions } from "./visual-spec-inheritance";
import { attachVisualPins, pinVisualParents } from "./visual-spec-pins";
import {
  VisualSpecContentSchema,
  VisualSpecScopeSchema,
  type FreezeVisualSpecVersionInput,
  type SaveVisualSpecVersionInput,
  type TakeVisualSpecProvenance,
  type VisualSpecScope,
  type VisualSpecVersion,
} from "../../shared/types/visual-spec";
import type { SqliteDriver } from "./sqlite-driver";

const SaveInputSchema = z.object({
  projectId: z.string().min(1).max(120),
  scope: VisualSpecScopeSchema,
  scopeId: z.string().min(1).max(120),
  expectedRevision: z.number().int().min(0),
  content: VisualSpecContentSchema,
  reason: z.string().max(2000).default(""),
  frozen: z.boolean().default(false),
});

const FreezeInputSchema = z.object({
  projectId: z.string().min(1).max(120),
  scope: VisualSpecScopeSchema,
  scopeId: z.string().min(1).max(120),
  expectedRevision: z.number().int().min(1),
});

type VisualSpecRow = {
  project_id: string;
  scope_type: VisualSpecScope;
  scope_id: string;
  revision: number;
  content_json: string;
  content_sha256: string;
  reason: string;
  frozen: number;
  created_at: string;
};

type TakeProvenanceRow = {
  take_id: string;
  project_id: string;
  shot_id: string;
  effective_spec_digest: string;
  snapshot_json: string;
  resolved_at: string;
};

function hasTable(db: SqliteDriver, name: string): boolean {
  return Boolean(
    db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name),
  );
}

function parseVersionRow(row: VisualSpecRow): VisualSpecVersion {
  const actualSha = createHash("sha256").update(row.content_json).digest("hex");
  if (actualSha !== row.content_sha256) {
    throw new Error("视觉规范版本内容摘要校验失败");
  }
  return {
    projectId: row.project_id,
    scope: row.scope_type,
    scopeId: row.scope_id,
    revision: row.revision,
    content: VisualSpecContentSchema.parse(JSON.parse(row.content_json)),
    contentSha256: row.content_sha256,
    reason: row.reason,
    frozen: Boolean(row.frozen),
    createdAt: row.created_at,
  };
}

function parseProvenanceRow(row: TakeProvenanceRow): TakeVisualSpecProvenance {
  return {
    takeId: row.take_id,
    projectId: row.project_id,
    shotId: row.shot_id,
    effectiveSpecDigest: row.effective_spec_digest,
    snapshotJson: row.snapshot_json,
    resolvedAt: row.resolved_at,
  };
}

function assertScopeExists(
  db: SqliteDriver,
  projectId: string,
  scope: VisualSpecScope,
  scopeId: string,
): void {
  const found =
    scope === "project"
      ? db.get("SELECT id FROM projects WHERE id = ? AND id = ?", projectId, scopeId)
      : scope === "scene"
        ? db.get(
            "SELECT scenes.id FROM scenes JOIN episodes ON episodes.id = scenes.episode_id WHERE episodes.project_id = ? AND scenes.id = ?",
            projectId,
            scopeId,
          )
        : db.get(
            "SELECT shots.id FROM shots JOIN episodes ON episodes.id = shots.episode_id WHERE episodes.project_id = ? AND shots.id = ?",
            projectId,
            scopeId,
          );
  if (!found) {
    throw new Error("视觉规范所属作品、场次或镜头不存在");
  }
}

export function loadLatestVisualSpecs(
  db: SqliteDriver, projectId: string, target?: { sceneId: string; shotId: string },
): VisualSpecVersion[] {
  if (!hasTable(db, "visual_spec_versions")) return [];
  // Direct plan and review calls only inspect the three relevant scopes. Field provenance
  // needs earlier revisions, so masked edits never invalidate an unrelated child.
  const where = target
    ? "AND (scope_type='project' OR (scope_type='scene' AND scope_id=?) OR (scope_type='shot' AND scope_id=?))"
    : "";
  const rows = db.all<VisualSpecRow>(
    `SELECT * FROM visual_spec_versions WHERE project_id = ? ${where} ORDER BY scope_type,scope_id,revision`,
    projectId, ...(target ? [target.sceneId, target.shotId] : []),
  );
  return attachVisualPins(db, projectId, latestWithFieldRevisions(rows.map(parseVersionRow)));
}

export function listVisualSpecVersions(
  db: SqliteDriver,
  input: { projectId: string; scope: VisualSpecScope; scopeId: string },
): VisualSpecVersion[] {
  z.object({
    projectId: z.string().min(1).max(120),
    scope: VisualSpecScopeSchema,
    scopeId: z.string().min(1).max(120),
  }).parse(input);
  assertScopeExists(db, input.projectId, input.scope, input.scopeId);
  if (!hasTable(db, "visual_spec_versions")) return [];
  return db
    .all<VisualSpecRow>(
      `SELECT * FROM visual_spec_versions
       WHERE project_id = ? AND scope_type = ? AND scope_id = ?
       ORDER BY revision DESC`,
      input.projectId,
      input.scope,
      input.scopeId,
    )
    .map(parseVersionRow);
}

export function saveVisualSpecVersion(
  db: SqliteDriver,
  raw: SaveVisualSpecVersionInput,
): VisualSpecVersion {
  const input = SaveInputSchema.parse(raw);
  return db.transaction(() => {
    assertScopeExists(db, input.projectId, input.scope, input.scopeId);
    for (const assetId of input.content.referenceAssetIds) {
      if (
        !db.get("SELECT id FROM assets WHERE project_id = ? AND id = ?", input.projectId, assetId)
      ) {
        throw new Error(`参考素材不属于当前作品：${assetId}`);
      }
    }
    const latest = db.get<{ revision: number; frozen: number }>(
      `SELECT revision, frozen FROM visual_spec_versions
       WHERE project_id = ? AND scope_type = ? AND scope_id = ?
       ORDER BY revision DESC LIMIT 1`,
      input.projectId,
      input.scope,
      input.scopeId,
    );
    const lastRevision = latest?.revision ?? 0;
    if (latest?.frozen === 1) {
      throw new Error(`该范围的视觉规范第 ${lastRevision} 版已冻结，冻结版本不可修改。`);
    }
    if (lastRevision !== input.expectedRevision) {
      throw new Error("视觉规范已被其他修改更新，请重新读取后比较再保存。");
    }
    const revision = lastRevision + 1;
    const contentJson = JSON.stringify(input.content);
    const contentSha256 = createHash("sha256").update(contentJson).digest("hex");
    const createdAt = new Date().toISOString();
    const frozenFlag = input.frozen ? 1 : 0;
    db.run(
      `INSERT INTO visual_spec_versions (
         project_id, scope_type, scope_id, revision, content_json, content_sha256, reason, frozen, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.projectId,
      input.scope,
      input.scopeId,
      revision,
      contentJson,
      contentSha256,
      input.reason,
      frozenFlag,
      createdAt,
    );
    const saved = {
      projectId: input.projectId,
      scope: input.scope,
      scopeId: input.scopeId,
      revision,
      content: input.content,
      contentSha256,
      reason: input.reason,
      frozen: input.frozen,
      createdAt,
    };
    return input.frozen ? pinVisualParents(db, saved, loadLatestVisualSpecs(db, input.projectId)) : saved;
  });
}

export function freezeVisualSpecVersion(
  db: SqliteDriver,
  raw: FreezeVisualSpecVersionInput,
): VisualSpecVersion {
  const input = FreezeInputSchema.parse(raw);
  return db.transaction(() => {
    assertScopeExists(db, input.projectId, input.scope, input.scopeId);
    const latest = db.get<VisualSpecRow>(
      `SELECT * FROM visual_spec_versions
       WHERE project_id = ? AND scope_type = ? AND scope_id = ?
       ORDER BY revision DESC LIMIT 1`,
      input.projectId,
      input.scope,
      input.scopeId,
    );
    if (!latest) {
      throw new Error("当前范围尚未保存视觉规范版本，无法冻结。");
    }
    if (latest.revision !== input.expectedRevision) {
      throw new Error("视觉规范版本已更新，请刷新后再冻结。");
    }
    if (latest.frozen === 1) {
      return parseVersionRow(latest);
    }
    db.run(
      `UPDATE visual_spec_versions
       SET frozen = 1
       WHERE project_id = ? AND scope_type = ? AND scope_id = ? AND revision = ? AND frozen = 0`,
      input.projectId,
      input.scope,
      input.scopeId,
      latest.revision,
    );
    const updated = db.get<VisualSpecRow>(
      `SELECT * FROM visual_spec_versions
       WHERE project_id = ? AND scope_type = ? AND scope_id = ? AND revision = ?`,
      input.projectId,
      input.scope,
      input.scopeId,
      latest.revision,
    );
    if (!updated) throw new Error("冻结视觉规范失败");
    return pinVisualParents(db, parseVersionRow(updated), loadLatestVisualSpecs(db, input.projectId));
  });
}

export { computeVisualSpecImpact } from "./visual-spec-impact";

export function recordGeneratedVisualSpec(
  db: SqliteDriver,
  plan: Pick<import("../../shared/types/jobs").GenerationPlan, "projectId" | "shotId" | "kind" | "lockedInput"> &
    { visualSpec?: { digest: string; promptSuffix: string; snapshotJson: string } },
  takeId: string,
) {
  const spec = plan.visualSpec;
  if (!spec || plan.kind === "speech" || !plan.lockedInput.finalPrompt.endsWith(spec.promptSuffix)) return;
  recordTakeVisualSpecProvenance(db, {
    projectId: plan.projectId, shotId: plan.shotId, takeId,
    effectiveSpecDigest: spec.digest, snapshotJson: spec.snapshotJson,
  });
}

export function recordTakeVisualSpecProvenance(
  db: SqliteDriver,
  input: {
    takeId: string;
    projectId: string;
    shotId: string;
    effectiveSpecDigest: string;
    snapshotJson?: string;
    resolvedAt?: string;
  },
): TakeVisualSpecProvenance {
  if (!hasTable(db, "take_visual_spec_provenance")) {
    throw new Error("take_visual_spec_provenance 表尚未初始化");
  }
  const take = db.get<{ id: string; shot_id: string }>(
    `SELECT t.id,t.shot_id FROM takes t JOIN shots s ON s.id=t.shot_id JOIN episodes e ON e.id=s.episode_id
     WHERE t.id=? AND e.project_id=?`,
    input.takeId, input.projectId,
  );
  if (!take || take.shot_id !== input.shotId) {
    throw new Error("目标素材版本不存在或不属于该镜头");
  }
  const resolvedAt = input.resolvedAt ?? new Date().toISOString();
  const snapshotJson = input.snapshotJson ?? "";
  db.run(
    `INSERT INTO take_visual_spec_provenance (
       take_id, project_id, shot_id, effective_spec_digest, snapshot_json, resolved_at
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(take_id) DO NOTHING`,
    input.takeId,
    input.projectId,
    input.shotId,
    input.effectiveSpecDigest,
    snapshotJson,
    resolvedAt,
  );
  const receipt = getTakeVisualSpecProvenance(db, input.takeId);
  if (!receipt || receipt.projectId !== input.projectId || receipt.shotId !== input.shotId ||
      receipt.effectiveSpecDigest !== input.effectiveSpecDigest) {
    throw new Error("已有素材规范出处不同，不能覆盖旧记录。");
  }
  return receipt;
}

export function getTakeVisualSpecProvenance(
  db: SqliteDriver,
  takeId: string,
): TakeVisualSpecProvenance | null {
  if (!hasTable(db, "take_visual_spec_provenance")) return null;
  const row = db.get<TakeProvenanceRow>(
    "SELECT * FROM take_visual_spec_provenance WHERE take_id = ?",
    takeId,
  );
  return row ? parseProvenanceRow(row) : null;
}

export function listTakeVisualSpecProvenanceForShot(
  db: SqliteDriver,
  projectId: string,
  shotId: string,
): TakeVisualSpecProvenance[] {
  if (!hasTable(db, "take_visual_spec_provenance")) return [];
  return db
    .all<TakeProvenanceRow>(
      "SELECT * FROM take_visual_spec_provenance WHERE project_id = ? AND shot_id = ? ORDER BY resolved_at DESC",
      projectId,
      shotId,
    )
    .map(parseProvenanceRow);
}
