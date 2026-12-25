import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";

/** Restore without replacing any file that has appeared since isolation. */
export type QuarantinedAsset = { batch: string; name: string; sha256: string; conflicts: boolean };

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

function isSafeSegment(seg: string): boolean {
  return Boolean(seg) && seg !== "." && seg !== ".." && !seg.includes("/") && !seg.includes("\\") && !seg.includes("\0");
}

function verifyRealDir(parentReal: string, name: string): string | null {
  const dir = path.join(parentReal, name);
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory() || realpathSync.native(dir) !== dir) return null;
    return dir;
  } catch {
    return null;
  }
}

function verifiedHash(file: string): string | null {
  try {
    const before = lstatSync(file, { bigint: true });
    if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1n || before.ino === 0n) return null;
    const hash = createHash("sha256");
    const fd = openSync(file, constants.O_RDONLY | NOFOLLOW);
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1n) return null;
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      let n: number;
      while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, n));
      const after = fstatSync(fd, { bigint: true });
      if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs) return null;
    } finally { closeSync(fd); }
    return hash.digest("hex");
  } catch {
    return null;
  }
}

export function listQuarantinedAssets(projectDir: string): QuarantinedAsset[] {
  const projectReal = realpathSync.native(projectDir);
  const root = verifyRealDir(projectReal, ".asset-quarantine");
  const assets = verifyRealDir(projectReal, "assets");
  if (!root || !assets) return [];
  const result: QuarantinedAsset[] = [];
  for (const batch of readdirSync(root, { withFileTypes: true })) {
    if (!batch.isDirectory() || batch.isSymbolicLink() || !isSafeSegment(batch.name)) continue;
    const batchDir = verifyRealDir(root, batch.name);
    if (!batchDir) continue;
    for (const entry of readdirSync(batchDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || !isSafeSegment(entry.name)) continue;
      const digest = verifiedHash(path.join(batchDir, entry.name));
      if (!digest) continue;
      result.push({ batch: batch.name, name: entry.name, sha256: digest, conflicts: existsSync(path.join(assets, entry.name)) });
    }
  }
  return result;
}

export function restoreQuarantinedAssets(
  projectDir: string,
  selected: { batch: string; name: string; sha256: string }[],
): { restored: number; skipped: number } {
  const projectReal = realpathSync.native(projectDir);
  const root = verifyRealDir(projectReal, ".asset-quarantine");
  const assets = verifyRealDir(projectReal, "assets");
  if (!root || !assets) return { restored: 0, skipped: selected.length };

  let restored = 0;
  let skipped = 0;
  for (const item of selected) {
    if (!isSafeSegment(item.batch) || !isSafeSegment(item.name)) {
      skipped += 1;
      continue;
    }
    const batchDir = verifyRealDir(root, item.batch);
    if (!batchDir) {
      skipped += 1;
      continue;
    }
    const srcAbs = path.join(batchDir, item.name);
    const destAbs = path.join(assets, item.name);
    let fd: number | null = null;
    try {
      const before = lstatSync(srcAbs, { bigint: true });
      if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1n || before.ino === 0n) {
        skipped += 1;
        continue;
      }
      fd = openSync(srcAbs, constants.O_RDONLY | NOFOLLOW);
      const held = fstatSync(fd, { bigint: true });
      if (!held.isFile() || held.dev !== before.dev || held.ino !== before.ino || held.nlink !== 1n) {
        skipped += 1;
        continue;
      }
      const bytes = readFileSync(fd);
      const digest = createHash("sha256").update(bytes).digest("hex");
      const after = fstatSync(fd, { bigint: true });
      if (digest !== item.sha256 || after.size !== held.size || after.mtimeNs !== held.mtimeNs) {
        skipped += 1;
        continue;
      }
      if (existsSync(destAbs)) {
        skipped += 1;
        continue;
      }

      // Atomic non-overwriting restore: linkSync fails with EEXIST if dest appears concurrently.
      try {
        linkSync(srcAbs, destAbs);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EEXIST") {
          skipped += 1;
          continue;
        }
        if (code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EXDEV" || code === "ENOSYS") {
          const outFd = openSync(destAbs, "wx", 0o600);
          try {
            writeSync(outFd, bytes, 0, bytes.length, 0);
            fsyncSync(outFd);
          } finally {
            closeSync(outFd);
          }
        } else {
          throw err;
        }
      }

      // Remove quarantine source only after destination exists and matches expected digest.
      unlinkSync(srcAbs);
      restored += 1;
    } catch {
      skipped += 1;
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
  }
  return { restored, skipped };
}
