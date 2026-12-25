import { createHash } from "node:crypto";
import {
  ProjectExportOptionsSchema,
  type ProjectExportOptions,
  type ProjectExportOptionsRecord,
} from "../../shared/types/project-export-options";
import type { ProjectStore } from "./project-store";
import type { SqliteDriver } from "./sqlite-driver";

function digest(options: ProjectExportOptions): string {
  return createHash("sha256").update(JSON.stringify(options)).digest("hex");
}

export function readProjectExportOptionsInDb(
  db: SqliteDriver,
  projectId: string,
): ProjectExportOptionsRecord {
  if (!db.get("SELECT id FROM projects WHERE id = ?", projectId)) {
    throw new Error("作品不存在");
  }
  const row = db.get<{
    revision: number;
    options_json: string;
    content_sha256: string;
    updated_at: string;
  }>(
    "SELECT revision, options_json, content_sha256, updated_at FROM project_export_options WHERE project_id = ?",
    projectId,
  );
  const options = ProjectExportOptionsSchema.parse(row ? JSON.parse(row.options_json) : {});
  const contentSha256 = digest(options);
  if (row && contentSha256 !== row.content_sha256) {
    throw new Error("作品输出方案校验失败");
  }
  return {
    options,
    revision: row?.revision ?? 0,
    contentSha256,
    updatedAt: row?.updated_at ?? null,
  };
}

export function readProjectExportOptions(
  projects: ProjectStore,
  projectId: string,
): ProjectExportOptionsRecord {
  return projects.withProjectDb(projectId, (db) => readProjectExportOptionsInDb(db, projectId));
}

export const getProjectExportOptions = readProjectExportOptions;

export function saveProjectExportOptions(
  projects: ProjectStore,
  projectId: string,
  raw: ProjectExportOptions,
  expectedRevision: number,
): ProjectExportOptionsRecord {
  const options = ProjectExportOptionsSchema.parse(raw);
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw new Error("输出方案版本无效");
  }
  return projects.withProjectDb(projectId, (db) =>
    db.transaction(() => {
      const current = readProjectExportOptionsInDb(db, projectId);
      if (current.revision !== expectedRevision) {
        throw new Error("输出方案已改变，请重新读取并确认");
      }
      const contentSha256 = digest(options);
      if (contentSha256 === current.contentSha256) return current;
      const updatedAt = new Date().toISOString();
      db.run(
        `INSERT INTO project_export_options (project_id, revision, options_json, content_sha256, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           revision = excluded.revision,
           options_json = excluded.options_json,
           content_sha256 = excluded.content_sha256,
           updated_at = excluded.updated_at`,
        projectId,
        current.revision + 1,
        JSON.stringify(options),
        contentSha256,
        updatedAt,
      );
      return {
        options,
        revision: current.revision + 1,
        contentSha256,
        updatedAt,
      };
    }),
  );
}
