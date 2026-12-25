import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ShotPerformanceSheetSchema } from "../../shared/types/performance-sheet";
import { isMediaPathReferencedInDb } from "../storage/exclusive-file-staging";
import { ProjectStore } from "../storage/project-store";
import { applyDirectorProposalToDb, undoDirectorApplyInDb } from "./director-apply";
import { parseDirectorProposalJson } from "./director-prompt";
import { stampDirectorProposalSnapshot } from "./proposal-snapshot";

it.each(["current", "legacy"])("拆镜 → 清理 → 重启 → 撤销保留全部剪辑与选版 (%s)", (version) => {
  const root = mkdtempSync(path.join(tmpdir(), "撤销 回放 "));
  const projects = new ProjectStore(root);
  try {
    const project = projects.createProject({
      name: "灯火", aspectRatio: "16:9", initialScript: "小路上响起了脚步声。",
    });
    const projectId = project.project.id;
    const episodeId = project.episodes[0]!.id;
    const shotId = project.shots[0]!.id;
    const extraPaths = ["assets/尾帧.png", "assets/角度.mp4", "assets/脚步.wav"];
    for (const file of extraPaths) writeFileSync(path.join(project.dirPath, file), file);
    for (const kind of ["video", "speech"] as const) {
      const created = projects.addSyntheticTake({ projectId, shotId, kind, label: "待采用版本" });
      const take = created.takes.filter((item) => item.shotId === shotId && item.kind === kind).sort((a, b) => b.versionNumber - a.versionNumber)[0]!;
      projects.selectTake({ projectId, shotId, takeId: take.id, kind });
    }
    projects.updateShot({
      projectId, shotId, trimInSec: 0.2, trimOutSec: 3.4, playbackRate: 1.5, freezeTailSec: 0.4,
      impactFx: "shake_light", colorGradePreset: "bw_flashback", reframe: { zoom: 1.25, panX: 0.1, panY: -0.2 },
      speaker: "阿云", dialogue: "是你？", subtitle: "是你？", speechOffsetSec: 0.37, speechTrimEndSec: 1.85,
      speechStyle: "压低声音，停顿半拍再问。",
      dialogueCues: [{ startSec: 0.5, endSec: 1.5, text: "是你？" }], subtitleAlignmentStatus: "needs_review",
      endFrameMediaPath: extraPaths[0], referenceVideoPath: extraPaths[1], videoGenMode: "first_last",
      nativeAudioEnabled: false, preservedNativeAudio: {
        mediaPath: extraPaths[2]!, mediaSha256: "test", trimInSec: 0, trimOutSec: 1.5,
        offsetSec: 0.2, playbackRate: 1.25, gainDb: -5, capturedDialogue: "",
      },
      seamTransitionType: "dissolve", seamTransitionSec: 0.7, audioJcutSec: -0.2,
      seamSfxType: "chime", seamSfxVolumeDb: -11,
      actionSfxCues: [{ id: "step", kind: "footstep", offsetSec: 0.7, volumeDb: -9 }],
      overlayCard: { title: "序章", subtitle: "", preset: "chapter_title", accentColor: "#dddddd", startSec: 0, durationSec: 1 },
      performanceSheet: ShotPerformanceSheetSchema.parse({ beats: [{ order: 1, action: "抬头" }] }),
      propAssetIds: ["lamp"], requiredRefAssetIds: ["street"],
    });
    const spec = JSON.stringify({ intent: "只闻脚步，尚未入画" });
    const visualProvenance = { layers: [], effective: { palette: "冷蓝", materials: "", lighting: "", composition: "", exceptions: "", referenceAssetIds: [] }, references: [] };
    projects.withProjectDb(projectId, (db) => {
      db.run("UPDATE shots SET shot_spec_json = ?, approval_status = 'approved', audio_mode = 'native_dialogue', model_override_json = ?, asset_variant_map_json = ?, dialogue_turns_json = ?, seam_state_json = ? WHERE id = ?", spec, JSON.stringify({ draftQuality: true }), JSON.stringify({ actor: "coat" }), JSON.stringify([{ id: "turn1", speaker: "阿云", text: "是你？" }]), JSON.stringify({ seamContinuations: [] }), shotId);
      db.run("INSERT INTO first_frame_critical_reviews (shot_id, input_digest, conditions_json, confirmed_at) VALUES (?, ?, ?, ?)", shotId, "original-digest", '["door_closed"]', "before");
      db.run("UPDATE takes SET visual_spec_snapshot_json = ? WHERE shot_id = ? AND kind = 'video' AND is_selected = 1", JSON.stringify(visualProvenance), shotId);
    });
    const before = projects.openProject(projectId);
    const original = before.shots[0]!;
    expect(original.selectedVideoTakeId).toBeTruthy();
    expect(original.selectedSpeechTakeId).toBeTruthy();
    const proposal = stampDirectorProposalSnapshot(before, episodeId, parseDirectorProposalJson(
      JSON.stringify({ scenes: [{ title: "小路", summary: "脚步", shots: [{
        sourceAnchor: "different-anchor", title: "灯", scale: "远景", cameraMove: "固定",
        durationSec: 3, visualPrompt: "路灯下的石阶", dialogue: "", speaker: "", subtitle: "", characters: [],
      }] }] }), "离线回放",
    ));
    const result = applyDirectorProposalToDb(projects, { projectId, episodeId, proposal });
    expect(result.ok).toBe(true);
    expect(result.workspace!.shots.some((s) => s.id === shotId)).toBe(false);
    projects.withProjectDb(projectId, (db) => {
      if (version === "legacy") {
        // Older snapshots contain the workspace Shot, without the two production-only fields.
        db.run("UPDATE director_undo_snapshots SET snapshot_json = json_set(snapshot_json, '$.shots', json(?)) WHERE episode_id = ?",
          JSON.stringify(before.shots), episodeId);
      }
      for (const file of extraPaths) expect(isMediaPathReferencedInDb(db, file)).toBe(true);
      expect(db.get<{ visual_spec_snapshot_json: string }>("SELECT visual_spec_snapshot_json FROM archived_takes WHERE original_shot_id = ? AND kind = 'video'", shotId)?.visual_spec_snapshot_json).toBe(JSON.stringify(visualProvenance));
    });
    projects.cleanUnreferencedAssets(projectId);
    projects.closeAll();
    const restored = undoDirectorApplyInDb(projects, { projectId, undoToken: result.undoToken! });
    expect(restored.ok).toBe(true);
    projects.closeAll();
    const after = projects.openProject(projectId);
    expect(after.shots).toEqual([{ ...original, updatedAt: expect.any(String) }]);
    expect(after.takes).toEqual(before.takes);
    expect(projects.withProjectDb(projectId, (db) => db.get("SELECT input_digest, conditions_json, confirmed_at FROM first_frame_critical_reviews WHERE shot_id = ?", shotId)))
      .toEqual({ input_digest: "original-digest", conditions_json: '["door_closed"]', confirmed_at: "before" });
    if (version === "current") {
      const fields = projects.withProjectDb(projectId, (db) => db.get("SELECT audio_mode, model_override_json, asset_variant_map_json, dialogue_turns_json, seam_state_json FROM shots WHERE id = ?", shotId));
      expect(fields).toEqual({ audio_mode: "native_dialogue", model_override_json: JSON.stringify({ draftQuality: true }), asset_variant_map_json: JSON.stringify({ actor: "coat" }), dialogue_turns_json: JSON.stringify([{ id: "turn1", speaker: "阿云", text: "是你？" }]), seam_state_json: JSON.stringify({ seamContinuations: [] }) });
    }
    for (const file of extraPaths) expect(readFileSync(path.join(project.dirPath, file), "utf8")).toBe(file);
    for (const take of after.takes) expect(readFileSync(path.join(project.dirPath, take.mediaPath)).length).toBeGreaterThan(0);
    const row = projects.withProjectDb(projectId, (db) => db.get("SELECT shot_spec_json, approval_status FROM shots WHERE id = ?", shotId));
    expect(row).toEqual(version === "legacy"
      ? { shot_spec_json: null, approval_status: "draft" }
      : { shot_spec_json: spec, approval_status: "approved" });
  } finally {
    projects.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
