import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { undoSeamAdoption } from "../storage/seam-adoption-history";
import { rejectSeamCandidate } from "../storage/seam-candidate-rejection";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { upsertSeamCandidateOnNextShot } from "./seam-continuation-analysis";
import { adoptSeamContinuationCandidate } from "./seam-continuation-service";

it("undoes only an unchanged local seam adoption and keeps a rejected candidate out of automatic selection", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-seam-undo-")), store = new ProjectStore(path.join(root, "projects"));
  try {
    const ff = await probeFfmpegStatus(); expect(ff.available).toBe(true);
    const ws = store.createProject({ name: "接缝撤销", aspectRatio: "16:9" });
    const projectId = ws.project.id, episodeId = ws.episodes[0]!.id, prev = ws.shots[0]!;
    const next = store.createShot({ projectId, episodeId, sceneId: prev.sceneId });
    store.updateShot({ projectId, shotId: next.id, durationSec: 2, trimInSec: 0, trimOutSec: 2 });
    for (const [i, hz] of [440, 880].entries()) {
      const file = path.join(root, `v${i}.mp4`);
      await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", "color=c=red:s=320x180:r=25:d=2", "-f", "lavfi", "-i", `sine=frequency=${hz}:sample_rate=48000:duration=2`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file]);
      store.importShotTakeFromPath({ projectId, shotId: next.id, kind: "video", sourceFilePath: file, durationSec: 2 });
    }
    let current = store.openProject(projectId), target = current.shots.find((shot) => shot.id === next.id)!;
    const b = current.takes.find((take) => take.id === target.selectedVideoTakeId)!, a = current.takes.find((take) => take.shotId === next.id && take.kind === "video" && take.id !== b.id)!;
    store.selectTake({ projectId, shotId: next.id, takeId: a.id, kind: "video" });
    const now = new Date().toISOString();
    upsertSeamCandidateOnNextShot(store, projectId, next.id, { id: "candidate", prevShotId: prev.id, nextShotId: next.id, strategy: "extend_tail", placement: "replace_next", handoffTarget: "flow_frames", status: "returned_candidate", prompt: "局部", actionBeat: "", referenceLabels: [], excludedZoneLabels: [], sourcePrevTakeId: null, sourcePrevTrimInSec: 0, sourcePrevTrimOutSec: 1, packDir: null, dropDir: null, flowUrl: null, candidateTakeId: b.id, mediaPath: b.mediaPath, mediaSha256: b.mediaSha256, durationSec: 2, jobId: null, createdAt: now, updatedAt: now });
    const before = store.openProject(projectId), beforeShot = before.shots.find((s) => s.id === next.id)!;
    const result = await adoptSeamContinuationCandidate({ projects: store }, { projectId, episodeId, nextShotId: next.id, candidateId: "candidate", keepOriginalAudio: true });
    expect(result.ok, result.message).toBe(true);
    target = store.openProject(projectId).shots.find((s) => s.id === next.id)!;
    expect(target).toMatchObject({ selectedVideoTakeId: b.id, nativeAudioEnabled: false, preservedNativeAudio: { sourceTakeId: a.id } });
    undoSeamAdoption(store, { projectId, episodeId, candidateId: "candidate" });
    store.closeAll();
    target = store.openProject(projectId).shots.find((s) => s.id === next.id)!;
    expect(target).toMatchObject({ selectedVideoTakeId: a.id, nativeAudioEnabled: true, preservedNativeAudio: null });
    expect((await adoptSeamContinuationCandidate({ projects: store }, { projectId, episodeId, nextShotId: next.id, candidateId: "candidate", keepOriginalAudio: true })).ok).toBe(true);
    store.updateShot({ projectId, shotId: prev.id, title: "后续新工作" });
    expect(() => undoSeamAdoption(store, { projectId, episodeId, candidateId: "candidate" })).toThrow(/新工作/);
    store.updateShot({ projectId, shotId: prev.id, title: prev.title });
    // updated_at itself is a change: once edited, the operation remains conservatively blocked.
    expect(() => undoSeamAdoption(store, { projectId, episodeId, candidateId: "candidate" })).toThrow(/新工作/);
    expect(beforeShot.selectedVideoTakeId).toBe(a.id);
    current = store.openProject(projectId);
    expect(current.shots.find((s) => s.id === next.id)!.selectedVideoTakeId).toBe(b.id);
    expect(() => rejectSeamCandidate(store, { projectId, episodeId, nextShotId: next.id, candidateId: "candidate" })).toThrow(/先撤销/);
    current = store.addSyntheticTake({ projectId, shotId: next.id, kind: "video" });
    const c = current.takes.find((take) => take.shotId === next.id && take.kind === "video" && take.id !== a.id && take.id !== b.id)!;
    const prior = current.shots.find((s) => s.id === next.id)!.seamState!.seamContinuations![0]!;
    upsertSeamCandidateOnNextShot(store, projectId, next.id, { ...prior, id: "rejected", status: "returned_candidate", candidateTakeId: c.id, mediaPath: c.mediaPath, mediaSha256: c.mediaSha256 });
    rejectSeamCandidate(store, { projectId, episodeId, nextShotId: next.id, candidateId: "rejected" });
    expect(() => store.selectTake({ projectId, shotId: next.id, takeId: c.id, kind: "video" })).toThrow(/拒绝/);
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
}, 60_000);
