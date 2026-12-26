import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { TextDecoder } from "node:util";

export type InspectedFile = {
  size: number;
  mtimeMs: number;
  sha256: string;
  dev: string;
  ino: string;
  nlink: number;
  fileIdentity: string;
};

export function getErrCode(err: unknown): string {
  return typeof err === "object" && err !== null && "code" in err
    ? String((err as { code?: unknown }).code ?? "")
    : "";
}

export function isUnsupportedLinkCode(code: string): boolean {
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

export function formatStatIdentity(stat: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  nlink: bigint;
}): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.nlink}`;
}

export function isSafeFileSegment(seg: string): boolean {
  return (
    seg.length > 0 &&
    seg !== "." &&
    seg !== ".." &&
    seg.toLowerCase() !== "manifest.json" &&
    !seg.includes(":") &&
    !seg.endsWith(".") &&
    !seg.endsWith(" ") &&
    !seg.startsWith(".") &&
    !seg.endsWith(".tmp") &&
    !seg.includes("/") &&
    !seg.includes("\\")
  );
}

/** Ensures every path segment under `realRoot` is a real existing directory (no symlinks/junctions). */
export function resolveConfinedExistingDir(realRoot: string, relDir: string): string | null {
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
    return real === path.join(realRoot, ...parts) ? real : null;
  } catch {
    return null;
  }
}

export function ensureSafeChildDir(realParent: string, childName: string): string {
  if (!childName || childName === "." || childName === ".." || childName.includes("/") || childName.includes("\\")) {
    throw new Error(`非法目录名：${childName}`);
  }
  const target = path.join(realParent, childName);
  if (!existsSync(target)) mkdirSync(target);
  const st = lstatSync(target);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`目录「${childName}」存在不安全链接或非目录对象`);
  }
  const real = realpathSync.native(target);
  if (real !== target) throw new Error(`目录「${childName}」真实路径与预期不符`);
  return real;
}

export function resolveConfinedFilePath(realRoot: string, relPath: string): string | null {
  const norm = relPath.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  if (!norm || norm.split("/").some(part => part === "." || part === ".." || part.includes(":"))) return null;
  const parts = norm.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  let cursor = realRoot;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const seg = parts[i]!;
    if (seg === "." || seg === "..") return null;
    cursor = path.join(cursor, seg);
    try {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    } catch {
      return null;
    }
  }
  const filePath = path.join(cursor, parts[parts.length - 1]!);
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const realFile = realpathSync.native(filePath);
    const rel = path.relative(realRoot, realFile);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return realFile;
  } catch {
    return null;
  }
}

/** The caller has checked the size limit. Never follow a swapped link or read past that size. */
export function readCleanupSidecar(file: string, before: BigIntStats): string {
  const verify = (st: BigIntStats) => {
    if (!st.isFile() || st.ctimeNs !== before.ctimeNs || formatStatIdentity(st) !== formatStatIdentity(before)) {
      throw new Error("引用文件已改变");
    }
  };
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    verify(fstatSync(fd, { bigint: true }));
    const data = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < data.length;) {
      const n = readSync(fd, data, offset, data.length - offset, null);
      if (n <= 0) throw new Error("引用文件读取不完整");
      offset += n;
    }
    verify(fstatSync(fd, { bigint: true }));
    verify(lstatSync(file, { bigint: true }));
    if (data.includes(0)) throw new Error("引用文件编码异常");
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } finally {
    closeSync(fd);
  }
}

export function inspectFileFull(file: string, requireSingleLink: boolean): InspectedFile | null {
  let before;
  try {
    before = lstatSync(file, { bigint: true });
  } catch {
    return null;
  }
  if (!before.isFile() || before.isSymbolicLink() || before.ino === 0n || before.dev === 0n) {
    return null;
  }
  if (requireSingleLink && before.nlink !== 1n) return null;

  const expectedId = formatStatIdentity(before);
  const hash = createHash("sha256");
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || formatStatIdentity(opened) !== expectedId) return null;
    if (requireSingleLink && opened.nlink !== 1n) return null;
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let n: number;
    let total = 0;
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      total += n;
      if (total > before.size) return null;
      hash.update(buffer.subarray(0, n));
    }
    if (BigInt(total) !== before.size) return null;
    const after = fstatSync(fd, { bigint: true });
    const pathAfter = lstatSync(file, { bigint: true });
    if (
      formatStatIdentity(after) !== expectedId ||
      formatStatIdentity(pathAfter) !== expectedId ||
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
      fileIdentity: expectedId,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function writeBufferExclusive(dest: string, data: Buffer): void {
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

export function copyStreamingExclusive(srcAbs: string, destAbs: string, expected: InspectedFile): string {
  const srcFd = openSync(srcAbs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let destFd: number | null = null;
  try {
    if (formatStatIdentity(fstatSync(srcFd, { bigint: true })) !== expected.fileIdentity) {
      throw new Error("源文件身份已改变");
    }
    destFd = openSync(destAbs, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n: number;
    while ((n = readSync(srcFd, buf, 0, buf.length, null)) > 0) {
      let off = 0;
      while (off < n) {
        const w = writeSync(destFd, buf, off, n - off);
        if (w <= 0) throw new Error("写入目标文件失败");
        off += w;
      }
    }
    fsyncSync(destFd);
    return formatStatIdentity(fstatSync(destFd, { bigint: true }));
  } catch (err) {
    if (destFd !== null) {
      try {
        const written = fstatSync(destFd, { bigint: true });
        if (written.nlink === 1n && formatStatIdentity(lstatSync(destAbs, { bigint: true })) === formatStatIdentity(written)) {
          unlinkSync(destAbs);
        }
      } catch { /* Leave uncertain files untouched. */ }
    }
    throw err;
  } finally {
    if (destFd !== null) {
      try { closeSync(destFd); } catch { /* ignore */ }
    }
    closeSync(srcFd);
  }
}

export function stillAtPath(file: string, identity: string): boolean {
  try {
    const st = lstatSync(file, { bigint: true });
    return st.isFile() && formatStatIdentity(st) === identity && realpathSync.native(file) === file;
  } catch {
    return false;
  }
}

/** Exclusive destination. Never unlink an unknown arrival when verification fails. */
export function moveFileNonOverwriting(
  srcAbs: string,
  destAbs: string,
  expected: InspectedFile,
): { ok: true } | { ok: false; occupied: boolean; error?: string } {
  const changed = { ok: false, occupied: false, error: "文件身份或摘要变化，请核对原路径和隔离区" } as const;
  if (!stillAtPath(srcAbs, expected.fileIdentity)) return changed;
  try {
    lstatSync(destAbs);
    return { ok: false, occupied: true };
  } catch (err) {
    if (getErrCode(err) !== "ENOENT") return { ok: false, occupied: true };
  }
  let copiedIdentity: string | undefined;
  try {
    linkSync(srcAbs, destAbs);
  } catch (err) {
    const code = getErrCode(err);
    if (code === "EEXIST") return { ok: false, occupied: true };
    if (!isUnsupportedLinkCode(code)) {
      return { ok: false, occupied: false, error: err instanceof Error ? err.message : String(err) };
    }
    try {
      copiedIdentity = copyStreamingExclusive(srcAbs, destAbs, expected);
    } catch (copyErr) {
      if (getErrCode(copyErr) === "EEXIST") return { ok: false, occupied: true };
      return { ok: false, occupied: false, error: copyErr instanceof Error ? copyErr.message : String(copyErr) };
    }
  }
  // A successful hard link adds exactly one link until the source is removed.
  const linkedIdentity = expected.fileIdentity.replace(/:\d+$/, ":" + (expected.nlink + 1));
  const placed = inspectFileFull(destAbs, false);
  if (!placed || placed.sha256 !== expected.sha256 ||
      (copiedIdentity ? placed.nlink !== 1 || !copiedIdentity.startsWith(placed.dev + ":" + placed.ino + ":")
        : placed.fileIdentity !== linkedIdentity) ||
      !stillAtPath(destAbs, placed.fileIdentity) ||
      !stillAtPath(srcAbs, copiedIdentity ? expected.fileIdentity : linkedIdentity)) return changed;
  try {
    unlinkSync(srcAbs);
  } catch {
    return { ok: false, occupied: false, error: "原路径移除失败，两处文件均已保留，请人工核对" };
  }
  const result = inspectFileFull(destAbs, false);
  if (!result || result.sha256 !== expected.sha256 ||
      result.fileIdentity !== (copiedIdentity ? placed.fileIdentity : expected.fileIdentity)) return changed;
  return { ok: true };
}
