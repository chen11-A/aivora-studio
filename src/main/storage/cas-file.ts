import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB fixed streaming buffer

/**
 * Computes SHA-256 of any file on disk using a fixed 4 MiB chunked `readSync` loop.
 * Unlike `readFileSync(filePath)`, this never allocates `O(fileSize)` memory and never throws
 * `ERR_FS_FILE_TOO_LARGE` on >2 GiB ProRes / 4K MP4 videos.
 */
export function sha256FileSyncChunked(filePath: string): string {
  const fd = openSync(path.resolve(filePath), "r");
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  let position = 0;
  try {
    while (true) {
      const bytesRead = readSync(fd, buf, 0, CHUNK_BYTES, position);
      if (bytesRead <= 0) break;
      hash.update(bytesRead === CHUNK_BYTES ? buf : buf.subarray(0, bytesRead));
      position += bytesRead;
    }
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

/**
 * Content-addressed staging into `<projectDir>/assets/<prefix><sha16><ext>`:
 * - Computes SHA-256 in 4 MiB chunks (safe for multi-GB video files).
 * - Skips copying completely when an identical non-empty CAS target already exists on disk
 *   (eliminates redundant disk writes AND prevents Windows `EBUSY` lock errors if `<video>` is playing it).
 * - Writes new files via private temp file + atomic `renameSync` so readers never observe a half-copied asset.
 */
export function stageContentAddressedAsset(input: {
  projectDir: string;
  sourceFilePath: string;
  allowedExts: ReadonlySet<string>;
  prefix?: string;
}): {
  mediaPath: string;
  mediaSha256: string;
  baseName: string;
  reusedExisting: boolean;
} {
  const abs = path.resolve(input.sourceFilePath);
  const ext = path.extname(abs).toLowerCase();
  if (!input.allowedExts.has(ext)) {
    throw new Error(`不支持的素材文件格式：${ext || "(无扩展名)"}`);
  }
  const sha = sha256FileSyncChunked(abs);
  const prefix = input.prefix ?? "";
  const fileName = `${prefix}${sha.slice(0, 16)}${ext}`;
  const assetsDir = path.join(input.projectDir, "assets");
  mkdirSync(assetsDir, { recursive: true });
  const target = path.join(assetsDir, fileName);

  let reusedExisting = false;
  if (existsSync(target)) {
    try {
      if (statSync(target).size > 0) {
        reusedExisting = true;
      }
    } catch {
      reusedExisting = false;
    }
  }

  if (!reusedExisting) {
    const tmpTarget = path.join(assetsDir, `.cas_${randomUUID().slice(0, 8)}_${fileName}`);
    try {
      copyFileSync(abs, tmpTarget);
      renameSync(tmpTarget, target);
    } catch (err) {
      try {
        if (existsSync(tmpTarget)) rmSync(tmpTarget, { force: true });
      } catch {
        // Ignore temp cleanup error
      }
      if (!existsSync(target)) throw err;
    }
  }

  return {
    mediaPath: `assets/${fileName}`,
    mediaSha256: sha,
    baseName: path.basename(abs, ext),
    reusedExisting,
  };
}

/**
 * Atomically persists an in-memory media buffer to `<projectDir>/assets/<prefix><sha16>.<ext>`
 * using content-addressed deduplication (skips disk write when an identical non-empty file already exists).
 */
export function saveContentAddressedBytes(
  projectDir: string,
  bytes: Buffer,
  ext: string,
  prefix = "",
): { mediaPath: string; mediaSha256: string; absPath: string; reusedExisting: boolean } {
  const cleanExt = ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
  const sha = createHash("sha256").update(bytes).digest("hex");
  const fileName = `${prefix}${sha.slice(0, 16)}${cleanExt}`;
  const assetsDir = path.join(projectDir, "assets");
  mkdirSync(assetsDir, { recursive: true });
  const target = path.join(assetsDir, fileName);

  if (existsSync(target)) {
    try {
      if (statSync(target).size > 0) {
        return { mediaPath: `assets/${fileName}`, mediaSha256: sha, absPath: target, reusedExisting: true };
      }
    } catch {
      // Fall through to atomic write
    }
  }

  const tmpTarget = path.join(assetsDir, `.cas_${randomUUID().slice(0, 8)}_${fileName}`);
  try {
    writeFileSync(tmpTarget, bytes);
    renameSync(tmpTarget, target);
  } catch (err) {
    try {
      if (existsSync(tmpTarget)) rmSync(tmpTarget, { force: true });
    } catch {
      // Ignore temp cleanup error
    }
    if (!existsSync(target)) throw err;
  }

  return { mediaPath: `assets/${fileName}`, mediaSha256: sha, absPath: target, reusedExisting: false };
}
