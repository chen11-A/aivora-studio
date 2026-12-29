import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EPISODE_SUBTITLE_CLOCK_FIXED, episodeSubtitleFixedDigest, isEpisodeSubtitleTrackStale } from "../../shared/episode-subtitle-track";
import { buildSpeechSnapshot } from "../../shared/media-selection";
import { ProjectStore } from "../storage/project-store";
import { runEpisodeContentAndSubtitleQc } from "./content-qc";
import { importEpisodeSrtText } from "./episode-srt-import";
import { buildFinalizedEpisodeTimelinePlan } from "./episode-timeline-plan";
import { BASE_FFMPEG } from "./export-segment";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { exportStandardFinishingPack } from "./finishing-pack";
import { getEpisodePreviewTimeline } from "./preview-timeline";
import { parseSrtCues } from "./srt-parser";

describe("episode SRT cut verification", () => {
  it("recomputes clip cues/ducking after ripple and dissolve, preserves selected media and restores SRT after Undo/reopen", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.ffmpegPath && ff.ffprobePath).toBeTruthy();
    const root = mkdtempSync(path.join(tmpdir(), "aivora-srt-ripple-"));
    const store = new ProjectStore(root);
    try {
      const project = store.createProject({ name: "剪辑 字幕复核", aspectRatio: "16:9" });
      const projectId = project.project.id;
      const episodeId = project.episodes[0]!.id;
      const sceneId = project.scenes[0]!.id;
      const ids = [project.shots[0]!.id, ...[1, 2].map(() => store.createShot({ projectId, episodeId, sceneId }).id)];
      const video = path.join(root, "scene.mp4");
      const voice = path.join(root, "voice.wav");
      await runMediaBinary(ff.ffmpegPath!, [
        ...BASE_FFMPEG, "-f", "lavfi", "-i", "color=c=0x203040:s=320x180:r=30:d=6",
        "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", video,
      ]);
      await runMediaBinary(ff.ffmpegPath!, [
        ...BASE_FFMPEG, "-f", "lavfi", "-i", "sine=frequency=620:sample_rate=48000:duration=1", voice,
      ]);
      ids.forEach((id, i) => {
        const sec = [4, 4, 3][i]!;
        store.updateShot({ projectId, shotId: id, durationSec: sec, trimInSec: 0, trimOutSec: sec,
          dialogue: i === 2 ? "看河面" : "", subtitle: "", ...(i === 2 ? {
            dialogueCues: [{ startSec: 0.25, endSec: 1.25, text: "看河面" }],
          } : {}),
        });
        store.importShotTakeFromPath({ projectId, shotId: id, kind: "video", sourceFilePath: video });
      });
      store.importShotTakeFromPath({ projectId, shotId: ids[2]!, kind: "speech", sourceFilePath: voice });
      const imported = await importEpisodeSrtText({ projects: store, projectId, episodeId, ffprobePath: ff.ffprobePath!,
        rawText: "1\n00:00:08,250 --> 00:00:09,250\n固定整集源字幕\n" });
      expect(imported.ok).toBe(true);
      const initial = store.openProject(projectId);
      const original = initial.episodes[0]!.subtitleCues;
      expect(initial.episodes[0]!.subtitleCutDigest).toBeTruthy();
      const c = initial.shots.find((shot) => shot.id === ids[2])!;
      expect(c.selectedVideoTakeId && c.selectedSpeechTakeId).toBeTruthy();
      const check = async (expectedStart: number, text: string, stale: boolean) => {
        const workspace = store.openProject(projectId);
        const episode = workspace.episodes[0]!;
        expect(isEpisodeSubtitleTrackStale(workspace, episode)).toBe(stale);
        expect(episode.subtitleCues).toEqual(original);
        const args = { workspace, episodeId, projectDir: workspace.dirPath, ffprobePath: ff.ffprobePath! };
        const plan = await buildFinalizedEpisodeTimelinePlan(args);
        expect(plan.cues.map(({ start, text }) => ({ start, text }))).toEqual([{ start: expectedStart, text }]);
        const preview = await getEpisodePreviewTimeline(args);
        expect(preview.ok && preview.timeline.cues[0]).toMatchObject({ startSec: expectedStart, text });
        expect(plan.dialogueIntervals.some((span) => span.start === expectedStart)).toBe(true);
        if (stale) expect(plan.dialogueIntervals.some((span) => span.start === 8.25)).toBe(false);
        const keep = workspace.shots.find((shot) => shot.id === c.id)!;
        expect(keep.selectedVideoTakeId).toBe(c.selectedVideoTakeId);
        expect(keep.selectedSpeechTakeId).toBe(c.selectedSpeechTakeId);
        const qc = runEpisodeContentAndSubtitleQc({ workspace, episodeId });
        expect(qc.issues.some((issue) => issue.category === "stale_episode_srt")).toBe(stale);
      };
      await check(8.25, "固定整集源字幕", false);

      // Earlier picture edit ripples the later shot without rerender/reselecting its take.
      store.updateShot({ projectId, shotId: ids[0]!, durationSec: 5.5, trimOutSec: 5.5 });
      store.closeAll();
      await check(9.75, "看河面", true);
      const afterRipple = store.openProject(projectId);
      const planPack = await exportStandardFinishingPack({ workspace: afterRipple, projectDir: afterRipple.dirPath, episodeId, targetDir: path.join(root, "pack") });
      expect(planPack.ok).toBe(true);
      expect(parseSrtCues(readFileSync(path.join(root, "pack", "subtitles.srt"), "utf8")))
        .toMatchObject([{ startSec: 9.75, endSec: 10.75, text: "看河面" }]);
      const formal = await exportEpisodeToMp4({ workspace: afterRipple, projectDir: afterRipple.dirPath, episodeId, exportMode: "formal", outputPath: path.join(root, "blocked.mp4") });
      expect(formal).toMatchObject({ ok: false, exportMode: "formal" });
      expect(formal.message).toContain("整集 SRT");

      // The same inverse edit as Undo restores the bound cut after reopening.
      store.updateShot({ projectId, shotId: ids[0]!, durationSec: 4, trimOutSec: 4 });
      store.closeAll();
      await check(8.25, "固定整集源字幕", false);
      store.updateShot({ projectId, shotId: ids[0]!, seamTransitionType: "dissolve", seamTransitionSec: 0.4 });
      store.closeAll();
      await check(7.85, "看河面", true);
      // Legacy unknown and old unbound fixed clocks remain intact but require review.
      store.withProjectDb(projectId, (db) => db.run("UPDATE episodes SET subtitle_cut_digest = NULL WHERE id = ?", episodeId));
      store.closeAll();
      expect(store.openProject(projectId).episodes[0]!.subtitleCutDigest).toBeUndefined();
      await check(7.85, "看河面", true);
      store.withProjectDb(projectId, (db) => db.run("UPDATE episodes SET subtitle_cut_digest = ? WHERE id = ?", EPISODE_SUBTITLE_CLOCK_FIXED, episodeId));
      store.closeAll();
      expect(store.openProject(projectId).episodes[0]!.subtitleCutDigest).toBe(EPISODE_SUBTITLE_CLOCK_FIXED);
      await check(7.85, "看河面", true);
      const reviewedDigest = episodeSubtitleFixedDigest(store.openProject(projectId), episodeId);
      store.withProjectDb(projectId, (db) => db.run("UPDATE episodes SET subtitle_cut_digest = ? WHERE id = ?", reviewedDigest, episodeId));
      await check(8.25, "固定整集源字幕", false);
    } finally {
      store.closeAll();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);
  it.each(["voice", "style"] as const)("tracks effective SQLite speech timing when changing %s", async (change) => {
    const ff = await probeFfmpegStatus();
    expect(ff.ffmpegPath && ff.ffprobePath).toBeTruthy();
    const root = mkdtempSync(path.join(tmpdir(), "aivora-srt-eligibility-"));
    const store = new ProjectStore(root);
    try {
      const { project, episodes, scenes, shots } = store.createProject({ name: "声线时间轴", aspectRatio: "16:9" });
      const projectId = project.id, episodeId = episodes[0]!.id, first = shots[0]!.id;
      const last = store.createShot({ projectId, episodeId, sceneId: scenes[0]!.id }).id;
      const char = store.createAsset({ projectId, kind: "character", name: "林晚", voiceId: "nova" });
      store.updateShot({ projectId, shotId: first, durationSec: 4, trimOutSec: 4, dialogue: "请等一下", speaker: "林晚", speechStyle: "平静" });
      store.updateShot({ projectId, shotId: last, durationSec: 3, trimOutSec: 3, subtitle: "", dialogueCues: [{ startSec: 0.25, endSec: 1.25, text: "按镜字幕" }] });
      const voice = path.join(root, "long.wav");
      await runMediaBinary(ff.ffmpegPath!, [...BASE_FFMPEG, "-f", "lavfi", "-i", "sine=frequency=620:sample_rate=48000:duration=6", voice]);
      store.importShotTakeFromPath({ projectId, shotId: first, kind: "speech", sourceFilePath: voice });
      const speechId = store.openProject(projectId).shots.find((shot) => shot.id === first)!.selectedSpeechTakeId!;
      store.withProjectDb(projectId, (db) => {
        db.run("UPDATE shots SET speaker_asset_id = NULL WHERE id = ?", first);
        db.run("UPDATE takes SET prompt_snapshot = ? WHERE id = ?", buildSpeechSnapshot("请等一下", "nova", "平静"), speechId);
      });
      const imported = await importEpisodeSrtText({ projects: store, projectId, episodeId, ffprobePath: ff.ffprobePath!, rawText: "1\n00:00:06,370 --> 00:00:07,370\n整集字幕\n" });
      expect(imported.ok).toBe(true);
      const plan = async () => {
        const workspace = store.openProject(projectId);
        return { workspace, timeline: await buildFinalizedEpisodeTimelinePlan({ workspace, projectDir: workspace.dirPath, episodeId, ffprobePath: ff.ffprobePath! }) };
      };
      const initial = await plan();
      expect(initial.workspace.shots.find((shot) => shot.id === first)?.speakerAssetId).toBeNull();
      expect(initial.timeline.shots[1]!.recordStartSec).toBe(6.12);
      expect(initial.timeline.cues.some((cue) => cue.start === 6.37 && cue.text === "整集字幕")).toBe(true);
      if (change === "voice") store.withProjectDb(projectId, (db) => db.run("UPDATE assets SET voice_id = ? WHERE id = ?", "onyx", char.id));
      else store.updateShot({ projectId, shotId: first, speechStyle: "更轻" });
      store.closeAll();
      // Opening a legacy DB may backfill name bindings. Keep this fixture on the
      // name-only path after reopen on purpose, as a manually unbound shot would be.
      store.openProject(projectId);
      store.withProjectDb(projectId, (db) => db.run("UPDATE shots SET speaker_asset_id = NULL WHERE id = ?", first));
      const after = await plan();
      expect(after.workspace.shots.find((shot) => shot.id === first)?.speakerAssetId).toBeNull();
      expect(after.workspace.shots.find((shot) => shot.id === first)?.selectedSpeechTakeId).toBe(speechId);
      expect(after.timeline.shots[1]!.recordStartSec).toBe(change === "voice" ? 4 : 6.12);
      expect(isEpisodeSubtitleTrackStale(after.workspace, after.workspace.episodes[0])).toBe(change === "voice");
      expect(after.timeline.cues.some((cue) => cue.start === (change === "voice" ? 4.25 : 6.37) && cue.text === (change === "voice" ? "按镜字幕" : "整集字幕"))).toBe(true);
    } finally {
      store.closeAll(); rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

});
