import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { recordSuccessfulTakeInDb } from "../jobs/job-persistence";
import { ProjectStore } from "../storage/project-store";
import { syncEpisodeShotDurationsToSpeech } from "./audio-first-sync";

it("预览只读，确认只改当前镜，旧预览被拒绝", () => {
  const root = mkdtempSync(path.join(tmpdir(), "single-sync-")), projects = new ProjectStore(root);
  try {
    const ws = projects.createProject({ name: "对齐", aspectRatio: "16:9", initialScript: "林晚：你好。" });
    const projectId = ws.project.id, episodeId = ws.episodes[0]!.id;
    const ids = [ws.shots[0]!.id, projects.createShot({ projectId, episodeId, sceneId: ws.scenes[0]!.id }).id];
    for (const [index, shotId] of ids.entries()) {
      projects.updateShot({ projectId, shotId, durationSec: 3, dialogue: "你好", speaker: "林晚", speakerStatus: "confirmed" });
      const mediaPath = `assets/voice${index}.wav`;
      writeFileSync(path.join(ws.dirPath, mediaPath), "fixture");
      recordSuccessfulTakeInDb(projects, { projectId, shotId, kind: "speech", media: { mediaPath, mediaSha256: "test" }, promptSnapshot: "你好", providerInfo: "测试", durationSec: 5 });
    }
    const before = projects.openProject(projectId);
    const preview = syncEpisodeShotDurationsToSpeech({ projects, projectId, episodeId, shotId: ids[0], dryRun: true });
    expect(preview.changes).toHaveLength(1);
    expect(projects.openProject(projectId).shots.map((s) => s.durationSec)).toEqual(before.shots.map((s) => s.durationSec));
    const p = preview.changes[0]!;
    const expected = { expectedShotUpdatedAt: before.shots.find((s) => s.id === ids[0])!.updatedAt, expectedSpeechTakeId: p.speechTakeId, expectedSpeechDurationSec: p.speechDurationSec, expectedVisualTakeId: p.visualTakeId, expectedVisualDurationSec: p.visualDurationSec };
    const result = syncEpisodeShotDurationsToSpeech({ projects, projectId, episodeId, shotId: ids[0], ...expected });
    expect(result.updatedCount).toBe(1);
    expect(result.workspace!.shots.find((s) => s.id === ids[1])!.durationSec).toBe(before.shots.find((s) => s.id === ids[1])!.durationSec);
    expect(syncEpisodeShotDurationsToSpeech({ projects, projectId, episodeId, shotId: ids[0], ...expected }).ok).toBe(false);
  } finally { projects.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
