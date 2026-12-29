import { createHash } from "node:crypto";
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync,
} from "node:fs";
import path from "node:path";
import type {
  V33QuarantineJournalItem,
  V33QuarantinePurgePreview,
  V33QuarantinePurgeResult,
  V33QuarantineRestoreItemResult,
  V33QuarantineRestoreResult,
  V33QuarantineStatus,
} from "../../shared/types/v33-safety-ipc";
import {
  formatStatIdentity,
  inspectFileFull,
  isSafeFileSegment,
  moveFileNonOverwriting,
  resolveConfinedExistingDir,
  resolveConfinedFilePath,
  type InspectedFile,
} from "./asset-cleanup-fs";
import { cleanupPathKey } from "./asset-cleanup-staging";
import { collectProjectMediaReferences } from "./project-maintenance";
import { ensureV33SafetyTables } from "./schema-v33-safety";
import type { SqliteDriver } from "./sqlite-driver";

export const DEFAULT_QUARANTINE_RETENTION_DAYS = 7;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

type JournalRow = {
  id: string;
  batch_id: string;
  kind: string;
  original_rel_path: string;
  quarantine_rel_path: string;
  size: number;
  sha256: string;
  file_identity: string;
  status: string;
  reason: string | null;
  restored_rel_path: string | null;
  created_at: string;
  updated_at: string;
};

function resolveSafeTargetDir(realProjectDir: string, originalRelPath: string): { dirAbs: string; dirRel: string } | null {
  const norm = path.posix.normalize(originalRelPath.trim().replaceAll("\\", "/").replace(/^\/+/, ""));
  if (!norm || norm.startsWith("..") || path.posix.isAbsolute(norm)) return null;
  const dirRel = path.posix.dirname(norm);
  if (!dirRel || dirRel === "." || dirRel.startsWith("..")) return null;
  const parts = dirRel.split("/").filter(Boolean);
  if (!["assets", ".cache", "exports"].includes(parts[0]!)) return null;
  let cursor = realProjectDir;
  for (const part of parts) {
    if (part === "." || part === "..") return null;
    cursor = path.join(cursor, part);
    if (!existsSync(cursor)) mkdirSync(cursor);
    const st = lstatSync(cursor);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    if (realpathSync.native(cursor) !== cursor) return null;
  }
  return { dirAbs: cursor, dirRel };
}

function restoreWithConflictPolicy(
  srcAbs: string,
  destDirAbs: string,
  baseName: string,
  expected: InspectedFile,
  conflictPolicy: "rename" | "skip",
): { ok: true; fileName: string; renamed: boolean } | { ok: false; reason: string } {
  const first = moveFileNonOverwriting(srcAbs, path.join(destDirAbs, baseName), expected);
  if (first.ok) return { ok: true, fileName: baseName, renamed: false };
  if (!first.occupied) return { ok: false, reason: first.error ?? "恢复文件失败" };
  if (conflictPolicy === "skip") {
    return { ok: false, reason: "原路径已存在同名文件，已跳过（绝不覆盖）" };
  }
  const ext = path.extname(baseName);
  const stem = baseName.slice(0, baseName.length - ext.length);
  for (let n = 1; n <= 9999; n += 1) {
    const altName = `${stem} (restored ${n})${ext}`;
    const attempt = moveFileNonOverwriting(srcAbs, path.join(destDirAbs, altName), expected);
    if (attempt.ok) return { ok: true, fileName: altName, renamed: true };
    if (!attempt.occupied) return { ok: false, reason: attempt.error ?? "恢复改名文件失败" };
  }
  return { ok: false, reason: "无法分配不冲突的恢复文件名" };
}

type InspectedJournalItem = V33QuarantineJournalItem & { fileIdentity: string };
type InspectedPreview = Omit<V33QuarantinePurgePreview, "eligible"> & { eligible: InspectedJournalItem[] };
const PENDING_PURGE = "purge-pending-";

function isQuarantineEntry(batchId: string, relativePath: string): boolean {
  const name = path.posix.basename(relativePath);
  return isSafeFileSegment(batchId) && isSafeFileSegment(name) && name.toLowerCase() !== "manifest.json" &&
    !batchId.includes(":") && !name.includes(":") && relativePath === `.asset-quarantine/${batchId}/${name}`;
}

/**
 * Only unlink inside a fresh private directory after checking the moved file
 * against the reviewed identity. A new arrival at the old name is untouched.
 * Interrupted or mismatched moves stay visible as manual-review batches.
 */
function removeReviewedFile(realRoot: string, db: SqliteDriver, item: InspectedJournalItem): boolean {
  if (!item.fileIdentity || !isQuarantineEntry(item.batchId, item.quarantineRelPath)) return false;
  const source = resolveConfinedFilePath(realRoot, item.quarantineRelPath);
  const quarantine = resolveConfinedExistingDir(realRoot, ".asset-quarantine");
  if (!source || !quarantine) return false;
  let staging: string | undefined;
  let fd: number | undefined;
  try {
    const before = collectProjectMediaReferences(realRoot, db);
    if (before.scanIssue || before.referenced.has(cleanupPathKey(item.originalRelPath))) return false;
    fd = openSync(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const held = fstatSync(fd, { bigint: true });
    if (!held.isFile() || held.nlink !== 1n || formatStatIdentity(held) !== item.fileIdentity) return false;
    staging = mkdtempSync(path.join(quarantine, PENDING_PURGE));
    const staged = path.join(staging, item.name);
    const stagedRel = `.asset-quarantine/${path.basename(staging)}/${item.name}`;
    if (resolveConfinedExistingDir(quarantine, path.basename(staging)) !== staging ||
        formatStatIdentity(lstatSync(source, { bigint: true })) !== item.fileIdentity) return false;
    renameSync(source, staged);
    if (resolveConfinedFilePath(realRoot, stagedRel) !== staged) return false;
    const moved = inspectFileFull(staged, true);
    if (!moved || moved.fileIdentity !== item.fileIdentity || moved.sha256 !== item.sha256.toLowerCase()) return false;
    const refs = (() => {
      try { return collectProjectMediaReferences(realRoot, db); } catch { return null; }
    })();
    if (!refs || refs.scanIssue || refs.referenced.has(cleanupPathKey(item.originalRelPath)) ||
        refs.referencedIdentities.has(`${moved.dev}:${moved.ino}`)) {
      // Prefer the original journal path. A collision leaves a visible manual-review batch.
      if (resolveConfinedExistingDir(realRoot, path.posix.dirname(item.quarantineRelPath)) === path.dirname(source)) {
        moveFileNonOverwriting(staged, source, moved);
      }
      return false;
    }
    if (resolveConfinedFilePath(realRoot, stagedRel) !== staged ||
        formatStatIdentity(fstatSync(fd, { bigint: true })) !== item.fileIdentity ||
        formatStatIdentity(lstatSync(staged, { bigint: true })) !== item.fileIdentity) return false;
    unlinkSync(staged);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (staging) {
      try { rmdirSync(staging); } catch { /* A nonempty staging directory is recoverable. */ }
    }
  }
}

function buildPurgeToken(realProjectDir: string, eligible: InspectedJournalItem[]): string {
  const payload = eligible
    .map((item) => ({ id: item.id, sha256: item.sha256, fileIdentity: item.fileIdentity, quarantineRelPath: item.quarantineRelPath }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return createHash("sha256")
    .update(JSON.stringify({ dir: realProjectDir, entries: payload }))
    .digest("hex")
    .slice(0, 32);
}

/**
 * Lists persisted quarantine journal items (plus any legacy pre-v3.3 `.asset-quarantine` files),
 * computing live disk integrity, target conflict, active reference status, and retention eligibility.
 */
export function listQuarantineJournal(
  projectDir: string,
  db: SqliteDriver,
  options?: { retentionDays?: number; includeHistory?: boolean; nowMs?: number },
): InspectedJournalItem[] {
  return inspectQuarantine(projectDir, db, options).items;
}

function inspectQuarantine(
  projectDir: string,
  db: SqliteDriver,
  options?: { retentionDays?: number; includeHistory?: boolean; nowMs?: number },
) {
  ensureV33SafetyTables(db);
  const realProjectDir = realpathSync.native(path.resolve(projectDir));
  const retentionDays = Math.max(0, options?.retentionDays ?? DEFAULT_QUARANTINE_RETENTION_DAYS);
  const retentionMs = retentionDays * MS_PER_DAY;
  const nowMs = options?.nowMs ?? Date.now();
  const refs = collectProjectMediaReferences(realProjectDir, db);

  const rows = db.all<JournalRow>(
    options?.includeHistory
      ? `SELECT * FROM asset_quarantine_journal ORDER BY created_at DESC`
      : `SELECT * FROM asset_quarantine_journal WHERE status IN ('quarantined', 'manual_review') ORDER BY created_at DESC`,
  );

  const trackedPaths = new Set(rows.map((r) => cleanupPathKey(r.quarantine_rel_path)));
  const items: InspectedJournalItem[] = [];

  for (const row of rows) {
    const abs = resolveConfinedFilePath(realProjectDir, row.quarantine_rel_path);
    const disk = abs ? inspectFileFull(abs, true) : null;
    const integrityOk = Boolean(disk && disk.sha256 === row.sha256.toLowerCase() &&
      disk.fileIdentity === row.file_identity && isQuarantineEntry(row.batch_id, row.quarantine_rel_path));
    const origParts = row.original_rel_path.replaceAll("\\", "/").split("/").filter(Boolean);
    const conflicts = origParts.length > 0 && existsSync(path.join(realProjectDir, ...origParts));
    const referencedNow =
      refs.referenced.has(cleanupPathKey(row.original_rel_path)) ||
      Boolean(disk && refs.referencedIdentities.has(`${disk.dev}:${disk.ino}`));
    const createdMs = Date.parse(row.created_at);
    const ageMs = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : 0;
    const ageDays = Number((ageMs / MS_PER_DAY).toFixed(2));
    const status = row.status as V33QuarantineStatus;

    items.push({
      id: row.id,
      batchId: row.batch_id,
      kind: row.kind === "cache" ? "cache" : "asset",
      name: path.posix.basename(row.quarantine_rel_path),
      originalRelPath: row.original_rel_path,
      quarantineRelPath: row.quarantine_rel_path,
      size: disk?.size ?? row.size,
      sha256: row.sha256,
      fileIdentity: disk?.fileIdentity ?? "",
      status,
      reason: [row.reason, refs.scanIssue].filter(Boolean).join(" ") || null,
      restoredRelPath: row.restored_rel_path,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      conflicts,
      integrityOk,
      referencedNow,
      retentionDays,
      ageDays,
      purgeEligible: !refs.scanIssue && status === "quarantined" && integrityOk && !referencedNow && ageMs >= retentionMs,
    });
  }

  const qRoot = path.join(realProjectDir, ".asset-quarantine");
  if (existsSync(qRoot)) {
    try {
      const qStat = lstatSync(qRoot);
      if (!qStat.isSymbolicLink() && qStat.isDirectory()) {
        for (const batch of readdirSync(qRoot, { withFileTypes: true })) {
          if (batch.isSymbolicLink() || !batch.isDirectory() || !isSafeFileSegment(batch.name)) continue;
          const interrupted = batch.name.startsWith(PENDING_PURGE);
          const batchDir = path.join(qRoot, batch.name);
          for (const entry of readdirSync(batchDir, { withFileTypes: true })) {
            if (entry.isSymbolicLink() || !entry.isFile() || !isSafeFileSegment(entry.name)) continue;
            const qRel = `.asset-quarantine/${batch.name}/${entry.name}`;
            if (trackedPaths.has(cleanupPathKey(qRel))) continue;
            const full = path.join(batchDir, entry.name);
            const disk = inspectFileFull(full, true);
            if (!disk) continue;
            const origRel = `assets/${entry.name}`;
            const createdIso = new Date(disk.mtimeMs).toISOString();
            const ageMs = Math.max(0, nowMs - disk.mtimeMs);
            const referencedNow =
              refs.referenced.has(cleanupPathKey(origRel)) ||
              refs.referencedIdentities.has(`${disk.dev}:${disk.ino}`);
            items.push({
              id: `legacy:${batch.name}/${entry.name}`,
              batchId: batch.name,
              kind: "asset",
              name: entry.name,
              originalRelPath: origRel,
              quarantineRelPath: qRel,
              size: disk.size,
              sha256: disk.sha256,
              fileIdentity: disk.fileIdentity,
              status: interrupted ? "manual_review" : "quarantined",
              reason: interrupted ? "永久删除中断或文件发生变化，已保留，请人工核对" : refs.scanIssue ?? null,
              restoredRelPath: null,
              createdAt: createdIso,
              updatedAt: createdIso,
              conflicts: existsSync(path.join(realProjectDir, "assets", entry.name)),
              integrityOk: true,
              referencedNow,
              retentionDays,
              ageDays: Number((ageMs / MS_PER_DAY).toFixed(2)),
              purgeEligible: !refs.scanIssue && !interrupted && !referencedNow && ageMs >= retentionMs,
            });
          }
        }
      }
    } catch { /* ignore unreadable legacy entries */ }
  }

  return { items, scanIssue: refs.scanIssue };
}

/**
 * Restores quarantined assets from `asset_quarantine_journal` (or legacy `.asset-quarantine/`):
 * - Restores to original path only when empty.
 * - When original path already exists (and `conflictPolicy === "rename"`, the v3.3 default),
 *   restores to `name (restored N).ext` via atomic exclusive creation — NEVER overwriting.
 * - Verifies SHA-256 after restore and updates `asset_quarantine_journal`.
 */
export function restoreQuarantineJournalEntries(
  projectDir: string,
  db: SqliteDriver,
  selected: Array<{ id?: string; batch: string; name: string; sha256: string }>,
  options?: { conflictPolicy?: "rename" | "skip" },
): V33QuarantineRestoreResult {
  ensureV33SafetyTables(db);
  const conflictPolicy = options?.conflictPolicy ?? "rename";
  const realProjectDir = realpathSync.native(path.resolve(projectDir));
  const results: V33QuarantineRestoreItemResult[] = [];
  let restored = 0;
  let renamed = 0;
  let skipped = 0;

  for (const req of selected) {
    const row = req.id && !req.id.startsWith("legacy:")
      ? db.get<JournalRow>(
          `SELECT * FROM asset_quarantine_journal WHERE id = ? AND status IN ('quarantined', 'manual_review')`,
          req.id,
        )
      : db.get<JournalRow>(
          `SELECT * FROM asset_quarantine_journal
           WHERE batch_id = ? AND quarantine_rel_path = ? AND status IN ('quarantined', 'manual_review')`,
          req.batch,
          `.asset-quarantine/${req.batch}/${req.name}`,
        );

    const entryId = row?.id ?? req.id ?? `legacy:${req.batch}/${req.name}`;
    const qRel = row?.quarantine_rel_path ?? `.asset-quarantine/${req.batch}/${req.name}`;
    const origRel = row?.original_rel_path ?? `assets/${req.name}`;
    const expectedSha = (row?.sha256 || req.sha256).toLowerCase();

    if (!isQuarantineEntry(req.batch, qRel) || req.name !== path.posix.basename(qRel) ||
        (row && row.batch_id !== req.batch) || (req.id && req.id !== (row?.id ?? "legacy:" + req.batch + "/" + req.name)) ||
        !isSafeFileSegment(path.posix.basename(origRel)) || origRel !== path.posix.normalize(origRel) ||
        origRel.includes("\\") || origRel.includes(":") || origRel.startsWith("/")) {
      skipped += 1;
      results.push({ id: entryId, batchId: req.batch, name: req.name, status: "skipped", reason: "隔离条目与恢复路径不匹配" });
      continue;
    }
    if (!/^[a-f0-9]{64}$/.test(expectedSha) || req.sha256.toLowerCase() !== expectedSha) {
      skipped += 1;
      results.push({ id: entryId, batchId: req.batch, name: req.name, status: "skipped", reason: "摘要格式或校验不匹配" });
      continue;
    }
    const srcAbs = resolveConfinedFilePath(realProjectDir, qRel);
    const disk = srcAbs ? inspectFileFull(srcAbs, true) : null;
    if (!srcAbs || !disk || disk.sha256 !== expectedSha || (row && disk.fileIdentity !== row.file_identity)) {
      skipped += 1;
      results.push({ id: entryId, batchId: req.batch, name: req.name, status: "skipped", reason: "隔离文件缺失、身份或摘要变化、存在硬链接" });
      continue;
    }
    const targetDir = resolveSafeTargetDir(realProjectDir, origRel);
    if (!targetDir) {
      skipped += 1;
      results.push({ id: entryId, batchId: req.batch, name: req.name, status: "skipped", reason: "目标恢复目录不安全或含符号链接" });
      continue;
    }

    const placed = restoreWithConflictPolicy(srcAbs, targetDir.dirAbs, path.posix.basename(origRel), disk, conflictPolicy);
    if (!placed.ok) {
      skipped += 1;
      results.push({ id: entryId, batchId: req.batch, name: req.name, status: "skipped", reason: placed.reason });
      continue;
    }
    const restoredRelPath = `${targetDir.dirRel}/${placed.fileName}`;
    if (row) {
      db.run(
        `UPDATE asset_quarantine_journal SET status = 'restored', restored_rel_path = ?, updated_at = ? WHERE id = ?`,
        restoredRelPath,
        new Date().toISOString(),
        row.id,
      );
    }
    restored += 1;
    if (placed.renamed) renamed += 1;
    results.push({ id: entryId, batchId: req.batch, name: req.name, status: "restored", restoredRelPath, renamed: placed.renamed });
  }

  const message =
    restored > 0
      ? `已安全恢复 ${restored} 个文件${renamed > 0 ? `（其中 ${renamed} 个因原路径已存在而自动改名，绝未覆盖）` : ""}${skipped > 0 ? `，跳过 ${skipped} 个` : ""}。`
      : `未恢复任何文件（跳过 ${skipped} 个）。`;
  return { ok: restored > 0 || selected.length === 0, restored, renamed, skipped, results, message };
}

/** Step 1 of double-confirmed permanent deletion: lists ONLY expired, unreferenced, verified entries. */
export function previewPurgeQuarantinedAssets(
  projectDir: string,
  db: SqliteDriver,
  options?: { retentionDays?: number; nowMs?: number },
): InspectedPreview {
  const retentionDays = Math.max(0, options?.retentionDays ?? DEFAULT_QUARANTINE_RETENTION_DAYS);
  const realProjectDir = realpathSync.native(path.resolve(projectDir));
  const { items, scanIssue } = inspectQuarantine(realProjectDir, db, {
    retentionDays,
    includeHistory: false,
    nowMs: options?.nowMs,
  });

  const eligible: InspectedJournalItem[] = [];
  const blocked: Array<{ id: string; name: string; reason: string }> = [];
  for (const item of items) {
    if (scanIssue) blocked.push({ id: item.id, name: item.name, reason: scanIssue });
    else if (item.purgeEligible) eligible.push(item);
    else if (item.status === "manual_review") blocked.push({ id: item.id, name: item.name, reason: "标记为需人工处理，禁止永久删除" });
    else if (item.referencedNow) blocked.push({ id: item.id, name: item.name, reason: "当前已被作品引用，禁止永久删除" });
    else if (!item.integrityOk) blocked.push({ id: item.id, name: item.name, reason: "隔离文件缺失、身份变化或 SHA-256 校验不通过" });
    else blocked.push({ id: item.id, name: item.name, reason: `隔离未满保留期（已隔离 ${item.ageDays} 天，需满 ${retentionDays} 天）` });
  }

  const totalBytes = eligible.reduce((acc, item) => acc + item.size, 0);
  const confirmationToken = eligible.length > 0 ? buildPurgeToken(realProjectDir, eligible) : "";
  return {
    ok: !scanIssue,
    retentionDays,
    confirmationToken,
    eligible,
    blocked,
    totalBytes,
    message: scanIssue ?? (eligible.length > 0
        ? `共有 ${eligible.length} 项超过 ${retentionDays} 天保留期且未被引用的隔离素材，需二次确认后才可永久删除。`
        : `当前没有超过 ${retentionDays} 天保留期且未被引用的可删除隔离素材。`),
  };
}

/** Step 2 of double-confirmed permanent deletion: enforces `confirmPermanentDelete === true` + fresh token. */
export function purgeExpiredQuarantinedAssets(
  projectDir: string,
  db: SqliteDriver,
  input: {
    entryIds: string[];
    confirmationToken: string;
    confirmPermanentDelete: boolean;
    retentionDays?: number;
    nowMs?: number;
  },
): V33QuarantinePurgeResult {
  if (input.confirmPermanentDelete !== true) {
    throw new Error("永久删除隔离素材需要用户明确二次确认。");
  }
  if (!input.confirmationToken || !Array.isArray(input.entryIds) || input.entryIds.length === 0) {
    throw new Error("缺少有效的永久删除确认令牌或待删条目列表。");
  }
  const preview = previewPurgeQuarantinedAssets(projectDir, db, {
    retentionDays: input.retentionDays,
    nowMs: input.nowMs,
  });
  if (!preview.confirmationToken || input.confirmationToken !== preview.confirmationToken) {
    if (!preview.ok) throw new Error(preview.message);
    throw new Error("隔离清单、引用状态或保留期状态已变化，请重新预览并再次确认后再永久删除。");
  }

  const eligibleById = new Map(preview.eligible.map((item) => [item.id, item]));
  const realProjectDir = realpathSync.native(path.resolve(projectDir));
  let purged = 0;
  let skipped = 0;
  let freedBytes = 0;

  for (const id of input.entryIds) {
    const item = eligibleById.get(id);
    if (!item || !removeReviewedFile(realProjectDir, db, item)) {
      skipped += 1;
      continue;
    }
    if (!id.startsWith("legacy:")) {
      db.run(
        `UPDATE asset_quarantine_journal SET status = 'purged', updated_at = ? WHERE id = ?`,
        new Date().toISOString(),
        id,
      );
    }
    purged += 1;
    freedBytes += item.size;
  }

  // A batch manifest was never part of the deletion approval. Retain it as an audit trail.
  return {
    ok: purged > 0,
    purged,
    skipped,
    freedBytes,
    message:
      purged > 0
        ? `已永久删除 ${purged} 项过期隔离素材，释放 ${freedBytes} 字节。`
        : `未永久删除任何文件（跳过 ${skipped} 项）。`,
  };
}
