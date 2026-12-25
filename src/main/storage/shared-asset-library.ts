import { createHash, randomUUID } from "node:crypto";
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
  readFileSync,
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

const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

function statId(st: BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.nlink}`;
}

function ensureSafeDir(parentReal: string, relSegments: string[], createIfMissing: boolean): string | null {
  let cur = parentReal;
  for (const seg of relSegments) {
    const next = path.join(cur, seg);
    let exists = false;
    try {
      const st = lstatSync(next);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error("共享库目录不安全：检测到符号链接或非目录路径，已拒绝访问。");
      }
      if (realpathSync.native(next) !== next) {
        throw new Error("共享库目录不安全：检测到重定向路径，已拒绝访问。");
      }
      exists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
    if (!exists) {
      if (!createIfMissing) return null;
      mkdirSync(next, { mode: 0o700 });
      const created = lstatSync(next);
      if (created.isSymbolicLink() || !created.isDirectory() || realpathSync.native(next) !== next) {
        throw new Error("共享库目录不安全：创建后检测到路径重定向，已拒绝访问。");
      }
    }
    cur = next;
  }
  return cur;
}

function resolveLibraryRoot(workspaceRoot: string, createIfMissing: boolean): string | null {
  const realWs = realpathSync.native(workspaceRoot);
  const libRoot = ensureSafeDir(realWs, [".aivora-shared-library"], createIfMissing);
  if (!libRoot) return null;
  if (createIfMissing) ensureSafeDir(libRoot, ["assets"], true);
  return libRoot;
}

function readRegularFileVerified(filePath: string, maxBytes: number, label: string): Buffer {
  const before = lstatSync(filePath, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile() || before.ino === 0n || before.nlink !== 1n) {
    throw new Error(`${label}不安全：检测到符号链接或硬链接，已拒绝访问。`);
  }
  if (before.size > BigInt(maxBytes)) {
    throw new Error(`${label}超出大小上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MiB）。`);
  }
  const fd = openSync(filePath, constants.O_RDONLY | NOFOLLOW);
  try {
    const held = fstatSync(fd, { bigint: true });
    if (!held.isFile() || held.nlink !== 1n || statId(held) !== statId(before)) {
      throw new Error(`${label}在打开期间发生变化，已拒绝访问。`);
    }
    const buf = readFileSync(fd);
    const after = fstatSync(fd, { bigint: true });
    const final = lstatSync(filePath, { bigint: true });
    if (statId(after) !== statId(before) || statId(final) !== statId(before) || !final.isFile()) {
      throw new Error(`${label}在读取期间被替换或修改，已拒绝访问。`);
    }
    return buf;
  } finally {
    closeSync(fd);
  }
}

function readSafeManifest(libRoot: string): SharedLibraryAsset[] {
  const manifestPath = path.join(libRoot, "library.json");
  try {
    lstatSync(manifestPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
  const raw = readRegularFileVerified(manifestPath, MAX_MANIFEST_BYTES, "共享库清单").toString("utf8");
  const parsed = JSON.parse(raw) as unknown;
  return Array.isArray(parsed) ? (parsed as SharedLibraryAsset[]) : [];
}

function withLibraryLock<T>(libRoot: string, fn: () => T): T {
  const lockPath = path.join(libRoot, ".library.lock");
  let lockFd: number | null = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      lockFd = openSync(lockPath, "wx", 0o600);
      writeSync(lockFd, `${process.pid}:${Date.now()}`);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      try {
        const st = lstatSync(lockPath);
        if (Date.now() - st.mtimeMs > 30_000) unlinkSync(lockPath);
      } catch { /* ignore stale lock race */ }
      if (attempt === 19) throw new Error("共享库正被其他操作写入，请稍后重试。");
    }
  }
  try {
    return fn();
  } finally {
    if (lockFd !== null) {
      try { closeSync(lockFd); } catch { /* ignore */ }
    }
    try { unlinkSync(lockPath); } catch { /* ignore */ }
  }
}

function writeSafeManifest(libRoot: string, items: SharedLibraryAsset[]): void {
  const manifestPath = path.join(libRoot, "library.json");
  try {
    const existing = lstatSync(manifestPath, { bigint: true });
    if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1n) {
      throw new Error("共享库清单不安全：检测到符号链接或硬链接，已拒绝写入。");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  const tmpPath = path.join(libRoot, `.library.${randomUUID().slice(0, 8)}.tmp`);
  const payload = Buffer.from(JSON.stringify(items, null, 2), "utf8");
  const fd = openSync(tmpPath, "wx", 0o600);
  try {
    writeSync(fd, payload, 0, payload.length, 0);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmpPath, manifestPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

function writeExclusiveBytes(targetDir: string, fileName: string, bytes: Buffer, expectedSha: string): void {
  const destAbs = path.join(targetDir, fileName);
  try {
    const existing = readRegularFileVerified(destAbs, MAX_IMAGE_BYTES, "目标素材文件");
    if (createHash("sha256").update(existing).digest("hex") === expectedSha) return;
    throw new Error("目标素材路径已被不同内容占用，已拒绝覆盖。");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  const tmpAbs = path.join(targetDir, `.stage-${randomUUID().slice(0, 8)}.tmp`);
  const fd = openSync(tmpAbs, "wx", 0o600);
  try {
    writeSync(fd, bytes, 0, bytes.length, 0);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmpAbs, destAbs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EEXIST") {
      const existing = readRegularFileVerified(destAbs, MAX_IMAGE_BYTES, "目标素材文件");
      if (createHash("sha256").update(existing).digest("hex") !== expectedSha) {
        throw new Error("目标素材路径在并发写入时被占用，已拒绝覆盖。");
      }
    } else if (code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EXDEV" || code === "ENOSYS") {
      const directFd = openSync(destAbs, "wx", 0o600);
      try {
        writeSync(directFd, bytes, 0, bytes.length, 0);
        fsyncSync(directFd);
      } finally {
        closeSync(directFd);
      }
    } else {
      throw err;
    }
  } finally {
    try { unlinkSync(tmpAbs); } catch { /* ignore */ }
  }
}

function readVerifiedLibraryMedia(libRoot: string, item: SharedLibraryAsset): { buf: Buffer; mime: string; sha: string } | null {
  if (!item.mediaRelPath) return null;
  if (!item.mediaSha256) throw new Error("共享素材缺少可信 SHA-256 摘要，已拒绝访问。");
  const abs = resolveConfinedMediaPath(libRoot, item.mediaRelPath);
  if (!abs) throw new Error("共享素材路径越界或包含链接，已拒绝访问。");
  const buf = readRegularFileVerified(abs, MAX_IMAGE_BYTES, "共享素材文件");
  const detected = detectRasterImageMime(buf);
  if (!detected) throw new Error("共享素材魔数校验失败：仅支持 PNG、JPEG 或 WebP 图片。");
  const sha = createHash("sha256").update(buf).digest("hex");
  if (sha !== item.mediaSha256) throw new Error("共享素材 SHA-256 校验失败：文件内容已被篡改。");
  return { buf, mime: detected.mime, sha };
}

/**
 * Workspace-level shared asset library with strict symlink/hardlink refusal,
 * SHA-256 + raster magic verification, atomic manifest locking, and non-overwrite guards.
 */
export class SharedAssetLibrary {
  constructor(private readonly projects: ProjectStore) {}

  list(): SharedLibraryAsset[] {
    const libRoot = resolveLibraryRoot(this.projects.getWorkspaceRoot(), false);
    if (!libRoot) return [];
    const items = readSafeManifest(libRoot);
    return items.map((item) => {
      if (!item.mediaRelPath) return { ...item, previewDataUrl: null };
      try {
        const verified = readVerifiedLibraryMedia(libRoot, item);
        return {
          ...item,
          previewDataUrl: verified ? `data:${verified.mime};base64,${verified.buf.toString("base64")}` : null,
        };
      } catch {
        return { ...item, previewDataUrl: null };
      }
    });
  }

  saveFromProject(input: { projectId: string; assetId: string; tags?: string[] }): { item: SharedLibraryAsset; message: string } {
    const ws = this.projects.openProject(input.projectId);
    const projectDir = this.projects.resolveProjectDir(input.projectId);
    if (!projectDir) throw new Error("作品目录不存在");

    const asset = ws.assets.find((a) => a.id === input.assetId);
    if (!asset) throw new Error("找不到指定资产");
    if (asset.kind !== "character" && asset.kind !== "scene" && asset.kind !== "prop") {
      throw new Error("共享资产库仅支持角色、场景与道具资产");
    }
    const assetKind: "character" | "scene" | "prop" = asset.kind;

    const libRoot = resolveLibraryRoot(this.projects.getWorkspaceRoot(), true)!;
    return withLibraryLock(libRoot, () => {
      const items = readSafeManifest(libRoot);
      let mediaRelPath: string | null = null;
      let mediaSha256: string | null = asset.mediaSha256;
      let previewDataUrl: string | null = null;

      if (asset.mediaPath) {
        const srcAbs = resolveConfinedMediaPath(projectDir, asset.mediaPath);
        if (srcAbs && existsSync(srcAbs)) {
          const buf = readRegularFileVerified(srcAbs, MAX_IMAGE_BYTES, "源资产图片");
          const detected = detectRasterImageMime(buf);
          if (!detected) throw new Error("源资产图片魔数校验失败：仅支持 PNG、JPEG 或 WebP。");
          const sha = createHash("sha256").update(buf).digest("hex");
          const fileName = `${sha.slice(0, 16)}.${detected.ext}`;
          const libAssetsDir = ensureSafeDir(libRoot, ["assets"], true)!;
          writeExclusiveBytes(libAssetsDir, fileName, buf, sha);
          mediaRelPath = `assets/${fileName}`;
          mediaSha256 = sha;
          previewDataUrl = `data:${detected.mime};base64,${buf.toString("base64")}`;
        }
      }

      const now = new Date().toISOString();
      const existingIdx = items.findIndex(
        (x) => x.kind === assetKind && x.name.trim() === asset.name.trim() && x.mediaSha256 === mediaSha256,
      );
      const cleanTags = (input.tags ?? []).map((t) => t.trim()).filter(Boolean).slice(0, 8);
      const entry: SharedLibraryAsset = {
        id: existingIdx >= 0 ? items[existingIdx]!.id : `shlib_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
        kind: assetKind,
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

      if (existingIdx >= 0) items[existingIdx] = entry;
      else items.unshift(entry);
      writeSafeManifest(libRoot, items);

      return {
        item: { ...entry, previewDataUrl },
        message: existingIdx >= 0 ? `已更新共享资产库中的「${asset.name}」` : `已将「${asset.name}」沉淀到跨作品共享资产库`,
      };
    });
  }

  importIntoProject(input: { projectId: string; sharedAssetId: string }): { workspace: ProjectWorkspace; assetId: string; message: string } {
    const projectDir = this.projects.resolveProjectDir(input.projectId);
    if (!projectDir) throw new Error("目标作品目录不存在");

    const libRoot = resolveLibraryRoot(this.projects.getWorkspaceRoot(), false);
    if (!libRoot) throw new Error("共享资产库不存在");
    const items = readSafeManifest(libRoot);
    const item = items.find((x) => x.id === input.sharedAssetId);
    if (!item) throw new Error("共享资产库中未找到该条记录");

    const verified = readVerifiedLibraryMedia(libRoot, item);
    const realProjectDir = realpathSync.native(projectDir);
    const targetAssetsDir = ensureSafeDir(realProjectDir, ["assets"], true)!;

    let destMediaPath: string | null = null;
    let destSha: string | null = item.mediaSha256;
    if (verified) {
      const ext = verified.mime === "image/jpeg" ? "jpg" : verified.mime === "image/webp" ? "webp" : "png";
      const fileName = `${verified.sha.slice(0, 16)}.${ext}`;
      writeExclusiveBytes(targetAssetsDir, fileName, verified.buf, verified.sha);
      destMediaPath = `assets/${fileName}`;
      destSha = verified.sha;
    }

    const now = new Date().toISOString();
    const lightingNotes = (item.lightingNotes ?? "").trim();
    const locked = destMediaPath ? 1 : 0;
    let targetAssetId = `ast_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    let matchedIdentical = false;

    this.projects.withProjectDb(input.projectId, (db) => {
      db.transaction(() => {
        const existing = db.get<{
          id: string;
          description: string;
          lighting_notes: string | null;
          media_path: string | null;
          media_sha256: string | null;
          locked_ref: number;
        }>(
          `SELECT id, description, lighting_notes, media_path, media_sha256, locked_ref
           FROM assets WHERE project_id = ? AND kind = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1`,
          input.projectId,
          item.kind,
          item.name,
        );
        if (existing) {
          const sameContent =
            existing.description === item.description &&
            (existing.lighting_notes ?? "").trim() === lightingNotes &&
            (existing.media_sha256 ?? null) === (destSha ?? null);
          if (!sameContent) {
            throw new Error(`目标作品已有同名同类资产「${item.name}」，直接覆盖已停用；请先查看导入预览并明确确认，不会覆盖现有资产。`);
          }
          matchedIdentical = true;
          targetAssetId = existing.id;
          return;
        }
        const candidatesJson = destMediaPath ? JSON.stringify([destMediaPath]) : "[]";
        db.run(
          `INSERT INTO assets (id, project_id, kind, name, description, lighting_notes, media_path, media_sha256, candidate_paths_json, locked_ref, voice_id, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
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
          now,
        );
        db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
      });
    });

    const workspace = this.projects.openProject(input.projectId);
    return {
      workspace,
      assetId: targetAssetId,
      message: matchedIdentical
        ? `当前作品已包含完全一致的共享资产「${item.name}」，未重复创建`
        : `已从共享资产库引用「${item.name}」${destMediaPath ? "并锁定参考图" : ""}`,
    };
  }

  delete(sharedAssetId: string): { ok: boolean; message: string } {
    const libRoot = resolveLibraryRoot(this.projects.getWorkspaceRoot(), false);
    if (!libRoot) return { ok: false, message: "未找到该共享资产" };
    return withLibraryLock(libRoot, () => {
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
