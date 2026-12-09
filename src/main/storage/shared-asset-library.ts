import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { SharedLibraryAsset } from "../../shared/types/v23-features";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import type { ProjectStore } from "./project-store";

const LIB_DIR_NAME = ".aivora-shared-library";
const MANIFEST_FILE = "library.json";

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

function getLibraryRoot(workspaceRoot: string): string {
  const dir = path.join(workspaceRoot, LIB_DIR_NAME);
  mkdirSync(path.join(dir, "assets"), { recursive: true });
  return dir;
}

function readManifest(libRoot: string): SharedLibraryAsset[] {
  const file = path.join(libRoot, MANIFEST_FILE);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as SharedLibraryAsset[]) : [];
  } catch {
    return [];
  }
}

function writeManifest(libRoot: string, items: SharedLibraryAsset[]): void {
  writeFileSync(path.join(libRoot, MANIFEST_FILE), JSON.stringify(items, null, 2), "utf8");
}

function toPreviewDataUrl(libRoot: string, mediaRelPath: string | null): string | null {
  if (!mediaRelPath) return null;
  const clean = mediaRelPath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!clean.startsWith("assets/") || clean.includes("..")) return null;
  const abs = path.join(libRoot, clean);
  if (!existsSync(abs)) return null;
  const ext = path.extname(abs).toLowerCase();
  const mime = IMAGE_MIME_BY_EXT[ext];
  if (!mime) return null;
  const buf = readFileSync(abs);
  if (buf.length > 6 * 1024 * 1024) return null;
  return `data:${mime};base64,${buf.toString("base64")}`;
}

/**
 * Workspace-level shared asset library (inspired by Jellyfish):
 * Lets creators promote locked character turnarounds, scenes, and props into a shared
 * workspace vault and pull them cleanly into sequels/new projects with SHA-256 deduplication.
 */
export class SharedAssetLibrary {
  constructor(private readonly projects: ProjectStore) {}

  list(): SharedLibraryAsset[] {
    const libRoot = getLibraryRoot(this.projects.getWorkspaceRoot());
    return readManifest(libRoot).map((item) => ({
      ...item,
      previewDataUrl: toPreviewDataUrl(libRoot, item.mediaRelPath),
    }));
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
    if (asset.kind !== "character" && asset.kind !== "scene" && asset.kind !== "prop") {
      throw new Error("共享资产库仅支持角色、场景与道具资产");
    }

    const libRoot = getLibraryRoot(this.projects.getWorkspaceRoot());
    let mediaRelPath: string | null = null;
    let mediaSha256: string | null = asset.mediaSha256;

    if (asset.mediaPath) {
      const srcAbs = resolveConfinedMediaPath(projectDir, asset.mediaPath);
      if (srcAbs && existsSync(srcAbs)) {
        const buf = readFileSync(srcAbs);
        const sha = createHash("sha256").update(buf).digest("hex");
        const ext = path.extname(srcAbs).toLowerCase() || ".png";
        const fileName = `${sha.slice(0, 16)}${ext}`;
        const destAbs = path.join(libRoot, "assets", fileName);
        if (!existsSync(destAbs)) copyFileSync(srcAbs, destAbs);
        mediaRelPath = `assets/${fileName}`;
        mediaSha256 = sha;
      }
    }

    const items = readManifest(libRoot);
    const now = new Date().toISOString();
    const existingIdx = items.findIndex(
      (x) => x.kind === asset.kind && x.name.trim() === asset.name.trim() && x.mediaSha256 === mediaSha256,
    );
    const cleanTags = (input.tags ?? [])
      .map((t) => t.trim())
      .filter((t) => t.length > 0)
      .slice(0, 8);
    const entry: SharedLibraryAsset = {
      id: existingIdx >= 0 ? items[existingIdx]!.id : `shlib_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
      kind: asset.kind,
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
    writeManifest(libRoot, items);

    return {
      item: { ...entry, previewDataUrl: toPreviewDataUrl(libRoot, entry.mediaRelPath) },
      message:
        existingIdx >= 0
          ? `已更新共享资产库中的「${asset.name}」`
          : `已将「${asset.name}」沉淀到跨作品共享资产库`,
    };
  }

  importIntoProject(input: {
    projectId: string;
    sharedAssetId: string;
  }): { workspace: ProjectWorkspace; assetId: string; message: string } {
    const projectDir = this.projects.resolveProjectDir(input.projectId);
    if (!projectDir) throw new Error("目标作品目录不存在");

    const libRoot = getLibraryRoot(this.projects.getWorkspaceRoot());
    const items = readManifest(libRoot);
    const item = items.find((x) => x.id === input.sharedAssetId);
    if (!item) throw new Error("共享资产库中未找到该条记录");

    let destMediaPath: string | null = null;
    let destSha: string | null = item.mediaSha256;
    if (item.mediaRelPath) {
      const clean = item.mediaRelPath.replaceAll("\\", "/").replace(/^\/+/, "");
      if (clean.startsWith("assets/") && !clean.includes("..")) {
        const srcAbs = path.join(libRoot, clean);
        if (existsSync(srcAbs)) {
          const buf = readFileSync(srcAbs);
          const sha = createHash("sha256").update(buf).digest("hex");
          const ext = path.extname(srcAbs).toLowerCase() || ".png";
          const fileName = `${sha.slice(0, 16)}${ext}`;
          const targetAssetsDir = path.join(projectDir, "assets");
          mkdirSync(targetAssetsDir, { recursive: true });
          const destAbs = path.join(targetAssetsDir, fileName);
          if (!existsSync(destAbs)) copyFileSync(srcAbs, destAbs);
          destMediaPath = `assets/${fileName}`;
          destSha = sha;
        }
      }
    }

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
    const libRoot = getLibraryRoot(this.projects.getWorkspaceRoot());
    const items = readManifest(libRoot);
    const next = items.filter((x) => x.id !== sharedAssetId);
    if (next.length === items.length) {
      return { ok: false, message: "未找到该共享资产" };
    }
    writeManifest(libRoot, next);
    return { ok: true, message: "已从共享资产库移除" };
  }
}
