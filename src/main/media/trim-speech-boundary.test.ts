import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isEpisodeSubtitleTrackStale } from "../../shared/episode-subtitle-track";
import { previewSegmentPosition } from "../../shared/preview-timeline";
import { ProjectStore } from "../storage/project-store";
import { importEpisodeSrtText } from "./episode-srt-import";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { BASE_FFMPEG } from "./ffmpeg-presets";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { probeLastIncludedVideoTimeSec } from "./video-selection-frame";
import { getEpisodePreviewTimeline } from "./preview-timeline";

const roots: string[] = [];
const stores: ProjectStore[] = [];
afterEach(() => { stores.splice(0).forEach((s) => s.closeAll()); roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })); });

async function decodeRgb(ffmpeg: string, input: string, sec: number, output: string): Promise<number[]> {
  await runMediaBinary(ffmpeg, [...BASE_FFMPEG, "-ss", String(sec), "-i", input, "-frames:v", "1", "-vf", "crop=16:16:16:16,format=rgb24", "-f", "rawvideo", output]);
  const rgb = readFileSync(output); const mean = [0, 0, 0];
  for (let i = 0; i < rgb.length; i += 1) mean[i % 3]! += rgb[i]! / (rgb.length / 3);
  return mean;
}
function toneAmplitude(pcm: Buffer, center: number, hz: number): number {
  const start = Math.round((center - 0.1) * 48000); const count = 9600; let real = 0; let imaginary = 0;
  for (let i = 0; i < count; i += 1) { const value = pcm.readFloatLE((start + i) * 4); const phase = 2 * Math.PI * hz * i / 48000; real += value * Math.cos(phase); imaginary += value * Math.sin(phase); }
  return 2 * Math.hypot(real, imaginary) / count;
}
const cases = [{ name: "zero-in-long", trimIn: 0, speechSec: 7 }, { name: "nonzero-in-long", trimIn: 1, speechSec: 7 }, { name: "short-speech-control", trimIn: 0, speechSec: 3 }];

describe("speech extension respects selected source boundaries", () => {
  it.each(cases)("$name: formal MP4, freeze seek and warm cache", async ({ name, trimIn, speechSec }) => {
    const ff = await probeFfmpegStatus(); expect(ff.available).toBe(true);
    const ffmpeg = ff.ffmpegPath!; const ffprobe = ff.ffprobePath!;
    const root = mkdtempSync(path.join(tmpdir(), "aivora-trim-boundary-")); roots.push(root);
    const store = new ProjectStore(path.join(root, "projects")); stores.push(store);
    const initial = store.createProject({ name, aspectRatio: "16:9" }); const projectId = initial.project.id; const episodeId = initial.episodes[0]!.id;
    const first = initial.shots[0]!; const second = store.createShot({ projectId, episodeId, sceneId: first.sceneId });
    const source = path.join(root, "selected-and-excluded.mp4"); const firstVideo = path.join(root, "first.mp4"); const speech = path.join(root, "speech.wav");
    const vExpr = trimIn ? `if(lt(T,${trimIn}),0,if(lt(T,${trimIn + 5}),1,2))` : "if(lt(T,5),1,2)";
    // RGB: red prefix (optional), green selected 5s, magenta excluded 3s. Audio: 220/330/990Hz respectively.
    await runMediaBinary(ffmpeg, [...BASE_FFMPEG, "-f", "lavfi", "-i", `nullsrc=s=640x360:r=30:d=${trimIn + 8},geq=r='if(eq(${vExpr},1),0,255)':g='if(eq(${vExpr},1),255,0)':b='if(eq(${vExpr},2),255,0)'`,
      "-f", "lavfi", "-i", `aevalsrc='0.12*sin(2*PI*if(lt(t,${trimIn}),220,if(lt(t,${trimIn + 5}),330,990))*t)':s=48000:d=${trimIn + 8}`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", source]);
    await runMediaBinary(ffmpeg, [...BASE_FFMPEG, "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=5", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=5", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", firstVideo]);
    await runMediaBinary(ffmpeg, [...BASE_FFMPEG, "-f", "lavfi", "-i", `sine=frequency=880:sample_rate=48000:duration=${speechSec}`, "-c:a", "pcm_s16le", speech]);
    store.updateShot({ projectId, shotId: first.id, durationSec: 5, trimInSec: 0, trimOutSec: 5, subtitle: "" });
    store.updateShot({ projectId, shotId: second.id, durationSec: 5, trimInSec: trimIn, trimOutSec: trimIn + 5, playbackRate: 1, freezeTailSec: 0, dialogue: "测试配音尾句", speaker: "旁白", audioMode: "ambient_plus_vo", subtitle: "" });
    store.importShotTakeFromPath({ projectId, shotId: first.id, kind: "video", sourceFilePath: firstVideo });
    store.importShotTakeFromPath({ projectId, shotId: second.id, kind: "video", sourceFilePath: source });
    store.importShotTakeFromPath({ projectId, shotId: second.id, kind: "speech", sourceFilePath: speech });
    if (speechSec === 7) expect((await importEpisodeSrtText({ projects: store, projectId, episodeId, rawText: "1\n00:00:11,000 --> 00:00:12,000\n快走！\n", ffprobePath: ffprobe })).ok).toBe(true);
    const workspace = store.openProject(projectId); const preview = await getEpisodePreviewTimeline({ workspace, episodeId, ffprobePath: ffprobe });
    expect(preview.ok).toBe(true); if (!preview.ok) return;
    expect(preview.timeline.totalDurationSec).toBe(speechSec === 7 ? 12.12 : 10);
    const events: Array<{ shotId: string; cacheKey: string; cached: boolean }> = [];
    const samples: Array<Record<string, unknown>> = [];
    const before = process.env.AIVORA_TRIM_EXPECT_LEAK === "1";
    for (const pass of ["cold", "warm"]) {
      const out = path.join(root, `${pass}.mp4`);
      const exported = await exportEpisodeToMp4({ workspace, projectDir: workspace.dirPath, episodeId, outputPath: out, exportMode: "formal", onSegmentCacheResult: (event) => events.push(event) });
      expect(exported.ok, exported.message).toBe(true);
      const time = speechSec === 7 ? 11.5 : 9.5;
      const rgb = await decodeRgb(ffmpeg, out, time, path.join(root, `${pass}.rgb`));
      const pcmFile = path.join(root, `${pass}.f32`);
      await runMediaBinary(ffmpeg, [...BASE_FFMPEG, "-i", out, "-vn", "-ar", "48000", "-ac", "1", "-f", "f32le", pcmFile]);
      const pcm = readFileSync(pcmFile); const tts880 = toneAmplitude(pcm, time, 880); const excluded990 = toneAmplitude(pcm, time, 990); const selected330 = toneAmplitude(pcm, 8.5, 330);
      samples.push({ pass, time, rgb, tts880, excluded990, selected330 });
      if (before && speechSec === 7) { expect(rgb[0]!).toBeGreaterThan(180); expect(rgb[2]!).toBeGreaterThan(180); expect(excluded990 / tts880).toBeGreaterThan(0.05); }
      else { expect(rgb[1]!).toBeGreaterThan(180); expect(rgb[0]!).toBeLessThan(40); expect(rgb[2]!).toBeLessThan(40); expect(excluded990).toBeLessThan(0.001); }
      expect(selected330).toBeGreaterThan(0.005);
      if (speechSec === 7) {
        expect(tts880).toBeGreaterThan(0.01);
        const frame = path.join(root, `${pass}-11.5.png`);
        await runMediaBinary(ffmpeg, [...BASE_FFMPEG, "-ss", "11.5", "-i", out, "-frames:v", "1", frame]);
        const stats = await runMediaBinary(ffmpeg, ["-hide_banner", "-nostdin", "-i", frame, "-vf", "crop=iw*0.8:ih*0.2:iw*0.1:ih*0.78,signalstats,metadata=print:file=-", "-f", "null", "-"]);
        expect(Number(`${stats.stdout}\n${stats.stderr}`.match(/lavfi\.signalstats\.YMAX=(\d+)/)?.[1] ?? 0)).toBeGreaterThan(220);
      }
    }
    expect(events.map((e) => e.cached)).toEqual([false, false, true, true]);
    const win = preview.timeline.windows[1]!;
    const logical = previewSegmentPosition(win, speechSec === 7 ? 11.5 : 10).sourceVideoTimeSec;
    const actualTarget = win.lastIncludedVideoTimeSec;
    const seek = actualTarget ?? logical;
    const seekRgb = await decodeRgb(ffmpeg, source, seek, path.join(root, "preview-seek.rgb"));
    if (before) expect(seekRgb[2]!).toBeGreaterThan(180);
    else { expect(seek).toBeLessThan(trimIn + 5); expect(seekRgb[1]!).toBeGreaterThan(180); expect(seekRgb[2]!).toBeLessThan(40); }
    const artifacts = process.env.AIVORA_TRIM_EVIDENCE;
    if (artifacts) {
      store.closeAll(); mkdirSync(artifacts, { recursive: true }); cpSync(root, path.join(artifacts, name), { recursive: true });
      writeFileSync(path.join(artifacts, `${name}.json`), JSON.stringify({ name, projectId, episodeId, logicalSeek: logical, actualTarget: seek, seekRgb, events, samples }, null, 2));
    }
  }, 120_000);
  it("uses decoded VFR timestamps instead of subtracting a guessed frame interval", async () => {
    const ff = await probeFfmpegStatus();
    const root = mkdtempSync(path.join(tmpdir(), "aivora-vfr-boundary-")); roots.push(root);
    const source = path.join(root, "variable.mp4");
    await runMediaBinary(ff.ffmpegPath!, [...BASE_FFMPEG, "-f", "lavfi", "-i",
      "nullsrc=s=64x64:r=10:d=1.2,geq=r='if(lt(T,0.3),255,if(lt(T,0.9),0,255))':g='if(between(T,0.3,0.89),255,0)':b='if(gte(T,0.9),255,0)'",
      "-vf", "select='eq(n,0)+eq(n,3)+gte(n,9)'", "-fps_mode", "vfr", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", source]);
    const time = await probeLastIncludedVideoTimeSec({ filePath: source, ffprobePath: ff.ffprobePath!, trimInSec: 0.2, trimOutSec: 0.9 });
    expect(time).toBeCloseTo(0.3, 6);
    const included = await decodeRgb(ff.ffmpegPath!, source, time, path.join(root, "included.rgb"));
    const excluded = await decodeRgb(ff.ffmpegPath!, source, 0.9, path.join(root, "excluded.rgb"));
    expect(included[1]!).toBeGreaterThan(180); expect(included[2]!).toBeLessThan(40);
    expect(excluded[2]!).toBeGreaterThan(180);
  });

  it.skipIf(!process.env.AIVORA_TRIM_MIGRATION_BASELINE)("bypasses real pre-fix v4 cache, then reuses the correct v5 cache", async () => {
    const baseline = process.env.AIVORA_TRIM_MIGRATION_BASELINE!;
    const meta = JSON.parse(readFileSync(path.join(baseline, "zero-in-long.json"), "utf8")) as { projectId: string; episodeId: string; events: Array<{ cacheKey: string }> };
    const ff = await probeFfmpegStatus();
    const root = mkdtempSync(path.join(tmpdir(), "aivora-cache-migration-")); roots.push(root);
    cpSync(path.join(baseline, "zero-in-long", "projects"), path.join(root, "projects"), { recursive: true });
    const store = new ProjectStore(path.join(root, "projects")); stores.push(store);
    let workspace = store.openProject(meta.projectId);
    const episode = workspace.episodes.find((e) => e.id === meta.episodeId);
    if (isEpisodeSubtitleTrackStale(workspace, episode)) {
      // Old v4 fixtures predate cut-bound SRTs. Verify the block, then reimport
      // only the known fixture cue in this copy before testing segment reuse.
      const blocked = await exportEpisodeToMp4({
        workspace, projectDir: workspace.dirPath, episodeId: meta.episodeId,
        outputPath: path.join(root, "stale.mp4"), exportMode: "formal",
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.message).toContain("旧整集 SRT");
      expect(episode?.subtitleCues).toMatchObject([{ startSec: 11, endSec: 12, text: "快走！" }]);
      const reimported = await importEpisodeSrtText({
        projects: store, projectId: meta.projectId, episodeId: meta.episodeId,
        rawText: "1\n00:00:11,000 --> 00:00:12,000\n快走！\n", ffprobePath: ff.ffprobePath!,
      });
      expect(reimported.ok, reimported.message).toBe(true);
      workspace = store.openProject(meta.projectId);
    }
    // Preserve only the real v4 entries in this isolated copy, so the migration check is repeatable.
    const cacheDir = path.join(workspace.dirPath, ".cache", "segments");
    const legacyFiles = new Set(meta.events.map((event) => `seg_${event.cacheKey}.mp4`));
    for (const file of readdirSync(cacheDir)) if (!legacyFiles.has(file)) rmSync(path.join(cacheDir, file), { force: true });
    const events: Array<{ cacheKey: string; cached: boolean }> = [];
    const samples = [];
    for (const pass of ["migrated-cold", "migrated-warm"]) {
      const out = path.join(root, `${pass}.mp4`);
      const exported = await exportEpisodeToMp4({ workspace, projectDir: workspace.dirPath, episodeId: meta.episodeId, outputPath: out, exportMode: "formal", onSegmentCacheResult: (event) => events.push(event) });
      expect(exported.ok, exported.message).toBe(true);
      const rgb = await decodeRgb(ff.ffmpegPath!, out, 11.5, path.join(root, `${pass}.rgb`));
      expect(rgb[1]!).toBeGreaterThan(180); expect(rgb[2]!).toBeLessThan(40);
      const pcmFile = path.join(root, `${pass}.f32`);
      await runMediaBinary(ff.ffmpegPath!, [...BASE_FFMPEG, "-i", out, "-vn", "-ar", "48000", "-ac", "1", "-f", "f32le", pcmFile]);
      const pcm = readFileSync(pcmFile); const excluded990 = toneAmplitude(pcm, 11.5, 990); const tts880 = toneAmplitude(pcm, 11.5, 880);
      expect(excluded990).toBeLessThan(0.001); expect(tts880).toBeGreaterThan(0.01); samples.push({ pass, rgb, excluded990, tts880 });
    }
    expect(events.map((event) => event.cached)).toEqual([false, false, true, true]);
    expect(events.some((event) => meta.events.some((old) => old.cacheKey === event.cacheKey))).toBe(false);
    const artifacts = process.env.AIVORA_TRIM_EVIDENCE;
    if (artifacts) {
      mkdirSync(artifacts, { recursive: true });
      writeFileSync(path.join(artifacts, "cache-migration.json"), JSON.stringify({ oldEvents: meta.events, events, samples }, null, 2));
    }
  }, 120_000);

});
