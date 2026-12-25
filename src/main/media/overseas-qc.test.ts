import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recordSuccessfulTakeInDb } from "../jobs/job-persistence";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { saveProjectExportOptions } from "../storage/project-export-options";
import { ProjectStore } from "../storage/project-store";
import { runEpisodeOverseasQc } from "./overseas-qc";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Overseas & pre-delivery local QC (zero-network, zero-paid-API)", () => {
  it("flags continuity gaps, portrait safe-zone overflow/missing subtitles, lip-sync duration deviation, luminance jumps, loudness & AIGC compliance gaps", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-overseas-qc-"));
    tempDirs.push(root);
    const store = new ProjectStore(path.join(root, "projects"));
    try {
      const ws0 = store.createProject({ name: "出海质检测试", aspectRatio: "9:16" });
      const projectId = ws0.project.id;
      const projDir = store.resolveProjectDir(projectId)!;
      const epId = ws0.episodes[0]!.id;
      const scId = ws0.scenes[0]!.id;
      const s1 = ws0.shots[0]!;
      const s2 = store.createShot({ projectId, episodeId: epId, sceneId: scId });

      // Disable loudness normalization
      store.updateProjectSettings({ projectId, loudnessNormalize: false });

      mkdirSync(path.join(projDir, "assets"), { recursive: true });
      writeFileSync(path.join(projDir, "assets", "v1.mp4"), Buffer.from("v1"));
      writeFileSync(path.join(projDir, "assets", "sp1.mp3"), Buffer.from("sp1"));

      store.updateShot({ projectId, shotId: s1.id, durationSec: 2.0 });
      const tv1 = recordSuccessfulTakeInDb(store, {
        projectId,
        shotId: s1.id,
        kind: "video",
        media: {
          mediaPath: "assets/v1.mp4",
          mediaSha256: sha256FileSyncChunked(path.join(projDir, "assets", "v1.mp4")),
        },
        promptSnapshot: "p1",
        providerInfo: "Seedance",
        durationSec: 2.0,
      });
      store.withProjectDb(projectId, (db) =>
        db.run("UPDATE takes SET has_audio = 0 WHERE id = ?", tv1.takeId),
      );
      store.selectTake({ projectId, shotId: s1.id, takeId: tv1.takeId, kind: "video" });

      const longDialogue = "这是一段非常非常长而且在竖屏九比十六下一定会溢出安全区很多行的对白台词测试内容！";
      const tsp1 = recordSuccessfulTakeInDb(store, {
        projectId,
        shotId: s1.id,
        kind: "speech",
        media: { mediaPath: "assets/sp1.mp3", mediaSha256: "sha_sp1" },
        promptSnapshot: longDialogue,
        providerInfo: "TTS",
        durationSec: 3.5, // overflows 2.0s shot duration -> lip-sync fail
      });
      store.selectTake({ projectId, shotId: s1.id, takeId: tsp1.takeId, kind: "speech" });

      store.updateShot({
        projectId,
        shotId: s1.id,
        durationSec: 2.0,
        dialogue: longDialogue,
        subtitle: longDialogue,
        speaker: "主角",
        speakerStatus: "unconfirmed",
        colorGradePreset: "bw_flashback",
        impactFx: "impact_flash",
      });

      // Shot 2: missing visual (continuity fail), dialogue without subtitle protection, color preset jump
      store.updateShot({
        projectId,
        shotId: s2.id,
        durationSec: 3.0,
        dialogue: "我听到了。",
        subtitle: "",
        colorGradePreset: "warm_ancient",
      });

      const report = store.withProjectDb(projectId, (db) =>
        runEpisodeOverseasQc({ db, projectDir: projDir, projectId, episodeId: epId }),
      );

      expect(report.ok).toBe(false);
      expect(report.failCount).toBeGreaterThanOrEqual(2);
      expect(report.warningCount).toBeGreaterThanOrEqual(4);

      const codes = new Set(report.items.map((i) => i.code));
      expect(codes.has("CONTINUITY_MISSING_VISUAL")).toBe(true);
      expect(codes.has("SAFE_ZONE_SUBTITLE_OVERFLOW")).toBe(true);
      expect(codes.has("SAFE_ZONE_NO_SUBTITLE_PROTECTION")).toBe(true);
      expect(codes.has("LIP_SYNC_SPEECH_OVERFLOW")).toBe(true);
      expect(codes.has("LIP_SYNC_UNCONFIRMED_SPEAKER")).toBe(true);
      expect(codes.has("LUMINANCE_COLOR_PRESET_JUMP")).toBe(true);
      expect(codes.has("LUMINANCE_PHOTOSENSITIVE_FLASH")).toBe(true);
      expect(codes.has("LOUDNESS_NORMALIZATION_DISABLED")).toBe(true);
      expect(codes.has("COMPLIANCE_AIGC_LABEL_MISSING")).toBe(true);
    } finally {
      store.closeAll();
    }
  });

  it("passes cleanly when continuity, safe-zone, lip-sync, loudness, and AIGC compliance options are properly configured", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-overseas-qc-pass-"));
    tempDirs.push(root);
    const store = new ProjectStore(path.join(root, "projects"));
    try {
      const ws0 = store.createProject({ name: "合规通过测试", aspectRatio: "16:9" });
      const projectId = ws0.project.id;
      const projDir = store.resolveProjectDir(projectId)!;
      const epId = ws0.episodes[0]!.id;
      const s1 = ws0.shots[0]!;

      mkdirSync(path.join(projDir, "assets"), { recursive: true });
      writeFileSync(path.join(projDir, "assets", "v1.mp4"), Buffer.from("v1"));
      writeFileSync(path.join(projDir, "assets", "sp1.mp3"), Buffer.from("sp1"));

      store.updateShot({ projectId, shotId: s1.id, durationSec: 2.0 });
      const tv1 = recordSuccessfulTakeInDb(store, {
        projectId,
        shotId: s1.id,
        kind: "video",
        media: {
          mediaPath: "assets/v1.mp4",
          mediaSha256: sha256FileSyncChunked(path.join(projDir, "assets", "v1.mp4")),
        },
        promptSnapshot: "p1",
        providerInfo: "Seedance",
        durationSec: 4.0,
      });
      store.withProjectDb(projectId, (db) =>
        db.run("UPDATE takes SET has_audio = 1 WHERE id = ?", tv1.takeId),
      );
      store.selectTake({ projectId, shotId: s1.id, takeId: tv1.takeId, kind: "video" });

      const tspPass = recordSuccessfulTakeInDb(store, {
        projectId,
        shotId: s1.id,
        kind: "speech",
        media: { mediaPath: "assets/sp1.mp3", mediaSha256: "sha_sp1" },
        promptSnapshot: "夜色很深了。",
        providerInfo: "TTS",
        durationSec: 2.0,
      });
      store.selectTake({ projectId, shotId: s1.id, takeId: tspPass.takeId, kind: "speech" });

      store.updateShot({
        projectId,
        shotId: s1.id,
        durationSec: 4.0,
        dialogue: "夜色很深了。",
        subtitle: "夜色很深了。",
        speaker: "旁白",
        speakerStatus: "confirmed",
      });

      saveProjectExportOptions(
        store,
        projectId,
        {
          aigcLabeling: true,
          aigcLabelText: "AI生成",
          autoRoomTone: true,
          encoderPreference: "auto",
        },
        0,
      );

      const report = store.withProjectDb(projectId, (db) =>
        runEpisodeOverseasQc({ db, projectDir: projDir, projectId, episodeId: epId }),
      );
      expect(report.ok).toBe(true);
      expect(report.failCount).toBe(0);
      expect(report.warningCount).toBe(0);
      expect(report.passCount).toBe(6);
    } finally {
      store.closeAll();
    }
  });
});
