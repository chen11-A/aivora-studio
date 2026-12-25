import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "./project-store";

it("persists the explicit starting point across reopen and changes it only on explicit update", () => {
  const dir = mkdtempSync(join(tmpdir(), "aivora-start-mode-"));
  let store = new ProjectStore(dir);
  try {
    const ws = store.createProject({ name: "起点", aspectRatio: "16:9", initialScript: "一个人来到海边。", contentMode: "idea" });
    const ep = ws.episodes[0]!;
    expect(ep.contentMode).toBe("idea");
    store.updateEpisode({ projectId: ws.project.id, episodeId: ep.id, scriptText: "甲：你好。" });
    expect(store.openProject(ws.project.id).episodes[0]?.contentMode).toBe("idea");
    store.updateEpisode({ projectId: ws.project.id, episodeId: ep.id, contentMode: "script" });
    store.closeAll();
    store = new ProjectStore(dir);
    expect(store.openProject(ws.project.id).episodes[0]).toMatchObject({ contentMode: "script", scriptText: "甲：你好。" });
  } finally { store.closeAll(); rmSync(dir, { recursive: true, force: true }); }
});
