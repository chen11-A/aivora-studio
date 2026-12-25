import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import { cleanupPathKey } from "../storage/asset-cleanup-staging";
import { collectProjectMediaReferences } from "../storage/project-maintenance";
import type { ProjectStore } from "../storage/project-store";
import { ensureV33SafetyTables } from "../storage/schema-v33-safety";
import {
  cleanupStagedFileIfUnchanged,
  hasAssetReferencesInDb,
  readSafeFileBytesWithIdentity,
  resolveConfinedLibraryMediaPath,
  resolveSafeLibraryRoot,
  SHARED_LIB_MANIFEST_FILE,
  stageSharedImageIntoProjectAssets,
  validateSharedImageFile,
} from "../storage/shared-library-safe-io";
import type { SqliteDriver } from "../storage/sqlite-driver";

const Item = z
  .object({
    id: z.string().min(1).max(100),
    kind: z.enum(["character", "scene", "prop"]),
    name: z.string().trim().min(1).max(80),
    description: z.string().max(4000),
    lightingNotes: z.string().max(4000).optional(),
    mediaRelPath: z.string().nullable(),
    mediaSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    voiceId: z.string().nullable(),
    sourceProjectName: z.string().max(200),
    tags: z.array(z.string()).max(20),
    savedAt: z.string(),
  })
  .passthrough();

const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

type Prepared = {
  item: z.infer<typeof Item>;
  sourceAbsPath: string | null;
  bytes: Buffer | null;
  mime: string | null;
  ext: string | null;
  imageDigest: string | null;
  fileIdentity: string | null;
};

type Stored = {
  id: string;
  input_json: string;
  preview_json: string;
  basis_sha256: string;
  status: string;
  after_json: string | null;
};

function manifest(projects: ProjectStore): z.infer<typeof Item>[] {
  const root = resolveSafeLibraryRoot(projects.getWorkspaceRoot(), false);
  if (!root) return [];
  const file = path.join(root, SHARED_LIB_MANIFEST_FILE);
  if (!existsSync(file)) return [];
  const { buf } = readSafeFileBytesWithIdentity(file, 4 * 1024 * 1024);
  return z.array(Item).max(5000).parse(JSON.parse(buf.toString("utf8")));
}

function readImage(projects: ProjectStore, item: z.infer<typeof Item>): Prepared {
  if (!item.mediaRelPath) {
    return { item, sourceAbsPath: null, bytes: null, mime: null, ext: null, imageDigest: null, fileIdentity: null };
  }
  if (!item.mediaSha256) {
    throw new Error("共享素材缺少可信摘要，不能安全导入。");
  }
  const root = resolveSafeLibraryRoot(projects.getWorkspaceRoot(), false);
  if (!root) {
    throw new Error("共享库目录不可用或路径不安全。");
  }
  const source = resolveConfinedLibraryMediaPath(root, item.mediaRelPath);
  const validated = validateSharedImageFile(source, {
    expectedSha256: item.mediaSha256,
    requireExpectedSha256: true,
    allowSvg: false,
  });
  return {
    item,
    sourceAbsPath: source,
    bytes: validated.buf,
    mime: validated.mime,
    ext: validated.ext,
    imageDigest: validated.sha256,
    fileIdentity: validated.fileIdentity,
  };
}

function selected(projects: ProjectStore, id: string): Prepared {
  const found = manifest(projects).find((item) => item.id === id);
  if (!found) throw new Error("共享素材不存在。");
  const result = readImage(projects, found);
  const again = manifest(projects).find((item) => item.id === id);
  if (!again || digest(again) !== digest(found)) {
    throw new Error("共享素材清单已变化，请重新预览。");
  }
  return result;
}

function audit(
  db: SqliteDriver,
  projectId: string,
  id: string,
  action: string,
  details: unknown,
): void {
  db.run(
    "INSERT INTO mcp_change_audit (id, origin_project_id, change_id, action, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    randomUUID(),
    projectId,
    id,
    action,
    JSON.stringify(details),
    new Date().toISOString(),
  );
}

export function listMcpSharedAssets(projects: ProjectStore) {
  return manifest(projects).map((item) => ({
    id: item.id,
    kind: item.kind,
    name: item.name,
    mediaSha256: item.mediaSha256,
  }));
}

export function listSafeDesktopSharedAssets(projects: ProjectStore) {
  return manifest(projects).map((item) => {
    try {
      const source = selected(projects, item.id);
      return {
        ...item,
        previewDataUrl: source.bytes
          ? `data:${source.mime};base64,${source.bytes.toString("base64")}`
          : null,
        safetyMessage: source.bytes
          ? "图片与 SHA-256 校验通过，确认后将独占写入（同名自动加哈希后缀，绝不覆盖）并支持撤销。"
          : "仅设定文本可在确认后新建；不导入声音绑定。",
      };
    } catch (error) {
      return {
        ...item,
        previewDataUrl: null,
        safetyMessage: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

export function proposeMcpSharedImport(
  projects: ProjectStore,
  projectId: string,
  sessionId: string,
  sharedAssetId: string,
  name: string | undefined,
) {
  const source = selected(projects, sharedAssetId);
  const targetName = (name ?? source.item.name).trim();
  if (!targetName || targetName.length > 80 || /[\0\r\n]/.test(targetName)) {
    throw new Error("目标资产名称无效。");
  }
  const ws = projects.openProject(projectId);
  if (
    ws.assets.some(
      (a) =>
        a.kind === source.item.kind &&
        a.name.trim().toLocaleLowerCase() === targetName.toLocaleLowerCase(),
    )
  ) {
    throw new Error("目标作品已有同名同类资产，请指定不同名称，不会覆盖。");
  }
  const preview = {
    operation: "新建共享资产",
    kind: source.item.kind,
    name: targetName,
    description: source.item.description,
    lightingNotes: source.item.lightingNotes ?? "",
    imageSha256: source.imageDigest,
    hasImage: Boolean(source.bytes),
    canApply: true,
    blockedReason: null,
    notice:
      "不覆盖现有资产或同名文件（独占创建并校验 SHA-256），不导入原作品的声音绑定；撤销仅删除本次新建且哈希未变的文件。",
  };
  const id = `mcp_${randomUUID()}`;
  const now = new Date().toISOString();
  const input = {
    sharedAssetId,
    targetName,
    sourceDigest: digest(source.item),
    imageDigest: source.imageDigest,
    fileIdentity: source.fileIdentity,
  };
  projects.withProjectDb(projectId, (db) =>
    db.transaction(() => {
      if (
        (db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM mcp_change_reviews WHERE origin_project_id = ? AND session_id = ? AND status = 'pending'",
          projectId,
          sessionId,
        )?.n ?? 0) >= 100
      ) {
        throw new Error("待审提案已达上限，请先在桌面逐条处理。");
      }
      db.run(
        `INSERT INTO mcp_change_reviews (id, origin_project_id, session_id, kind, object_id, input_json, preview_json, basis_sha256, status, created_at, updated_at)
         VALUES (?, ?, ?, 'shared_asset', ?, ?, ?, ?, 'pending', ?, ?)`,
        id,
        projectId,
        sessionId,
        sharedAssetId,
        JSON.stringify(input),
        JSON.stringify(preview),
        digest(ws),
        now,
        now,
      );
      audit(db, projectId, id, "proposed", preview);
    }),
  );
  return { id, kind: "shared_asset", objectId: sharedAssetId, status: "pending", preview, createdAt: now };
}

export function getMcpSharedThumbnail(
  projects: ProjectStore,
  projectId: string,
  sessionId: string,
  changeId: string,
): string | null {
  const row = projects.withProjectDb(projectId, (db) =>
    db.get<Stored>(
      "SELECT * FROM mcp_change_reviews WHERE id = ? AND origin_project_id = ? AND session_id = ? AND kind = 'shared_asset' AND status = 'pending'",
      changeId,
      projectId,
      sessionId,
    ),
  );
  if (!row) throw new Error("共享素材提案不存在或已失效。");
  const input = JSON.parse(row.input_json) as {
    sharedAssetId: string;
    sourceDigest: string;
    imageDigest: string | null;
    fileIdentity: string | null;
  };
  const source = selected(projects, input.sharedAssetId);
  if (
    digest(source.item) !== input.sourceDigest ||
    source.imageDigest !== input.imageDigest ||
    source.fileIdentity !== input.fileIdentity
  ) {
    throw new Error("共享素材已变化或被替换，请重新预览。");
  }
  return source.bytes ? `data:${source.mime};base64,${source.bytes.toString("base64")}` : null;
}

export function applyMcpSharedImport(
  projects: ProjectStore,
  projectId: string,
  sessionId: string,
  changeId: string,
): void {
  const projectDir = projects.resolveProjectDir(projectId);
  if (!projectDir) throw new Error("目标作品目录不存在。");

  let staged: ReturnType<typeof stageSharedImageIntoProjectAssets> | null = null;
  try {
    projects.withProjectDb(projectId, (db) => {
      ensureV33SafetyTables(db);
      db.transaction(() => {
        const row = db.get<Stored>(
          "SELECT * FROM mcp_change_reviews WHERE id = ? AND origin_project_id = ? AND session_id = ? AND kind = 'shared_asset' AND status = 'pending'",
          changeId,
          projectId,
          sessionId,
        );
        if (!row || digest(projects.openProject(projectId)) !== row.basis_sha256) {
          throw new Error("作品或提案已变化，请重新预览。");
        }
        const input = JSON.parse(row.input_json) as {
          sharedAssetId: string;
          targetName: string;
          sourceDigest: string;
          imageDigest: string | null;
          fileIdentity: string | null;
        };
        const source = selected(projects, input.sharedAssetId);
        if (
          digest(source.item) !== input.sourceDigest ||
          source.imageDigest !== input.imageDigest ||
          source.fileIdentity !== input.fileIdentity
        ) {
          throw new Error("共享素材已变化或被替换，请重新预览。");
        }
        if (
          db.get(
            "SELECT id FROM assets WHERE project_id = ? AND kind = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?))",
            projectId,
            source.item.kind,
            input.targetName,
          )
        ) {
          throw new Error("目标资产名称已被占用，不会覆盖。");
        }

        if (source.bytes && source.sourceAbsPath && source.imageDigest && source.ext) {
          staged = stageSharedImageIntoProjectAssets({
            projectDir,
            sourceAbsPath: source.sourceAbsPath,
            expectedSha256: source.imageDigest,
            ext: source.ext,
            preferredStem: source.imageDigest.slice(0, 16),
          });
        }

        const mediaPath = staged?.destRelPath ?? null;
        const mediaSha256 = staged?.sha256 ?? null;
        const assetId = `ast_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        const journalId = `shimp_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        const now = new Date().toISOString();

        db.run(
          `INSERT INTO assets (id, project_id, kind, name, description, lighting_notes, media_path, media_sha256, candidate_paths_json, locked_ref, voice_id, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          assetId,
          projectId,
          source.item.kind,
          input.targetName,
          source.item.description,
          source.item.lightingNotes ?? "",
          mediaPath,
          mediaSha256,
          JSON.stringify(mediaPath ? [mediaPath] : []),
          mediaPath ? 1 : 0,
          now,
        );
        db.run(
          `INSERT INTO shared_library_import_journal (
             id, project_id, origin, shared_asset_id, source_sha256, dest_rel_path,
             dest_created, asset_id, asset_action, prior_asset_json, status, message, created_at, updated_at
           ) VALUES (?, ?, 'mcp', ?, ?, ?, ?, ?, 'created', NULL, 'applied', ?, ?, ?)`,
          journalId,
          projectId,
          input.sharedAssetId,
          mediaSha256,
          mediaPath,
          staged ? 1 : 0,
          assetId,
          input.targetName,
          now,
          now,
        );
        db.run("UPDATE projects SET updated_at = ? WHERE id = ?", now, projectId);
        const after = {
          assetId,
          journalId,
          mediaPath,
          destCreated: Boolean(staged),
          imageDigest: mediaSha256,
          workspaceDigest: digest(projects.openProject(projectId)),
        };
        db.run(
          "UPDATE mcp_change_reviews SET status = 'applied', after_json = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
          JSON.stringify(after),
          now,
          changeId,
        );
        audit(db, projectId, changeId, "applied", {
          ...after,
          note: staged
            ? "用户确认安全导入共享图片（临时文件校验+独占创建）；撤销仅删除本次新建且哈希未变的文件"
            : "用户确认导入纯文本共享资产",
        });
      });
    });
  } catch (err) {
    if (staged) {
      cleanupStagedFileIfUnchanged(
        projectDir,
        (staged as { destRelPath: string; sha256: string }).destRelPath,
        (staged as { destRelPath: string; sha256: string }).sha256,
      );
    }
    throw err;
  }
}

export function undoMcpSharedImport(
  projects: ProjectStore,
  projectId: string,
  changeId: string,
): void {
  const projectDir = projects.resolveProjectDir(projectId);
  if (!projectDir) throw new Error("目标作品目录不存在。");

  let fileToDelete: { relPath: string; sha256: string } | null = null;
  let retainedMediaPath: string | null = null;

  projects.withProjectDb(projectId, (db) => {
    ensureV33SafetyTables(db);
    db.transaction(() => {
      const row = db.get<Stored>(
        "SELECT * FROM mcp_change_reviews WHERE id = ? AND origin_project_id = ? AND kind = 'shared_asset' AND status = 'applied'",
        changeId,
        projectId,
      );
      if (!row?.after_json) {
        throw new Error("无可撤销的共享素材导入。");
      }
      const after = JSON.parse(row.after_json) as {
        assetId: string;
        journalId?: string;
        mediaPath: string | null;
        destCreated?: boolean;
        imageDigest: string | null;
        workspaceDigest: string;
      };
      if (
        digest(projects.openProject(projectId)) !== after.workspaceDigest ||
        hasAssetReferencesInDb(db, after.assetId)
      ) {
        throw new Error("作品或素材引用已变化，不能自动撤销，请人工核对。");
      }
      if (
        after.mediaPath &&
        hashConfinedFile(projectDir, after.mediaPath) !== after.imageDigest
      ) {
        throw new Error("导入文件已变化，不能自动撤销。");
      }
      if (
        Number(
          db.run("DELETE FROM assets WHERE id = ? AND project_id = ?", after.assetId, projectId)
            .changes,
        ) !== 1
      ) {
        throw new Error("导入资产已不存在。");
      }
      if (after.mediaPath) {
        const remainingRefs = collectProjectMediaReferences(projectDir, db);
        if (
          after.destCreated &&
          after.imageDigest &&
          !remainingRefs.referenced.has(cleanupPathKey(after.mediaPath))
        ) {
          fileToDelete = { relPath: after.mediaPath, sha256: after.imageDigest };
        } else {
          retainedMediaPath = after.mediaPath;
        }
      }
      const now = new Date().toISOString();
      if (after.journalId) {
        db.run(
          "UPDATE shared_library_import_journal SET status = 'undone', updated_at = ? WHERE id = ?",
          now,
          after.journalId,
        );
      }
      db.run("UPDATE projects SET updated_at = ? WHERE id = ?", now, projectId);
      db.run(
        "UPDATE mcp_change_reviews SET status = 'undone', updated_at = ? WHERE id = ? AND status = 'applied'",
        now,
        changeId,
      );
      audit(db, projectId, changeId, "undone", {
        assetId: after.assetId,
        deletedMediaPath: fileToDelete ? (fileToDelete as { relPath: string }).relPath : null,
        retainedMediaPath,
        note: fileToDelete ? "已安全删除本次新建且哈希未变的文件" : "未删除磁盘文件",
      });
    });
  });

  if (fileToDelete) {
    cleanupStagedFileIfUnchanged(
      projectDir,
      (fileToDelete as { relPath: string; sha256: string }).relPath,
      (fileToDelete as { relPath: string; sha256: string }).sha256,
    );
  }
}
