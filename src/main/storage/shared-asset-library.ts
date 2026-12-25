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
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { SharedLibraryAsset } from "../../shared/types/v23-features";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { detectRasterImageMime } from "../providers/model-registry";
import type { ProjectStore } from "./project-store";
import { acquireProjectWriteLock } from "./project-write-lock";

const LIB_DIR_NAME = ".aivora-shared-library";
const MANIFEST_FILE = "library.json";
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;

const ALLOWED_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".svg"]);

function formatIdentity(stat: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  nlink: bigint;
}): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.nlink}`;
}

function ensureSafeDir(dirPath: string, expectedParentReal: string, childName: string): string {
  const expectedPath = path.join(expectedParentReal, childName);
  if (!existsSync(dirPath)) {
    mkdirSync(expectedPath, { recursive: true });
  }
  const lstat = lstatSync(expectedPath, { bigint: true });
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    throw new Error(`共享库目录「${childName}」存在不安全链接或非目录对象`);
  }
  const real = realpathSync.native(expectedPath);
  if (real !== expectedPath) {
    throw new Error(`共享库目录「${childName}」真实路径与预期不一致`);
  }
  return real;
}

function getSafeLibraryRoot(workspaceRoot: string): string {
  const realWs = realpathSync.native(workspaceRoot);
  const libRoot = ensureSafeDir(path.join(realWs, LIB_DIR_NAME), realWs, LIB_DIR_NAME);
  ensureSafeDir(path.join(libRoot, "assets"), libRoot, "assets");
  return libRoot;
}

function withLibraryLock<T>(workspaceRoot: string, fn: (libRoot: string) => T): T {
  const libRoot = getSafeLibraryRoot(workspaceRoot);
  const release = acquireProjectWriteLock(libRoot, undefined, ".");
  try {
    return fn(libRoot);
  } finally {
    release();
  }
}

function readSafeFileBytes(filePath: string, maxBytes: number): Buffer {
  const before = lstatSync(filePath, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1n) {
    throw new Error("目标文件存在符号链接或硬链接，已拒绝读取");
  }
  if (before.size > BigInt(maxBytes)) {
    throw new Error("目标文件超出允许大小上限");
  }
  const expectedId = formatIdentity(before);
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || formatIdentity(opened) !== expectedId) {
      throw new Error("文件打开前后身份不一致");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    let n: number;
    while ((n = readSync(fd, chunkBuf, 0, chunkBuf.length, null)) > 0) {
      total += n;
      if (total > maxBytes) {
        throw new Error("文件内容超出允许大小上限");
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    const after = fstatSync(fd, { bigint: true });
    const pathAfter = lstatSync(filePath, { bigint: true });
    if (
      formatIdentity(after) !== expectedId ||
      formatIdentity(pathAfter) !== expectedId ||
      !pathAfter.isFile() ||
      pathAfter.isSymbolicLink()
    ) {
      throw new Error("读取期间文件发生变化");
    }
    return Buffer.concat(chunks);
  } finally {
    closeSync(fd);
  }
}

function readSafeManifest(libRoot: string): SharedLibraryAsset[] {
  const file = path.join(libRoot, MANIFEST_FILE);
  try {
    lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const buf = readSafeFileBytes(file, 16 * 1024 * 1024);
  const parsed = JSON.parse(buf.toString("utf8")) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error("共享资产库清单格式无效");
  }
  return parsed as SharedLibraryAsset[];
}

function writeBufferExclusive(destPath: string, data: Buffer): void {
  const fd = openSync(destPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    let offset = 0;
    while (offset < data.length) {
      const written = writeSync(fd, data, offset, data.length - offset);
      if (written <= 0) throw new Error("写入文件失败");
      offset += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeSafeManifest(libRoot: string, items: SharedLibraryAsset[]): void {
  const manifestPath = path.join(libRoot, MANIFEST_FILE);
  if (existsSync(manifestPath)) {
    const stat = lstatSync(manifestPath, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) {
      throw new Error("共享资产库清单存在不安全链接，已拒绝更新");
    }
  }
  const tmpPath = path.join(libRoot, `.library.json.${randomUUID()}.tmp`);
  const payload = Buffer.from(JSON.stringify(items, null, 2), "utf8");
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

function validateAndReadImage(
  filePath: string,
  expectedSha256?: string | null,
): { buf: Buffer; sha256: string; mime: string; ext: string } {
  const ext = path.extname(filePath).toLowerCase();
  if (!ALLOWED_IMAGE_EXTS.has(ext)) {
    throw new Error("共享资产图片仅支持 PNG/JPG/WEBP/SVG 格式");
  }
  const buf = readSafeFileBytes(filePath, MAX_IMAGE_BYTES);
  const sha256 = createHash("sha256").update(buf).digest("hex");
  if (expectedSha256 && sha256 !== expectedSha256.toLowerCase()) {
    throw new Error("共享资产图片 SHA-256 校验失败，文件可能已被篡改");
  }
  if (ext === ".svg") {
    const text = buf.toString("utf8");
    if (!/^(?:\uFEFF)?\s*(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(text)) {
      throw new Error("无效的 SVG 图片内容");
    }
    return { buf, sha256, mime: "image/svg+xml", ext: ".svg" };
  }
  const detected = detectRasterImageMime(buf);
  if (!detected) {
    throw new Error("图片文件内容魔数无效");
  }
  const expectedNormalizedExt = ext === ".jpeg" ? ".jpg" : ext;
  if (detected.ext !== expectedNormalizedExt) {
    throw new Error(`图片扩展名（${ext}）与实际格式（${detected.mime}）不一致`);
  }
  return { buf, sha256, mime: detected.mime, ext: expectedNormalizedExt };
}

function writeContentAddressedImage(
  assetsDir: string,
  fileName: string,
  buf: Buffer,
  sha256: string,
): void {
  const destAbs = path.join(assetsDir, fileName);
  try {
    writeBufferExclusive(destAbs, buf);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      throw err;
    }
    const existing = validateAndReadImage(destAbs, sha256);
    if (existing.sha256 !== sha256) {
      throw new Error("目标内容寻址文件摘要不匹配");
    }
  }
}

function resolveConfinedLibraryMediaPath(libRoot: string, mediaRelPath: string): string {
  const clean = mediaRelPath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!clean.startsWith("assets/") || clean.includes("..")) {
    throw new Error("共享资产媒体路径越界");
  }
  const fileName = clean.slice("assets/".length);
  if (!fileName || fileName.includes("/") || fileName.includes("\\")) {
    throw new Error("共享资产媒体文件名无效");
  }
  const libAssetsReal = realpathSync.native(path.join(libRoot, "assets"));
  const candidate = path.join(libAssetsReal, fileName);
  const stat = lstatSync(candidate, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) {
    throw new Error("共享资产媒体文件存在不安全符号链接或硬链接");
  }
  const realCandidate = realpathSync.native(candidate);
  if (path.dirname(realCandidate) !== libAssetsReal) {
    throw new Error("共享资产媒体路径逃逸出共享库目录");
  }
  return realCandidate;
}

/**
 * Workspace-level shared asset library:
 * Lets creators promote character turnarounds, scenes, and props into a shared
 * workspace vault and pull them cleanly into sequels/new projects with SHA-256 deduplication
 * and cross-process file lock + symlink/hardlink/magic-byte safety enforcement.
 */
export class SharedAssetLibrary {
  constructor(private readonly projects: ProjectStore) {}

  list(): SharedLibraryAsset[] {
    return withLibraryLock(this.projects.getWorkspaceRoot(), (libRoot) => {
      return readSafeManifest(libRoot).map((item) => {
        let previewDataUrl: string | null = null;
        if (item.mediaRelPath) {
          try {
            const abs = resolveConfinedLibraryMediaPath(libRoot, item.mediaRelPath);
            const validated = validateAndReadImage(abs, item.mediaSha256);
            previewDataUrl = `data:${validated.mime};base64,${validated.buf.toString("base64")}`;
          } catch {
            previewDataUrl = null;
          }
        }
        return { ...item, previewDataUrl };
      });
    });
  }

  saveFromProject(input: {
    projectId: string;
    assetId: string;
    tags?: string[];
  }): { item: SharedLibraryAsset; message: string } {
    const ws = this.projects.openProject(input.projectId);
    const projectDir = this.projects.resolveProjectDir(input.projectId);
    if (!projectDir) throw new Error("作品目录不存在");

    const asset = ws.assets.find((a) => a.id === input.assetId);
    if (!asset) throw new Error("找不到指定资产");
    const kind = asset.kind;
    if (kind !== "character" && kind !== "scene" && kind !== "prop") {
      throw new Error("共享资产库仅支持角色、场景与道具资产");
    }

    let validatedSource: { buf: Buffer; sha256: string; mime: string; ext: string } | null = null;
    if (asset.mediaPath) {
      const srcAbs = resolveConfinedMediaPath(projectDir, asset.mediaPath);
      if (srcAbs && existsSync(srcAbs)) {
        validatedSource = validateAndReadImage(srcAbs);
      }
    }

    return withLibraryLock(this.projects.getWorkspaceRoot(), (libRoot) => {
      let mediaRelPath: string | null = null;
      let mediaSha256: string | null = asset.mediaSha256;

      if (validatedSource) {
        const fileName = `${validatedSource.sha256.slice(0, 16)}${validatedSource.ext}`;
        const libAssetsDir = path.join(libRoot, "assets");
        writeContentAddressedImage(libAssetsDir, fileName, validatedSource.buf, validatedSource.sha256);
        mediaRelPath = `assets/${fileName}`;
        mediaSha256 = validatedSource.sha256;
      }

      const items = readSafeManifest(libRoot);
      const now = new Date().toISOString();
      const existingIdx = items.findIndex(
        (x) =>
          x.kind === asset.kind &&
          x.name.trim() === asset.name.trim() &&
          x.mediaSha256 === mediaSha256,
      );
      const cleanTags = (input.tags ?? [])
        .map((t) => t.trim())
        .filter((t) => t.length > 0)
        .slice(0, 8);
      const entry: SharedLibraryAsset = {
        id: existingIdx >= 0 ? items[existingIdx]!.id : `shlib_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
        kind,
        name: asset.name,
        description: asset.description,
        lightingNotes: asset.lightingNotes ?? "",
        voiceId: asset.voiceId,
        mediaRelPath,
        mediaSha256,
        sourceProjectName: ws.project.name,
        tags: cleanTags.length > 0 ? cleanTags : [ws.project.stylePreset || "通用画风"],
        savedAt: now,
      };

      const nextItems =
        existingIdx >= 0
          ? items.map((x, idx) => (idx === existingIdx ? entry : x))
          : [entry, ...items];
      writeSafeManifest(libRoot, nextItems);

      return {
        item: {
          ...entry,
          previewDataUrl: validatedSource
            ? `data:${validatedSource.mime};base64,${validatedSource.buf.toString("base64")}`
            : null,
        },
        message: `已将「${asset.name}」沉淀到工作区共享资产库`,
      };
    });
  }

  importIntoProject(input: {
    projectId: string;
    sharedAssetId: string;
  }): { workspace: ProjectWorkspace; assetId: string; message: string } {
    const projectDir = this.projects.resolveProjectDir(input.projectId);
    if (!projectDir) throw new Error("作品目录不存在");

    const { item, destMediaPath, destSha } = withLibraryLock(
      this.projects.getWorkspaceRoot(),
      (libRoot) => {
        const items = readSafeManifest(libRoot);
        const found = items.find((x) => x.id === input.sharedAssetId);
        if (!found) throw new Error("共享资产库中未找到该条记录");

        let copiedRelPath: string | null = null;
        let copiedSha: string | null = found.mediaSha256;
        if (found.mediaRelPath) {
          const srcAbs = resolveConfinedLibraryMediaPath(libRoot, found.mediaRelPath);
          const validated = validateAndReadImage(srcAbs, found.mediaSha256);
          const fileName = `${validated.sha256.slice(0, 16)}${validated.ext}`;
          const realProjectDir = realpathSync.native(projectDir);
          const targetAssetsDir = ensureSafeDir(
            path.join(realProjectDir, "assets"),
            realProjectDir,
            "assets",
          );
          writeContentAddressedImage(targetAssetsDir, fileName, validated.buf, validated.sha256);
          copiedRelPath = `assets/${fileName}`;
          copiedSha = validated.sha256;
        }
        return { item: found, destMediaPath: copiedRelPath, destSha: copiedSha };
      },
    );

    const now = new Date().toISOString();
    const lightingNotes = (item.lightingNotes ?? "").trim();
    const locked = destMediaPath ? 1 : 0;
    let targetAssetId = `ast_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    let updatedExisting = false;

    this.projects.withProjectDb(input.projectId, (db) => {
      db.transaction(() => {
        const existing = db.get<{
          id: string;
          description: string;
          lighting_notes: string;
          media_path: string | null;
          media_sha256: string | null;
          candidate_paths_json: string;
          locked_ref: number;
          voice_id: string | null;
        }>(
          `SELECT id, description, lighting_notes, media_path, media_sha256, candidate_paths_json, locked_ref, voice_id
           FROM assets WHERE project_id = ? AND kind = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1`,
          input.projectId,
          item.kind,
          item.name,
        );
        if (existing) {
          updatedExisting = true;
          targetAssetId = existing.id;
          let prevCands: string[] = [];
          try {
            const parsed = JSON.parse(existing.candidate_paths_json || "[]") as unknown;
            if (Array.isArray(parsed)) prevCands = parsed.filter((p): p is string => typeof p === "string");
          } catch {
            prevCands = [];
          }
          const mergedCands = destMediaPath
            ? [destMediaPath, ...prevCands.filter((p) => p !== destMediaPath)]
            : prevCands;
          db.run(
            `UPDATE assets
             SET description = ?, lighting_notes = ?, media_path = ?, media_sha256 = ?,
                 candidate_paths_json = ?, locked_ref = ?, voice_id = ?, updated_at = ?
             WHERE id = ?`,
            item.description || existing.description,
            lightingNotes || existing.lighting_notes || "",
            destMediaPath ?? existing.media_path,
            destSha ?? existing.media_sha256,
            JSON.stringify(mergedCands),
            destMediaPath ? 1 : existing.locked_ref,
            item.voiceId ?? existing.voice_id,
            now,
            existing.id,
          );
        } else {
          const candidatesJson = destMediaPath ? JSON.stringify([destMediaPath]) : "[]";
          db.run(
            `INSERT INTO assets (id, project_id, kind, name, description, lighting_notes, media_path, media_sha256, candidate_paths_json, locked_ref, voice_id, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            targetAssetId,
            input.projectId,
            item.kind,
            item.name,
            item.description,
            lightingNotes,
            destMediaPath,
            destSha,
            candidatesJson,
            locked,
            item.voiceId,
            now,
          );
        }
        db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
      });
    });

    const workspace = this.projects.openProject(input.projectId);
    return {
      workspace,
      assetId: targetAssetId,
      message: updatedExisting
        ? `已将共享资产「${item.name}」同步更新至当前作品${destMediaPath ? "并锁定参考图" : ""}`
        : `已从共享资产库引用「${item.name}」${destMediaPath ? "并锁定参考图" : ""}`,
    };
  }

  delete(sharedAssetId: string): { ok: boolean; message: string } {
    return withLibraryLock(this.projects.getWorkspaceRoot(), (libRoot) => {
      const items = readSafeManifest(libRoot);
      const next = items.filter((x) => x.id !== sharedAssetId);
      if (next.length === items.length) {
        return { ok: false, message: "未找到该共享资产" };
      }
      writeSafeManifest(libRoot, next);
      return { ok: true, message: "已从共享资产库移除" };
    });
  }
}
