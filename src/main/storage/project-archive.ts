import { assertPortableDiagnostics } from "./private-diagnostics";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { initProjectSchema } from "./schema";
import { openSqlite, type SqliteDriver } from "./sqlite-driver";
import { extractProjectZip, writeProjectZip } from "./zip-archive";
import { inspectArchiveMedia, type ArchiveMediaIssue } from "./archive-media-validation";
import { deactivateRestoredSkills, validateArchiveSkillManifest, writeArchiveSkillManifest } from "./archive-skill-manifest";
import { captureSplitRebindings, restrictRecoveredProject, RestoreCancelled, type RecoveryOptions } from "./archive-recovery";
import { projectReadOnlyReason, repairCrossEpisodeScenes } from "./repair-cross-episode-scenes";
import { readWorkspaceFromDb } from "./project-reader";
import { unbindRestoredExternalPaths, unbindRestoredSnapshot } from "./archive-external-bindings";
import { directorUndoStateDigest } from "../skills/director-undo-guard";

/**
 * Recursive directory copy via `mkdirSync` + `readdirSync` + `copyFileSync`.
 * Avoids Node.js 22.x native `fs.cpSync(..., { recursive: true })`, which can
 * hard-crash with 0xC0000409 on Windows non-ASCII (CJK) paths (nodejs/node#63970).
 */
function copyDirRecursiveSync(srcDir: string, dstDir: string): void {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error("技能目录内不允许链接。");
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursiveSync(srcPath, dstPath);
    } else if (entry.isFile()) {
      if (lstatSync(srcPath).nlink !== 1) throw new Error("技能模板必须为独立文件。");
      copyFileSync(srcPath, dstPath);
    }
  }
}

/**
 * WAL-safe hot backup: executes SQLite `VACUUM INTO` into an isolated staging directory
 * and verifies `PRAGMA integrity_check` before archiving to ZIP.
 */
export async function exportProjectArchive(
  workspaceRoot: string,
  projectDir: string,
  db: SqliteDriver,
  outputZipPath: string,
  options?: { allowDamaged?: boolean; expectedDamage?: string },
): Promise<{ issues: ArchiveMediaIssue[]; rescue: boolean }> {
  const stage = mkdtempSync(join(workspaceRoot, ".stage-backup-"));
  try {
    const cleanDbPath = join(stage, "project.db");
    db.vacuumInto(cleanDbPath);
    const verify = openSqlite(cleanDbPath, { readOnly: true });
    try {
      if (!verify.integrityCheck()) throw new Error("备份数据库完整性校验失败");
      assertPortableDiagnostics(verify);
    } finally {
      verify.close();
    }

    const assetsSrc = join(projectDir, "assets");
    const skillSrc = join(projectDir, ".aivora", "skills");
    const activeSkills = join(projectDir, ".aivora", "active-skills.json");
    for (const item of [assetsSrc, join(projectDir, ".aivora"), skillSrc, activeSkills]) {
      if (lstatSync(item, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("请移除素材或配置目录中的外部链接。");
    }
    if (existsSync(skillSrc)) copyDirRecursiveSync(skillSrc, join(stage, ".aivora", "skills"));
    if (existsSync(activeSkills)) {
      if (lstatSync(activeSkills).nlink !== 1) throw new Error("模板启用配置必须为独立文件。");
      mkdirSync(join(stage, ".aivora"), { recursive: true });
      copyFileSync(activeSkills, join(stage, ".aivora", "active-skills.json"));
    }
    writeArchiveSkillManifest(stage);
    validateArchiveSkillManifest(stage);
    const snapshot = openSqlite(cleanDbPath, { readOnly: true });
    let issues: ArchiveMediaIssue[];
    const actual = new Map<string, string | null>();
    try { issues = inspectArchiveMedia(snapshot, projectDir, { actual }); } finally { snapshot.close(); }
    const damaged = issues.filter((issue) => issue.kind !== "unverified");
    if (damaged.length && !options?.allowDamaged) throw new Error(`[DAMAGED_CONFIRM]${JSON.stringify(damaged)}`);
    if (damaged.length && options?.expectedDamage && options.expectedDamage !== JSON.stringify(damaged)) throw new Error("素材损坏清单已变化，请重新预览后再导出。");
    writeFileSync(join(stage, ".aivora-backup-report.json"), JSON.stringify({ format: 1, rescue: damaged.length > 0, issues }, null, 2));
    await writeProjectZip(
      [
        { zipPrefix: "", diskPath: stage },
        ...(existsSync(assetsSrc) ? [{ zipPrefix: "assets", diskPath: assetsSrc }] : []),
      ],
      resolve(outputZipPath), { actual },
    );
    return { issues, rescue: damaged.length > 0 };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export async function importProjectArchive(
  workspaceRoot: string,
  zipPath: string,
  hasProjectId: (id: string) => boolean,
  safeFolderSegment: (name: string) => string,
  options?: RecoveryOptions,
): Promise<{ projectId: string; dirPath: string; issues: ArchiveMediaIssue[]; rescue: boolean }> {
  const tempFolder = mkdtempSync(join(workspaceRoot, ".stage-backup-restore-"));
  try {
    await extractProjectZip(zipPath, tempFolder);
    const skills = validateArchiveSkillManifest(tempFolder);
    const db = openSqlite(join(tempFolder, "project.db"));
    let projectId: string;
    let projectName: string;
    let issues: ArchiveMediaIssue[] = [];
    let rescue = false;
    try {
      if (!db.integrityCheck()) throw new Error("导入的工程数据库损坏");
      assertPortableDiagnostics(db);
      initProjectSchema(db);
      const repair = Boolean(projectReadOnlyReason(db));
      issues = inspectArchiveMedia(db, tempFolder);
      const reportPath = join(tempFolder, ".aivora-backup-report.json");
      if (existsSync(reportPath)) {
        let report: { format?: unknown; rescue?: unknown; issues?: unknown };
        try { report = JSON.parse(readFileSync(reportPath, "utf8")); } catch { throw new Error("备份素材报告损坏"); }
        if (report.format !== 1 || typeof report.rescue !== "boolean" || !Array.isArray(report.issues)) throw new Error("备份素材报告无效");
        if (JSON.stringify(report.issues) !== JSON.stringify(issues)) throw new Error("备份素材报告与实际内容不一致");
        rescue = report.rescue;
      }
      if (issues.some((issue) => issue.kind !== "unverified")) rescue = true;
      const damage = JSON.stringify(issues.filter((issue) => issue.kind !== "unverified"));
      if (rescue && !options?.allowDamaged) throw new Error(`[RESCUE_CONFIRM]${damage}`);
      if (rescue && options?.expectedDamage && options.expectedDamage !== damage) throw new Error("救援包损坏清单已变化，请重新预览后再导入。");
      const row = db.get<{ id: string; name: string }>(`SELECT id, name FROM projects LIMIT 1`);
      if (!row?.id || typeof row.name !== "string" || db.get("SELECT 1 FROM projects LIMIT 1 OFFSET 1"))
        throw new Error("备份包须包含唯一的作品主记录");
      projectId = row.id;
      projectName = row.name;
      const validUndoTokens = new Set<string>();
      const splits = captureSplitRebindings(db, projectId);
      for (const snapRow of db.all<{ undo_token: string; snapshot_json: string }>(
        "SELECT undo_token, snapshot_json FROM director_undo_snapshots WHERE project_id = ?",
        projectId,
      )) {
        try {
          const parsed = JSON.parse(snapRow.snapshot_json) as { episodeId?: string; createdAssetIds?: string[]; postApplyDigest?: string };
          if (parsed.episodeId && parsed.postApplyDigest && directorUndoStateDigest(db, parsed.episodeId, parsed.createdAssetIds ?? []) === parsed.postApplyDigest) {
            validUndoTokens.add(snapRow.undo_token);
          }
        } catch { /* validated below during re-key */ }
      }
      {
        const duplicate = hasProjectId(projectId);
        let newId: string;
        do { newId = `prj_${randomUUID().replaceAll("-", "").slice(0, 12)}`; } while (hasProjectId(newId));
        const restoredName = duplicate ? `${projectName} (恢复副本)` : projectName;
        if (repair && !options?.confirm) throw new Error("镜头跨集，须显式确认修复副本。");
        if (options?.confirm && !await options.confirm({
          sourceId: projectId, restoredId: newId, name: restoredName, duplicate, rescue, issues, skills, repair,
          holds: db.get<{ n: number }>("SELECT COUNT(*) AS n FROM budget_ledger WHERE status IN ('reserved','unknown_hold')")?.n ?? 0,
          directorUndo: repair ? 0 : validUndoTokens.size, splits: repair ? 0 : splits.count,
        })) throw new RestoreCancelled("已取消恢复，原件不变。");
        if (hasProjectId(newId) || hasProjectId(projectId) !== duplicate ||
            db.get<{ id: string }>("SELECT id FROM projects LIMIT 1")?.id !== projectId)
          throw new Error("作品清单已变化，请重新确认。");
        if (repair) {
          repairCrossEpisodeScenes(db, tempFolder);
          validUndoTokens.clear();
        }
        deactivateRestoredSkills(tempFolder);
        db.exec(`PRAGMA foreign_keys = OFF;`);
        try {
          db.transaction(() => {
            db.run(`UPDATE projects SET id = ?, name = ? WHERE id = ?`, newId, restoredName, projectId);
            const tables = db.all<{ name: string }>(
              `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'projects'`,
            );
            for (const { name } of tables) {
              // Immutable reviews bind the original project and must not authorize the restored copy.
              // `visual_spec_versions` has an append-only UPDATE trigger, so it is re-keyed via INSERT+DELETE below.
              if (
                !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) ||
                name === "director_proposal_baselines" ||
                name === "budget_manual_reviews" ||
                name === "director_attempt_reviews" ||
                name === "visual_spec_versions"
              ) continue;
              const cols = db.all<{ name: string }>(`PRAGMA table_info(${name})`);
              if (cols.some((c) => c.name === "project_id")) {
                db.run(`UPDATE ${name} SET project_id = ? WHERE project_id = ?`, newId, projectId);
              }
            }
            if (tables.some((t) => t.name === "visual_spec_versions")) {
              const vsCols = new Set(db.all<{ name: string }>(`PRAGMA table_info(visual_spec_versions)`).map((c) => c.name));
              if (vsCols.has("frozen")) {
                db.run(
                  `INSERT INTO visual_spec_versions (project_id, scope_type, scope_id, revision, content_json, content_sha256, reason, frozen, created_at)
                   SELECT ?, scope_type, CASE WHEN scope_type = 'project' AND scope_id = ? THEN ? ELSE scope_id END, revision, content_json, content_sha256, reason, frozen, created_at
                   FROM visual_spec_versions WHERE project_id = ?`,
                  newId, projectId, newId, projectId,
                );
              } else {
                db.run(
                  `INSERT INTO visual_spec_versions (project_id, scope_type, scope_id, revision, content_json, content_sha256, reason, created_at)
                   SELECT ?, scope_type, CASE WHEN scope_type = 'project' AND scope_id = ? THEN ? ELSE scope_id END, revision, content_json, content_sha256, reason, created_at
                   FROM visual_spec_versions WHERE project_id = ?`,
                  newId, projectId, newId, projectId,
                );
              }
              db.run(`DELETE FROM visual_spec_versions WHERE project_id = ?`, projectId);
            }
            unbindRestoredExternalPaths(db);
            restrictRecoveredProject(db, newId);
            if (tables.some((t) => t.name === "director_undo_snapshots")) {
              for (const row of db.all<{ undo_token: string; snapshot_json: string }>("SELECT undo_token, snapshot_json FROM director_undo_snapshots WHERE project_id = ?", newId)) {
                let snapshot: unknown;
                try { snapshot = JSON.parse(row.snapshot_json); } catch { throw new Error("撤销快照损坏，无法安全恢复副本"); }
                if (!snapshot || typeof snapshot !== "object" || !("projectId" in snapshot) || snapshot.projectId !== projectId) {
                  throw new Error("撤销快照归属异常，无法安全恢复副本");
                }
                snapshot.projectId = newId;
                unbindRestoredSnapshot(snapshot);
                db.run("UPDATE director_undo_snapshots SET snapshot_json = ? WHERE undo_token = ?", JSON.stringify(snapshot), row.undo_token);
              }
            }
          });
        } finally {
          db.exec(`PRAGMA foreign_keys = ON;`);
        }
        projectId = newId;
        projectName = restoredName;
      }
      // A restored archive cannot prove whether an outstanding authorization was
      // sent after the snapshot. Preserve the audit trail, but never resume it as unsent.
      db.transaction(() => {
        db.run(`UPDATE budget_ledger SET status = 'unknown_hold', dispatched_to_network = 1,
          note = CASE WHEN note = '' THEN '备份恢复：原授权需人工核对' ELSE note || '；备份恢复：原授权需人工核对' END
          WHERE status = 'reserved'`);
        db.run(`UPDATE jobs SET status = 'unknown', error_message = '备份恢复：原任务状态需核对，禁止直接重发' WHERE status = 'running'`);
        if (!repair) splits.rebind(projectId);
        for (const token of validUndoTokens) {
          const snapRow = db.get<{ snapshot_json: string }>("SELECT snapshot_json FROM director_undo_snapshots WHERE undo_token = ?", token);
          if (!snapRow) continue;
          const parsed = JSON.parse(snapRow.snapshot_json) as { episodeId?: string; createdAssetIds?: string[]; postApplyDigest?: string };
          if (parsed.episodeId) {
            parsed.postApplyDigest = directorUndoStateDigest(db, parsed.episodeId, parsed.createdAssetIds ?? []);
            db.run("UPDATE director_undo_snapshots SET snapshot_json = ? WHERE undo_token = ?", JSON.stringify(parsed), token);
          }
        }
      });
      readWorkspaceFromDb(db, projectId, tempFolder);
    } finally {
      db.close();
    }

    const baseName = safeFolderSegment(projectName);
    let finalDir = join(workspaceRoot, baseName);
    for (let n = 0; existsSync(finalDir); n++)
      finalDir = join(workspaceRoot, `${baseName}_${projectId.slice(-4)}${n ? "_" + n : ""}`);
    renameSync(tempFolder, finalDir);
    return { projectId, dirPath: finalDir, issues, rescue };
  } catch (error) {
    rmSync(tempFolder, { recursive: true, force: true });
    throw error;
  }
}
