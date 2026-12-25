import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ProjectSummary } from "../../shared/types/domain";
import { openSqlite, type SqliteDriver } from "./sqlite-driver";

function isInternalWorkspaceDir(name: string): boolean {
  return name === ".aivora-locks" || /^\.import-[a-f0-9]{8}$/i.test(name) || name.startsWith(".stage-backup-");
}

function readSummaryFromDb(db: SqliteDriver, dirPath: string): ProjectSummary | null {
  const proj = db.get<Record<string, unknown>>(`SELECT * FROM projects LIMIT 1`);
  if (!proj?.id) return null;
  const epCount = db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM episodes`)?.c ?? 0;
  const shotCount = db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM shots`)?.c ?? 0;
  return {
    id: String(proj.id),
    name: String(proj.name ?? ""),
    dirPath,
    aspectRatio: proj.aspect_ratio === "9:16" ? "9:16" : "16:9",
    stylePreset: String(proj.style_preset ?? ""),
    coverAssetPath: proj.cover_asset_path ? String(proj.cover_asset_path) : null,
    episodeCount: Number(epCount),
    shotCount: Number(shotCount),
    createdAt: String(proj.created_at ?? ""),
    updatedAt: String(proj.updated_at ?? ""),
  };
}

/**
 * Lightweight read-only workspace scanner:
 * - Reuses already-open connections in `openDbs` without reopening.
 * - Opens unopened `project.db` files strictly with `{ readOnly: true }` and closes immediately.
 * - NEVER triggers DDL migrations, `VACUUM INTO` backups, or leaked WAL handles during home-screen listing.
 */
export function scanProjectDirectories(
  workspaceRoot: string,
  dirByProjectId: Map<string, string>,
  openDbs: ReadonlyMap<string, SqliteDriver>,
): void {
  const openIdByDir = new Map<string, string>();
  for (const [id, dir] of dirByProjectId.entries()) {
    if (openDbs.has(id)) openIdByDir.set(dir, id);
  }
  dirByProjectId.clear();
  if (!existsSync(workspaceRoot)) return;
  const conflicts = new Set<string>();
  const record = (id: string, dir: string) => {
    if (conflicts.has(id)) return;
    if (dirByProjectId.has(id)) { dirByProjectId.delete(id); conflicts.add(id); }
    else dirByProjectId.set(id, dir);
  };

  for (const entry of readdirSync(workspaceRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || isInternalWorkspaceDir(entry.name)) continue;
    const dir = join(workspaceRoot, entry.name);
    const dbFile = join(dir, "project.db");
    if (!existsSync(dbFile)) continue;

    const alreadyOpenId = openIdByDir.get(dir);
    if (alreadyOpenId) {
      record(alreadyOpenId, dir);
      continue;
    }

    try {
      const db = openSqlite(dbFile, { readOnly: true });
      try {
        const row = db.get<{ id: string }>(`SELECT id FROM projects LIMIT 1`);
        if (row?.id) record(row.id, dir);
      } finally {
        db.close();
      }
    } catch {
      // Ignore unreadable or non-AIVORA directories.
    }
  }
}

export function listWorkspaceProjectSummaries(
  workspaceRoot: string,
  dirByProjectId: Map<string, string>,
  openDbs: ReadonlyMap<string, SqliteDriver>,
): ProjectSummary[] {
  const openByDir = new Map<string, { id: string; db: SqliteDriver }>();
  for (const [id, dir] of dirByProjectId.entries()) {
    const db = openDbs.get(id);
    if (db) openByDir.set(dir, { id, db });
  }

  dirByProjectId.clear();
  if (!existsSync(workspaceRoot)) return [];

  const summaries: ProjectSummary[] = [];
  const conflicts = new Set<string>();
  const record = (summary: ProjectSummary, dir: string) => {
    if (!conflicts.has(summary.id)) {
      if (dirByProjectId.has(summary.id)) { dirByProjectId.delete(summary.id); conflicts.add(summary.id); }
      else dirByProjectId.set(summary.id, dir);
    }
    summaries.push(summary);
  };
  for (const entry of readdirSync(workspaceRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || isInternalWorkspaceDir(entry.name)) continue;
    const dir = join(workspaceRoot, entry.name);
    const dbFile = join(dir, "project.db");
    if (!existsSync(dbFile)) continue;

    const openEntry = openByDir.get(dir);
    if (openEntry) {
      try {
        const summary = readSummaryFromDb(openEntry.db, dir);
        if (summary) {
          record(summary, dir);
        }
      } catch {
        // Keep scanning remaining projects if an open handle was concurrently closed.
      }
      continue;
    }

    try {
      const db = openSqlite(dbFile, { readOnly: true });
      try {
        const summary = readSummaryFromDb(db, dir);
        if (summary) {
          record(summary, dir);
        }
      } finally {
        db.close();
      }
    } catch {
      // Ignore unreadable or non-AIVORA directories.
    }
  }

  return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
