import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePreviewVisualTake } from "../../shared/media-selection";
import { previewTimelineSnapshotKey } from "../../shared/preview-timeline";
import { shotFeedbackContext } from "../../shared/shot-feedback-context";
import { ProjectStore } from "../storage/project-store";
import {
  listEpisodeShotFeedback,
  listShotFeedback,
  saveShotFeedback,
  updateShotFeedbackStatus,
} from "../storage/shot-feedback";
import { appendCinematicVideoFilters, buildFrameCadenceFilter } from "./cinematic-fx";
import { probeMedia } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { computeSegmentCacheKey, type SegmentCacheKeyInput } from "./segment-cache";
import { resolveEffectiveAudioDurationSec, resolveEffectiveVideoDurationSec } from "./stream-duration";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("v3.2 P1-3 Kitsu frame annotations, episode review playlist & stop-motion cadence", () => {
  it("persists normalized [0..1] rect/pin annotations, rejects out-of-range coordinates, aggregates episode feedback, and updates open/resolved status", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-review-v32-"));
    tempDirs.push(root);
    const store = new ProjectStore(root);
    try {
      const ws = store.createProject({ name: "审片测试", aspectRatio: "16:9" });
      const epId = ws.episodes[0]!.id;
      const scId = ws.scenes[0]!.id;
      const shot1 = ws.shots[0]!;
      const shot2 = store.createShot({ projectId: ws.project.id, episodeId: epId, sceneId: scId });
      const current = store.openProject(ws.project.id);
      const digest = previewTimelineSnapshotKey(current, epId);
      const take1 = resolvePreviewVisualTake(current.shots.find((s) => s.id === shot1.id)!, current.takes)?.id ?? null;
      const take2 = resolvePreviewVisualTake(current.shots.find((s) => s.id === shot2.id)!, current.takes)?.id ?? null;

      // Reject out-of-range coordinates
      await expect(
        saveShotFeedback(store, {
          projectId: ws.project.id,
          shotId: shot1.id,
          text: "越界坐标",
          episodeTimeSec: 1.5,
          sourceTimeSec: 1.5,
          expectedEpisodeDigest: digest,
          expectedTakeId: take1,
          annotations: [{ id: "bad", kind: "rect", x: 0.8, y: 0.2, w: 0.4, h: 0.2, label: "超界" }],
        }),
      ).rejects.toThrow("超出画面范围");

      // Save valid rect + pin annotations on shot 1 and plain feedback on shot 2
      const f1 = await saveShotFeedback(store, {
        projectId: ws.project.id,
        shotId: shot1.id,
        text: "信纸在 1.2s 处略微悬空，右下角招牌字形有粘连",
        episodeTimeSec: 1.2,
        sourceTimeSec: 1.2,
        expectedEpisodeDigest: digest,
        expectedTakeId: take1,
        annotations: [
          { id: "a1", kind: "rect", x: 0.25, y: 0.4, w: 0.2, h: 0.15, label: "信纸悬空" },
          { id: "a2", kind: "pin", x: 0.78, y: 0.18, label: "招牌乱码" },
        ],
      });
      expect(f1.status).toBe("open");
      expect(f1.annotations).toHaveLength(2);
      expect(f1.annotations?.[0]).toMatchObject({ kind: "rect", x: 0.25, y: 0.4, w: 0.2, h: 0.15, label: "信纸悬空" });

      const f2 = await saveShotFeedback(store, {
        projectId: ws.project.id,
        shotId: shot2.id,
        text: "接缝亮度偏暗",
        episodeTimeSec: 4.5,
        sourceTimeSec: 0.5,
        expectedEpisodeDigest: digest,
        expectedTakeId: take2,
      });

      const epList = listEpisodeShotFeedback(store, ws.project.id, epId);
      expect(epList.map((i) => i.id)).toContain(f1.id);
      expect(epList.map((i) => i.id)).toContain(f2.id);

      // Resolve f1 and verify persistence across reads
      const resolved = updateShotFeedbackStatus(store, ws.project.id, f1.id, "resolved");
      expect(resolved.status).toBe("resolved");
      expect(listShotFeedback(store, ws.project.id, shot1.id)[0]?.status).toBe("resolved");
      expect(listEpisodeShotFeedback(store, ws.project.id, epId).find((i) => i.id === f1.id)?.status).toBe("resolved");

      // Reopen f1
      const reopened = updateShotFeedbackStatus(store, ws.project.id, f1.id, "open");
      expect(reopened.status).toBe("open");

      // AI polish text context includes frameAnnotations & feedbackTimecode only when annotated feedback is linked
      const ctxPlain = JSON.parse(shotFeedbackContext(current, shot1.id)) as Record<string, unknown>;
      expect(ctxPlain.frameAnnotations).toBeUndefined();
      const ctxAnnotated = JSON.parse(shotFeedbackContext(current, shot1.id, f1)) as {
        feedbackTimecode?: { episodeTimeSec: number | null; sourceTimeSec: number | null };
        frameAnnotations?: Array<{ kind: string; label: string; regionSummary: string }>;
      };
      expect(ctxAnnotated.feedbackTimecode).toEqual({ episodeTimeSec: 1.2, sourceTimeSec: 1.2 });
      expect(ctxAnnotated.frameAnnotations).toHaveLength(2);
      expect(ctxAnnotated.frameAnnotations?.[0]?.regionSummary).toContain("矩形框(25%-45%, 40%-55%)");
      expect(ctxAnnotated.frameAnnotations?.[1]?.regionSummary).toContain("点位(78%, 18%)");
    } finally {
      store.closeAll();
    }
  });

  it("builds deterministic stop-motion cadence filters, invalidates segment cache keys, and renders playable audio-synced MP4 via FFmpeg", async () => {
    expect(buildFrameCadenceFilter("native")).toBeNull();
    expect(buildFrameCadenceFilter("stop_motion_12fps")).toBe("fps=12,fps=30");
    expect(buildFrameCadenceFilter("stop_motion_8fps")).toBe("fps=8,fps=30");
    expect(appendCinematicVideoFilters("scale=640:360", { aspectRatio: "16:9", frameCadence: "stop_motion_12fps" })).toBe(
      "scale=640:360,fps=12,fps=30,format=yuv420p",
    );

    const baseKey: SegmentCacheKeyInput = {
      sourceSha256: "sha_demo",
      trimInSec: 0,
      trimOutSec: 2,
      effectiveDurationSec: 2,
      aspectRatio: "16:9",
      fps: "30",
      cameraMove: "固定",
      speechSha256: null,
      audioContract: "native_audio",
      subtitleText: "",
      subtitleStyle: "seg-v3",
    };
    const kNative = computeSegmentCacheKey({ ...baseKey, frameCadence: "native" });
    const k12 = computeSegmentCacheKey({ ...baseKey, frameCadence: "stop_motion_12fps" });
    const k8 = computeSegmentCacheKey({ ...baseKey, frameCadence: "stop_motion_8fps" });
    expect(k12).not.toBe(kNative);
    expect(k8).not.toBe(k12);

    const ffmpeg = await probeFfmpegStatus();
    if (!ffmpeg.available || !ffmpeg.ffmpegPath || !ffmpeg.ffprobePath) return;

    const workDir = mkdtempSync(path.join(tmpdir(), "aivora-cadence-ffmpeg-"));
    tempDirs.push(workDir);
    const out12 = path.join(workDir, "stop_12fps.mp4");
    const out8 = path.join(workDir, "stop_8fps.mp4");

    for (const [cadence, outPath] of [
      ["stop_motion_12fps", out12],
      ["stop_motion_8fps", out8],
    ] as const) {
      const vf = appendCinematicVideoFilters("scale=320:180,fps=30,format=yuv420p", {
        aspectRatio: "16:9",
        frameCadence: cadence,
      });
      await runMediaBinary(ffmpeg.ffmpegPath, [
        "-y",
        "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=2",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
        "-vf", vf,
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-ar", "48000", "-ac", "2",
        "-shortest",
        outPath,
      ]);
      expect(existsSync(outPath)).toBe(true);
      const probed = await probeMedia(outPath, ffmpeg.ffprobePath);
      const vDur = resolveEffectiveVideoDurationSec(probed) ?? 0;
      const aDur = resolveEffectiveAudioDurationSec(probed) ?? 0;
      expect(vDur).toBeGreaterThan(1.85);
      expect(vDur).toBeLessThan(2.15);
      expect(Math.abs(vDur - aDur)).toBeLessThan(0.15);
    }
  });
});
