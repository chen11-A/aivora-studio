import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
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
};

export type AssetCleanupStageOptions = {
  previewOnly?: boolean;
  approved?: AssetCleanupCandidate[];
  db?: SqliteDriver;
  collectLiveRefs?: () => { referenced: ReadonlySet<string>; referencedIdentities: ReadonlySet<string> };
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

type InspectedFile = {
  size: number;
  mtimeMs: number;
  sha256: string;
  dev: string;
  ino: string;
  nlink: number;
  fileIdentity: string;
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

function formatIdentity(stat: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  nlink: bigint;
}): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.nlink}`;
}

function getErrCode(err: unknown): string {
  return typeof err === "object" && err !== null && "code" in err
    ? String((err as { code?: unknown }).code ?? "")
    : "";
}

function isUnsupportedLinkCode(code: string): boolean {
  return (
    code === "EPERM" ||
    code === "ENOTSUP" ||
    code === "EOPNOTSUPP" ||
    code === "EXDEV" ||
    code === "EINVAL" ||
    code === "ENOSYS" ||
    code === "EMLINK"
  );
}

/** Ensures every path segment under `realRoot` is a real directory (no symlinks/junctions). */
function resolveConfinedExistingDir(realRoot: string, relDir: string): string | null {
  const parts = relDir.split("/").filter(Boolean);
  let cursor = realRoot;
  for (const part of parts) {
    if (part === "." || part === "..") return null;
    cursor = path.join(cursor, part);
    try {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    } catch {
      return null;
    }
  }
  try {
    const real = realpathSync.native(cursor);
    const expected = path.join(realRoot, ...parts);
    return real === expected ? real : null;
  } catch {
    return null;
  }
}

function ensureSafeChildDir(realParent: string, childName: string): string {
  if (!childName || childName === "." || childName === ".." || childName.includes("/") || childName.includes("\\")) {
    throw new Error(`非法目录名：${childName}`);
  }
  const target = path.join(realParent, childName);
  if (!existsSync(target)) {
    mkdirSync(target);
  }
  const st = lstatSync(target);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`目录「${childName}」存在不安全链接或非目录对象`);
  }
  const real = realpathSync.native(target);
  if (real !== target) {
    throw new Error(`目录「${childName}」真实路径与预期不符`);
  }
  return real;
}

function inspectFileFull(file: string, requireSingleLink: boolean): InspectedFile | null {
  const before = lstatSync(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.ino === 0n || before.dev === 0n) {
    return null;
  }
  if (requireSingleLink && before.nlink !== 1n) {
    return null;
  }
  const hash = createHash("sha256");
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || formatIdentity(opened) !== formatIdentity(before)) return null;
    if (requireSingleLink && opened.nlink !== 1n) return null;
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let n: number;
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, n));
    }
    const after = fstatSync(fd, { bigint: true });
    const pathAfter = lstatSync(file, { bigint: true });
    if (
      formatIdentity(after) !== formatIdentity(before) ||
      formatIdentity(pathAfter) !== formatIdentity(before) ||
      !pathAfter.isFile() ||
      pathAfter.isSymbolicLink()
    ) {
      return null;
    }
    return {
      size: Number(before.size),
      mtimeMs: Number(before.mtimeMs),
      sha256: hash.digest("hex"),
      dev: String(before.dev),
      ino: String(before.ino),
      nlink: Number(before.nlink),
      fileIdentity: formatIdentity(before),
    };
  } finally {
    closeSync(fd);
  }
}

function writeBufferExclusive(dest: string, data: Buffer): void {
  const fd = openSync(dest, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    let offset = 0;
    while (offset < data.length) {
      const written = writeSync(fd, data, offset, data.length - offset);
      if (written <= 0) throw new Error("写入目标文件失败");
      offset += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function copyFileExclusiveFallback(src: string, dest: string): void {
  const srcFd = openSync(src, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let destFd: number | null = null;
  try {
    destFd = openSync(dest, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n: number;
    while ((n = readSync(srcFd, buf, 0, buf.length, null)) > 0) {
      let off = 0;
      while (off < n) {
        const w = writeSync(destFd, buf, off, n - off);
        if (w <= 0) throw new Error("回滚写入失败");
        off += w;
      }
    }
    fsyncSync(destFd);
  } catch (err) {
    if (destFd !== null) {
      try {
        closeSync(destFd);
      } catch {
        /* ignore */
      }
      destFd = null;
      try {
        unlinkSync(dest);
      } catch {
        /* ignore */
      }
    }
    throw err;
  } finally {
    if (destFd !== null) {
      try {
        closeSync(destFd);
      } catch {
        /* ignore */
      }
    }
    closeSync(srcFd);
  }
}

/** Atomically restores `destAbs` back to `srcAbs` without ever overwriting an existing `srcAbs`. */
function rollbackMoveNonOverwriting(destAbs: string, srcAbs: string): { ok: boolean; occupied: boolean } {
  try {
    lstatSync(srcAbs);
    return { ok: false, occupied: true };
  } catch (err) {
    if (getErrCode(err) !== "ENOENT") {
      return { ok: false, occupied: true };
    }
  }
  try {
    linkSync(destAbs, srcAbs);
    unlinkSync(destAbs);
    return { ok: true, occupied: false };
  } catch (err) {
    const code = getErrCode(err);
    if (code === "EEXIST") return { ok: false, occupied: true };
    if (isUnsupportedLinkCode(code)) {
      try {
        copyFileExclusiveFallback(destAbs, srcAbs);
        unlinkSync(destAbs);
        return { ok: true, occupied: false };
      } catch (copyErr) {
        return { ok: false, occupied: getErrCode(copyErr) === "EEXIST" };
      }
    }
    return { ok: false, occupied: false };
  }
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
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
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
  if (live.path !== approvedPath) return false;
  if (live.kind !== approved.kind || live.size !== approved.size || live.sha256 !== approved.sha256) {
    return false;
  }
  if (approved.fileIdentity && live.fileIdentity !== approved.fileIdentity) return false;
  if (approved.dev && live.dev !== approved.dev) return false;
  if (approved.ino && live.ino !== approved.ino) return false;
  if (approved.nlink !== undefined && live.nlink !== approved.nlink) return false;
  return true;
}

function verifyMovedInQuarantine(
  destAbs: string,
  target: AssetCleanupCandidate,
  liveRefs: { referenced: ReadonlySet<string>; referencedIdentities: ReadonlySet<string> },
): { ok: true; inspected: InspectedFile } | { ok: false; reason: string; inspected: InspectedFile | null } {
  let inspected: InspectedFile | null = null;
  try {
    inspected = inspectFileFull(destAbs, false);
  } catch {
    return { ok: false, reason: "移动后无法安全读取隔离区文件", inspected: null };
  }
  if (!inspected) {
    return { ok: false, reason: "移动后文件非安全普通文件或含符号链接", inspected: null };
  }
  if (inspected.nlink !== 1) {
    return { ok: false, reason: `移动后检测到硬链接（nlink=${inspected.nlink}）`, inspected };
  }
  if (inspected.size !== target.size || inspected.sha256 !== target.sha256) {
    return { ok: false, reason: "移动后文件大小或 SHA-256 与预览不符", inspected };
  }
  if (
    (target.dev && inspected.dev !== target.dev) ||
    (target.ino && inspected.ino !== target.ino) ||
    (target.fileIdentity && inspected.fileIdentity !== target.fileIdentity)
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

  for (const folder of CLEANUP_FOLDERS) {
    const dir = resolveConfinedExistingDir(realProjectDir, folder.rel);
    if (!dir) continue;
    for (const entry of readdirSync(dir)) {
      if (folder.kind === "cache" && entry.startsWith(".")) continue;
      if (entry === "." || entry === ".." || entry.includes("/") || entry.includes("\\")) continue;
      const rel = `${folder.rel}/${entry}`;
      if (referenced.has(cleanupPathKey(rel))) continue;
      const file = path.join(dir, entry);
      try {
        const inspected = inspectFileFull(file, true);
        if (!inspected) continue;
        if (realpathSync.native(file) !== file) continue;
        if (referencedIdentities.has(`${inspected.dev}:${inspected.ino}`)) continue;
        candidates.push({
          path: rel,
          relPath: rel,
          kind: folder.kind,
          ...inspected,
        });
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
    }
  } else {
    targets = candidates;
  }

  let removedFiles = 0;
  let freedBytes = 0;
  let rolledBack = 0;
  let manualReview = 0;
  const journalEntryIds: string[] = [];
  const batchId = `${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  let quarantineBatchDir: string | null = null;
  let cacheStagingDir: string | null = null;
  const manifestEntries: QuarantineManifestEntry[] = [];

  const ensureBatchDir = (): string => {
    if (quarantineBatchDir) return quarantineBatchDir;
    const qRoot = ensureSafeChildDir(realProjectDir, ".asset-quarantine");
    quarantineBatchDir = ensureSafeChildDir(qRoot, batchId);
    return quarantineBatchDir;
  };
  const ensureCacheStagingDir = (): string => {
    if (cacheStagingDir) return cacheStagingDir;
    cacheStagingDir = ensureSafeChildDir(ensureBatchDir(), ".cache-staging");
    return cacheStagingDir;
  };

  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i]!;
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
      const preMove = lstatSync(srcAbs, { bigint: true });
      if (!preMove.isFile() || preMove.isSymbolicLink() || preMove.nlink !== 1n) {
        skipped += 1;
        continue;
      }
      if (target.kind === "asset") {
        const batchDir = ensureBatchDir();
        destAbs = path.join(batchDir, baseName);
        quarantineRelPath = `.asset-quarantine/${batchId}/${baseName}`;
      } else {
        const staging = ensureCacheStagingDir();
        const stagedName = `${i}-${randomUUID().slice(0, 8)}-${baseName}`;
        destAbs = path.join(staging, stagedName);
        quarantineRelPath = `.asset-quarantine/${batchId}/.cache-staging/${stagedName}`;
      }
      if (existsSync(destAbs)) {
        skipped += 1;
        continue;
      }

      // STEP 1 (Move-First): Same-volume atomic rename into project-local quarantine.
      renameSync(srcAbs, destAbs);
    } catch {
      skipped += 1;
      continue;
    }

    // Optional deterministic test hook executed strictly after move and before post-move verification.
    try {
      options?.onAfterMoveBeforeVerify?.({ srcAbs, destAbs, target });
    } catch {
      /* ignore test hook exceptions */
    }

    // STEP 2 (Verify-in-Quarantine): Re-verify identity/SHA/nlink + live DB/FS references on moved file.
    const liveRefs = options?.collectLiveRefs
      ? options.collectLiveRefs()
      : { referenced, referencedIdentities };
    const check = verifyMovedInQuarantine(destAbs, target, liveRefs);
    const now = new Date().toISOString();

    if (!check.ok) {
      // STEP 3 (Rollback-on-Mismatch): Atomically restore without ever overwriting a new file at srcAbs.
      const rb = rollbackMoveNonOverwriting(destAbs, srcAbs);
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
        skipped += 1;
      } else {
        // Target path is occupied or rollback failed -> keep safely in quarantine as manual_review.
        let manualName = baseName;
        let manualRel = quarantineRelPath;
        if (target.kind === "cache") {
          const batchDir = ensureBatchDir();
          manualName = `cache-${i}-${baseName}`;
          const manualAbs = path.join(batchDir, manualName);
          if (!existsSync(manualAbs)) {
            try {
              renameSync(destAbs, manualAbs);
              manualRel = `.asset-quarantine/${batchId}/${manualName}`;
            } catch {
              /* keep in staging */
            }
          }
        }
        const manualReason = `需人工处理：${check.reason}，且回滚时原路径已存在新文件（已保留在隔离区，绝不覆盖）`;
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
        writeManifestAtomically(ensureBatchDir(), manifestEntries);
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
        skipped += 1;
      }
      continue;
    }

    // STEP 4 (Commit verified move)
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

  // Clean up empty cache staging or empty batch directory so workspace stays tidy.
  if (cacheStagingDir) {
    try {
      if (readdirSync(cacheStagingDir).length === 0) rmdirSync(cacheStagingDir);
    } catch {
      /* ignore */
    }
  }
  if (quarantineBatchDir && manifestEntries.length === 0) {
    try {
      if (readdirSync(quarantineBatchDir).length === 0) rmdirSync(quarantineBatchDir);
    } catch {
      /* ignore */
    }
  }

  return {
    removedFiles,
    freedBytes,
    candidates,
    skipped,
    batchId,
    rolledBack,
    manualReview,
    journalEntryIds,
  };
}
