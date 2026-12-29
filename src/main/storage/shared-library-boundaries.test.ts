import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyMcpSharedImport, proposeMcpSharedImport, undoMcpSharedImport } from "../mcp/mcp-shared-review";
import { ProjectStore } from "./project-store";
import { SharedAssetLibrary } from "./shared-asset-library";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aFoAAAAASUVORK5CYII=",
  "base64",
);
const TINY_PNG_SHA = createHash("sha256").update(TINY_PNG).digest("hex");

const tempDirs: string[] = [];
const stores: ProjectStore[] = [];

function makeFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-r58-boundaries-"));
  tempDirs.push(root);
  const projects = new ProjectStore(root);
  stores.push(projects);
  const source = projects.createProject({ name: "来源", aspectRatio: "16:9" });
  const target = projects.createProject({ name: "目标", aspectRatio: "16:9" });
  const asset = projects.createAsset({
    projectId: source.project.id,
    kind: "character",
    name: "同名角色",
    description: "新来源描述",
  });
  const rel = "assets/source.png";
  writeFileSync(path.join(source.dirPath, rel), TINY_PNG);
  projects.withProjectDb(source.project.id, (db) =>
    db.run(
      "UPDATE assets SET media_path = ?, media_sha256 = ? WHERE id = ?",
      rel,
      TINY_PNG_SHA,
      asset.id,
    ),
  );
  const library = new SharedAssetLibrary(projects);
  const libRoot = path.join(root, ".aivora-shared-library");
  mkdirSync(path.join(libRoot, "assets"), { recursive: true });
  const item = {
    id: "fixture",
    kind: "character" as const,
    name: "同名角色",
    description: "新来源描述",
    lightingNotes: "冷调窗光",
    voiceId: null,
    mediaRelPath: "assets/shared.png",
    mediaSha256: TINY_PNG_SHA,
    sourceProjectName: "来源",
    tags: ["测试"],
    savedAt: "2026-01-01",
  };
  const sharedFile = path.join(libRoot, item.mediaRelPath);
  writeFileSync(sharedFile, TINY_PNG);
  writeFileSync(path.join(libRoot, "library.json"), JSON.stringify([item]));
  return { root, projects, source, target, library, item, sharedFile };
}

afterEach(() => {
  while (stores.length > 0) stores.pop()!.closeAll();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("R58 shared asset library boundary protections, non-overwriting import & undo", () => {
  it("never overwrites an existing same-name project asset or an existing same-name file on disk", () => {
    const f = makeFixture();
    const oldAsset = f.projects.createAsset({
      projectId: f.target.project.id,
      kind: "character",
      name: "同名角色",
      description: "原作品资产",
    });

    // Pre-occupy the exact preferred filename in target/assets/ with unrelated bytes!
    const preferredFileName = `${TINY_PNG_SHA.slice(0, 16)}.png`;
    const preExistingAbs = path.join(f.target.dirPath, "assets", preferredFileName);
    const sentinelBytes = Buffer.from("PRE-EXISTING-TARGET-FILE-MUST-NOT-BE-OVERWRITTEN");
    writeFileSync(preExistingAbs, sentinelBytes);

    // 1. conflictPolicy: "reject" blocks same-name asset cleanly
    expect(() =>
      f.library.importIntoProject({
        projectId: f.target.project.id,
        sharedAssetId: f.item.id,
        conflictPolicy: "reject",
      }),
    ).toThrow(/同名|不会覆盖/);

    // 2. MCP proposal also blocks same-name asset
    expect(() =>
      proposeMcpSharedImport(f.projects, f.target.project.id, "desktop:test", f.item.id, undefined),
    ).toThrow(/同名/);

    // 3. Default desktop safe import creates hash-suffixed asset AND hash-suffixed file without overwriting either!
    const imported = f.library.importIntoProject({
      projectId: f.target.project.id,
      sharedAssetId: f.item.id,
    });
    expect(imported.renamed).toBe(true);
    expect(imported.assetId).not.toBe(oldAsset.id);
    expect(imported.destRelPath).toBeTruthy();
    expect(imported.destRelPath).not.toBe(`assets/${preferredFileName}`);

    // Verify existing DB asset is 100% untouched
    const reloadedOld = f.projects.openProject(f.target.project.id).assets.find((a) => a.id === oldAsset.id)!;
    expect(reloadedOld.description).toBe("原作品资产");

    // Verify existing disk file is 100% untouched byte-for-byte
    expect(readFileSync(preExistingAbs)).toEqual(sentinelBytes);

    // Verify newly created file has exact verified SHA-256 and shared source is unchanged
    const createdAbs = path.join(f.target.dirPath, imported.destRelPath!);
    expect(existsSync(createdAbs)).toBe(true);
    expect(createHash("sha256").update(readFileSync(createdAbs)).digest("hex")).toBe(TINY_PNG_SHA);
    expect(readFileSync(f.sharedFile)).toEqual(TINY_PNG);
  });

  it("records provenance, keeps files on undo and refuses to remove referenced assets", () => {
    const f = makeFixture();

    // A matching hash is insufficient to prove ownership.
    const imp1 = f.library.importIntoProject({
      projectId: f.target.project.id,
      sharedAssetId: f.item.id,
      targetName: "可撤销角色",
    });
    const file1 = path.join(f.target.dirPath, imp1.destRelPath!);
    expect(existsSync(file1)).toBe(true);

    const history = f.library.listImports(f.target.project.id);
    expect(history).toHaveLength(1);
    expect(history[0]!.sharedAssetId).toBe(f.item.id);
    expect(history[0]!.sourceSha256).toBe(TINY_PNG_SHA);
    expect(history[0]!.destCreated).toBe(true);

    const undo1 = f.library.undoImport({
      projectId: f.target.project.id,
      importId: imp1.importId,
    });
    expect(undo1.deletedFile).toBe(false);
    expect(undo1.retainedFileReason).toContain("保留磁盘文件");
    expect(readFileSync(file1)).toEqual(TINY_PNG);
    expect(undo1.workspace.assets.some((a) => a.id === imp1.assetId)).toBe(false);
    expect(readFileSync(f.sharedFile)).toEqual(TINY_PNG);

    // Second import -> modify target file on disk -> undo MUST NOT delete the modified file!
    const imp2 = f.library.importIntoProject({
      projectId: f.target.project.id,
      sharedAssetId: f.item.id,
      targetName: "文件被修改角色",
    });
    const file2 = path.join(f.target.dirPath, imp2.destRelPath!);
    writeFileSync(file2, Buffer.from("user-edited-after-import"));
    const undo2 = f.library.undoImport({
      projectId: f.target.project.id,
      importId: imp2.importId,
    });
    expect(undo2.deletedFile).toBe(false);
    expect(undo2.retainedFileReason).toContain("哈希");
    expect(existsSync(file2)).toBe(true);
    expect(readFileSync(file2, "utf8")).toBe("user-edited-after-import");

    // Third import -> reference asset in a shot -> undo MUST be rejected!
    const imp3 = f.library.importIntoProject({
      projectId: f.target.project.id,
      sharedAssetId: f.item.id,
      targetName: "已引用角色",
    });
    f.projects.updateShot({
      projectId: f.target.project.id,
      shotId: f.target.shots[0]!.id,
      characterAssetIds: [imp3.assetId],
    });
    expect(() =>
      f.library.undoImport({ projectId: f.target.project.id, importId: imp3.importId }),
    ).toThrow(/引用/);
  });

  it.each(["desktop", "mcp"])("keeps a same-byte replacement across reopen and records the actual %s undo", (origin) => {
    const f = makeFixture();
    const projectId = f.target.project.id;
    const session = "authorized-shared-session";
    const proposal = origin === "mcp" ? proposeMcpSharedImport(f.projects, projectId, session, f.item.id, "new") : null;
    if (proposal) {
      expect(proposal.preview.notice).toContain("保留磁盘文件");
      applyMcpSharedImport(f.projects, projectId, session, proposal.id);
    } else {
      f.library.importIntoProject({ projectId, sharedAssetId: f.item.id, targetName: "new" });
    }
    const entry = f.library.listImports(projectId)[0]!;
    expect(entry.origin).toBe(origin);
    const file = path.join(f.target.dirPath, entry.destRelPath!);
    const backup = file + ".original";
    f.projects.closeAll();
    renameSync(file, backup);
    writeFileSync(file, TINY_PNG);
    const replacement = statSync(file, { bigint: true }).ino;
    expect(replacement).not.toBe(statSync(backup, { bigint: true }).ino);
    const desktopUndo = () => f.library.undoImport({ projectId, importId: entry.id });
    if (proposal) {
      expect(desktopUndo).toThrow(/原导入入口/);
      undoMcpSharedImport(f.projects, projectId, proposal.id);
    } else {
      expect(desktopUndo()).toMatchObject({ deletedFile: false });
    }
    f.projects.closeAll();
    expect(f.library.listImports(projectId)[0]).toMatchObject({
      status: "undone", message: expect.stringContaining("保留磁盘文件"),
    });
    expect(f.projects.openProject(projectId).assets.some((asset) => asset.id === entry.assetId)).toBe(false);
    expect(statSync(file, { bigint: true }).ino).toBe(replacement);
    for (const kept of [file, backup, f.sharedFile]) expect(readFileSync(kept)).toEqual(TINY_PNG);
    if (proposal) {
      const audit = f.projects.withProjectDb(projectId, (db) =>
        db.get<{ details_json: string }>("SELECT details_json FROM mcp_change_audit WHERE change_id = ? AND action = 'undone'", proposal.id),
      );
      expect(JSON.parse(audit!.details_json)).toMatchObject({
        retainedMediaPath: entry.destRelPath, deletedMediaPath: null, note: expect.stringContaining("保留磁盘文件"),
      });
    }
  });

  it.each(["desktop", "mcp"])("rolls back the %s database transaction without unlinking a replacement or claiming success", (origin) => {
    const f = makeFixture();
    const projectId = f.target.project.id;
    const session = "authorized-shared-session";
    const proposal = origin === "mcp" ? proposeMcpSharedImport(f.projects, projectId, session, f.item.id, "new") : null;
    const file = path.join(f.target.dirPath, "assets", TINY_PNG_SHA.slice(0, 16) + ".png");
    const backup = file + ".original";
    const db = f.projects.withProjectDb(projectId, (connection) => connection);
    const run = db.run.bind(db);
    const spy = vi.spyOn(db, "run").mockImplementation((sql, ...args) => {
      if (sql.includes("INSERT INTO shared_library_import_journal")) {
        renameSync(file, backup);
        writeFileSync(file, TINY_PNG);
        throw new Error("simulated journal failure");
      }
      return run(sql, ...args);
    });
    try {
      expect(() => proposal
        ? applyMcpSharedImport(f.projects, projectId, session, proposal.id)
        : f.library.importIntoProject({ projectId, sharedAssetId: f.item.id, targetName: "new" }),
      ).toThrow(/simulated journal failure.*未自动删除.*assets/);
    } finally {
      spy.mockRestore();
    }
    f.projects.closeAll();
    expect(f.library.listImports(projectId)).toHaveLength(0);
    expect(f.projects.openProject(projectId).assets.some((asset) => asset.name === "new")).toBe(false);
    for (const kept of [file, backup, f.sharedFile]) expect(readFileSync(kept)).toEqual(TINY_PNG);
    if (proposal) {
      f.projects.withProjectDb(projectId, (conn) => {
        expect(conn.get("SELECT status FROM mcp_change_reviews WHERE id = ?", proposal.id)).toEqual({ status: "pending" });
        expect(conn.all("SELECT action FROM mcp_change_audit WHERE change_id = ?", proposal.id)).toEqual([{ action: "proposed" }]);
      });
    }
  });

  it("keeps an older import's file when another asset still references the same path", () => {
    const f = makeFixture();
    const projectId = f.target.project.id;
    const imp = f.library.importIntoProject({ projectId, sharedAssetId: f.item.id });
    const other = f.projects.createAsset({ projectId, kind: "prop", name: "同图引用" });
    f.projects.withProjectDb(projectId, (db) => {
      db.run("UPDATE assets SET media_path = ?, media_sha256 = ? WHERE id = ?", imp.destRelPath, TINY_PNG_SHA, other.id);
      db.run("UPDATE shared_library_import_journal SET source_sha256 = NULL WHERE id = ?", imp.importId);
    });
    f.projects.closeAll();
    const result = f.library.undoImport({ projectId, importId: imp.importId });
    expect(result.deletedFile).toBe(false);
    expect(result.workspace.assets.find((asset) => asset.id === other.id)?.mediaPath).toBe(imp.destRelPath);
    expect(readFileSync(path.join(f.target.dirPath, imp.destRelPath!))).toEqual(TINY_PNG);
  });

  it("rejects hardlinked manifest, hardlinked media, SHA mismatch, path traversal, and target assets/ junction", () => {
    const f = makeFixture();

    // 1. SHA mismatch rejected
    writeFileSync(f.sharedFile, Buffer.from("tampered-image"));
    expect(() =>
      f.library.importIntoProject({ projectId: f.target.project.id, sharedAssetId: f.item.id }),
    ).toThrow(/SHA-256|魔数/);
    writeFileSync(f.sharedFile, TINY_PNG);

    // 2. Hardlinked media rejected
    const hardlink = path.join(f.root, "hardlink-media.png");
    linkSync(f.sharedFile, hardlink);
    expect(() =>
      f.library.importIntoProject({ projectId: f.target.project.id, sharedAssetId: f.item.id }),
    ).toThrow(/硬链接|符号链接/);
    rmSync(hardlink);

    // 3. Path traversal in manifest rejected
    const manifestPath = path.join(f.root, ".aivora-shared-library", "library.json");
    const origManifest = readFileSync(manifestPath, "utf8");
    const forged = JSON.parse(origManifest) as Array<Record<string, unknown>>;
    forged[0]!.mediaRelPath = "../outside.png";
    writeFileSync(manifestPath, JSON.stringify(forged));
    expect(() =>
      f.library.importIntoProject({ projectId: f.target.project.id, sharedAssetId: f.item.id }),
    ).toThrow(/越界|路径/);
    writeFileSync(manifestPath, origManifest);

    // 4. Hardlinked library.json rejected on saveFromProject without modifying external file
    const outsideJson = path.join(f.root, "external.json");
    writeFileSync(outsideJson, "[]");
    rmSync(manifestPath);
    linkSync(outsideJson, manifestPath);
    const prop = f.projects.createAsset({ projectId: f.source.project.id, kind: "prop", name: "道具" });
    expect(() =>
      f.library.saveFromProject({ projectId: f.source.project.id, assetId: prop.id }),
    ).toThrow(/链接|安全/);
    expect(readFileSync(outsideJson, "utf8")).toBe("[]");
    rmSync(manifestPath);
    writeFileSync(manifestPath, origManifest);

    // 5. Target project's assets/ replaced with a junction/symlink MUST be rejected!
    const target2 = f.projects.createProject({ name: "目标Junction", aspectRatio: "16:9" });
    const outsideAssets = path.join(f.root, "outside-assets");
    mkdirSync(outsideAssets, { recursive: true });
    const targetAssets = path.join(target2.dirPath, "assets");
    rmSync(targetAssets, { recursive: true, force: true });
    let junctionCreated = false;
    try {
      symlinkSync(outsideAssets, targetAssets, "junction");
      junctionCreated = true;
    } catch {
      /* ignore if OS forbids junction */
    }
    if (junctionCreated) {
      expect(() =>
        f.library.importIntoProject({ projectId: target2.project.id, sharedAssetId: f.item.id }),
      ).toThrow(/链接|junction|路径/);
      expect(existsSync(path.join(outsideAssets, `${TINY_PNG_SHA.slice(0, 16)}.png`))).toBe(false);
    }
  });
});
