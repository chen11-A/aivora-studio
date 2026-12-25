import { createHash, randomUUID } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";

export type AssetCleanupCandidate = { path: string; kind: "asset" | "cache"; size: number; sha256: string; fileIdentity?: string };

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/** Case-fold only on Windows; preserving too much is safer than moving a referenced file. */
export function cleanupPathKey(raw: string): string {
  const normalized = path.posix.normalize(raw.trim().replaceAll("\\", "/").replace(/^\/+/, ""));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function formatIdentity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.nlink}`;
}

function ensureSafeSubdir(projectReal: string, relDir: string, createIfMissing: boolean): string | null {
  const parts = relDir.split("/").filter(Boolean);
  let cur = projectReal;
  for (const part of parts) {
    const next = path.join(cur, part);
    try {
      const st = lstatSync(next);
      if (st.isSymbolicLink() || !st.isDirectory() || realpathSync.native(next) !== next) return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
      if (!createIfMissing) return null;
      mkdirSync(next, { mode: 0o700 });
      const created = lstatSync(next);
      if (created.isSymbolicLink() || !created.isDirectory() || realpathSync.native(next) !== next) return null;
    }
    cur = next;
  }
  return cur;
}

function inspectFile(file: string, rel: string, kind: "asset" | "cache"): AssetCleanupCandidate | null {
  const before = lstatSync(file, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1n || before.ino === 0n || before.dev === 0n) return null;
  const hash = createHash("sha256");
  const fd = openSync(file, constants.O_RDONLY | NOFOLLOW);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || formatIdentity(opened) !== formatIdentity(before)) return null;
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let n: number;
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, n));
    const after = fstatSync(fd, { bigint: true });
    const pathAfter = lstatSync(file, { bigint: true });
    if (formatIdentity(after) !== formatIdentity(before) || formatIdentity(pathAfter) !== formatIdentity(before) || !pathAfter.isFile()) return null;
    return { path: rel, kind, size: Number(before.size), sha256: hash.digest("hex"), fileIdentity: formatIdentity(before) };
  } finally { closeSync(fd); }
}

function executeVerifiedCandidate(
  projectReal: string,
  candidate: AssetCleanupCandidate,
  referencedIdentities: ReadonlySet<string>,
  batchId: string,
): boolean {
  const srcAbs = path.join(projectReal, candidate.path);
  let fd: number | null = null;
  try {
    const pre = lstatSync(srcAbs, { bigint: true });
    if (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n) return false;
    if (formatIdentity(pre) !== candidate.fileIdentity) return false;
    if (referencedIdentities.has(`${pre.dev}:${pre.ino}`)) return false;

    fd = openSync(srcAbs, constants.O_RDONLY | NOFOLLOW);
    const held = fstatSync(fd, { bigint: true });
    if (!held.isFile() || held.nlink !== 1n || formatIdentity(held) !== candidate.fileIdentity) return false;

    if (candidate.kind === "asset") {
      const batchDir = ensureSafeSubdir(projectReal, `.asset-quarantine/${batchId}`, true);
      if (!batchDir) return false;
      const baseName = path.basename(candidate.path);
      let destAbs = path.join(batchDir, baseName);
      if (existsSync(destAbs)) destAbs = path.join(batchDir, `${randomUUID().slice(0, 6)}_${baseName}`);
      const rightBefore = lstatSync(srcAbs, { bigint: true });
      if (formatIdentity(rightBefore) !== candidate.fileIdentity) return false;
      renameSync(srcAbs, destAbs);
      return true;
    }

    const rightBefore = lstatSync(srcAbs, { bigint: true });
    if (formatIdentity(rightBefore) !== candidate.fileIdentity) return false;
    unlinkSync(srcAbs);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function stageAssetCleanup(projectDir: string, referenced: ReadonlySet<string>, options?: {
  previewOnly?: boolean; approved?: AssetCleanupCandidate[];
}, referencedIdentities: ReadonlySet<string> = new Set()): { removedFiles: number; freedBytes: number; candidates: AssetCleanupCandidate[]; skipped: number } {
  const projectReal = realpathSync.native(projectDir);
  const folders = [
    { rel: "assets", kind: "asset" as const },
    { rel: ".cache/segments", kind: "cache" as const },
    { rel: ".cache/seam-previews", kind: "cache" as const },
    { rel: ".cache/waveforms", kind: "cache" as const },
    { rel: "exports/.seam-previews", kind: "cache" as const },
  ];
  const candidates: AssetCleanupCandidate[] = [];
  for (const folder of folders) {
    const dir = ensureSafeSubdir(projectReal, folder.rel, false);
    if (!dir || !existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (folder.kind === "cache" && entry.startsWith(".")) continue;
      const rel = `${folder.rel}/${entry}`;
      if (referenced.has(cleanupPathKey(rel))) continue;
      const file = path.join(dir, entry);
      try {
        const candidate = inspectFile(file, rel, folder.kind);
        if (candidate && !referencedIdentities.has(candidate.fileIdentity!.split(":").slice(0, 2).join(":"))) candidates.push(candidate);
      } catch { /* Files that cannot be inspected stay untouched. */ }
    }
  }
  candidates.sort((a, b) => a.path.localeCompare(b.path));
  if (options?.previewOnly) return { removedFiles: 0, freedBytes: 0, candidates, skipped: 0 };

  const liveByPath = new Map(candidates.map((c) => [c.path, c]));
  const batchId = `${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${randomUUID().slice(0, 6)}`;
  let removedFiles = 0;
  let freedBytes = 0;
  let skipped = 0;

  if (options?.approved) {
    const seen = new Set<string>();
    for (const entry of options.approved) {
      if (seen.has(entry.path)) continue;
      seen.add(entry.path);
      const live = liveByPath.get(entry.path);
      if (
        !live ||
        live.kind !== entry.kind ||
        live.sha256 !== entry.sha256 ||
        (entry.fileIdentity && live.fileIdentity !== entry.fileIdentity)
      ) {
        skipped += 1;
        continue;
      }
      if (executeVerifiedCandidate(projectReal, live, referencedIdentities, batchId)) {
        removedFiles += 1;
        if (live.kind === "cache") freedBytes += live.size;
      } else {
        skipped += 1;
      }
    }
  } else {
    for (const live of candidates) {
      if (executeVerifiedCandidate(projectReal, live, referencedIdentities, batchId)) {
        removedFiles += 1;
        if (live.kind === "cache") freedBytes += live.size;
      } else {
        skipped += 1;
      }
    }
  }

  return { removedFiles, freedBytes, candidates, skipped };
}
