import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "./project-store";
import { SharedAssetLibrary } from "./shared-asset-library";
import { proposeMcpSharedImport } from "../mcp/mcp-shared-review";

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-shared-boundary-")), projects = new ProjectStore(root);
  const source = projects.createProject({ name: "来源", aspectRatio: "16:9" }), target = projects.createProject({ name: "目标", aspectRatio: "16:9" });
  const asset = projects.createAsset({ projectId: source.project.id, kind: "character", name: "同名角色", description: "新来源" });
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aFoAAAAASUVORK5CYII=", "base64"), sha = createHash("sha256").update(bytes).digest("hex"), rel = "assets/source.png";
  writeFileSync(path.join(source.dirPath, rel), bytes);
  projects.withProjectDb(source.project.id, (db) => db.run("UPDATE assets SET media_path = ?, media_sha256 = ? WHERE id = ?", rel, sha, asset.id));
  const library = new SharedAssetLibrary(projects), libRoot = path.join(root, ".aivora-shared-library"); mkdirSync(path.join(libRoot, "assets"), { recursive: true });
  const item = { id: "fixture", kind: "character" as const, name: "同名角色", description: "新来源", lightingNotes: "", voiceId: null, mediaRelPath: "assets/shared.png", mediaSha256: sha, sourceProjectName: "来源", tags: [], savedAt: "2026-01-01" };
  writeFileSync(path.join(libRoot, item.mediaRelPath), bytes); writeFileSync(path.join(libRoot, "library.json"), JSON.stringify([item]));
  return { root, projects, source, target, library, item, bytes, file: path.join(libRoot, item.mediaRelPath) };
}

it("does not overwrite a same-name asset when the author merely imports a shared item", () => {
  const f = fixture();
  try {
    const old = f.projects.createAsset({ projectId: f.target.project.id, kind: "character", name: "同名角色", description: "原作品资产" });
    expect(() => f.library.importIntoProject({ projectId: f.target.project.id, sharedAssetId: f.item.id })).toThrow(/预览|确认/);
    expect(() => proposeMcpSharedImport(f.projects, f.target.project.id, "desktop:test", f.item.id, undefined)).toThrow(/同名/);
    expect(f.projects.openProject(f.target.project.id).assets.find((a) => a.id === old.id)?.description).toBe("原作品资产");
  } finally { f.projects.closeAll(); rmSync(f.root, { recursive: true, force: true }); }
});

it("rejects a shared file that differs from the manifest or is hard-linked", () => {
  const f = fixture();
  try {
    writeFileSync(f.file, Buffer.from("changed"));
    expect(() => proposeMcpSharedImport(f.projects, f.target.project.id, "desktop:test", f.item.id, undefined)).toThrow(/摘要|图片|变化|安全/);
    writeFileSync(f.file, f.bytes);
    const alias = path.join(f.root, "hardlink.png"); linkSync(f.file, alias);
    expect(() => proposeMcpSharedImport(f.projects, f.target.project.id, "desktop:test", f.item.id, undefined)).toThrow(/链接|安全/);
  } finally { f.projects.closeAll(); rmSync(f.root, { recursive: true, force: true }); }
});

it("does not write through a shared-library manifest hardlink", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-shared-manifest-")), projects = new ProjectStore(root);
  try {
    const ws = projects.createProject({ name: "来源", aspectRatio: "16:9" }), asset = projects.createAsset({ projectId: ws.project.id, kind: "prop", name: "旧道具" });
    const outside = path.join(root, "external.json"), library = path.join(root, ".aivora-shared-library");
    writeFileSync(outside, "[]"); mkdirSync(path.join(library, "assets"), { recursive: true }); linkSync(outside, path.join(library, "library.json"));
    expect(() => new SharedAssetLibrary(projects).saveFromProject({ projectId: ws.project.id, assetId: asset.id })).toThrow(/共享|安全|链接/);
    expect(readFileSync(outside, "utf8")).toBe("[]");
  } finally { projects.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
