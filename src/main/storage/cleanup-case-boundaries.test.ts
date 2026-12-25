import { existsSync, linkSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "./project-store";
import { spawnSync } from "node:child_process";

it("protects Windows case and separator aliases, hardlinks, and changed confirmation paths", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cleanup-case-")); const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "cleanup", aspectRatio: "16:9" });
    const dir = path.join(ws.dirPath, "assets");
    const voice = path.join(dir, "片段Ä.wav"), orphan = path.join(dir, "case-temp.wav"), linked = path.join(dir, "linked.wav");
    writeFileSync(voice, "voice"); writeFileSync(orphan, "orphan"); writeFileSync(path.join(root, "external-hardlink"), "hardlink");
    linkSync(path.join(root, "external-hardlink"), linked);
    const ref = process.platform === "win32" ? "ASSETS\\片段ä.WAV" : "assets/片段Ä.wav";
    store.withProjectDb(ws.project.id, (db) => db.run("INSERT INTO assets (id, project_id, kind, name, media_path, updated_at) VALUES ('case-asset', ?, 'character', '测试', ?, ?)", ws.project.id, ref, new Date().toISOString()));
    const preview = store.cleanUnreferencedAssets(ws.project.id, undefined, true);
    expect(preview.candidates.some((item) => item.path.includes("片段"))).toBe(false);
    expect(preview.candidates.some((item) => item.path.endsWith("linked.wav"))).toBe(false);
    const selected = preview.candidates.filter((item) => item.path.endsWith("case-temp.wav"));
    expect(selected).toHaveLength(1);
    const renamed = path.join(dir, "CASE-TEMP.WAV");
    renameSync(orphan, path.join(dir, "intermediate.wav")); renameSync(path.join(dir, "intermediate.wav"), renamed);
    const renameRes = store.cleanUnreferencedAssets(ws.project.id, selected);
    expect(renameRes.removedFiles).toBe(0);
    expect(renameRes.skipped).toBe(1);
    expect(existsSync(renamed)).toBe(true); expect(existsSync(voice)).toBe(true); expect(existsSync(linked)).toBe(true);
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
});

it("fails closed when a referenced file cannot be resolved", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cleanup-missing-ref-")); const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "cleanup", aspectRatio: "16:9" });
    const orphan = path.join(ws.dirPath, "assets", "keep.wav"); writeFileSync(orphan, "keep");
    store.withProjectDb(ws.project.id, (db) => db.run("INSERT INTO assets (id, project_id, kind, name, media_path, updated_at) VALUES ('missing-ref', ?, 'character', '测试', 'assets/missing.wav', ?)", ws.project.id, new Date().toISOString()));
    expect(() => store.cleanUnreferencedAssets(ws.project.id, undefined, true)).toThrow("无法确认素材引用");
    expect(existsSync(orphan)).toBe(true);
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
});

it("protects the physical target of a referenced symbolic link where creation is supported", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cleanup-symlink-")); const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "cleanup", aspectRatio: "16:9" });
    const target = path.join(ws.dirPath, "assets", "target.wav"), alias = path.join(ws.dirPath, "assets", "alias.wav");
    writeFileSync(target, "target");
    try { symlinkSync(target, alias, "file"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") return; throw error; }
    store.withProjectDb(ws.project.id, (db) => db.run("INSERT INTO assets (id, project_id, kind, name, media_path, updated_at) VALUES ('symlink-ref', ?, 'character', '测试', 'assets/alias.wav', ?)", ws.project.id, new Date().toISOString()));
    const preview = store.cleanUnreferencedAssets(ws.project.id, undefined, true);
    expect(preview.candidates.some((item) => item.path.endsWith("target.wav") || item.path.endsWith("alias.wav"))).toBe(false);
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
});

it("does not quarantine a different file with the same path and bytes after preview", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cleanup-replace-")); const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "cleanup", aspectRatio: "16:9" });
    const file = path.join(ws.dirPath, "assets", "replace.wav"), replacement = path.join(root, "replacement.wav");
    writeFileSync(file, "same bytes"); writeFileSync(replacement, "same bytes");
    const selected = store.cleanUnreferencedAssets(ws.project.id, undefined, true).candidates.filter((item) => item.path.endsWith("replace.wav"));
    expect(selected).toHaveLength(1); expect(selected[0]!.fileIdentity).toBeTruthy();
    const swap = spawnSync(process.execPath, ["-e", "const fs=require('node:fs');fs.renameSync(process.argv[1],process.argv[2]);fs.renameSync(process.argv[3],process.argv[1]);", file, path.join(root, "original.wav"), replacement], { encoding: "utf8", timeout: 10000 });
    expect(swap.status, swap.stderr).toBe(0);
    const swapRes = store.cleanUnreferencedAssets(ws.project.id, selected);
    expect(swapRes.removedFiles).toBe(0);
    expect(swapRes.skipped).toBe(1);
    expect(existsSync(file)).toBe(true);
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
