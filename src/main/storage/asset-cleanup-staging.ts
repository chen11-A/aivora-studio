import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import {
  ensureSafeChildDir,
  inspectFileFull,
  isSafeFileSegment,
  moveFileNonOverwriting,
  resolveConfinedExistingDir,
  stillAtPath,
  writeBufferExclusive,
  type InspectedFile,
} from "./asset-cleanup-fs";
import { ensureV33SafetyTables } from "./schema-v33-safety";
import type { SqliteDriver } from "./sqlite-driver";

export type AssetCleanupCandidate = {
  path: string;
  relPath?: string;
  kind: "asset" | "cache";
  size: number;
  mtimeMs?: number;
  sha256: string;
  dev?: string;
  ino?: string;
  nlink?: number;
  fileIdentity?: string;
};

export type AssetCleanupStageResult = {
  removedFiles: number;
  freedBytes: number;
  candidates: AssetCleanupCandidate[];
  skipped: number;
  batchId?: string;
  rolledBack?: number;
  manualReview?: number;
  journalEntryIds?: string[];
  scanIssue?: string;
};

type LiveReferences = {
  referenced: ReadonlySet<string>;
  referencedIdentities: ReadonlySet<string>;
  scanIssue?: string;
};

export type AssetCleanupStageOptions = {
  previewOnly?: boolean;
  approved?: AssetCleanupCandidate[];
  db?: SqliteDriver;
  collectLiveRefs?: () => LiveReferences;
  onAfterMoveBeforeVerify?: (ctx: {
    srcAbs: string;
    destAbs: string;
    target: AssetCleanupCandidate;
  }) => void;
};

type QuarantineManifestEntry = {
  id?: string;
  name: string;
  originalPath: string;
  sha256: string;
  size: number;
  fileIdentity?: string;
  status?: "quarantined" | "manual_review";
  reason?: string | null;
  quarantinedAt: string;
};

const CLEANUP_FOLDERS = [
  { rel: "assets", kind: "asset" as const },
  { rel: ".cache/segments", kind: "cache" as const },
  { rel: ".cache/seam-previews", kind: "cache" as const },
  { rel: ".cache/waveforms", kind: "cache" as const },
  { rel: "exports/.seam-previews", kind: "cache" as const },
];

/** Case-fold only on Windows; preserving too much is safer than moving a referenced file. */
export function cleanupPathKey(raw: string): string {
  const normalized = path.posix.normalize(raw.trim().replaceAll("\\", "/").replace(/^\/+/, ""));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function writeManifestAtomically(batchDir: string, entries: QuarantineManifestEntry[]): void {
  const manifestPath = path.join(batchDir, "manifest.json");
  if (existsSync(manifestPath)) {
    const stat = lstatSync(manifestPath, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) {
      throw new Error("隔离清单存在不安全链接");
    }
  }
  const tmpPath = path.join(batchDir, `.manifest.${randomUUID()}.tmp`);
  const payload = Buffer.from(JSON.stringify({ format: 2, entries }, null, 2), "utf8");
  try {
    writeBufferExclusive(tmpPath, payload);
    renameSync(tmpPath, manifestPath);
  } catch (err) {
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

function insertJournalRow(
  db: SqliteDriver | undefined,
  row: {
    id: string;
    batchId: string;
    kind: "asset" | "cache";
    originalRelPath: string;
    quarantineRelPath: string;
    size: number;
    sha256: string;
    fileIdentity: string;
    status: "quarantined" | "manual_review" | "rolled_back";
    reason: string | null;
    now: string;
  },
): void {
  if (!db) return;
  ensureV33SafetyTables(db);
  db.run(
    `INSERT INTO asset_quarantine_journal (
       id, batch_id, kind, original_rel_path, quarantine_rel_path,
       size, sha256, file_identity, status, reason, restored_rel_path, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    row.id,
    row.batchId,
    row.kind,
    row.originalRelPath,
    row.quarantineRelPath,
    row.size,
    row.sha256,
    row.fileIdentity,
    row.status,
    row.reason,
    row.now,
    row.now,
  );
}

function matchesApproved(live: AssetCleanupCandidate, approved: AssetCleanupCandidate): boolean {
  const approvedPath = approved.relPath ?? approved.path;
  if (live.path !== approvedPath || live.path !== approved.path) return false;
  if (live.kind !== approved.kind || live.size !== approved.size || live.sha256 !== approved.sha256) {
    return false;
  }
  if (!approved.fileIdentity || live.fileIdentity !== approved.fileIdentity) return false;
  if (approved.mtimeMs !== undefined && live.mtimeMs !== approved.mtimeMs) return false;
  if (approved.dev && live.dev !== approved.dev) return false;
  if (approved.ino && live.ino !== approved.ino) return false;
  if (approved.nlink !== undefined && live.nlink !== approved.nlink) return false;
  return true;
}

function verifyMovedInQuarantine(
  destAbs: string,
  target: AssetCleanupCandidate,
  liveRefs: LiveReferences,
): { ok: true; inspected: InspectedFile } | { ok: false; reason: string; inspected: InspectedFile | null } {
  const inspected = inspectFileFull(destAbs, false);
  if (!inspected) {
    return { ok: false, reason: "移动后文件非安全普通文件或含符号链接", inspected: null };
  }
  if (liveRefs.scanIssue) return { ok: false, reason: liveRefs.scanIssue, inspected };
  if (inspected.nlink !== 1) {
    return { ok: false, reason: `移动后检测到硬链接（nlink=${inspected.nlink}）`, inspected };
  }
  if (inspected.size !== target.size || inspected.sha256 !== target.sha256) {
    return { ok: false, reason: "移动后文件大小或 SHA-256 与预览不符", inspected };
  }
  if (
    (target.dev && inspected.dev !== target.dev) ||
    (target.ino && inspected.ino !== target.ino) ||
    inspected.fileIdentity !== target.fileIdentity ||
    !stillAtPath(destAbs, inspected.fileIdentity)
  ) {
    return { ok: false, reason: "移动后文件身份（dev/ino/mtime）与预览不符", inspected };
  }
  if (
    liveRefs.referenced.has(cleanupPathKey(target.path)) ||
    liveRefs.referencedIdentities.has(`${inspected.dev}:${inspected.ino}`)
  ) {
    return { ok: false, reason: "移动后复核发现该文件已被新引用", inspected };
  }
  return { ok: true, inspected };
}

/**
 * R05 Move-First, Verify-in-Quarantine, Rollback-on-Mismatch cleanup staging:
 * - Preview records full identity `{relPath, size, mtimeMs, sha256, dev, ino, nlink}`.
 * - Confirm atomically `renameSync`s each candidate into same-volume `.asset-quarantine/<batchId>/`
 *   FIRST, then verifies identity/SHA-256/nlink===1 and live DB/FS references on the quarantined copy.
 * - Any mismatch rolls back via non-overwriting atomic link+unlink (or preserves in quarantine as
 *   `manual_review` if original path became occupied).
 */
export function stageAssetCleanup(
  projectDir: string,
  referenced: ReadonlySet<string>,
  options?: AssetCleanupStageOptions,
  referencedIdentities: ReadonlySet<string> = new Set(),
): AssetCleanupStageResult {
  const realProjectDir = realpathSync.native(path.resolve(projectDir));
  const candidates: AssetCleanupCandidate[] = [];
  const liveReferences = (): LiveReferences => {
    try {
      return options?.collectLiveRefs?.() ?? { referenced, referencedIdentities };
    } catch {
      return { referenced, referencedIdentities, scanIssue: "无法复核作品引用，已暂停清理。请重新预览。" };
    }
  };

  for (const folder of CLEANUP_FOLDERS) {
    const dir = resolveConfinedExistingDir(realProjectDir, folder.rel);
    if (!dir) continue;
    for (const entry of readdirSync(dir)) {
      // Reserved/hidden names cannot be safely recorded and restored by the journal.
      if (!isSafeFileSegment(entry)) continue;
      const rel = `${folder.rel}/${entry}`;
      if (referenced.has(cleanupPathKey(rel))) continue;
      const file = path.join(dir, entry);
      try {
        const inspected = inspectFileFull(file, true);
        if (!inspected || realpathSync.native(file) !== file) continue;
        if (referencedIdentities.has(`${inspected.dev}:${inspected.ino}`)) continue;
        candidates.push({ path: rel, relPath: rel, kind: folder.kind, ...inspected });
      } catch {
        /* Files that cannot be safely inspected stay untouched. */
      }
    }
  }
  candidates.sort((a, b) => a.path.localeCompare(b.path));
  if (options?.previewOnly) {
    return { removedFiles: 0, freedBytes: 0, candidates, skipped: 0, rolledBack: 0, manualReview: 0 };
  }

  const candidateByExactPath = new Map(candidates.map((c) => [c.path, c]));
  let skipped = 0;
  let targets: AssetCleanupCandidate[];
  if (options?.approved !== undefined) {
    targets = [];
    for (const approved of options.approved) {
      const live = candidateByExactPath.get(approved.relPath ?? approved.path);
      if (!live || !matchesApproved(live, approved)) {
        skipped += 1;
        continue;
      }
      targets.push(live);
      candidateByExactPath.delete(live.path);
    }
  } else {
    targets = candidates;
  }

  let removedFiles = 0;
  let freedBytes = 0;
  let rolledBack = 0;
  let manualReview = 0;
  let scanIssue: string | undefined;
  const journalEntryIds: string[] = [];
  const batchId = `${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  let quarantineBatchDir: string | null = null;
  let cacheStagingDir: string | null = null;
  const manifestEntries: QuarantineManifestEntry[] = [];

  const ensureBatchDir = (): string => {
    if (!quarantineBatchDir) {
      const qRoot = ensureSafeChildDir(realProjectDir, ".asset-quarantine");
      quarantineBatchDir = ensureSafeChildDir(qRoot, batchId);
    }
    return quarantineBatchDir;
  };
  const ensureCacheStagingDir = (): string => {
    if (!cacheStagingDir) cacheStagingDir = ensureSafeChildDir(ensureBatchDir(), ".cache-staging");
    return cacheStagingDir;
  };

  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i]!;
    const before = liveReferences();
    if (before.scanIssue) {
      scanIssue = before.scanIssue;
      skipped += targets.length - i;
      break;
    }
    if (before.referenced.has(cleanupPathKey(target.path)) ||
        before.referencedIdentities.has(target.dev + ":" + target.ino)) {
      skipped += 1;
      continue;
    }
    const folderRel = path.posix.dirname(target.path);
    const baseName = path.posix.basename(target.path);
    if (!baseName || baseName === "." || baseName === ".." || baseName.includes("/") || baseName.includes("\\")) {
      skipped += 1;
      continue;
    }
    const safeParent = resolveConfinedExistingDir(realProjectDir, folderRel);
    if (!safeParent) {
      skipped += 1;
      continue;
    }
    const srcAbs = path.join(safeParent, baseName);
    let destAbs = "";
    let quarantineRelPath = "";

    try {
      if (target.kind === "asset") {
        destAbs = path.join(ensureBatchDir(), baseName);
        quarantineRelPath = `.asset-quarantine/${batchId}/${baseName}`;
      } else {
        const stagedName = `${i}-${randomUUID().slice(0, 8)}-${baseName}`;
        destAbs = path.join(ensureCacheStagingDir(), stagedName);
        quarantineRelPath = `.asset-quarantine/${batchId}/.cache-staging/${stagedName}`;
      }
      if (existsSync(destAbs) || !target.fileIdentity || !stillAtPath(srcAbs, target.fileIdentity) ||
          resolveConfinedExistingDir(realProjectDir, path.posix.dirname(quarantineRelPath)) !== path.dirname(destAbs)) {
        skipped += 1;
        continue;
      }
      renameSync(srcAbs, destAbs);
    } catch {
      skipped += 1;
      continue;
    }

    try { options?.onAfterMoveBeforeVerify?.({ srcAbs, destAbs, target }); } catch { /* ignore test hook */ }

    const liveRefs = liveReferences();
    scanIssue = liveRefs.scanIssue;
    const safeStaging = resolveConfinedExistingDir(realProjectDir, path.posix.dirname(quarantineRelPath)) === path.dirname(destAbs);
    const check = safeStaging
      ? verifyMovedInQuarantine(destAbs, target, liveRefs)
      : { ok: false as const, reason: "隔离目录发生变化", inspected: null };
    const now = new Date().toISOString();

    if (!check.ok) {
      const rb = check.inspected && resolveConfinedExistingDir(realProjectDir, folderRel) === safeParent
        ? moveFileNonOverwriting(destAbs, srcAbs, check.inspected)
        : { ok: false };
      const entryId = `quar_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      if (rb.ok) {
        insertJournalRow(options?.db, {
          id: entryId,
          batchId,
          kind: target.kind,
          originalRelPath: target.path,
          quarantineRelPath,
          size: check.inspected?.size ?? target.size,
          sha256: check.inspected?.sha256 ?? target.sha256,
          fileIdentity: check.inspected?.fileIdentity ?? target.fileIdentity ?? "",
          status: "rolled_back",
          reason: `${check.reason}，已原样移回`,
          now,
        });
        journalEntryIds.push(entryId);
        rolledBack += 1;
      } else {
        let manualName = baseName;
        let manualRel = quarantineRelPath;
        if (target.kind === "cache" && safeStaging && check.inspected && stillAtPath(destAbs, check.inspected.fileIdentity)) {
          manualName = `cache-${i}-${baseName}`;
          const manualAbs = path.join(ensureBatchDir(), manualName);
          if (!existsSync(manualAbs)) {
            try {
              renameSync(destAbs, manualAbs);
              manualRel = `.asset-quarantine/${batchId}/${manualName}`;
            } catch { /* keep in staging */ }
          }
        }
        const manualReason = "需人工处理：" + check.reason + "。无法安全回滚，请核对原路径和隔离区。";
        const entry: QuarantineManifestEntry = {
          id: entryId,
          name: manualName,
          originalPath: target.path,
          sha256: check.inspected?.sha256 ?? target.sha256,
          size: check.inspected?.size ?? target.size,
          fileIdentity: check.inspected?.fileIdentity ?? target.fileIdentity,
          status: "manual_review",
          reason: manualReason,
          quarantinedAt: now,
        };
        manifestEntries.push(entry);
        if (safeStaging) writeManifestAtomically(ensureBatchDir(), manifestEntries);
        insertJournalRow(options?.db, {
          id: entryId,
          batchId,
          kind: target.kind,
          originalRelPath: target.path,
          quarantineRelPath: manualRel,
          size: entry.size,
          sha256: entry.sha256,
          fileIdentity: entry.fileIdentity ?? "",
          status: "manual_review",
          reason: manualReason,
          now,
        });
        journalEntryIds.push(entryId);
        manualReview += 1;
      }
      skipped += 1;
      if (scanIssue || !safeStaging) {
        skipped += targets.length - i - 1;
        break;
      }
      continue;
    }

    if (target.kind === "asset") {
      const entryId = `quar_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const entry: QuarantineManifestEntry = {
        id: entryId,
        name: baseName,
        originalPath: target.path,
        sha256: check.inspected.sha256,
        size: check.inspected.size,
        fileIdentity: check.inspected.fileIdentity,
        status: "quarantined",
        reason: null,
        quarantinedAt: now,
      };
      manifestEntries.push(entry);
      writeManifestAtomically(ensureBatchDir(), manifestEntries);
      insertJournalRow(options?.db, {
        id: entryId,
        batchId,
        kind: "asset",
        originalRelPath: target.path,
        quarantineRelPath,
        size: check.inspected.size,
        sha256: check.inspected.sha256,
        fileIdentity: check.inspected.fileIdentity,
        status: "quarantined",
        reason: null,
        now,
      });
      journalEntryIds.push(entryId);
      removedFiles += 1;
    } else {
      try {
        unlinkSync(destAbs);
        removedFiles += 1;
        freedBytes += check.inspected.size;
      } catch {
        skipped += 1;
      }
    }
  }

  if (cacheStagingDir) {
    try { if (readdirSync(cacheStagingDir).length === 0) rmdirSync(cacheStagingDir); } catch { /* ignore */ }
  }
  if (quarantineBatchDir && manifestEntries.length === 0) {
    try { if (readdirSync(quarantineBatchDir).length === 0) rmdirSync(quarantineBatchDir); } catch { /* ignore */ }
  }

  return { removedFiles, freedBytes, candidates, skipped, batchId, rolledBack, manualReview, journalEntryIds, scanIssue };
}
