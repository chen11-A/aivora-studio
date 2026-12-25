import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { preflightEpisodeExport } from "./export-preflight";
import { parseDetectIntervals } from "./export-qc";
import { BASE_FFMPEG } from "./ffmpeg-presets";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { probeFileDurationSec } from "./motion-filters";
import { getEpisodePreviewTimeline } from "./preview-timeline";
import type { Shot } from "../../shared/types/domain";

const roots: string[] = []; const stores: ProjectStore[] = [];
afterEach(() => { stores.splice(0).forEach((s) => s.closeAll()); roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })); });
const authored = (shot: Shot) => ({ durationSec: shot.durationSec, trimInSec: shot.trimInSec, trimOutSec: shot.trimOutSec,
  playbackRate: shot.playbackRate, freezeTailSec: shot.freezeTailSec, dialogue: shot.dialogue, subtitle: shot.subtitle, dialogueCues: shot.dialogueCues });

const cases = [
  { name: "six-second-control", replacementSec: 6, trimIn: 2, available: 4 },
  { name: "four-second-replacement", replacementSec: 4, trimIn: 2, available: 2 },
  { name: "zero-in-control", replacementSec: 4, trimIn: 0, available: 4 },
  { name: "empty-at-source-end", replacementSec: 4, trimIn: 4, available: 0 },
];

describe("local replacement preserves authored edits and preflight source availability", () => {
  it.each(cases)("$name: real import, preflight and formal rendering", async ({ name, replacementSec, trimIn, available }) => {
    const ff = await probeFfmpegStatus(); expect(ff.available && ff.ffmpegPath && ff.ffprobePath).toBeTruthy();
    const root = mkdtempSync(path.join(tmpdir(), "aivora-replace-trim-")); roots.push(root);
    const source = path.join(root, "original-6s.mp4"); const replacement = path.join(root, "replacement.mp4");
    await runMediaBinary(ff.ffmpegPath!, [...BASE_FFMPEG, "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=6",
      "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=6", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", source]);
    await runMediaBinary(ff.ffmpegPath!, [...BASE_FFMPEG, "-i", source, "-t", String(replacementSec), "-c", "copy", replacement]);
    const store = new ProjectStore(path.join(root, "projects")); stores.push(store);
    const initial = store.createProject({ name, aspectRatio: "16:9" });
    const projectId = initial.project.id; const episodeId = initial.episodes[0]!.id; const shotId = initial.shots[0]!.id;
    store.updateShot({ projectId, shotId, durationSec: 4, trimInSec: trimIn, trimOutSec: trimIn + 4, playbackRate: 1, freezeTailSec: 0,
      dialogue: "保留这句台词。", subtitle: "保留这行字幕。", speaker: "旁白", speakerStatus: "confirmed" });
    // Same duration probe + import path used by IMPORT_SHOT_TAKE; no Electron transport/dialog here.
    const before = store.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: source, durationSec: await probeFileDurationSec(source, "video") });
    const beforeAuthored = authored(before.shots[0]!); const oldTakeId = before.shots[0]!.selectedVideoTakeId;
    const normal = await preflightEpisodeExport({ workspace: before, projectDir: before.dirPath, episodeId });
    const after = store.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: replacement, durationSec: await probeFileDurationSec(replacement, "video") });
    expect(authored(after.shots[0]!)).toEqual(beforeAuthored); expect(after.shots[0]!.selectedVideoTakeId).not.toBe(oldTakeId);
    expect(after.takes.find((take) => take.id === oldTakeId)).toBeDefined();
    const report = await preflightEpisodeExport({ workspace: after, projectDir: after.dirPath, episodeId });
    if (available < 4) { expect(report.ok).toBe(false); expect(report.blockingIssues.length).toBeGreaterThan(0); }
    else { expect(report.ok).toBe(true); expect(report.blockingIssues).toEqual([]); }
    expect(report.shortClips).toEqual(available < 4 ? [{ shotId, shotTitle: after.shots[0]!.title, shotDurationSec: 4, clipDurationSec: available }] : []);
    if (available < 4) expect(report.warnings.some((w) => w.includes(`可用画面 ${available.toFixed(1)}s`))).toBe(true);
    const preview = await getEpisodePreviewTimeline({ workspace: after, episodeId, ffprobePath: ff.ffprobePath! });
    expect(preview.ok).toBe(true); if (!preview.ok) return;
    const mp4 = path.join(root, "formal.mp4");
    const exported = await exportEpisodeToMp4({ workspace: after, projectDir: after.dirPath, episodeId, outputPath: mp4, exportMode: "formal" })
      .catch((cause: unknown) => ({ ok: false, message: cause instanceof Error ? cause.message : String(cause) }));
    let freezes: Array<{ start: number; end: number }> = [];
    if (available === 4) {
      expect(exported.ok, exported.message).toBe(true); expect(existsSync(mp4)).toBe(true);
      const scan = await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-i", mp4, "-vf", "setpts=PTS-STARTPTS,freezedetect=n=-60dB:d=1", "-an", "-f", "null", "-"]);
      freezes = parseDetectIntervals(scan.stderr, "freeze", 4);
      writeFileSync(path.join(root, "freezedetect.log"), scan.stderr);
      expect(freezes).toEqual([]);
      expect(preview.timeline.windows[0]!.visualIssue).toBeUndefined();
    } else {
      if (available === 0) {
        expect(preview.timeline.windows[0]!.lastIncludedVideoTimeSec).toBeNull();
        expect(preview.timeline.windows[0]!.visualIssue?.kind).toBe("decode_failed");
      }
      expect(exported.ok).toBe(false); expect(existsSync(mp4)).toBe(false);
    }
    const evidence = { name, sourceDurationSec: replacementSec, beforeAuthored, afterAuthored: authored(after.shots[0]!), oldTakeId, newTakeId: after.shots[0]!.selectedVideoTakeId,
      normal, report, available, preview, exported, freezes };
    const artifacts = process.env.AIVORA_REPLACEMENT_TRIM_EVIDENCE;
    if (artifacts) { store.closeAll(); mkdirSync(artifacts, { recursive: true }); writeFileSync(path.join(root, "results.json"), JSON.stringify(evidence, null, 2)); cpSync(root, path.join(artifacts, name), { recursive: true }); }
  }, 90_000);
});
