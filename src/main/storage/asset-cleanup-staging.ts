import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";

export type AssetCleanupCandidate = {
  path: string;
  kind: "asset" | "cache";
  size: number;
  sha256: string;
  fileIdentity?: string;
};

type QuarantineManifestEntry = {
  name: string;
  originalPath: string;
  sha256: string;
  size: number;
  quarantinedAt: string;
};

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

function inspectFile(file: string, rel: string, kind: "asset" | "cache"): AssetCleanupCandidate | null {
  const before = lstatSync(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.ino === 0n || before.dev === 0n) {
    return null;
  }
  const hash = createHash("sha256");
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || formatIdentity(opened) !== formatIdentity(before)) return null;
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let n: number;
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, n));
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
      path: rel,
      kind,
      size: Number(before.size),
      sha256: hash.digest("hex"),
      fileIdentity: formatIdentity(before),
    };
  } finally {
    closeSync(fd);
  }
}

function readVerifiedBytes(file: string, expectedIdentity: string, expectedSha256: string): Buffer {
  const before = lstatSync(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) {
    throw new Error("源文件不是安全普通文件");
  }
  if (formatIdentity(before) !== expectedIdentity) {
    throw new Error("源文件身份已变更");
  }
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || formatIdentity(opened) !== expectedIdentity) {
      throw new Error("打开后的源文件身份不匹配");
    }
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
      formatIdentity(after) !== expectedIdentity ||
      formatIdentity(pathAfter) !== expectedIdentity ||
      !pathAfter.isFile() ||
      pathAfter.isSymbolicLink()
    ) {
      throw new Error("读取期间源文件发生变化");
    }
    const actualSha = hash.digest("hex");
    if (actualSha !== expectedSha256) {
      throw new Error("源文件 SHA-256 与校验摘要不匹配");
    }
    return Buffer.concat(chunks);
  } finally {
    closeSync(fd);
  }
}

function verifyWrittenSha256(file: string, expectedSha256: string): boolean {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) return false;
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || formatIdentity(opened) !== formatIdentity(stat)) return false;
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let n: number;
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, n));
    return hash.digest("hex") === expectedSha256;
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

function writeManifestAtomically(batchDir: string, entries: QuarantineManifestEntry[]): void {
  const manifestPath = path.join(batchDir, "manifest.json");
  if (existsSync(manifestPath)) {
    const stat = lstatSync(manifestPath, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) {
      throw new Error("隔离清单存在不安全链接");
    }
  }
  const tmpPath = path.join(batchDir, `.manifest.${randomUUID()}.tmp`);
  const payload = Buffer.from(JSON.stringify({ format: 1, entries }, null, 2), "utf8");
  try {
    writeBufferExclusive(tmpPath, payload);
    renameSync(tmpPath, manifestPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup */
    }
    throw err;
  }
}

function ensureSafeDir(dirPath: string): void {
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true });
  }
  const stat = lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`目录「${dirPath}」存在不安全链接或非目录对象`);
  }
}

export function stageAssetCleanup(
  projectDir: string,
  referenced: ReadonlySet<string>,
  options?: {
    previewOnly?: boolean;
    approved?: AssetCleanupCandidate[];
  },
  referencedIdentities: ReadonlySet<string> = new Set(),
): { removedFiles: number; freedBytes: number; candidates: AssetCleanupCandidate[]; skipped: number } {
  const folders = [
    { rel: "assets", kind: "asset" as const },
    { rel: ".cache/segments", kind: "cache" as const },
    { rel: ".cache/seam-previews", kind: "cache" as const },
    { rel: ".cache/waveforms", kind: "cache" as const },
    { rel: "exports/.seam-previews", kind: "cache" as const },
  ];
  const candidates: AssetCleanupCandidate[] = [];
  for (const folder of folders) {
    const dir = path.join(projectDir, folder.rel);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (folder.kind === "cache" && entry.startsWith(".")) continue;
      const rel = `${folder.rel}/${entry}`;
      if (referenced.has(cleanupPathKey(rel))) continue;
      const file = path.join(dir, entry);
      try {
        const candidate = inspectFile(file, rel, folder.kind);
        if (candidate && !referencedIdentities.has(candidate.fileIdentity!.split(":").slice(0, 2).join(":"))) {
          candidates.push(candidate);
        }
      } catch {
        /* Files that cannot be inspected stay untouched. */
      }
    }
  }
  candidates.sort((a, b) => a.path.localeCompare(b.path));
  if (options?.previewOnly) return { removedFiles: 0, freedBytes: 0, candidates, skipped: 0 };

  const candidateByKey = new Map(candidates.map((c) => [cleanupPathKey(c.path), c]));
  let skipped = 0;
  let targets: AssetCleanupCandidate[];
  if (options?.approved !== undefined) {
    targets = [];
    for (const approved of options.approved) {
      const live = candidateByKey.get(cleanupPathKey(approved.path));
      if (
        !live ||
        live.kind !== approved.kind ||
        live.size !== approved.size ||
        live.sha256 !== approved.sha256 ||
        (approved.fileIdentity && live.fileIdentity !== approved.fileIdentity)
      ) {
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
  const batchId = `${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  const quarantineRoot = path.join(projectDir, ".asset-quarantine");
  const quarantineBatchDir = path.join(quarantineRoot, batchId);
  const manifestEntries: QuarantineManifestEntry[] = [];

  for (const target of targets) {
    const srcAbs = path.join(projectDir, ...target.path.split("/"));
    if (!target.fileIdentity) {
      skipped += 1;
      continue;
    }
    try {
      const bytes = readVerifiedBytes(srcAbs, target.fileIdentity, target.sha256);

      if (target.kind === "asset") {
        const baseName = path.basename(target.path);
        if (!baseName || baseName === "." || baseName === ".." || baseName.includes("/") || baseName.includes("\\")) {
          skipped += 1;
          continue;
        }
        ensureSafeDir(quarantineRoot);
        ensureSafeDir(quarantineBatchDir);
        const destAbs = path.join(quarantineBatchDir, baseName);
        writeBufferExclusive(destAbs, bytes);
        if (!verifyWrittenSha256(destAbs, target.sha256)) {
          try {
            unlinkSync(destAbs);
          } catch {
            /* ignore */
          }
          skipped += 1;
          continue;
        }
        const nextEntry: QuarantineManifestEntry = {
          name: baseName,
          originalPath: target.path,
          sha256: target.sha256,
          size: target.size,
          quarantinedAt: new Date().toISOString(),
        };
        const updatedEntries = [...manifestEntries, nextEntry];
        writeManifestAtomically(quarantineBatchDir, updatedEntries);

        const srcBeforeUnlink = lstatSync(srcAbs, { bigint: true });
        if (
          !srcBeforeUnlink.isFile() ||
          srcBeforeUnlink.isSymbolicLink() ||
          srcBeforeUnlink.nlink !== 1n ||
          formatIdentity(srcBeforeUnlink) !== target.fileIdentity
        ) {
          try {
            unlinkSync(destAbs);
          } catch {
            /* ignore */
          }
          writeManifestAtomically(quarantineBatchDir, manifestEntries);
          skipped += 1;
          continue;
        }
        unlinkSync(srcAbs);
        manifestEntries.push(nextEntry);
        removedFiles += 1;
      } else {
        const srcBeforeUnlink = lstatSync(srcAbs, { bigint: true });
        if (
          !srcBeforeUnlink.isFile() ||
          srcBeforeUnlink.isSymbolicLink() ||
          srcBeforeUnlink.nlink !== 1n ||
          formatIdentity(srcBeforeUnlink) !== target.fileIdentity
        ) {
          skipped += 1;
          continue;
        }
        unlinkSync(srcAbs);
        removedFiles += 1;
        freedBytes += target.size;
      }
    } catch {
      skipped += 1;
    }
  }

  return { removedFiles, freedBytes, candidates, skipped };
}
