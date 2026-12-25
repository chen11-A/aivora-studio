import { createHash } from "node:crypto";
import { z } from "zod";
import type { ProjectWorkspace } from "../../shared/types/domain";
import {
  VisualSpecContentSchema,
  VisualSpecScopeSchema,
  type FreezeVisualSpecVersionInput,
  type SaveVisualSpecVersionInput,
  type TakeVisualSpecProvenance,
  type VisualSpecAffectedScene,
  type VisualSpecAffectedShot,
  type VisualSpecImpactReport,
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

export function loadLatestVisualSpecs(db: SqliteDriver, projectId: string): VisualSpecVersion[] {
  if (!hasTable(db, "visual_spec_versions")) return [];
  const rows = db.all<VisualSpecRow>(
    `SELECT v.*
     FROM visual_spec_versions v
     WHERE v.project_id = ?
       AND v.revision = (
         SELECT MAX(n.revision)
         FROM visual_spec_versions n
         WHERE n.project_id = v.project_id
           AND n.scope_type = v.scope_type
           AND n.scope_id = v.scope_id
       )
     ORDER BY v.scope_type, v.scope_id`,
    projectId,
  );
  return rows.map(parseVersionRow);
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
    return {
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
    return parseVersionRow(updated);
  });
}

export function computeVisualSpecImpact(
  ws: ProjectWorkspace,
  input: { scope: VisualSpecScope; scopeId: string },
  latestSpecs: ReadonlyArray<VisualSpecVersion>,
): VisualSpecImpactReport {
  const sceneSpecById = new Map(
    latestSpecs.filter((s) => s.scope === "scene").map((s) => [s.scopeId, s]),
  );
  const shotSpecById = new Map(
    latestSpecs.filter((s) => s.scope === "shot").map((s) => [s.scopeId, s]),
  );
  const takeCountByShotId = new Map<string, number>();
  for (const take of ws.takes) {
    takeCountByShotId.set(take.shotId, (takeCountByShotId.get(take.shotId) ?? 0) + 1);
  }

  const targetScenes =
    input.scope === "project"
      ? ws.scenes
      : input.scope === "scene"
        ? ws.scenes.filter((s) => s.id === input.scopeId)
        : ws.scenes.filter((s) =>
            ws.shots.some((sh) => sh.id === input.scopeId && sh.sceneId === s.id),
          );

  const targetShots =
    input.scope === "project"
      ? ws.shots
      : input.scope === "scene"
        ? ws.shots.filter((sh) => sh.sceneId === input.scopeId)
        : ws.shots.filter((sh) => sh.id === input.scopeId);

  const affectedScenes: VisualSpecAffectedScene[] = targetScenes.map((scene) => {
    const spec = sceneSpecById.get(scene.id);
    return {
      id: scene.id,
      episodeId: scene.episodeId,
      title: scene.title,
      hasOwnSpec: Boolean(spec),
      frozen: Boolean(spec?.frozen),
    };
  });

  const affectedShots: VisualSpecAffectedShot[] = targetShots.map((shot) => {
    const spec = shotSpecById.get(shot.id);
    return {
      id: shot.id,
      episodeId: shot.episodeId,
      sceneId: shot.sceneId,
      title: shot.title,
      hasOwnSpec: Boolean(spec),
      frozen: Boolean(spec?.frozen),
      existingTakeCount: takeCountByShotId.get(shot.id) ?? 0,
    };
  });

  const scopeLabel =
    input.scope === "project" ? "作品级" : input.scope === "scene" ? "场次级" : "镜头级";
  return {
    projectId: ws.project.id,
    scope: input.scope,
    scopeId: input.scopeId,
    affectedScenes,
    affectedShots,
    note: `修改${scopeLabel}视觉规范会影响 ${affectedScenes.length} 个场次、${affectedShots.length} 个镜头的新计划与审片参考；已有素材全部保留，不会被自动作废或阻断。`,
  };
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
    "SELECT id, shot_id FROM takes WHERE id = ?",
    input.takeId,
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
     ON CONFLICT(take_id) DO UPDATE SET
       project_id = excluded.project_id,
       shot_id = excluded.shot_id,
       effective_spec_digest = excluded.effective_spec_digest,
       snapshot_json = excluded.snapshot_json,
       resolved_at = excluded.resolved_at`,
    input.takeId,
    input.projectId,
    input.shotId,
    input.effectiveSpecDigest,
    snapshotJson,
    resolvedAt,
  );
  return {
    takeId: input.takeId,
    projectId: input.projectId,
    shotId: input.shotId,
    effectiveSpecDigest: input.effectiveSpecDigest,
    snapshotJson,
    resolvedAt,
  };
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
