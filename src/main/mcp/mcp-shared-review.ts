import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { detectRasterImageMime } from "../providers/model-registry";
import type { ProjectStore } from "../storage/project-store";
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
  bytes: Buffer | null;
  mime: string | null;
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

function libraryRoot(projects: ProjectStore): string | null {
  const workspace = realpathSync.native(projects.getWorkspaceRoot());
  const root = path.join(workspace, ".aivora-shared-library");
  if (!existsSync(root)) return null;
  if (lstatSync(root).isSymbolicLink() || realpathSync.native(root) !== root) {
    throw new Error("共享库目录不能是链接或重定向路径。");
  }
  return root;
}

function manifest(projects: ProjectStore): z.infer<typeof Item>[] {
  const root = libraryRoot(projects);
  if (!root) return [];
  const file = path.join(root, "library.json");
  if (!existsSync(file)) return [];
  const before = lstatSync(file, { bigint: true });
  if (
    !before.isFile() ||
    before.ino === 0n ||
    before.nlink !== 1n ||
    before.size > 4n * 1024n * 1024n
  ) {
    throw new Error("共享库清单路径不安全或过大。");
  }
  const fd = openSync(file, "r");
  let raw: string;
  try {
    const held = fstatSync(fd, { bigint: true });
    if (held.dev !== before.dev || held.ino !== before.ino || held.nlink !== 1n) {
      throw new Error("共享库清单在打开时变化。");
    }
    raw = readFileSync(fd, "utf8");
    const after = fstatSync(fd, { bigint: true });
    if (
      after.size !== held.size ||
      after.mtimeNs !== held.mtimeNs ||
      after.ctimeNs !== held.ctimeNs
    ) {
      throw new Error("共享库清单在读取时变化。");
    }
  } finally {
    closeSync(fd);
  }
  const final = lstatSync(file, { bigint: true });
  if (
    final.dev !== before.dev ||
    final.ino !== before.ino ||
    final.size !== before.size ||
    final.mtimeNs !== before.mtimeNs ||
    final.ctimeNs !== before.ctimeNs ||
    final.nlink !== 1n
  ) {
    throw new Error("共享库清单已被替换。");
  }
  return z.array(Item).max(5000).parse(JSON.parse(raw));
}

function readImage(projects: ProjectStore, item: z.infer<typeof Item>): Prepared {
  if (!item.mediaRelPath) {
    return { item, bytes: null, mime: null, imageDigest: null, fileIdentity: null };
  }
  if (!item.mediaSha256) {
    throw new Error("共享素材缺少可信摘要，不能安全导入。");
  }
  const root = libraryRoot(projects);
  const source = root && resolveConfinedMediaPath(root, item.mediaRelPath);
  if (!source) {
    throw new Error("共享素材路径无效、含链接或不在共享库中。");
  }
  const before = lstatSync(source, { bigint: true });
  if (
    !before.isFile() ||
    before.ino === 0n ||
    before.nlink !== 1n ||
    before.size > 6n * 1024n * 1024n
  ) {
    throw new Error("共享素材必须是身份可验证、非链接且不超过 6 MiB 的图片。");
  }
  const fd = openSync(source, "r");
  let bytes: Buffer;
  try {
    const held = fstatSync(fd, { bigint: true });
    if (held.dev !== before.dev || held.ino !== before.ino || held.nlink !== 1n) {
      throw new Error("共享素材在打开时变化。");
    }
    bytes = readFileSync(fd);
    const after = fstatSync(fd, { bigint: true });
    if (
      after.size !== held.size ||
      after.mtimeNs !== held.mtimeNs ||
      after.ctimeNs !== held.ctimeNs
    ) {
      throw new Error("共享素材读取期间变化。");
    }
  } finally {
    closeSync(fd);
  }
  const final = lstatSync(source, { bigint: true });
  if (
    final.dev !== before.dev ||
    final.ino !== before.ino ||
    final.size !== before.size ||
    final.mtimeNs !== before.mtimeNs ||
    final.ctimeNs !== before.ctimeNs ||
    final.nlink !== 1n
  ) {
    throw new Error("共享素材在读取期间被替换。");
  }
  const detected = detectRasterImageMime(bytes);
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (!detected) {
    throw new Error("当前仅支持可验证的 PNG、JPEG 或 WebP 共享图片。");
  }
  if (hash !== item.mediaSha256) {
    throw new Error("共享素材内容与清单摘要不一致。");
  }
  return {
    item,
    bytes,
    mime: detected.mime,
    imageDigest: hash,
    fileIdentity: [before.dev, before.ino, before.size, before.mtimeNs, before.ctimeNs]
      .map(String)
      .join(":"),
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
          ? "图片可本地预览，但安全目录写入尚未完成，暂不能导入。"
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
    canApply: !source.bytes,
    blockedReason: source.bytes
      ? "图片导入暂未开放：无法证明目标目录在跨进程替换时始终安全。可本地预览，不会复制或写入。"
      : null,
    notice: "不覆盖现有资产，不导入原作品的声音绑定；撤销只移除记录，不删除文件。",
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
  projects.withProjectDb(projectId, (db) =>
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
      if (source.bytes) {
        throw new Error("图片导入暂未开放：目标目录跨进程替换保护尚未完成；未复制文件或修改作品。");
      }
      const mediaPath: string | null = null;
      const assetId = `ast_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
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
        input.imageDigest,
        JSON.stringify(mediaPath ? [mediaPath] : []),
        mediaPath ? 1 : 0,
        now,
      );
      db.run("UPDATE projects SET updated_at = ? WHERE id = ?", now, projectId);
      const after = {
        assetId,
        mediaPath,
        imageDigest: input.imageDigest,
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
        note: "用户确认导入；撤销时保留文件",
      });
    }),
  );
}

function hasReferences(db: SqliteDriver, assetId: string): boolean {
  const tables = db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  );
  for (const { name } of tables) {
    if (
      !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) ||
      ["mcp_change_reviews", "mcp_change_audit"].includes(name)
    ) {
      continue;
    }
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

export function undoMcpSharedImport(
  projects: ProjectStore,
  projectId: string,
  changeId: string,
): void {
  projects.withProjectDb(projectId, (db) =>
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
        mediaPath: string | null;
        imageDigest: string | null;
        workspaceDigest: string;
      };
      if (
        digest(projects.openProject(projectId)) !== after.workspaceDigest ||
        hasReferences(db, after.assetId)
      ) {
        throw new Error("作品或素材引用已变化，不能自动撤销，请人工核对。");
      }
      if (
        after.mediaPath &&
        hashConfinedFile(projects.resolveProjectDir(projectId)!, after.mediaPath) !==
          after.imageDigest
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
      const now = new Date().toISOString();
      db.run("UPDATE projects SET updated_at = ? WHERE id = ?", now, projectId);
      db.run(
        "UPDATE mcp_change_reviews SET status = 'undone', updated_at = ? WHERE id = ? AND status = 'applied'",
        now,
        changeId,
      );
      audit(db, projectId, changeId, "undone", {
        assetId: after.assetId,
        retainedMediaPath: after.mediaPath,
        note: "未删除磁盘文件",
      });
    }),
  );
}
