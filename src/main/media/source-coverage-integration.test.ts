import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { checkVideoFileCoverage } from "./source-coverage";
import { preflightEpisodeExport } from "./export-preflight";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";

it("blocks selecting or exporting a three-second picture against a four-second cut and checks original audio coverage", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-source-coverage-")), store = new ProjectStore(path.join(root, "projects"));
  try {
    const ff = await probeFfmpegStatus(); expect(ff.available).toBe(true);
    const project = store.createProject({ name: "源长", aspectRatio: "16:9" }), projectId = project.project.id, shotId = project.shots[0]!.id, episodeId = project.episodes[0]!.id;
    store.updateShot({ projectId, shotId, durationSec: 4, trimInSec: 0, trimOutSec: 4, playbackRate: 2, audioMode: "native_dialogue" });
    const make = async (name: string, videoSec: number, audioSec: number) => { const file = path.join(root, name); await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", `color=c=red:s=320x180:r=25:d=${videoSec}`, "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${audioSec}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", file]); return file; };
    const full = await make("full.mp4", 4, 4), short = await make("short.mp4", 3, 3), shortAudio = await make("short-audio.mp4", 4, 3);
    store.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: full, durationSec: 4 });
    let ws = store.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: short, durationSec: 3, preserveExistingSelection: true });
    const shot = ws.shots.find((item) => item.id === shotId)!, before = shot.selectedVideoTakeId, candidate = ws.takes.find((item) => item.shotId === shotId && item.kind === "video" && item.id !== before)!;
    expect(() => store.selectTake({ projectId, shotId, kind: "video", takeId: candidate.id })).toThrow(/短于/);
    expect(store.openProject(projectId).shots.find((item) => item.id === shotId)!.selectedVideoTakeId).toBe(before);
    expect(await checkVideoFileCoverage({ workspace: ws, shot, file: shortAudio, ffprobePath: ff.ffprobePath! })).toMatch(/声音/);
    const preserved = { mediaPath: candidate.mediaPath, mediaSha256: candidate.mediaSha256!, sourceTakeId: candidate.id, trimInSec: 0, trimOutSec: 4, offsetSec: 0, playbackRate: 1, gainDb: 0, capturedDialogue: "" };
    expect(await checkVideoFileCoverage({ workspace: ws, shot: { ...shot, nativeAudioEnabled: false, preservedNativeAudio: preserved }, file: full, ffprobePath: ff.ffprobePath!, keepOriginalAudio: true })).toMatch(/原声未覆盖/);
    ws = { ...ws, shots: ws.shots.map((item) => item.id === shotId ? { ...item, selectedVideoTakeId: candidate.id } : item) };
    expect((await preflightEpisodeExport({ workspace: ws, projectDir: ws.dirPath, episodeId })).blockingIssues.join(" ")).toMatch(/短于/);
    const output = path.join(root, "must-not-exist.mp4"), result = await exportEpisodeToMp4({ workspace: ws, projectDir: ws.dirPath, episodeId, outputPath: output, exportMode: "preview", runQc: false });
    expect(result.ok).toBe(false); expect(result.message).toMatch(/短于/); expect(existsSync(output)).toBe(false);
    // Explicitly set the source out-point to three seconds and request a one-second hold.
    store.updateShot({ projectId, shotId, durationSec: 3, trimOutSec: 3, playbackRate: 1, freezeTailSec: 1 });
    const deliberate = store.selectTake({ projectId, shotId, kind: "video", takeId: candidate.id });
    const explicitOutput = path.join(root, "explicit-hold.mp4");
    const explicit = await exportEpisodeToMp4({ workspace: deliberate, projectDir: deliberate.dirPath, episodeId, outputPath: explicitOutput, exportMode: "preview", runQc: false });
    expect(explicit.ok, explicit.message).toBe(true);
    const duration = await runMediaBinary(ff.ffprobePath!, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", explicitOutput]);
    expect(Number(duration.stdout.trim())).toBeGreaterThanOrEqual(3.95);
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
}, 60_000);
