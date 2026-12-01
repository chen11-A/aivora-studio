import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { buildFinalizedEpisodeTimelinePlan } from "./episode-timeline-plan";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { evaluateQcSignals, parseDetectIntervals } from "./export-qc";
import { BASE_FFMPEG } from "./ffmpeg-presets";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";

const roots: string[] = []; const stores: ProjectStore[] = [];
afterEach(() => { stores.splice(0).forEach((s) => s.closeAll()); roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })); });

function amplitude(pcm: Buffer, center: number, hz: number): number {
  const count = 4800; const start = Math.round((center - 0.05) * 48000); let re = 0; let im = 0;
  for (let n = 0; n < count; n++) { const sample = pcm.readFloatLE((start + n) * 4); const phase = 2 * Math.PI * hz * n / 48000; re += sample * Math.cos(phase); im += sample * Math.sin(phase); }
  return 2 * Math.hypot(re, im) / count;
}

describe("QC only exempts the authored freeze, not speech-preserving padding", () => {
  it("compares actual formal MP4 frames, detected freezes and the independent audio tail", async () => {
    const ff = await probeFfmpegStatus(); expect(ff.available && ff.ffmpegPath && ff.ffprobePath).toBeTruthy();
    const root = mkdtempSync(path.join(tmpdir(), "aivora-freeze-qc-")); roots.push(root);
    const video = path.join(root, "dynamic-5s.mp4"); const speech = path.join(root, "speech-7s.wav");
    // Same 5s visual / 7s independent WAV fixture as the speech-extension regressions.
    // Synthetic tone tail is an objective preservation marker, not an audible spoken-sentence test.
    await runMediaBinary(ff.ffmpegPath!, [...BASE_FFMPEG, "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=5",
      "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=5", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", video]);
    await runMediaBinary(ff.ffmpegPath!, [...BASE_FFMPEG, "-f", "lavfi", "-i", "aevalsrc='0.12*sin(2*PI*if(lt(t,6.5),880,1320)*t)':s=48000:d=7", "-c:a", "pcm_s16le", speech]);
    const results = [];
    const baseline = process.env.AIVORA_FREEZE_QC_EXPECT_OVEREXEMPT === "1";
    for (const fixture of [
      { name: "speech-manual-0", freeze: 0, speech: true },
      { name: "speech-manual-0.10", freeze: 0.1, speech: true },
      { name: "authored-only-2.12", freeze: 2.12, speech: false },
      { name: "authored-only-1.01", freeze: 1.01, speech: false },
    ]) {
      const store = new ProjectStore(path.join(root, fixture.name, "projects")); stores.push(store);
      const initial = store.createProject({ name: fixture.name, aspectRatio: "16:9" });
      const projectId = initial.project.id; const episodeId = initial.episodes[0]!.id; const shotId = initial.shots[0]!.id;
      store.updateShot({ projectId, shotId, durationSec: 5, trimInSec: 0, trimOutSec: 5, playbackRate: 1, freezeTailSec: fixture.freeze,
        subtitle: "", dialogue: fixture.speech ? "测试配音尾句" : "", speaker: fixture.speech ? "旁白" : "" });
      store.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: video });
      if (fixture.speech) store.importShotTakeFromPath({ projectId, shotId, kind: "speech", sourceFilePath: speech });
      const workspace = store.openProject(projectId);
      const plan = await buildFinalizedEpisodeTimelinePlan({ workspace, projectDir: workspace.dirPath, episodeId, ffprobePath: ff.ffprobePath! });
      expect(plan.totalDurationSec).toBe(fixture.speech ? 7.12 : 5 + fixture.freeze);
      const mp4 = path.join(root, `${fixture.name}.mp4`);
      const exported = await exportEpisodeToMp4({ workspace, projectDir: workspace.dirPath, episodeId, outputPath: mp4, exportMode: "formal", runQc: true });
      expect(exported.ok, exported.message).toBe(true); expect(exported.qcReport?.status).not.toBe("failed");
      const detected = await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-i", mp4, "-vf", "setpts=PTS-STARTPTS,freezedetect=n=-60dB:d=1", "-an", "-f", "null", "-"]);
      const freezes = parseDetectIntervals(detected.stderr, "freeze", exported.durationSec!);
      const hashes = path.join(root, `${fixture.name}.framemd5`);
      await runMediaBinary(ff.ffmpegPath!, [...BASE_FFMPEG, "-i", mp4, "-map", "0:v:0", "-an", "-f", "framemd5", hashes]);
      const frames = readFileSync(hashes, "utf8").split(/\r?\n/).filter((line) => line && !line.startsWith("#")).map((line) => line.split(",").at(-1)!.trim());
      let audioTail: Record<string, number> | null = null;
      if (fixture.speech) {
        const pcm = path.join(root, `${fixture.name}.f32`);
        await runMediaBinary(ff.ffmpegPath!, [...BASE_FFMPEG, "-i", mp4, "-vn", "-ar", "48000", "-ac", "1", "-f", "f32le", pcm]);
        const samples = readFileSync(pcm); audioTail = { at6: amplitude(samples, 6, 880), at6_9: amplitude(samples, 6.9, 1320), decodedAudioSec: samples.length / 4 / 48000 };
        expect(audioTail.at6).toBeGreaterThan(0.01); expect(audioTail.at6_9).toBeGreaterThan(0.01); expect(audioTail.decodedAudioSec).toBeGreaterThanOrEqual(7);
        expect(freezes).toHaveLength(1); expect(freezes[0]!.start).toBeCloseTo(5 - 1 / 30, 4); expect(freezes[0]!.end - freezes[0]!.start).toBeGreaterThan(2.12);
      }
      const warnings = exported.qcReport!.issues.filter((issue) => issue.type === "freeze");
      expect(warnings.length).toBe(fixture.speech && !(baseline && fixture.freeze > 0) ? 1 : 0);
      expect(plan.exemptFreezeIntervals).toEqual(fixture.freeze > 0 ? [{ start: 5, end: baseline && fixture.speech ? 7.12 : Number((5 + fixture.freeze).toFixed(3)) }] : []);
      results.push({ fixture, plan: { durationSec: plan.totalDurationSec, exemptions: plan.exemptFreezeIntervals }, actualDuration: exported.durationSec, freezes, warnings, qc: exported.qcReport, frames, audioTail });
      writeFileSync(path.join(root, `${fixture.name}-detect.log`), detected.stderr);
    }
    // 0 and 0.10s authored freeze yield identical media, only their QC policy differs before the fix.
    expect(results[0]!.frames).toEqual(results[1]!.frames);
    expect(results[0]!.freezes).toEqual(results[1]!.freezes);
    expect(results[0]!.frames).toEqual(results[2]!.frames); // Same total freeze, now wholly user-authored.
    const artifacts = process.env.AIVORA_FREEZE_QC_EVIDENCE;
    if (artifacts) {
      stores.forEach((store) => store.closeAll()); mkdirSync(artifacts, { recursive: true });
      writeFileSync(path.join(root, "results.json"), JSON.stringify(results, null, 2)); cpSync(root, path.join(artifacts, "media"), { recursive: true });
    }
  }, 120_000);

  it("keeps authored-only freezes exempt across float rounding and a frame of detection drift", () => {
    const report = evaluateQcSignals({ durationSec: 7.133333, hasAudioStream: true, blackIntervals: [], silenceIntervals: [],
      freezeIntervals: [{ start: 5 - 1 / 30 - 1e-7, end: 7.133333 }], exemptFreezeIntervals: [{ start: 5, end: 5 + 2.12 }],
      integratedLufs: -16, truePeakDbtp: -3, shotWindows: [], dialogueIntervals: [], loudnessNormalized: true });
    expect(report.issues).toEqual([]);
  });
});
