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
import { ProjectStore } from "./project-store";
import { SharedAssetLibrary } from "./shared-asset-library";

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082",
  "hex",
);

const tempDirs: string[] = [];

function makeRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "aivora-r58-shared-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("R58 SharedAssetLibrary safety & roundtrip", () => {
  it("supports saveFromProject -> list -> importIntoProject -> delete roundtrip with SHA-256 verification", () => {
    const root = makeRoot();
    const store = new ProjectStore(root);
    const lib = new SharedAssetLibrary(store);
    try {
      const wsA = store.createProject({ name: "第一季", aspectRatio: "16:9" });
      const wsB = store.createProject({ name: "第二季", aspectRatio: "16:9" });
      const charA = store.createAsset({
        projectId: wsA.project.id,
        kind: "character",
        name: "林晚",
        description: "黑色风衣",
      });
      const pngSrc = path.join(root, "linwan.png");
      writeFileSync(pngSrc, TINY_PNG);
      store.importAssetImageFromPath({
        projectId: wsA.project.id,
        assetId: charA.id,
        sourceFilePath: pngSrc,
      });

      const saved = lib.saveFromProject({
        projectId: wsA.project.id,
        assetId: charA.id,
        tags: ["主角", "第一季"],
      });
      expect(saved.item.name).toBe("林晚");
      expect(saved.item.mediaSha256).toBe(createHash("sha256").update(TINY_PNG).digest("hex"));
      expect(saved.item.previewDataUrl).toMatch(/^data:image\/png;base64,/);

      const listed = lib.list();
      expect(listed).toHaveLength(1);
      expect(listed[0]!.id).toBe(saved.item.id);
      expect(listed[0]!.previewDataUrl).toBe(saved.item.previewDataUrl);

      const imported = lib.importIntoProject({
        projectId: wsB.project.id,
        sharedAssetId: saved.item.id,
      });
      const importedChar = imported.workspace.assets.find((a) => a.id === imported.assetId)!;
      expect(importedChar.name).toBe("林晚");
      expect(importedChar.lockedRef).toBe(true);
      expect(importedChar.mediaSha256).toBe(saved.item.mediaSha256);
      expect(existsSync(path.join(wsB.dirPath, importedChar.mediaPath!))).toBe(true);

      expect(lib.delete(saved.item.id)).toEqual({ ok: true, message: "已从共享资产库移除" });
      expect(lib.list()).toHaveLength(0);
      expect(lib.delete("missing-id")).toEqual({ ok: false, message: "未找到该共享资产" });
    } finally {
      store.closeAll();
    }
  });

  it("rejects SHA-256 mismatch on import and clears unsafe preview in list", () => {
    const root = makeRoot();
    const store = new ProjectStore(root);
    const lib = new SharedAssetLibrary(store);
    try {
      const wsA = store.createProject({ name: "源作品", aspectRatio: "16:9" });
      const wsB = store.createProject({ name: "目标作品", aspectRatio: "16:9" });
      const prop = store.createAsset({ projectId: wsA.project.id, kind: "prop", name: "怀表" });
      const pngSrc = path.join(root, "watch.png");
      writeFileSync(pngSrc, TINY_PNG);
      store.importAssetImageFromPath({ projectId: wsA.project.id, assetId: prop.id, sourceFilePath: pngSrc });

      const saved = lib.saveFromProject({ projectId: wsA.project.id, assetId: prop.id });
      const libFile = path.join(root, ".aivora-shared-library", saved.item.mediaRelPath!);
      writeFileSync(libFile, Buffer.from("tampered-bytes"));

      const listed = lib.list();
      expect(listed).toHaveLength(1);
      expect(listed[0]!.previewDataUrl).toBeNull();

      expect(() =>
        lib.importIntoProject({ projectId: wsB.project.id, sharedAssetId: saved.item.id }),
      ).toThrow(/SHA-256|魔数/);
    } finally {
      store.closeAll();
    }
  });

  it("rejects hardlinked library.json, hardlinked media, and symlinked library files", () => {
    const root = makeRoot();
    const store = new ProjectStore(root);
    const lib = new SharedAssetLibrary(store);
    try {
      const wsA = store.createProject({ name: "硬链接测试源", aspectRatio: "16:9" });
      const wsB = store.createProject({ name: "硬链接测试目标", aspectRatio: "16:9" });
      const scene = store.createAsset({ projectId: wsA.project.id, kind: "scene", name: "书店" });
      const pngSrc = path.join(root, "shop.png");
      writeFileSync(pngSrc, TINY_PNG);
      store.importAssetImageFromPath({ projectId: wsA.project.id, assetId: scene.id, sourceFilePath: pngSrc });

      const saved = lib.saveFromProject({ projectId: wsA.project.id, assetId: scene.id });
      const libRoot = path.join(root, ".aivora-shared-library");
      const libMedia = path.join(libRoot, saved.item.mediaRelPath!);
      const extraHardLink = path.join(root, "media-hardlink.png");
      linkSync(libMedia, extraHardLink);

      // Hardlinked media (nlink > 1) must not be trusted for preview or import
      expect(lib.list()[0]!.previewDataUrl).toBeNull();
      expect(() =>
        lib.importIntoProject({ projectId: wsB.project.id, sharedAssetId: saved.item.id }),
      ).toThrow(/硬链接|符号链接/);
      rmSync(extraHardLink);

      // Hardlinked library.json (nlink > 1) must be rejected completely
      const manifestPath = path.join(libRoot, "library.json");
      const manifestLink = path.join(root, "manifest-hardlink.json");
      linkSync(manifestPath, manifestLink);
      expect(() => lib.list()).toThrow(/硬链接|符号链接/);
      expect(() => lib.delete(saved.item.id)).toThrow(/硬链接|符号链接/);
      rmSync(manifestLink);

      // Symlinked library.json must be rejected if OS permits creating symlinks
      const backupManifest = readFileSync(manifestPath);
      const outside = path.join(root, "outside.json");
      writeFileSync(outside, backupManifest);
      rmSync(manifestPath);
      let symlinkCreated = false;
      try {
        symlinkSync(outside, manifestPath);
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode / elevated privilege may disallow file symlinks
      }
      if (symlinkCreated) {
        expect(() => lib.list()).toThrow(/符号链接|硬链接/);
      }

      // Symlinked .aivora-shared-library directory (or junction) must be rejected
      const root2 = makeRoot();
      const realOutsideDir = path.join(root2, "outside-lib");
      mkdirSync(path.join(realOutsideDir, "assets"), { recursive: true });
      const libDir2 = path.join(root2, ".aivora-shared-library");
      let dirLinkCreated = false;
      try {
        symlinkSync(realOutsideDir, libDir2, "junction");
        dirLinkCreated = true;
      } catch {
        // ignore if disallowed
      }
      if (dirLinkCreated) {
        const store2 = new ProjectStore(root2);
        const lib2 = new SharedAssetLibrary(store2);
        try {
          expect(() => lib2.list()).toThrow(/链接|路径/);
        } finally {
          store2.closeAll();
        }
      }
    } finally {
      store.closeAll();
    }
  });
});
