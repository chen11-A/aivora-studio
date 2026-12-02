import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { extractCanonicalCastAndScenes, resolveParagraphSpeaker } from "../skills/cast-extractor";
import * as ffmpegLocator from "./ffmpeg-locator";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { runOrResumeMultiEpisodeExport } from "./multi-episode-exporter";
import { probeLastIncludedVideoTimeSec } from "./video-selection-frame";

const tempDirs: string[] = [];
const stores: ProjectStore[] = [];

afterEach(() => {
  stores.splice(0).forEach((s) => s.closeAll());
  tempDirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
  vi.restoreAllMocks();
});

describe("v2.6.2 QA ledger regressions (main process: #09, #06, #03)", () => {
  it("#09: multi-episode mergeAll resume reuses existing merged MP4 when 0 episodes re-render, and writes non-colliding _02.mp4 after editing one episode", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const ffmpeg = ff.ffmpegPath!;
    const ffprobe = ff.ffprobePath!;

    const base = mkdtempSync(path.join(tmpdir(), "aivora-v262-merge-resume-"));
    tempDirs.push(base);
    const store = new ProjectStore(path.join(base, "ws"));
    stores.push(store);
    const outDir = path.join(base, "delivery-out");

    const sampleMp4 = path.join(base, "clip.mp4");
    await runMediaBinary(ffmpeg, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x1e3a5f:s=320x180:r=30:d=0.6",
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=0.6",
      "-t", "0.6", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
      sampleMp4,
    ]);

    const created = store.createProject({ name: "多集续跑合片回归", aspectRatio: "16:9" });
    const ep1Id = created.episodes[0]!.id;
    const ep2Id = store.createEpisode(created.project.id, "第 2 集").id;
    const ws0 = store.openProject(created.project.id);
    const epShotIds: Record<string, string> = {};
    for (const epId of [ep1Id, ep2Id]) {
      const sc = ws0.scenes.find((s) => s.episodeId === epId)!;
      const existing = ws0.shots.find((s) => s.episodeId === epId);
      const shotId = existing ? existing.id : store.createShot({ projectId: created.project.id, episodeId: epId, sceneId: sc.id }).id;
      epShotIds[epId] = shotId;
      store.updateShot({ projectId: created.project.id, shotId, durationSec: 0.6, subtitle: `字幕 ${epId}` });
      store.importShotTakeFromPath({ projectId: created.project.id, shotId, kind: "video", sourceFilePath: sampleMp4 });
    }

    const fastExporter = async (args: { outputPath: string }) => {
      await runMediaBinary(ffmpeg, ["-hide_banner", "-nostdin", "-y", "-i", sampleMp4, "-c", "copy", args.outputPath]);
      return {
        ok: true,
        outputPath: args.outputPath,
        durationSec: 0.6,
        qcReport: {
          ok: true, status: "passed" as const, checkedAt: new Date().toISOString(), durationSec: 0.6,
          integratedLufs: -16, truePeakDbtp: -1.5, loudnessNormalized: false, issues: [], summary: "ok",
        },
        message: "ok",
      };
    };

    // Run 1: initial 2-episode mergeAll
    const run1 = await runOrResumeMultiEpisodeExport({
      projects: store, projectId: created.project.id, episodeIds: [ep1Id, ep2Id],
      outputDir: outDir, mergeAll: true, exporter: fastExporter,
    });
    expect(run1.ok).toBe(true);
    expect(run1.rerenderedCount).toBe(2);
    expect(run1.mergedOutputPath).toBeTruthy();
    expect(existsSync(run1.mergedOutputPath!)).toBe(true);
    const mergedV1Path = run1.mergedOutputPath!;
    const mergedV1Bytes = readFileSync(mergedV1Path);

    // Run 2: resume SAME queueId with zero edits -> reuses existing merged MP4 cleanly without overwrite error
    const run2 = await runOrResumeMultiEpisodeExport({
      projects: store, projectId: created.project.id, episodeIds: [ep1Id, ep2Id],
      outputDir: outDir, queueId: run1.queue.queueId, mergeAll: true, exporter: fastExporter,
    });
    expect(run2.ok).toBe(true);
    expect(run2.skippedVerifiedCount).toBe(2);
    expect(run2.rerenderedCount).toBe(0);
    expect(run2.mergedOutputPath).toBe(mergedV1Path);
    expect(readFileSync(mergedV1Path).equals(mergedV1Bytes)).toBe(true);

    // Run 3: edit ep2 subtitle -> resume SAME queueId -> skips ep1, re-renders ep2, writes non-colliding _02.mp4
    store.updateShot({ projectId: created.project.id, shotId: epShotIds[ep2Id]!, subtitle: "修订版第 2 集字幕" });
    const run3 = await runOrResumeMultiEpisodeExport({
      projects: store, projectId: created.project.id, episodeIds: [ep1Id, ep2Id],
      outputDir: outDir, queueId: run1.queue.queueId, mergeAll: true, exporter: fastExporter,
    });
    expect(run3.ok).toBe(true);
    expect(run3.skippedVerifiedCount).toBe(1);
    expect(run3.rerenderedCount).toBe(1);
    expect(run3.mergedOutputPath).toBeTruthy();
    expect(run3.mergedOutputPath).not.toBe(mergedV1Path);
    expect(path.basename(run3.mergedOutputPath!)).toMatch(/_02\.mp4$/);
    expect(existsSync(run3.mergedOutputPath!)).toBe(true);
    // Original v1 merged MP4 must remain untouched (anti-overwrite guarantee preserved)
    expect(readFileSync(mergedV1Path).equals(mergedV1Bytes)).toBe(true);
    const { stdout } = await runMediaBinary(ffprobe, [
      "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", run3.mergedOutputPath!,
    ]);
    expect(Number(stdout.trim())).toBeGreaterThan(1.0);
  }, 60_000);

  it("#06: probeLastIncludedVideoTimeSec caches unchanged files and immediately invalidates when overwritten", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const base = mkdtempSync(path.join(tmpdir(), "aivora-v262-probe-cache-"));
    tempDirs.push(base);
    const clip = path.join(base, "probe-target.mp4");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x224466:s=160x90:r=30:d=1",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", clip,
    ]);

    const spy = vi.spyOn(ffmpegLocator, "runMediaBinary");
    const pts1 = await probeLastIncludedVideoTimeSec({ filePath: clip, ffprobePath: ff.ffprobePath!, trimInSec: 0, trimOutSec: 1 });
    const pts2 = await probeLastIncludedVideoTimeSec({ filePath: clip, ffprobePath: ff.ffprobePath!, trimInSec: 0, trimOutSec: 1 });
    expect(pts2).toBe(pts1);
    expect(spy).toHaveBeenCalledTimes(1);

    // Overwriting with corrupt bytes MUST invalidate cache and reject
    writeFileSync(clip, "corrupted-mp4-bytes");
    await expect(
      probeLastIncludedVideoTimeSec({ filePath: clip, ffprobePath: ff.ffprobePath!, trimInSec: 0, trimOutSec: 1 }),
    ).rejects.toThrow();
    expect(spy).toHaveBeenCalledTimes(2);
  }, 30_000);

  it("#03: offline cast/scene extractor cleans verbal scene clauses, rejects expression phrases as characters, and captures Shen Yan", () => {
    const paragraphs = [
      "第一场　雨夜旧书店",
      "入秋的大雨敲打着老街青石板，晚照书店里暖黄台灯微亮。林晚蹲在书架边清点旧账本，沈砚推门而入，黑风衣滴着雨水。",
      "林晚：「雨还没停，账本你收好了吗？」",
      "沈砚压低声音指向柜台下的布袋：「别回头，钥匙还在蓝布袋里，等会儿去临江茶楼二楼靠窗那桌汇合，切记别走正门。」",
      "第二场　临江茶楼",
      "雨雾漫过临江木窗，二楼茶座灯影摇曳。林晚推开雕花木门走近靠窗茶桌，茶杯还冒着热气。",
      "林晚：「二楼靠窗那桌，已经有人提前到了。」",
      "沈砚翻开泛黄的账本推到桌中央，目光沉静：「账本上的名字，原来一直都是你！」",
    ];
    const extracted = extractCanonicalCastAndScenes(paragraphs);
    const charNames = extracted.assets.filter((a) => a.kind === "character").map((a) => a.name);
    const sceneNames = extracted.assets.filter((a) => a.kind === "scene").map((a) => a.name);

    expect(charNames).toContain("林晚");
    expect(charNames).toContain("沈砚");
    expect(charNames).not.toContain("目光沉静");

    expect(sceneNames).toContain("雨夜旧书店");
    expect(sceneNames).toContain("晚照书店");
    expect(sceneNames).toContain("临江茶楼");
    expect(sceneNames).not.toContain("大雨敲打着老街");
    expect(sceneNames).not.toContain("会儿去临江茶楼");

    const sp1 = resolveParagraphSpeaker(paragraphs[3]!, extracted.canonicalCharacterNames);
    const sp2 = resolveParagraphSpeaker(paragraphs[7]!, extracted.canonicalCharacterNames);
    expect(sp1.speaker).toBe("沈砚");
    expect(sp1.speakerStatus).toBe("confirmed");
    expect(sp2.speaker).toBe("沈砚");
    expect(sp2.speakerStatus).toBe("confirmed");
  });
});
