import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { computeVisualReviewInputDigest } from "../../shared/visual-review-digest";
import { ProjectStore } from "../storage/project-store";

it("changes a saved visual review identity when its prompt, dialogue or source version changes", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aivora-review-freshness-"));
  const store = new ProjectStore(path.join(dir, "projects"));
  try {
    const ws = store.createProject({ name: "审片有效性", aspectRatio: "16:9" });
    const shot = ws.shots[0]!;
    const before = computeVisualReviewInputDigest(ws, shot.id);
    store.updateShot({ projectId: ws.project.id, shotId: shot.id, visualPrompt: "新画面" });
    const changed = store.openProject(ws.project.id);
    expect(computeVisualReviewInputDigest(changed, shot.id)).not.toBe(before);
    const promptDigest = computeVisualReviewInputDigest(changed, shot.id);
    store.updateShot({ projectId: ws.project.id, shotId: shot.id, dialogue: "新对白" });
    expect(computeVisualReviewInputDigest(store.openProject(ws.project.id), shot.id)).not.toBe(promptDigest);
  } finally { store.closeAll(); rmSync(dir, { recursive: true, force: true }); }
});
