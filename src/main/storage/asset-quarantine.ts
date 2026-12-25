import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";

/** Restore without replacing any file that has appeared since isolation. */
export type QuarantinedAsset = { batch: string; name: string; sha256: string; conflicts: boolean };

function formatIdentity(stat: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  nlink: bigint;
}): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.nlink}`;
}

function isSafeSegment(seg: string): boolean {
  return (
    seg.length > 0 &&
    seg !== "." &&
    seg !== ".." &&
    seg !== "manifest.json" &&
    !seg.startsWith(".") &&
    !seg.endsWith(".tmp") &&
    !seg.includes("/") &&
    !seg.includes("\\")
  );
}

function readVerifiedFile(file: string): { buf: Buffer; sha256: string; identity: string } | null {
  const before = lstatSync(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.ino === 0n || before.dev === 0n) {
    return null;
  }
  const expectedId = formatIdentity(before);
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || formatIdentity(opened) !== expectedId) return null;
    const chunks: Buffer[] = [];
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let n: number;
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      const slice = Buffer.from(buffer.subarray(0, n));
      hash.update(slice);
      chunks.push(slice);
    }
    const after = fstatSync(fd, { bigint: true });
    const pathAfter = lstatSync(file, { bigint: true });
    if (
      formatIdentity(after) !== expectedId ||
      formatIdentity(pathAfter) !== expectedId ||
      !pathAfter.isFile() ||
      pathAfter.isSymbolicLink()
    ) {
      return null;
    }
    return { buf: Buffer.concat(chunks), sha256: hash.digest("hex"), identity: expectedId };
  } finally {
    closeSync(fd);
  }
}

function verifyWrittenFileSha256(file: string, expectedSha256: string): boolean {
  const loaded = readVerifiedFile(file);
  return Boolean(loaded && loaded.sha256 === expectedSha256);
}

export function listQuarantinedAssets(projectDir: string): QuarantinedAsset[] {
  const root = path.join(projectDir, ".asset-quarantine");
  const assets = path.join(projectDir, "assets");
  if (!existsSync(root) || !existsSync(assets)) return [];
  const rootStat = lstatSync(root);
  const assetsStat = lstatSync(assets);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || assetsStat.isSymbolicLink() || !assetsStat.isDirectory()) {
    return [];
  }
  const result: QuarantinedAsset[] = [];
  for (const batch of readdirSync(root, { withFileTypes: true })) {
    if (batch.isSymbolicLink() || !batch.isDirectory() || !isSafeSegment(batch.name)) continue;
    const batchDir = path.join(root, batch.name);
    for (const entry of readdirSync(batchDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isFile() || !isSafeSegment(entry.name)) continue;
      try {
        const verified = readVerifiedFile(path.join(batchDir, entry.name));
        if (!verified) continue;
        result.push({
          batch: batch.name,
          name: entry.name,
          sha256: verified.sha256,
          conflicts: existsSync(path.join(assets, entry.name)),
        });
      } catch {
        /* Skip unreadable or unsafe entries */
      }
    }
  }
  return result;
}

export function restoreQuarantinedAssets(
  projectDir: string,
  selected: { batch: string; name: string; sha256: string }[],
): { restored: number; skipped: number } {
  const root = path.join(projectDir, ".asset-quarantine");
  const assetsDir = path.join(projectDir, "assets");
  if (!existsSync(root) || !existsSync(assetsDir)) {
    return { restored: 0, skipped: selected.length };
  }
  const rootStat = lstatSync(root);
  const assetsStat = lstatSync(assetsDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || assetsStat.isSymbolicLink() || !assetsStat.isDirectory()) {
    return { restored: 0, skipped: selected.length };
  }
  const realRoot = realpathSync.native(root);
  const realAssets = realpathSync.native(assetsDir);

  let restored = 0;
  let skipped = 0;

  for (const item of selected) {
    if (!isSafeSegment(item.batch) || !isSafeSegment(item.name) || !/^[a-f0-9]{64}$/i.test(item.sha256)) {
      skipped += 1;
      continue;
    }
    const batchDir = path.join(realRoot, item.batch);
    const src = path.join(batchDir, item.name);
    const dest = path.join(realAssets, item.name);

    try {
      const batchStat = lstatSync(batchDir);
      if (batchStat.isSymbolicLink() || !batchStat.isDirectory()) {
        skipped += 1;
        continue;
      }
      const realSrc = realpathSync.native(src);
      if (!realSrc.startsWith(realRoot + path.sep)) {
        skipped += 1;
        continue;
      }
      const loaded = readVerifiedFile(src);
      if (!loaded || loaded.sha256 !== item.sha256.toLowerCase()) {
        skipped += 1;
        continue;
      }

      if (existsSync(dest)) {
        skipped += 1;
        continue;
      }

      const destFd = openSync(dest, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try {
        let offset = 0;
        while (offset < loaded.buf.length) {
          const written = writeSync(destFd, loaded.buf, offset, loaded.buf.length - offset);
          if (written <= 0) throw new Error("写入恢复文件失败");
          offset += written;
        }
        fsyncSync(destFd);
      } finally {
        closeSync(destFd);
      }

      if (!verifyWrittenFileSha256(dest, loaded.sha256)) {
        try {
          unlinkSync(dest);
        } catch {
          /* ignore */
        }
        skipped += 1;
        continue;
      }

      const srcAfter = lstatSync(src, { bigint: true });
      if (
        !srcAfter.isFile() ||
        srcAfter.isSymbolicLink() ||
        srcAfter.nlink !== 1n ||
        formatIdentity(srcAfter) !== loaded.identity
      ) {
        try {
          unlinkSync(dest);
        } catch {
          /* ignore */
        }
        skipped += 1;
        continue;
      }
      unlinkSync(src);
      restored += 1;
    } catch {
      skipped += 1;
    }
  }

  return { restored, skipped };
}
