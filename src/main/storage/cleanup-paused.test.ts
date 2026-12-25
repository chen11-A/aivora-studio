import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "./project-store";

it("previews without mutating, quarantines verified orphans, and restores without overwriting existing assets", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cleanup-safe-roundtrip-")); const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "safe-cleanup", aspectRatio: "16:9" });
    const orphan = path.join(ws.dirPath, "assets", "orphan.wav");
    const quarantined = path.join(ws.dirPath, ".asset-quarantine", "batch", "recover.wav");
    const existingConflict = path.join(ws.dirPath, "assets", "conflict.wav");
    const quarantinedConflict = path.join(ws.dirPath, ".asset-quarantine", "batch", "conflict.wav");
    mkdirSync(path.dirname(quarantined), { recursive: true });
    writeFileSync(orphan, "orphan");
    writeFileSync(quarantined, "quarantined");
    writeFileSync(existingConflict, "live-asset");
    writeFileSync(quarantinedConflict, "old-quarantined");
    const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
    const beforeOrphan = digest(orphan), beforeQuarantine = digest(quarantined), beforeConflict = digest(existingConflict);

    // 1. Preview leaves all files untouched
    const preview = store.cleanUnreferencedAssets(ws.project.id, undefined, true);
    expect(preview.candidates.some((item) => item.path.endsWith("orphan.wav"))).toBe(true);
    expect(digest(orphan)).toBe(beforeOrphan);

    // 2. Approved cleanup quarantines only approved unchanged orphan
    const orphanOnly = preview.candidates.filter((item) => item.path.endsWith("orphan.wav"));
    const cleanRes = store.cleanUnreferencedAssets(ws.project.id, orphanOnly);
    expect(cleanRes.removedFiles).toBe(1);
    expect(existsSync(orphan)).toBe(false);

    // 3. Restore recovers non-conflicting file and skips conflicting file without overwriting
    const items = store.listQuarantinedAssets(ws.project.id);
    expect(items.some((item) => item.name === "recover.wav" && !item.conflicts)).toBe(true);
    expect(items.some((item) => item.name === "conflict.wav" && item.conflicts)).toBe(true);
    const restoreTargets = items.filter((item) => item.name === "recover.wav" || item.name === "conflict.wav");
    const restoreRes = store.restoreQuarantinedAssets(ws.project.id, restoreTargets);
    expect(restoreRes).toEqual({ restored: 1, skipped: 1 });
    expect(digest(path.join(ws.dirPath, "assets", "recover.wav"))).toBe(beforeQuarantine);
    expect(digest(existingConflict)).toBe(beforeConflict);
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
