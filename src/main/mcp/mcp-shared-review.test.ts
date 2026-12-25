import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { LocalMcpServer } from "./local-mcp-server";
import { listSafeDesktopSharedAssets } from "./mcp-shared-review";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aFoAAAAASUVORK5CYII=",
  "base64",
);
const TINY_PNG_SHA = createHash("sha256").update(TINY_PNG).digest("hex");

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("R50/R58 MCP shared image adoption, non-overwrite & safe undo", () => {
  it("re-enables verified shared image adoption via temp+SHA+COPYFILE_EXCL, never overwrites colliding files, and undoes safely", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-mcp-shared-v33-"));
    tempDirs.push(root);
    const projects = new ProjectStore(root);
    const server = new LocalMcpServer(projects);
    cleanups.push(async () => {
      await server.stop();
      projects.closeAll();
    });

    const source = projects.createProject({ name: "源作品", aspectRatio: "16:9" });
    const target = projects.createProject({ name: "目标作品", aspectRatio: "16:9" });
    const libRoot = path.join(root, ".aivora-shared-library");
    mkdirSync(path.join(libRoot, "assets"), { recursive: true });
    const shared = {
      id: "fixture-img",
      kind: "character",
      name: "共享主角",
      description: "仅作者预览的描述",
      lightingNotes: "冷光侧逆",
      voiceId: "voice_old",
      mediaRelPath: "assets/shared.png",
      mediaSha256: TINY_PNG_SHA,
      sourceProjectName: source.project.name,
      tags: ["主角"],
      savedAt: "2026-01-01",
    };
    const sharedFile = path.join(libRoot, shared.mediaRelPath);
    writeFileSync(sharedFile, TINY_PNG);
    writeFileSync(path.join(libRoot, "library.json"), JSON.stringify([shared]));

    // Safe desktop listing should report image ready for exclusive import
    const desktopList = listSafeDesktopSharedAssets(projects);
    expect(desktopList).toHaveLength(1);
    expect(desktopList[0]!.previewDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(desktopList[0]!.safetyMessage).toContain("独占写入");

    const status = await server.start(0, target.project.id, true);
    const call = async (name: string, args: Record<string, unknown>) =>
      (await (
        await fetch(status.endpointUrl!, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${status.token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        })
      ).json()) as {
        result?: { content: Array<{ text: string }> };
        error?: { message: string };
      };

    // Pre-occupy target/assets/<sha16>.png with existing bytes to prove MCP NEVER overwrites!
    const preferredFileName = `${TINY_PNG_SHA.slice(0, 16)}.png`;
    const collidingAbs = path.join(target.dirPath, "assets", preferredFileName);
    const sentinel = Buffer.from("EXISTING-FILE-IN-TARGET-PROJECT");
    writeFileSync(collidingAbs, sentinel);

    // 1. Propose + apply verified shared image import
    const proposed = await call("import_shared_asset_to_project", {
      projectId: target.project.id,
      sharedAssetId: shared.id,
      targetName: "安全导入主角",
    });
    expect(proposed.error).toBeUndefined();
    const changeId = (JSON.parse(proposed.result!.content[0]!.text) as { id: string }).id;
    expect(server.sharedThumbnail(target.project.id, changeId)).toMatch(/^data:image\/png;base64,/);

    server.applyChange(target.project.id, changeId);

    const imported = projects
      .openProject(target.project.id)
      .assets.find((a) => a.name === "安全导入主角")!;
    expect(imported).toBeDefined();
    expect(imported.lockedRef).toBe(true);
    expect(imported.voiceId).toBeNull();
    expect(imported.mediaSha256).toBe(TINY_PNG_SHA);
    expect(imported.mediaPath).toBeTruthy();
    // Colliding filename was NOT overwritten!
    expect(imported.mediaPath).not.toBe(`assets/${preferredFileName}`);
    expect(readFileSync(collidingAbs)).toEqual(sentinel);
    // Newly created file matches SHA-256 and shared source is untouched
    const createdAbs = path.join(target.dirPath, imported.mediaPath!);
    expect(existsSync(createdAbs)).toBe(true);
    expect(createHash("sha256").update(readFileSync(createdAbs)).digest("hex")).toBe(TINY_PNG_SHA);
    expect(readFileSync(sharedFile)).toEqual(TINY_PNG);

    // 2. Undo removes asset AND newly created file (since hash is unchanged), while keeping sentinel!
    server.undoChange(target.project.id, changeId);
    expect(projects.openProject(target.project.id).assets.some((a) => a.id === imported.id)).toBe(false);
    expect(existsSync(createdAbs)).toBe(false);
    expect(readFileSync(collidingAbs)).toEqual(sentinel);
    expect(readFileSync(sharedFile)).toEqual(TINY_PNG);

    // 3. Re-import, then modify imported file -> undo MUST refuse and keep modified file!
    const proposed2 = await call("import_shared_asset_to_project", {
      projectId: target.project.id,
      sharedAssetId: shared.id,
      targetName: "修改后防误删主角",
    });
    const changeId2 = (JSON.parse(proposed2.result!.content[0]!.text) as { id: string }).id;
    server.applyChange(target.project.id, changeId2);
    const imported2 = projects
      .openProject(target.project.id)
      .assets.find((a) => a.name === "修改后防误删主角")!;
    const createdAbs2 = path.join(target.dirPath, imported2.mediaPath!);
    writeFileSync(createdAbs2, Buffer.from("modified-by-user"));
    expect(() => server.undoChange(target.project.id, changeId2)).toThrow(/已变化/);
    expect(existsSync(createdAbs2)).toBe(true);
    expect(readFileSync(createdAbs2, "utf8")).toBe("modified-by-user");
  });

  it("blocks hardlinks, source replacement, SHA tampering, and target assets/ junction on MCP image adoption", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-mcp-shared-sec-"));
    tempDirs.push(root);
    const projects = new ProjectStore(root);
    const server = new LocalMcpServer(projects);
    cleanups.push(async () => {
      await server.stop();
      projects.closeAll();
    });

    const target = projects.createProject({ name: "边界目标", aspectRatio: "16:9" });
    const libRoot = path.join(root, ".aivora-shared-library");
    mkdirSync(path.join(libRoot, "assets"), { recursive: true });
    const shared = {
      id: "fixture-sec",
      kind: "prop",
      name: "怀表",
      description: "古铜怀表",
      lightingNotes: "",
      voiceId: null,
      mediaRelPath: "assets/watch.png",
      mediaSha256: TINY_PNG_SHA,
      sourceProjectName: "源",
      tags: [],
      savedAt: "2026-01-01",
    };
    const sharedFile = path.join(libRoot, shared.mediaRelPath);
    writeFileSync(sharedFile, TINY_PNG);
    writeFileSync(path.join(libRoot, "library.json"), JSON.stringify([shared]));

    const status = await server.start(0, target.project.id, true);
    const call = async (name: string, args: Record<string, unknown>) =>
      (await (
        await fetch(status.endpointUrl!, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${status.token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        })
      ).json()) as {
        result?: { content: Array<{ text: string }> };
        error?: { message: string };
      };

    // 1. Hardlink on shared media rejected
    const hardlink = path.join(root, "extra-hl.png");
    linkSync(sharedFile, hardlink);
    expect(
      (
        await call("import_shared_asset_to_project", {
          projectId: target.project.id,
          sharedAssetId: shared.id,
        })
      ).error?.message,
    ).toMatch(/链接/);
    unlinkSync(hardlink);

    // 2. Source replaced between propose and apply rejected
    const p1 = await call("import_shared_asset_to_project", {
      projectId: target.project.id,
      sharedAssetId: shared.id,
      targetName: "怀表1",
    });
    const id1 = (JSON.parse(p1.result!.content[0]!.text) as { id: string }).id;
    renameSync(sharedFile, `${sharedFile}.bak`);
    writeFileSync(sharedFile, TINY_PNG);
    expect(() => server.applyChange(target.project.id, id1)).toThrow(/替换|变化/);

    // 3. Target project assets/ junction rejected without writing outside
    const p2 = await call("import_shared_asset_to_project", {
      projectId: target.project.id,
      sharedAssetId: shared.id,
      targetName: "怀表2",
    });
    const id2 = (JSON.parse(p2.result!.content[0]!.text) as { id: string }).id;
    const outsideDir = path.join(root, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    const targetAssets = path.join(target.dirPath, "assets");
    rmSync(targetAssets, { recursive: true, force: true });
    let junctionCreated = false;
    try {
      symlinkSync(outsideDir, targetAssets, "junction");
      junctionCreated = true;
    } catch {
      /* ignore if disallowed */
    }
    if (junctionCreated) {
      expect(() => server.applyChange(target.project.id, id2)).toThrow(/链接|junction|路径/);
      expect(existsSync(path.join(outsideDir, `${TINY_PNG_SHA.slice(0, 16)}.png`))).toBe(false);
    }
  });
});
