import { createHash } from "node:crypto";
import { z } from "zod";
import { VisualSpecContentSchema, VisualSpecScopeSchema, VisualSpecSnapshotSchema, type VisualSpecVersion } from "../../shared/types/visual-spec";
import type { SqliteDriver } from "./sqlite-driver";

const inputSchema = z.object({
  projectId: z.string().min(1).max(100), scope: VisualSpecScopeSchema, scopeId: z.string().min(1).max(100),
  expectedRevision: z.number().int().min(0), content: VisualSpecContentSchema, reason: z.string().max(2000).default(""),
});
type VisualSpecInput = z.input<typeof inputSchema>;
export function parseTakeVisualSpec(raw: unknown) {
  if (!raw) return null;
  try { const parsed = VisualSpecSnapshotSchema.safeParse(JSON.parse(String(raw))); return parsed.success ? parsed.data : null; }
  catch { return null; }
}
type VisualSpecRow = { project_id: string; scope_type: "project" | "scene" | "shot"; scope_id: string; revision: number; content_json: string; content_sha256: string; reason: string; created_at: string };

function parseRow(row: VisualSpecRow): VisualSpecVersion {
  if (createHash("sha256").update(row.content_json).digest("hex") !== row.content_sha256) throw new Error("视觉规范版本内容校验失败");
  return { projectId: row.project_id, scope: row.scope_type, scopeId: row.scope_id, revision: row.revision,
    content: VisualSpecContentSchema.parse(JSON.parse(row.content_json)), contentSha256: row.content_sha256, reason: row.reason, createdAt: row.created_at };
}

export function loadLatestVisualSpecs(db: SqliteDriver, projectId: string): VisualSpecVersion[] {
  if (!db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'visual_spec_versions'")) return [];
  return db.all<VisualSpecRow>(`SELECT v.* FROM visual_spec_versions v WHERE v.project_id = ? AND v.revision =
    (SELECT MAX(n.revision) FROM visual_spec_versions n WHERE n.project_id = v.project_id AND n.scope_type = v.scope_type AND n.scope_id = v.scope_id)
    ORDER BY v.scope_type, v.scope_id`, projectId).map(parseRow);
}

function assertScope(db: SqliteDriver, projectId: string, scope: "project" | "scene" | "shot", scopeId: string): void {
  const row = scope === "project"
    ? db.get("SELECT id FROM projects WHERE id = ? AND id = ?", projectId, scopeId)
    : scope === "scene"
      ? db.get("SELECT scenes.id FROM scenes JOIN episodes ON episodes.id = scenes.episode_id WHERE episodes.project_id = ? AND scenes.id = ?", projectId, scopeId)
      : db.get("SELECT shots.id FROM shots JOIN episodes ON episodes.id = shots.episode_id WHERE episodes.project_id = ? AND shots.id = ?", projectId, scopeId);
  if (!row) throw new Error("视觉规范所属作品、场次或镜头不存在");
}

export function listVisualSpecVersions(db: SqliteDriver, input: { projectId: string; scope: "project" | "scene" | "shot"; scopeId: string }): VisualSpecVersion[] {
  z.object({ projectId: z.string().min(1).max(100), scope: VisualSpecScopeSchema, scopeId: z.string().min(1).max(100) }).parse(input);
  assertScope(db, input.projectId, input.scope, input.scopeId);
  return db.all<VisualSpecRow>(
    "SELECT * FROM visual_spec_versions WHERE project_id = ? AND scope_type = ? AND scope_id = ? ORDER BY revision DESC", input.projectId, input.scope, input.scopeId,
  ).map(parseRow);
}

export function saveVisualSpecVersion(db: SqliteDriver, raw: VisualSpecInput): VisualSpecVersion {
  const input = inputSchema.parse(raw);
  return db.transaction(() => {
    assertScope(db, input.projectId, input.scope, input.scopeId);
    for (const assetId of input.content.referenceAssetIds) {
      if (!db.get("SELECT id FROM assets WHERE project_id = ? AND id = ?", input.projectId, assetId)) throw new Error("参考素材不属于当前作品");
    }
    const last = db.get<{ revision: number }>("SELECT MAX(revision) AS revision FROM visual_spec_versions WHERE project_id = ? AND scope_type = ? AND scope_id = ?", input.projectId, input.scope, input.scopeId)?.revision ?? 0;
    if (last !== input.expectedRevision) throw new Error("视觉规范已被其他修改更新，请重新读取后比较");
    const revision = last + 1;
    const contentJson = JSON.stringify(input.content);
    const contentSha256 = createHash("sha256").update(contentJson).digest("hex");
    const createdAt = new Date().toISOString();
    db.run("INSERT INTO visual_spec_versions (project_id, scope_type, scope_id, revision, content_json, content_sha256, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      input.projectId, input.scope, input.scopeId, revision, contentJson, contentSha256, input.reason, createdAt);
    return { projectId: input.projectId, scope: input.scope, scopeId: input.scopeId, revision, content: input.content, contentSha256, reason: input.reason, createdAt };
  });
}
