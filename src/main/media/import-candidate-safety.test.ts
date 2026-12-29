import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";

it("keeps selected picture, speech, timing and SRT for candidate imports of all three media kinds", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-import-candidate-")), store = new ProjectStore(path.join(root, "projects"));
  try {
    const ff = await probeFfmpegStatus(); expect(ff.available).toBe(true);
    const w = store.createProject({ name: "导入候选", aspectRatio: "16:9" }), projectId = w.project.id, shotId = w.shots[0]!.id, episodeId = w.episodes[0]!.id;
    store.updateShot({ projectId, shotId, durationSec: 2, trimInSec: 0, trimOutSec: 2 });
    const video = path.join(root, "v.mp4"), audio = path.join(root, "a.wav"), image = path.join(root, "i.png");
    await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", "color=c=red:s=320x180:r=25:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", video]);
    await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2", audio]);
    writeFileSync(image, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
    for (const [kind, file] of [["video", video], ["image", image], ["speech", audio]] as const) store.importShotTakeFromPath({ projectId, shotId, kind, sourceFilePath: file, durationSec: kind === "image" ? null : 2 });
    store.withProjectDb(projectId, (db) => db.run("UPDATE episodes SET subtitle_cues_json = ? WHERE id = ?", JSON.stringify([{ id: "s", startSec: 0, endSec: 1, text: "原字幕" }]), episodeId));
    const before = store.openProject(projectId), beforeShot = before.shots.find((item) => item.id === shotId)!;
    const beforeSelection = [beforeShot.selectedVideoTakeId, beforeShot.selectedImageTakeId, beforeShot.selectedSpeechTakeId, beforeShot.trimInSec, beforeShot.trimOutSec, beforeShot.nativeAudioEnabled, beforeShot.preservedNativeAudio];
    for (const [kind, file] of [["video", video], ["image", image], ["speech", audio]] as const) {
      const after = store.importShotTakeFromPath({ projectId, shotId, kind, sourceFilePath: file, durationSec: kind === "image" ? null : 2, preserveExistingSelection: true });
      const shot = after.shots.find((item) => item.id === shotId)!;
      expect([shot.selectedVideoTakeId, shot.selectedImageTakeId, shot.selectedSpeechTakeId, shot.trimInSec, shot.trimOutSec, shot.nativeAudioEnabled, shot.preservedNativeAudio]).toEqual(beforeSelection);
      expect(after.episodes[0]!.subtitleCues).toEqual(before.episodes[0]!.subtitleCues);
      expect(after.takes.filter((take) => take.shotId === shotId && take.kind === kind && !take.isSelected)).not.toHaveLength(0);
    }
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
}, 60_000);
