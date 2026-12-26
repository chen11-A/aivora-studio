import { expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectStore } from "./project-store";

it("rejects overlapping stale fields without blocking other edits or lost-ack retries", () => {
  const root = mkdtempSync(join(tmpdir(), "guarded-save-"));
  const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "写入保护", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const shot = ws.shots[0]!;
    const shotId = shot.id;
    const episodeId = ws.episodes[0]!.id;
    const asset = store.createAsset({ projectId, name: "原名", kind: "character" });
    store.updateAsset({ projectId, assetId: asset.id, name: "远端" });
    expect(() => store.updateAsset({ projectId, assetId: asset.id, name: "本地", expectedFields: { name: "原名" } })).toThrow(/name/);
    store.updateEpisode({ projectId, episodeId, scriptText: "远端" });
    expect(() => store.updateEpisode({ projectId, episodeId, scriptText: "本地", expectedScriptText: "" })).toThrow(/正文/);
    store.updateShot({ projectId, shotId, dialogue: "MCP" });
    expect(() => store.updateShot({ projectId, shotId, dialogue: "本地", expectedFields: { dialogue: shot.dialogue } })).toThrow(/dialogue/);
    const edit = { projectId, shotId, trimInSec: 0.2, expectedFields: { trimInSec: shot.trimInSec } };
    store.updateShot(edit);
    expect(store.updateShot(edit)).toMatchObject({ trimInSec: 0.2, dialogue: "MCP" });
    store.closeAll();
    const reopened = store.openProject(projectId);
    expect(reopened.episodes[0]?.scriptText).toBe("远端");
    expect(reopened.assets.find(a => a.id === asset.id)?.name).toBe("远端");
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
