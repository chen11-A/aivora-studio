import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recordSuccessfulTakeInDb } from "../jobs/job-persistence";
import { saveEpisodeBgmCues } from "../storage/bgm-cues-store";
import { ProjectStore } from "../storage/project-store";
import { exportJianyingDraftBundle } from "./jianying-exporter";
import { makeTimedVisualReview } from "../../shared/timed-visual-review";
import { sha256FileSyncChunked } from "../storage/cas-file";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("M4 5-track microsecond-closed Jianying Pro draft bundle exporter", () => {
  it("exports video, voiceover, segmented BGM (with fade-in/out & dB gain), action/seam SFX, and subtitle tracks with microsecond closure", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-m4-jianying-"));
    tempDirs.push(root);
    const store = new ProjectStore(path.join(root, "projects"));
    try {
      const ws0 = store.createProject({ name: "剪映五轨工程测试", aspectRatio: "9:16", stylePreset: "电影写实" });
      const projectId = ws0.project.id;
      const projDir = store.resolveProjectDir(projectId)!;
      mkdirSync(path.join(projDir, "assets"), { recursive: true });

      writeFileSync(path.join(projDir, "assets", "v1.mp4"), Buffer.from("mp4-1"));
      writeFileSync(path.join(projDir, "assets", "v2.mp4"), Buffer.from("mp4-2"));
      writeFileSync(path.join(projDir, "assets", "sp1.mp3"), Buffer.from("speech-1"));

      const ep = ws0.episodes[0]!;
      const sc = ws0.scenes[0]!;
      while (store.openProject(projectId).shots.length < 2) {
        store.createShot({ projectId, episodeId: ep.id, sceneId: sc.id });
      }
      const [s1, s2] = store.openProject(projectId).shots.sort((a, b) => a.orderIndex - b.orderIndex);

      // Shot 1: 4.0s with dissolve (0.5s) to Shot 2 (3.0s), TTS dub (video muted!), action SFX + seam whoosh SFX
      const tVid1 = recordSuccessfulTakeInDb(store, {
        projectId,
        shotId: s1!.id,
        kind: "video",
        media: { mediaPath: "assets/v1.mp4", mediaSha256: sha256FileSyncChunked(path.join(projDir, "assets", "v1.mp4")) },
        promptSnapshot: "p1",
        providerInfo: "Seedance",
        durationSec: 4.0,
      });
      store.selectTake({ projectId, shotId: s1!.id, takeId: tVid1.takeId, kind: "video" });

      recordSuccessfulTakeInDb(store, {
        projectId,
        shotId: s1!.id,
        kind: "speech",
        media: { mediaPath: "assets/sp1.mp3", mediaSha256: "sha_sp1" },
        promptSnapshot: "快上船！",
        providerInfo: "TTS",
        durationSec: 2.2,
      });

      store.updateShot({
        projectId,
        shotId: s1!.id,
        durationSec: 4.0,
        dialogue: "快上船！",
        subtitle: "快上船！",
        speaker: "林晚",
        speakerStatus: "confirmed",
        audioMode: "tts_dub",
        seamTransitionType: "dissolve",
        seamTransitionSec: 0.5,
        seamSfxType: "whoosh",
        seamSfxVolumeDb: -8,
        actionSfxCues: [{ id: "sfx1", kind: "thunder", offsetSec: 0.6, volumeDb: -6 }],
      });

      // Shot 2: 3.0s native_dialogue (video volume = 1.0!)
      const tVid2 = recordSuccessfulTakeInDb(store, {
        projectId,
        shotId: s2!.id,
        kind: "video",
        media: { mediaPath: "assets/v2.mp4", mediaSha256: "sha_v2" },
        promptSnapshot: "p2",
        providerInfo: "Seedance",
        durationSec: 3.0,
      });
      store.selectTake({ projectId, shotId: s2!.id, takeId: tVid2.takeId, kind: "video" });
      store.updateShot({
        projectId,
        shotId: s2!.id,
        durationSec: 3.0,
        dialogue: "开船了。",
        subtitle: "开船了。",
        audioMode: "native_dialogue",
      });

      saveEpisodeBgmCues(store, {
        projectId,
        episodeId: ep.id,
        bgmCues: [
          {
            id: "bgm_1",
            startShotIndex: 0,
            endShotIndex: 1,
            assetId: null,
            mood: "suspense",
            startOffsetSec: 2.0,
            volumeDb: -12,
            fadeInSec: 0.8,
            fadeOutSec: 1.2,
          },
        ],
      });

      // Explicit author review of the cue against this selected video and timing.
      const reviewedWorkspace = store.openProject(projectId);
      const reviewedShot = reviewedWorkspace.shots.find((shot) => shot.id === s1!.id)!;
      const reviewedTake = reviewedWorkspace.takes.find((take) => take.id === tVid1.takeId)!;
      const cue = reviewedShot.actionSfxCues![0]!;
      store.updateShot({ projectId, shotId: s1!.id, actionSfxCues: [{ ...cue, visualReview: makeTimedVisualReview(reviewedShot, reviewedTake, cue) }] });

      const outDir = path.join(root, "jianying_out");
      const exported = exportJianyingDraftBundle({
        workspace: store.openProject(projectId),
        episodeId: ep.id,
        outputDir: outDir,
      });

      expect(exported.ok).toBe(true);
      expect(exported.trackCount).toBe(5);
      // 4.0s + 3.0s - 0.5s dissolve = 6.5s = 6,500,000 us!
      expect(exported.durationUs).toBe(6_500_000);
      expect(existsSync(path.join(outDir, "media", "v1.mp4"))).toBe(true);

      const draft = JSON.parse(readFileSync(exported.draftContentPath, "utf8")) as {
        duration: number;
        canvas_config: { width: number; height: number; ratio: string };
        tracks: Array<{ id: string; type: string; segments: Array<Record<string, unknown>> }>;
      };
      expect(draft.duration).toBe(6_500_000);
      expect(draft.canvas_config).toEqual({ width: 1080, height: 1920, ratio: "9:16" });

      const trackIds = draft.tracks.map((t) => t.id);
      expect(trackIds).toEqual(["trk_video", "trk_voice", "trk_bgm", "trk_sfx", "trk_text"]);

      const vSegs = draft.tracks.find((t) => t.id === "trk_video")!.segments;
      // Shot 1 is tts_dub -> raw video muted (0.0); Shot 2 is native_dialogue -> volume 1.0!
      expect(vSegs[0]!.volume).toBe(0);
      expect(vSegs[1]!.volume).toBe(1);

      const bgmSeg = draft.tracks.find((t) => t.id === "trk_bgm")!.segments[0]!;
      expect(bgmSeg.fade_in).toBe(800_000);
      expect(bgmSeg.fade_out).toBe(1_200_000);
      expect((bgmSeg.source_timerange as { start: number }).start).toBe(2_000_000);

      const sfxSegs = draft.tracks.find((t) => t.id === "trk_sfx")!.segments;
      expect(sfxSegs).toHaveLength(2);
    } finally {
      store.closeAll();
    }
  });
});
