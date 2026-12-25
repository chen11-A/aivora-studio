import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "./project-store";

it("新增版本只添加候选，不改变当前采用版本", () => {
  const root = mkdtempSync(path.join(tmpdir(), "candidate-")), projects = new ProjectStore(root);
  try {
    const ws = projects.openDemoProject();
    const shot = ws.shots[0]!, before = shot.selectedImageTakeId;
    const result = projects.addSyntheticTake({ projectId: ws.project.id, shotId: shot.id, kind: "image" });
    expect(result.shots.find((s) => s.id === shot.id)?.selectedImageTakeId).toBe(before);
    const newTake = result.takes.filter((t) => t.shotId === shot.id && !ws.takes.some((old) => old.id === t.id));
    expect(newTake).toHaveLength(1);
    expect(newTake[0]!.isSelected).toBe(false);
  } finally { projects.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
