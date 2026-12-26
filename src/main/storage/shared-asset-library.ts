import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { SharedLibraryAsset } from "../../shared/types/v23-features";
import type { V33SharedImportJournalItem } from "../../shared/types/v33-safety-ipc";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import type { ProjectStore } from "./project-store";
import { acquireProjectWriteLock } from "./project-write-lock";
import { ensureV33SafetyTables } from "./schema-v33-safety";
import {
  allocateNonCollidingAssetName,
  sharedImportFailure,
  hasAssetReferencesInDb,
  readSafeLibraryManifest,
  resolveConfinedLibraryMediaPath,
  resolveSafeLibraryRoot,
  stageSharedImageIntoProjectAssets,
  validateSharedImageFile,
  writeBufferExclusiveSync,
  writeSafeLibraryManifest,
} from "./shared-library-safe-io";

function withLibraryLock<T>(workspaceRoot: string, fn: (libRoot: string) => T): T {
  const libRoot = resolveSafeLibraryRoot(workspaceRoot, true)!;
  const release = acquireProjectWriteLock(libRoot, undefined, ".");
  try {
    return fn(libRoot);
  } finally {
    release();
  }
}

const readSafeManifest = (libRoot: string) => readSafeLibraryManifest<SharedLibraryAsset>(libRoot);
const writeSafeManifest = (libRoot: string, items: SharedLibraryAsset[]) => writeSafeLibraryManifest(libRoot, items);

function writeLibraryVaultImage(
  libAssetsDir: string,
  fileName: string,
  buf: Buffer,
  sha256: string,
): void {
  const destAbs = path.join(libAssetsDir, fileName);
  try {
    writeBufferExclusiveSync(destAbs, buf);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const existing = validateSharedImageFile(destAbs, { expectedSha256: sha256, allowSvg: true });
    if (existing.sha256 !== sha256) {
      throw new Error("共享库内容寻址文件摘要不匹配");
    }
  }
}

type ImportJournalRow = {
  id: string;
  project_id: string;
  origin: string;
  shared_asset_id: string;
  source_sha256: string | null;
  dest_rel_path: string | null;
  dest_created: number;
  asset_id: string;
  asset_action: string;
  prior_asset_json: string | null;
  status: string;
  message: string | null;
  created_at: string;
  updated_at: string;
};

/**
 * Workspace-level shared asset library (R58 hardened):
 * - Rejects symlinks, junctions, hardlinks (nlink > 1), traversal, and SHA-256 mismatch.
 * - Imports verified buffers via O_EXCL and checks the new file (hash-suffixed rename on
 *   collision), NEVER overwriting existing files or differing same-name project assets.
 * - Persists provenance in `shared_library_import_journal` to support safe undo.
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
            const validated = validateSharedImageFile(abs, {
              expectedSha256: item.mediaSha256,
              requireExpectedSha256: true,
              allowSvg: true,
            });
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
        validatedSource = validateSharedImageFile(srcAbs, { allowSvg: true });
      }
    }

    return withLibraryLock(this.projects.getWorkspaceRoot(), (libRoot) => {
      let mediaRelPath: string | null = null;
      let mediaSha256: string | null = asset.mediaSha256;

      if (validatedSource) {
        const fileName = `${validatedSource.sha256.slice(0, 16)}${validatedSource.ext}`;
        writeLibraryVaultImage(path.join(libRoot, "assets"), fileName, validatedSource.buf, validatedSource.sha256);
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
      const cleanTags = (input.tags ?? []).map((t) => t.trim()).filter((t) => t.length > 0).slice(0, 8);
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

      const nextItems = existingIdx >= 0 ? items.map((x, idx) => (idx === existingIdx ? entry : x)) : [entry, ...items];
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

  previewItem(sharedAssetId: string) {
    return withLibraryLock(this.projects.getWorkspaceRoot(), libRoot => {
      const item = readSafeManifest(libRoot).find(x => x.id === sharedAssetId);
      if (!item) throw new Error("未找到共享资产。");
      const image = item.mediaRelPath ? validateSharedImageFile(
        resolveConfinedLibraryMediaPath(libRoot, item.mediaRelPath),
        { expectedSha256: item.mediaSha256, requireExpectedSha256: true, allowSvg: true },
      ) : null;
      return { item, thumbnail: image ? "data:" + image.mime + ";base64," + image.buf.toString("base64") : null };
    });
  }

  importIntoProject(input: {
    expectedItem?: string;
    projectId: string;
    sharedAssetId: string;
    targetName?: string;
    conflictPolicy?: "rename" | "reject";
  }): {
    workspace: ProjectWorkspace;
    assetId: string;
    importId: string;
    destRelPath: string | null;
    renamed: boolean;
    message: string;
  } {
    const projectDir = this.projects.resolveProjectDir(input.projectId);
    if (!projectDir) throw new Error("作品目录不存在");

    const conflictPolicy = input.conflictPolicy ?? "rename";
    const verified = withLibraryLock(this.projects.getWorkspaceRoot(), (libRoot) => {
      const found = readSafeManifest(libRoot).find((x) => x.id === input.sharedAssetId);
      if (!found) throw new Error("共享资产库中未找到该条记录");
      if (!found.mediaRelPath) {
        return { item: found, sourceAbsPath: null as string | null, sha256: null as string | null, ext: null as string | null };
      }
      const srcAbs = resolveConfinedLibraryMediaPath(libRoot, found.mediaRelPath);
      const image = validateSharedImageFile(srcAbs, {
        expectedSha256: found.mediaSha256,
        requireExpectedSha256: true,
        allowSvg: true,
      });
      return { item: found, sourceAbsPath: srcAbs, sha256: image.sha256, ext: image.ext };
    });

    const { item } = verified;
    if (input.expectedItem !== undefined && input.expectedItem !== JSON.stringify(item)) {
      throw new Error("共享资产已变化，请重新核对。");
    }
    const desiredName = (input.targetName ?? item.name).trim();
    if (!desiredName || desiredName.length > 80 || /[\0\r\n]/.test(desiredName)) {
      throw new Error("目标资产名称无效");
    }
    const lightingNotes = (item.lightingNotes ?? "").trim();

    // Pre-check whether an identical asset already exists (avoids staging an unused duplicate file).
    const existingCheck = this.projects.withProjectDb(input.projectId, (db) => {
      ensureV33SafetyTables(db);
      return db.get<{
        id: string;
        name: string;
        description: string;
        lighting_notes: string;
        media_path: string | null;
        media_sha256: string | null;
        voice_id: string | null;
      }>(
        `SELECT id, name, description, lighting_notes, media_path, media_sha256, voice_id
         FROM assets WHERE project_id = ? AND kind = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1`,
        input.projectId,
        item.kind,
        desiredName,
      );
    });

    const isExactIdentical = Boolean(
      existingCheck &&
        existingCheck.description === item.description &&
        (existingCheck.lighting_notes || "") === lightingNotes &&
        (existingCheck.media_sha256 ?? null) === (verified.sha256 ?? null) &&
        (existingCheck.voice_id ?? null) === (item.voiceId ?? null),
    );

    if (existingCheck && !isExactIdentical && conflictPolicy === "reject") {
      throw new Error("目标作品已有同名同类资产，请指定不同名称，不会覆盖。");
    }

    let staged: ReturnType<typeof stageSharedImageIntoProjectAssets> | null = null;
    if (!isExactIdentical && verified.sourceAbsPath && verified.sha256 && verified.ext) {
      staged = stageSharedImageIntoProjectAssets({
        projectDir,
        sourceAbsPath: verified.sourceAbsPath,
        expectedSha256: verified.sha256,
        ext: verified.ext,
        preferredStem: verified.sha256.slice(0, 16),
      });
    }

    const now = new Date().toISOString();
    const importId = `shimp_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const outcome: {
      targetAssetId: string;
      finalAssetName: string;
      renamed: boolean;
      assetAction: "created" | "created_renamed" | "unchanged";
    } = {
      targetAssetId: existingCheck?.id ?? `ast_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
      finalAssetName: desiredName,
      renamed: Boolean(staged?.collisionRenamed),
      assetAction: "created",
    };

    try {
      this.projects.withProjectDb(input.projectId, (db) => {
        ensureV33SafetyTables(db);
        db.transaction(() => {
          if (isExactIdentical && existingCheck) {
            outcome.targetAssetId = existingCheck.id;
            outcome.assetAction = "unchanged";
          } else {
            const conflicting = db.get<{ id: string }>(
              `SELECT id FROM assets WHERE project_id = ? AND kind = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1`,
              input.projectId,
              item.kind,
              desiredName,
            );
            if (conflicting) {
              if (conflictPolicy === "reject") {
                throw new Error("目标作品已有同名同类资产，请指定不同名称，不会覆盖。");
              }
              outcome.finalAssetName = allocateNonCollidingAssetName(
                db,
                input.projectId,
                item.kind,
                desiredName,
                verified.sha256 ?? item.id,
              );
              outcome.assetAction = "created_renamed";
              outcome.renamed = true;
            }
            outcome.targetAssetId = `ast_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
            const destMediaPath = staged?.destRelPath ?? null;
            const destSha = staged?.sha256 ?? null;
            db.run(
              `INSERT INTO assets (id, project_id, kind, name, description, lighting_notes, media_path, media_sha256, candidate_paths_json, locked_ref, voice_id, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              outcome.targetAssetId,
              input.projectId,
              item.kind,
              outcome.finalAssetName,
              item.description,
              lightingNotes,
              destMediaPath,
              destSha,
              JSON.stringify(destMediaPath ? [destMediaPath] : []),
              destMediaPath ? 1 : 0,
              item.voiceId,
              now,
            );
          }

          db.run(
            `INSERT INTO shared_library_import_journal (
               id, project_id, origin, shared_asset_id, source_sha256, dest_rel_path,
               dest_created, asset_id, asset_action, prior_asset_json, status, message, created_at, updated_at
             ) VALUES (?, ?, 'desktop', ?, ?, ?, ?, ?, ?, NULL, 'applied', ?, ?, ?)`,
            importId,
            input.projectId,
            item.id,
            verified.sha256,
            staged?.destRelPath ?? existingCheck?.media_path ?? null,
            staged?.destCreated ? 1 : 0,
            outcome.targetAssetId,
            outcome.assetAction,
            outcome.finalAssetName,
            now,
            now,
          );
          db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
        });
      });
    } catch (err) {
      if (staged) throw sharedImportFailure(err, staged.destRelPath);
      throw err;
    }

    const workspace = this.projects.openProject(input.projectId);
    const message =
      outcome.assetAction === "unchanged"
        ? `当前作品已包含相同的共享资产「${item.name}」，无需重复写入`
        : outcome.assetAction === "created_renamed"
          ? `检测到同名资产，已以「${outcome.finalAssetName}」安全新建（绝未覆盖原资产）`
          : `已安全引用共享资产「${outcome.finalAssetName}」${staged ? "并锁定参考图（独占写入）" : ""}`;

    return {
      workspace,
      assetId: outcome.targetAssetId,
      importId,
      destRelPath: staged?.destRelPath ?? existingCheck?.media_path ?? null,
      renamed: outcome.renamed,
      message,
    };
  }

  listImports(projectId: string): V33SharedImportJournalItem[] {
    return this.projects.withProjectDb(projectId, (db) => {
      ensureV33SafetyTables(db);
      return db
        .all<ImportJournalRow>(
          `SELECT * FROM shared_library_import_journal WHERE project_id = ? ORDER BY created_at DESC LIMIT 100`,
          projectId,
        )
        .map((r) => ({
          id: r.id,
          projectId: r.project_id,
          origin: r.origin,
          sharedAssetId: r.shared_asset_id,
          sourceSha256: r.source_sha256,
          destRelPath: r.dest_rel_path,
          destCreated: r.dest_created === 1,
          assetId: r.asset_id,
          assetAction: r.asset_action,
          status: r.status,
          message: r.message,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        }));
    });
  }

  undoImport(input: { projectId: string; importId: string }): {
    workspace: ProjectWorkspace;
    deletedFile: boolean;
    retainedFileReason?: string;
    message: string;
  } {
    const projectDir = this.projects.resolveProjectDir(input.projectId);
    if (!projectDir) throw new Error("作品目录不存在");

    let retainedFileReason: string | undefined;

    this.projects.withProjectDb(input.projectId, (db) => {
      ensureV33SafetyTables(db);
      db.transaction(() => {
        const row = db.get<ImportJournalRow>(
          `SELECT * FROM shared_library_import_journal WHERE id = ? AND project_id = ? AND status = 'applied'`,
          input.importId,
          input.projectId,
        );
        if (!row) throw new Error("未找到可撤销的共享资产导入记录");
        if (row.origin !== "desktop") throw new Error("请从原导入入口撤销，以保留对应的审核记录。");

        if (row.asset_action === "created" || row.asset_action === "created_renamed") {
          if (hasAssetReferencesInDb(db, row.asset_id)) {
            throw new Error("导入资产已被镜头或工程引用，不能自动撤销，请先解除引用");
          }
          const removed = db.run("DELETE FROM assets WHERE id = ? AND project_id = ?", row.asset_id, input.projectId);
          if (Number(removed.changes) !== 1) throw new Error("导入资产已不存在。");
        }

        if (row.dest_rel_path) {
          retainedFileReason = "已保留磁盘文件";
          if (row.dest_created === 1 && row.source_sha256) {
            // Diagnostics only. Even matching bytes do not prove ownership of this path.
            try {
              const abs = resolveConfinedMediaPath(projectDir, row.dest_rel_path);
              if (!abs) throw new Error();
              if (validateSharedImageFile(abs).sha256 !== row.source_sha256) {
                retainedFileReason = "导入文件哈希已变更，已保留磁盘文件";
              }
            } catch {
              retainedFileReason = "文件或哈希无法核对，未删除磁盘文件";
            }
          }
        }

        const now = new Date().toISOString();
        db.run(
          "UPDATE shared_library_import_journal SET status = 'undone', message = ?, updated_at = ? WHERE id = ?",
          [row.message, "已撤销导入", retainedFileReason].filter(Boolean).join(" · "),
          now,
          row.id,
        );
        db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
      });
    });

    const workspace = this.projects.openProject(input.projectId);
    const message = `已撤销共享资产导入${retainedFileReason ? `（${retainedFileReason}）` : ""}。`;
    return { workspace, deletedFile: false, retainedFileReason, message };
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
