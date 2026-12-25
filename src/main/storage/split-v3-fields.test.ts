import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "./project-store";
import { splitShotAtTimeInDb, unsplitShotInDb } from "./shot-timeline-ops";

it("切镜后半段保留音频模式、造型绑定和模型覆盖", () => {
  const root = mkdtempSync(path.join(tmpdir(), "split-v3-"));
  const projects = new ProjectStore(root);
  try {
    const ws = projects.createProject({ name: "切镜", aspectRatio: "16:9", initialScript: "街上。" });
    const projectId = ws.project.id, shotId = ws.shots[0]!.id;
    const map = JSON.stringify({ actor: "coat" }), model = JSON.stringify({ draftQuality: true });
    projects.withProjectDb(projectId, (db) => db.run("UPDATE shots SET duration_sec = 4, trim_out_sec = 4, audio_mode = ?, asset_variant_map_json = ?, model_override_json = ? WHERE id = ?", "native_dialogue", map, model, shotId));
    const split = projects.withProjectDb(projectId, (db) => splitShotAtTimeInDb(db, { projectId, shotId, splitOffsetSec: 2 }));
    const result = projects.withProjectDb(projectId, (db) => db.get("SELECT audio_mode, asset_variant_map_json, model_override_json FROM shots WHERE id = ?", split.secondShotId));
    expect(result).toEqual({ audio_mode: "native_dialogue", asset_variant_map_json: map, model_override_json: model });
  } finally { projects.closeAll(); rmSync(root, { recursive: true, force: true }); }
});

it("对白句间切镜分配正确角色，重启后撤销恢复逐句绑定", () => {
  const root = mkdtempSync(path.join(tmpdir(), "split-turns-"));
  const projects = new ProjectStore(root);
  try {
    const ws = projects.createProject({ name: "对白", aspectRatio: "16:9", initialScript: "甲：你来。乙：我来。" });
    const projectId = ws.project.id, shotId = ws.shots[0]!.id;
    const turns = [{ id: "a", speaker: "甲", text: "你来。" }, { id: "b", speaker: "乙", text: "我来。" }];
    const cues = [{ startSec: 0, endSec: 1.5, text: "你来。" }, { startSec: 2.1, endSec: 3.5, text: "我来。" }];
    projects.withProjectDb(projectId, (db) => db.run("UPDATE shots SET duration_sec = 4, trim_out_sec = 4, dialogue = ?, subtitle = ?, dialogue_cues_json = ?, dialogue_turns_json = ? WHERE id = ?", "你来。我来。", "你来。我来。", JSON.stringify(cues), JSON.stringify(turns), shotId));
    expect(() => projects.withProjectDb(projectId, (db) => splitShotAtTimeInDb(db, { projectId, shotId, splitOffsetSec: 0.75 }))).toThrow("切点落在对白句内");
    expect(projects.openProject(projectId).shots.find((s) => s.id === shotId)?.dialogueTurns).toEqual(turns);
    const split = projects.withProjectDb(projectId, (db) => splitShotAtTimeInDb(db, { projectId, shotId, splitOffsetSec: 2 }));
    const parts = projects.openProject(projectId).shots;
    expect(parts.find((s) => s.id === shotId)?.dialogueTurns?.map((t) => t.speaker)).toEqual(["甲"]);
    expect(parts.find((s) => s.id === split.secondShotId)?.dialogueTurns?.map((t) => t.speaker)).toEqual(["乙"]);
    projects.closeAll();
    projects.withProjectDb(projectId, (db) => unsplitShotInDb(db, { projectId, firstShotId: shotId, secondShotId: split.secondShotId, snapshot: split.snapshot }));
    expect(projects.openProject(projectId).shots.find((s) => s.id === shotId)?.dialogueTurns).toEqual(turns);
  } finally { projects.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
