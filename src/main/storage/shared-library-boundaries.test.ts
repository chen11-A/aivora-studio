import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { proposeMcpSharedImport } from "../mcp/mcp-shared-review";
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

  it("records provenance and undoes by removing ONLY the newly created file when its SHA-256 is unchanged", () => {
    const f = makeFixture();

    // First import + clean undo (file hash unchanged -> file deleted)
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
    expect(undo1.deletedFile).toBe(true);
    expect(existsSync(file1)).toBe(false);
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
