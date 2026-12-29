import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createProject, openProject, fixtureProjectInput, requireAsset,
  type ProjectCommand, type ProjectRepository, type TimelineValidator,
} from "../core";
import {
  appendVideoClip, compileTimeline, frameToTick, trimClip, type TimelineDocument,
} from "../timeline";
import { exportMp4, importMedia, previewFrame, type MediaTools } from "../media";

// Run against the real local FFmpeg executables, never a provider. A CI machine
// without them is not a passed media integration fixture.
const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_V4_FFMPEG ?? process.env.V4_FFMPEG_PATH ?? process.env.FFMPEG_PATH ?? "ffmpeg",
  ffprobePath: process.env.AIVORA_V4_FFPROBE ?? process.env.V4_FFPROBE_PATH ?? process.env.FFPROBE_PATH ?? "ffprobe",
};
const rate = { num: 30, den: 1 };
const tick = (frame: number) => frameToTick(frame, rate);
const blank: TimelineDocument = {
  version: 1, width: 160, height: 90, frameRate: rate, audioMode: "tracks", tracks: [],
};
const validate: TimelineValidator<TimelineDocument> = (timeline, assets) => {
  const plan = compileTimeline(timeline);
  for (const span of [...plan.videoSpans, ...plan.audioSpans]) {
    const asset = requireAsset(assets, span.assetId);
    if ((asset.durationTick ?? 0) < span.sourceOutTick) throw new Error("source exceeds actual duration");
  }
};

function ffmpeg(args: string[]): Buffer {
  return execFileSync(tools.ffmpegPath, ["-hide_banner", "-loglevel", "error", ...args], {
    maxBuffer: 8 * 1024 * 1024,
  });
}

function video(path: string, color: string, fps: number): void {
  ffmpeg(["-f", "lavfi", "-i", `color=c=${color}:s=160x90:r=${fps}:d=4`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "1", path]);
}

function actualFrameCount(path: string): number {
  const out = execFileSync(tools.ffprobePath, [
    "-v", "error", "-select_streams", "v:0", "-count_frames",
    "-show_entries", "stream=nb_read_frames", "-of", "default=nw=1:nk=1", path,
  ], { encoding: "utf8" });
  return Number(out.trim());
}

function rgb(path: string, frame?: number): Buffer {
  const filter = frame === undefined
    ? "scale=1:1,format=rgb24"
    : `select=eq(n\\,${frame}),scale=1:1,format=rgb24`;
  return ffmpeg(["-i", path, "-vf", filter, "-frames:v", "1", "-f", "rawvideo", "-"]);
}

function isRed(pixel: Buffer) {
  expect(pixel).toHaveLength(3);
  expect(pixel[0]!).toBeGreaterThan(pixel[2]! + 100);
}

function isBlue(pixel: Buffer) {
  expect(pixel).toHaveLength(3);
  expect(pixel[2]!).toBeGreaterThan(pixel[0]! + 100);
}

function sha(path: string) { return createHash("sha256").update(readFileSync(path)).digest("hex"); }

function command(repo: ProjectRepository<TimelineDocument>, command: ProjectCommand<TimelineDocument>) {
  return repo.execute({ command, operationId: randomUUID(), expectedRevision: repo.snapshot().revision });
}

describe("v4 Phase 0 integration (real files, core + timeline + media)", () => {
  it("keeps an in-flight immutable export distinct across trim, undo and reopen; verifies preview and no overwrite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aivora-v4-real-"));
    const projectDir = join(dir, "两场四镜工程");
    let repo: ProjectRepository<TimelineDocument> | undefined;
    let resume = () => {};
    let pendingExport: ReturnType<typeof exportMp4> | undefined;
    try {
      const a = join(dir, "A.mp4"), b = join(dir, "B.mp4"), wav = join(dir, "marker.wav");
      video(a, "red", 24);
      video(b, "blue", 30);
      // A non-musical diagnostic marker at one second in a separate 48 kHz track.
      ffmpeg(["-f", "lavfi", "-i", "aevalsrc=if(between(n\\,48000\\,48031)\\,0.4\\,0):s=48000:d=2",
        "-c:a", "pcm_s16le", wav]);
      const originals = [sha(a), sha(b), sha(wav)];
      repo = createProject(projectDir, fixtureProjectInput(blank), validate);
      const aa = await importMedia(a, projectDir, tools);
      const bb = await importMedia(b, projectDir, tools);
      const sound = await importMedia(wav, projectDir, tools);
      for (const asset of [aa, bb, sound]) command(repo, { type: "addAsset", asset });
      expect(repo.snapshot().assets).toHaveLength(3);
      let doc: TimelineDocument = blank;
      // Same original is deliberately reused in another slot.
      for (const clip of [
        { id: "shot-1", assetId: aa.id, sourceInTick: tick(15), sourceOutTick: tick(60) },
        { id: "shot-2", assetId: bb.id, sourceInTick: tick(0), sourceOutTick: tick(30) },
        { id: "shot-3", assetId: aa.id, sourceInTick: tick(60), sourceOutTick: tick(90) },
        { id: "shot-4", assetId: bb.id, sourceInTick: tick(30), sourceOutTick: tick(75) },
      ]) doc = appendVideoClip(doc, "video-main", clip);
      doc = {
        ...doc,
        tracks: [...doc.tracks, { id: "sound-marker", kind: "audio",
          clips: [{ id: "marker", assetId: sound.id, sourceInTick: 0, sourceOutTick: tick(60), timelineStartTick: 0 }],
        }],
      };
      const base = command(repo, { type: "replaceTimeline", timeline: doc });
      const planA = compileTimeline(base.timeline);
      expect(planA.totalFrames).toBe(150);
      expect(planA.totalAudioSamples48k).toBe(240_000);
      expect(await repo.verifyAssets()).toEqual([]);
      const originalTimeline = JSON.stringify(base.timeline);
      const originalA3 = planA.videoSpans[2];
      let entered = () => {};
      const resolverEntered = new Promise<void>((resolve) => { entered = resolve; });
      const barrier = new Promise<void>((resolve) => { resume = resolve; });
      const oldPath = join(dir, "snapshot-A.mp4");
      const resolveCurrent = (assetId: string) => repo!.resolveAssetPath(assetId);
      pendingExport = exportMp4(planA, async (assetId) => {
        entered();
        await barrier;
        return resolveCurrent(assetId);
      }, oldPath, tools);
      // If resolving fails before reaching the barrier, fail promptly rather than timeout.
      await Promise.race([resolverEntered, pendingExport]);
      const trimmed = command(repo, {
        type: "replaceTimeline",
        timeline: trimClip(base.timeline, "video-main", "shot-2", tick(0), tick(15)),
      });
      const planB = compileTimeline(trimmed.timeline);
      expect(planB.totalFrames).toBe(135);
      expect(planB.videoSpans[2]?.assetId).toBe(originalA3?.assetId);
      expect(planB.videoSpans[2]?.sourceInTick).toBe(originalA3?.sourceInTick);
      expect(planB.videoSpans[2]?.sourceOutTick).toBe(originalA3?.sourceOutTick);
      resume();
      const old = await pendingExport;
      pendingExport = undefined;
      expect(old.sha256).toBe(sha(oldPath));
      expect(actualFrameCount(oldPath)).toBe(150);
      expect(repo.snapshot().revision).toBe(trimmed.revision);
      expect(compileTimeline(repo.snapshot().timeline).totalFrames).toBe(135);
      const p44 = join(dir, "preview44.png"), p45 = join(dir, "preview45.png");
      await previewFrame(planA, 44, resolveCurrent, p44, tools);
      await previewFrame(planA, 45, resolveCurrent, p45, tools);
      isRed(rgb(p44)); isBlue(rgb(p45));
      isRed(rgb(oldPath, 44)); isBlue(rgb(oldPath, 45));
      const newPath = join(dir, "snapshot-B.mp4");
      await exportMp4(planB, resolveCurrent, newPath, tools);
      expect(actualFrameCount(newPath)).toBe(135);
      const oldDigest = sha(oldPath);
      await expect(exportMp4(planB, resolveCurrent, oldPath, tools)).rejects.toThrow();
      expect(sha(oldPath)).toBe(oldDigest);
      // Cancel before committing an output: no falsely completed file.
      const cancel = new AbortController();
      cancel.abort();
      const cancelled = join(dir, "cancelled.mp4");
      await expect(exportMp4(planB, resolveCurrent, cancelled, tools, cancel.signal)).rejects.toThrow();
      expect(existsSync(cancelled)).toBe(false);
      const undone = repo.undo(trimmed.revision, randomUUID());
      expect(JSON.stringify(undone.timeline)).toBe(originalTimeline);
      const undoRevision = undone.revision;
      repo.close(); repo = undefined;
      repo = openProject(projectDir, validate);
      expect(repo.snapshot().revision).toBe(undoRevision);
      expect(compileTimeline(repo.snapshot().timeline).totalFrames).toBe(150);
      expect(await repo.verifyAssets()).toEqual([]);
      expect([sha(a), sha(b), sha(wav)]).toEqual(originals);
    } finally {
      resume();
      if (pendingExport) await pendingExport.catch(() => undefined);
      repo?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
