import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { takeSelectionSnapshot } from "../../shared/take-selection-history";
import { ProjectStore } from "../storage/project-store";
import { restoreVideoSelectionSnapshot } from "../storage/take-selection-history";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { selectVideoPreservingAudio } from "./select-video-preserving-audio";

it("atomically preserves A audio with B picture, undoes and redoes both, and refuses to overwrite later edits", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-audio-history-")), store = new ProjectStore(path.join(root, "projects"));
  try {
    const ff = await probeFfmpegStatus(); expect(ff.available).toBe(true);
    const project = store.createProject({ name: "音画撤销", aspectRatio: "16:9" });
    const projectId = project.project.id, shotId = project.shots[0]!.id;
    store.updateShot({ projectId, shotId, durationSec: 2, trimInSec: 0, trimOutSec: 2 });
    for (const [i, hz] of [440, 880].entries()) {
      const file = path.join(root, `take${i}.mp4`);
      await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", "color=c=red:s=320x180:r=25:d=2", "-f", "lavfi", "-i", `sine=frequency=${hz}:sample_rate=48000:duration=2`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file]);
      store.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: file, durationSec: 2 });
    }
    let ws = store.openProject(projectId), shot = ws.shots.find((s) => s.id === shotId)!;
    const b = shot.selectedVideoTakeId!, a = ws.takes.find((t) => t.shotId === shotId && t.kind === "video" && t.id !== b)!;
    store.selectTake({ projectId, shotId, takeId: a.id, kind: "video" });
    const before = takeSelectionSnapshot(store.openProject(projectId).shots.find((s) => s.id === shotId)!);
    expect(before.nativeAudioEnabled).toBe(true); expect(before.preservedNativeAudio).toBeNull();
    ws = await selectVideoPreservingAudio(store, { projectId, shotId, takeId: b });
    shot = ws.shots.find((s) => s.id === shotId)!;
    const after = takeSelectionSnapshot(shot);
    expect(after).toMatchObject({ selectedVideoTakeId: b, nativeAudioEnabled: false, preservedNativeAudio: { sourceTakeId: a.id, trimInSec: 0, trimOutSec: 2 } });
    store.updateShot({ projectId, shotId, locked: true });
    expect(() => restoreVideoSelectionSnapshot(store, { projectId, shotId, expected: after, target: before })).toThrow(/锁定/);
    expect(store.openProject(projectId).shots.find(s => s.id === shotId)?.selectedVideoTakeId).toBe(after.selectedVideoTakeId);
    store.updateShot({ projectId, shotId, locked: false });
    restoreVideoSelectionSnapshot(store, { projectId, shotId, expected: after, target: before });
    store.closeAll();
    expect(takeSelectionSnapshot(store.openProject(projectId).shots.find((s) => s.id === shotId)!)).toEqual(before);
    restoreVideoSelectionSnapshot(store, { projectId, shotId, expected: before, target: after });
    store.closeAll();
    expect(takeSelectionSnapshot(store.openProject(projectId).shots.find((s) => s.id === shotId)!)).toEqual(after);
    store.updateShot({ projectId, shotId, nativeAudioEnabled: true, preservedNativeAudio: null });
    expect(() => restoreVideoSelectionSnapshot(store, { projectId, shotId, expected: after, target: before })).toThrow(/已被修改/);
    const beforeInvalid = takeSelectionSnapshot(store.openProject(projectId).shots.find((s) => s.id === shotId)!);
    await expect(selectVideoPreservingAudio(store, { projectId, shotId, takeId: "missing" })).rejects.toThrow(/不存在/);
    expect(takeSelectionSnapshot(store.openProject(projectId).shots.find((s) => s.id === shotId)!)).toEqual(beforeInvalid);
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
}, 60_000);

it("atomically retimes the new video while retaining the old four-second audio through undo and redo", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-retime-history-")), store = new ProjectStore(path.join(root, "projects"));
  try {
    const ff = await probeFfmpegStatus();
    const ws = store.createProject({ name: "变速保原声", aspectRatio: "16:9" });
    const projectId = ws.project.id, shotId = ws.shots[0]!.id;
    store.updateShot({ projectId, shotId, durationSec: 4, trimInSec: 0, trimOutSec: 4, playbackRate: 1 });
    for (const [i, duration] of [4, 3].entries()) {
      const file = path.join(root, `v${i}.mp4`);
      await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", `color=c=red:s=320x180:r=25:d=${duration}`, "-f", "lavfi", "-i", `sine=frequency=${i ? 880 : 440}:sample_rate=48000:duration=${duration}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file]);
      store.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: file, durationSec: duration, preserveExistingSelection: i === 1 });
    }
    const beforeShot = store.openProject(projectId).shots.find((s) => s.id === shotId)!;
    const candidate = store.openProject(projectId).takes.find((t) => t.shotId === shotId && t.kind === "video" && t.id !== beforeShot.selectedVideoTakeId)!;
    const before = takeSelectionSnapshot(beforeShot);
    await expect(selectVideoPreservingAudio(store, { projectId, shotId, takeId: candidate.id, candidateTiming: { trimInSec: 0, trimOutSec: 3, playbackRate: 1 } })).rejects.toThrow(/时长需与/);
    await expect(selectVideoPreservingAudio(store, { projectId, shotId, takeId: candidate.id, candidateTiming: { trimInSec: 0, trimOutSec: 4, playbackRate: 1 } })).rejects.toThrow(/不够长|短于/);
    expect(takeSelectionSnapshot(store.openProject(projectId).shots.find((s) => s.id === shotId)!)).toEqual(before);
    const result = await selectVideoPreservingAudio(store, { projectId, shotId, takeId: candidate.id, candidateTiming: { trimInSec: 0, trimOutSec: 3, playbackRate: 0.75 } });
    const after = takeSelectionSnapshot(result.shots.find((s) => s.id === shotId)!);
    expect(after).toMatchObject({ selectedVideoTakeId: candidate.id, trimOutSec: 3, playbackRate: 0.75, preservedNativeAudio: { sourceTakeId: before.selectedVideoTakeId, trimOutSec: 4, playbackRate: 1 } });
    store.updateShot({ projectId, shotId, locked: true });
    expect(() => restoreVideoSelectionSnapshot(store, { projectId, shotId, expected: after, target: before })).toThrow(/锁定/);
    expect(store.openProject(projectId).shots.find(s => s.id === shotId)?.selectedVideoTakeId).toBe(after.selectedVideoTakeId);
    store.updateShot({ projectId, shotId, locked: false });
    restoreVideoSelectionSnapshot(store, { projectId, shotId, expected: after, target: before });
    store.closeAll(); expect(takeSelectionSnapshot(store.openProject(projectId).shots.find((s) => s.id === shotId)!)).toEqual(before);
    restoreVideoSelectionSnapshot(store, { projectId, shotId, expected: before, target: after });
    store.closeAll(); expect(takeSelectionSnapshot(store.openProject(projectId).shots.find((s) => s.id === shotId)!)).toEqual(after);
    store.updateShot({ projectId, shotId, playbackRate: 1 });
    expect(() => restoreVideoSelectionSnapshot(store, { projectId, shotId, expected: after, target: before })).toThrow(/已被修改/);
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
}, 60_000);
