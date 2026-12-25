import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "./project-store";

it("previews cleanup and quarantine without moving, deleting or overwriting anything", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cleanup-paused-")); const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "paused", aspectRatio: "16:9" });
    const orphan = path.join(ws.dirPath, "assets", "orphan.wav"), quarantined = path.join(ws.dirPath, ".asset-quarantine", "batch", "recover.wav");
    mkdirSync(path.dirname(quarantined), { recursive: true }); writeFileSync(orphan, "orphan"); writeFileSync(quarantined, "quarantined");
    const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
    const beforeOrphan = digest(orphan), beforeQuarantine = digest(quarantined);
    const preview = store.cleanUnreferencedAssets(ws.project.id, undefined, true);
    expect(preview.candidates.some((item) => item.path.endsWith("orphan.wav"))).toBe(true);
    const items = store.listQuarantinedAssets(ws.project.id);
    expect(items.some((item) => item.name === "recover.wav")).toBe(true);
    expect(() => store.cleanUnreferencedAssets(ws.project.id, preview.candidates)).toThrow("暂不可执行");
    expect(() => store.restoreQuarantinedAssets(ws.project.id, items)).toThrow("暂不可执行");
    expect(digest(orphan)).toBe(beforeOrphan); expect(digest(quarantined)).toBe(beforeQuarantine);
    expect(existsSync(path.join(ws.dirPath, "assets", "recover.wav"))).toBe(false);
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
