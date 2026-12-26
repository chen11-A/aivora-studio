import { expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectStore } from "./project-store";

it("keeps a user's same-named project and both explicit demo copies distinct across restarts", () => {
  const root = mkdtempSync(join(tmpdir(), "studio-demo-"));
  const store = new ProjectStore(root);
  try {
    expect(store.listProjects()).toEqual([]);
    const mine = store.createProject({ name: "晚照书店 · 练习副本", aspectRatio: "16:9", initialScript: "自己的剧本" });
    const first = store.openDemoProject();
    const second = store.openDemoProject();
    const ids = [mine, first, second].map(w => w.project.id).sort();
    expect(new Set(ids).size).toBe(3);
    store.closeAll();
    expect(store.listProjects().map(p => p.id).sort()).toEqual(ids);
    expect(store.openProject(mine.project.id).episodes[0]?.scriptText).toBe("自己的剧本");
    expect(store.openProject(first.project.id).shots.length).toBeGreaterThan(1);
    expect(store.openProject(second.project.id).shots.length).toBeGreaterThan(1);
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
