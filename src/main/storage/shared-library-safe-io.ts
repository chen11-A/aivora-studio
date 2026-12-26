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
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { detectRasterImageMime } from "../providers/model-registry";
import { V33_SAFETY_JOURNAL_TABLES } from "./schema-v33-safety";
import type { SqliteDriver } from "./sqlite-driver";

const SKIP_ASSET_REF_TABLES = new Set<string>([
  ...V33_SAFETY_JOURNAL_TABLES,
  "mcp_change_reviews",
  "mcp_change_audit",
]);

export function hasAssetReferencesInDb(db: SqliteDriver, assetId: string): boolean {
  const tables = db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  );
  for (const { name } of tables) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) || SKIP_ASSET_REF_TABLES.has(name)) continue;
    const cols = db
      .all<{ name: string; type: string }>(`PRAGMA table_info(${name})`)
      .filter((col) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(col.name) && /TEXT/i.test(col.type));
    for (const col of cols) {
      const ignoreSelf = name === "assets" ? " AND id != ?" : "";
      const params = name === "assets" ? [`%${assetId}%`, assetId] : [`%${assetId}%`];
      if (
        db.get(
          `SELECT 1 AS found FROM ${name} WHERE CAST(${col.name} AS TEXT) LIKE ?${ignoreSelf} LIMIT 1`,
          ...params,
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

export function allocateNonCollidingAssetName(
  db: SqliteDriver,
  projectId: string,
  kind: string,
  baseName: string,
  hashHint: string,
): string {
  const exists = (candidate: string) =>
    Boolean(
      db.get(
        `SELECT id FROM assets WHERE project_id = ? AND kind = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1`,
        projectId,
        kind,
        candidate,
      ),
    );
  const short = hashHint.slice(0, 8);
  const first = `${baseName} (${short})`;
  if (!exists(first)) return first;
  for (let n = 2; n <= 999; n += 1) {
    const alt = `${baseName} (${short}-${n})`;
    if (!exists(alt)) return alt;
  }
  return `${baseName} (${randomUUID().slice(0, 8)})`;
}

export const SHARED_LIB_DIR_NAME = ".aivora-shared-library";
export const SHARED_LIB_MANIFEST_FILE = "library.json";
export const MAX_SHARED_IMAGE_BYTES = 6 * 1024 * 1024;
export const MAX_SHARED_MANIFEST_BYTES = 16 * 1024 * 1024;
const ALLOWED_RASTER_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const ALLOWED_ALL_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".svg"]);

function getErrCode(err: unknown): string {
  return typeof err === "object" && err !== null && "code" in err
    ? String((err as { code?: unknown }).code ?? "")
    : "";
}

export function formatSharedStatIdentity(stat: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  nlink: bigint;
}): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.nlink}`;
}

export function ensureSafeDirectoryChild(
  expectedParentReal: string,
  childName: string,
  createIfMissing = true,
): string | null {
  const expectedPath = path.join(expectedParentReal, childName);
  if (!existsSync(expectedPath)) {
    if (!createIfMissing) return null;
    mkdirSync(expectedPath);
  }
  const st = lstatSync(expectedPath, { bigint: true });
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`目录「${childName}」存在不安全符号链接/junction 或非目录对象`);
  }
  const real = realpathSync.native(expectedPath);
  if (real !== expectedPath) {
    throw new Error(`目录「${childName}」真实路径与预期不一致（疑似重定向或 junction）`);
  }
  return real;
}

export function resolveSafeLibraryRoot(workspaceRoot: string, createIfMissing = true): string | null {
  const realWs = realpathSync.native(path.resolve(workspaceRoot));
  const libRoot = ensureSafeDirectoryChild(realWs, SHARED_LIB_DIR_NAME, createIfMissing);
  if (!libRoot) return null;
  ensureSafeDirectoryChild(libRoot, "assets", createIfMissing);
  return libRoot;
}

export function resolveSafeProjectAssetsDir(projectDir: string): string {
  const realProject = realpathSync.native(path.resolve(projectDir));
  const assetsDir = ensureSafeDirectoryChild(realProject, "assets", true);
  if (!assetsDir) throw new Error("目标作品 assets 目录不可用");
  return assetsDir;
}

export function resolveConfinedLibraryMediaPath(libRoot: string, mediaRelPath: string): string {
  const clean = mediaRelPath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!clean.startsWith("assets/") || clean.includes("..") || /[\0\r\n]/.test(clean)) {
    throw new Error("共享资产媒体路径越界或包含非法字符");
  }
  const fileName = clean.slice("assets/".length);
  if (!fileName || fileName === "." || fileName === ".." || fileName.includes("/") || fileName.includes("\\")) {
    throw new Error("共享资产媒体文件名无效");
  }
  const libAssetsReal = ensureSafeDirectoryChild(libRoot, "assets", false);
  if (!libAssetsReal) throw new Error("共享库 assets 目录不存在或不安全");
  const candidate = path.join(libAssetsReal, fileName);
  const stat = lstatSync(candidate, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n || stat.ino === 0n || stat.dev === 0n) {
    throw new Error("共享资产媒体文件存在不安全符号链接、硬链接或无效身份");
  }
  const realCandidate = realpathSync.native(candidate);
  if (path.dirname(realCandidate) !== libAssetsReal) {
    throw new Error("共享资产媒体路径逃逸出共享库目录");
  }
  return realCandidate;
}

export function readSafeFileBytesWithIdentity(
  filePath: string,
  maxBytes: number,
): { buf: Buffer; fileIdentity: string } {
  const before = lstatSync(filePath, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1n || before.ino === 0n || before.dev === 0n) {
    throw new Error("目标文件存在符号链接、硬链接或身份不可验证，已拒绝读取");
  }
  if (before.size > BigInt(maxBytes)) {
    throw new Error("目标文件超出允许大小上限");
  }
  const expectedId = formatSharedStatIdentity(before);
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || formatSharedStatIdentity(opened) !== expectedId) {
      throw new Error("文件打开前后身份不一致");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    let n: number;
    while ((n = readSync(fd, chunkBuf, 0, chunkBuf.length, null)) > 0) {
      total += n;
      if (total > maxBytes) throw new Error("文件内容超出允许大小上限");
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    const after = fstatSync(fd, { bigint: true });
    const pathAfter = lstatSync(filePath, { bigint: true });
    if (
      BigInt(total) !== before.size || after.ctimeNs !== before.ctimeNs || pathAfter.ctimeNs !== before.ctimeNs ||
      formatSharedStatIdentity(after) !== expectedId ||
      formatSharedStatIdentity(pathAfter) !== expectedId ||
      !pathAfter.isFile() ||
      pathAfter.isSymbolicLink()
    ) {
      throw new Error("读取期间文件发生变化或被替换");
    }
    return { buf: Buffer.concat(chunks), fileIdentity: expectedId };
  } finally {
    closeSync(fd);
  }
}

export function readSafeLibraryManifest<T>(libRoot: string): T[] {
  const file = path.join(libRoot, SHARED_LIB_MANIFEST_FILE);
  try {
    lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const { buf } = readSafeFileBytesWithIdentity(file, MAX_SHARED_MANIFEST_BYTES);
  const parsed = JSON.parse(buf.toString("utf8")) as unknown;
  if (!Array.isArray(parsed)) throw new Error("共享资产库清单格式无效");
  return parsed as T[];
}

export function writeSafeLibraryManifest(libRoot: string, items: unknown[]): void {
  const manifestPath = path.join(libRoot, SHARED_LIB_MANIFEST_FILE);
  if (existsSync(manifestPath)) {
    const stat = lstatSync(manifestPath, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) {
      throw new Error("共享资产库清单存在不安全链接，已拒绝更新");
    }
  }
  const tmpPath = path.join(libRoot, `.library.json.${randomUUID()}.tmp`);
  const payload = Buffer.from(JSON.stringify(items, null, 2), "utf8");
  try {
    writeBufferExclusiveSync(tmpPath, payload);
    renameSync(tmpPath, manifestPath);
  } catch (err) {
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

export function writeBufferExclusiveSync(destPath: string, data: Buffer): { dev: bigint; ino: bigint } {
  const fd = openSync(destPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    let offset = 0;
    while (offset < data.length) {
      const written = writeSync(fd, data, offset, data.length - offset);
      if (written <= 0) throw new Error("写入文件失败");
      offset += written;
    }
    fsyncSync(fd);
    const { dev, ino } = fstatSync(fd, { bigint: true });
    return { dev, ino };
  } finally {
    closeSync(fd);
  }
}

export function validateSharedImageFile(
  filePath: string,
  options?: { expectedSha256?: string | null; requireExpectedSha256?: boolean; allowSvg?: boolean },
): { buf: Buffer; sha256: string; mime: string; ext: string; fileIdentity: string } {
  const allowSvg = options?.allowSvg ?? true;
  const allowed = allowSvg ? ALLOWED_ALL_EXTS : ALLOWED_RASTER_EXTS;
  const ext = path.extname(filePath).toLowerCase();
  if (!allowed.has(ext)) {
    throw new Error(
      allowSvg
        ? "共享资产图片仅支持 PNG/JPG/WEBP/SVG 格式"
        : "当前仅支持可验证的 PNG、JPEG 或 WebP 共享图片",
    );
  }
  if (options?.requireExpectedSha256 && !options.expectedSha256) {
    throw new Error("共享素材缺少可信摘要，不能安全导入。");
  }
  const { buf, fileIdentity } = readSafeFileBytesWithIdentity(filePath, MAX_SHARED_IMAGE_BYTES);
  const sha256 = createHash("sha256").update(buf).digest("hex");
  if (options?.expectedSha256 && sha256 !== options.expectedSha256.toLowerCase()) {
    throw new Error("共享资产图片 SHA-256 校验失败，文件可能已被篡改");
  }
  if (ext === ".svg") {
    const text = buf.toString("utf8");
    if (!/^(?:\uFEFF)?\s*(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(text)) {
      throw new Error("无效的 SVG 图片内容");
    }
    return { buf, sha256, mime: "image/svg+xml", ext: ".svg", fileIdentity };
  }
  const detected = detectRasterImageMime(buf);
  if (!detected) {
    throw new Error("图片文件内容魔数无效");
  }
  const normalizedExt = ext === ".jpeg" ? ".jpg" : ext;
  if (detected.ext !== normalizedExt) {
    throw new Error(`图片扩展名（${ext}）与实际格式（${detected.mime}）不一致`);
  }
  return { buf, sha256, mime: detected.mime, ext: normalizedExt, fileIdentity };
}

function sanitizePreferredStem(raw: string | undefined, fallbackSha: string): string {
  const cleaned = (raw ?? "")
    .trim()
    .replaceAll(/[^a-zA-Z0-9._-]/g, "_")
    .replaceAll(/^\.+|\.+$/g, "")
    .slice(0, 48);
  return cleaned || fallbackSha.slice(0, 16);
}

/**
 * Use the verified, size-limited buffer as staging. Open only a new file.
 * Never unlink by path during placement, rollback, or undo. Even a successful
 * hash and inode check cannot prevent a replacement between stat and unlink.
 */
export function stageSharedImageIntoProjectAssets(input: {
  projectDir: string;
  sourceAbsPath: string;
  expectedSha256: string;
  ext: string;
  preferredStem?: string;
}): {
  destRelPath: string;
  destAbsPath: string;
  sha256: string;
  destCreated: true;
  collisionRenamed: boolean;
} {
  const expectedSha = input.expectedSha256.toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
    throw new Error("共享素材摘要格式无效");
  }
  const cleanExt = input.ext.startsWith(".") ? input.ext.toLowerCase() : `.${input.ext.toLowerCase()}`;
  if (!ALLOWED_ALL_EXTS.has(cleanExt)) {
    throw new Error("不支持的共享图片扩展名");
  }

  const targetAssetsDir = resolveSafeProjectAssetsDir(input.projectDir);
  const { buf: sourceBytes } = readSafeFileBytesWithIdentity(input.sourceAbsPath, MAX_SHARED_IMAGE_BYTES);
  const sourceSha = createHash("sha256").update(sourceBytes).digest("hex");
  if (sourceSha !== expectedSha) {
    throw new Error("共享源文件 SHA-256 与预期摘要不一致，已中止导入");
  }

  const directory = lstatSync(targetAssetsDir, { bigint: true });
  const assertDirectory = () => {
    const current = lstatSync(targetAssetsDir, { bigint: true });
    if (!current.isDirectory() || current.isSymbolicLink() || current.dev === 0n || current.ino === 0n ||
        current.dev !== directory.dev || current.ino !== directory.ino ||
        realpathSync.native(targetAssetsDir) !== targetAssetsDir) {
      throw new Error("目标 assets 目录已变化，已中止导入");
    }
  };
  const stem = sanitizePreferredStem(input.preferredStem, expectedSha);
  for (let i = 0; i <= 1000; i += 1) {
    const suffix = i === 0 ? "" : i === 1 ? `-${expectedSha.slice(0, 12)}` : `-${expectedSha.slice(0, 8)}-${i - 1}`;
    const fileName = `${stem}${suffix}${cleanExt}`;
    const candidate = path.join(targetAssetsDir, fileName);
    assertDirectory();
    let created;
    try {
      created = writeBufferExclusiveSync(candidate, sourceBytes);
    } catch (err) {
      if (getErrCode(err) === "EEXIST") continue;
      throw new Error(`写入 assets/${fileName} 失败，未自动删除磁盘文件，请核对。`, { cause: err });
    }
    try {
      assertDirectory();
      const { buf, fileIdentity } = readSafeFileBytesWithIdentity(candidate, MAX_SHARED_IMAGE_BYTES);
      if (!fileIdentity.startsWith(`${created.dev}:${created.ino}:`) ||
          createHash("sha256").update(buf).digest("hex") !== expectedSha) {
        throw new Error("目标文件身份或摘要已变化");
      }
      assertDirectory();
      return {
        destRelPath: `assets/${fileName}`,
        destAbsPath: candidate,
        sha256: expectedSha,
        destCreated: true,
        collisionRenamed: i > 0,
      };
    } catch (err) {
      throw new Error(`校验 assets/${fileName} 失败，未自动删除磁盘文件，请核对。`, { cause: err });
    }
  }
  throw new Error("无法在目标 assets 目录中独占分配不冲突的文件名");
}

export function sharedImportFailure(err: unknown, destRelPath: string): Error {
  const reason = err instanceof Error ? err.message : "写入作品失败";
  return new Error(`${reason}。未自动删除磁盘文件，请核对 ${destRelPath}。`, { cause: err });
}
