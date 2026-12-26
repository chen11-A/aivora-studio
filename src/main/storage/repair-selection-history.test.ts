import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { reviewContext } from "../../shared/candidate-review-context";
import { deliverySelectionIssue, episodeReviewIssue } from "../../shared/delivery-selection";
import { retakeNote } from "../../shared/retake-credit";
import { retakeReleaseIssue } from "../../shared/retake-release";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { takeSelectionSnapshot, type TakeSelectionSnapshot } from "../../shared/take-selection-history";
import { ProjectStore } from "./project-store";
import { saveCandidateReview } from "./save-candidate-review";
import { restoreVideoSelectionSnapshot } from "./take-selection-history";

let root: string, store: ProjectStore, projectId: string, shotId: string;
let a: TakeSelectionSnapshot, b: TakeSelectionSnapshot, lockedB: TakeSelectionSnapshot, rejectedId: string;
const load = () => store.openProject(projectId);
const snapshot = () => takeSelectionSnapshot(load().shots.find(s => s.id === shotId)!);
const restore = (expected: TakeSelectionSnapshot, target: TakeSelectionSnapshot) =>
  restoreVideoSelectionSnapshot(store, { projectId, shotId, expected, target });
function markC(failed: boolean) {
  const ws = load(), shot = ws.shots.find(s => s.id === shotId)!, take = ws.takes.find(t => t.id === rejectedId)!;
  const context = reviewContext({ projectId, shot, take });
  saveCandidateReview(store, { projectId, shotId, episodeId: shot.episodeId, takeId: take.id, mediaSha256: take.mediaSha256!,
    expectedRevision: take.candidateReview?.revision ?? 0, stamp: context.stamp,
    marks: context.beats.map(() => failed ? "fail" : "pass"), note: "核对动作", screening: "" });
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "review-history-"));
  store = new ProjectStore(join(root, "library"));
  const workspace = store.createProject({ name: "重做选版", aspectRatio: "16:9" });
  projectId = workspace.project.id;
  shotId = workspace.shots[0]!.id;
  store.updateShot({ projectId, shotId, durationSec: 4, trimInSec: 0, trimOutSec: 4 });
  for (const label of ["A", "B", "C"]) {
    const sourceFilePath = join(root, label + ".mp4");
    writeFileSync(sourceFilePath, label);
    store.importShotTakeFromPath({ projectId, shotId, kind: "video", durationSec: 4,
      sourceFilePath, preserveExistingSelection: label !== "A" });
  }
  a = snapshot();
  const [original, second, third] = load().takes.filter(t => t.shotId === shotId && t.kind === "video")
    .sort((left, right) => left.versionNumber - right.versionNumber);
  rejectedId = third!.id;
  store.selectTake({ projectId, shotId, kind: "video", takeId: second!.id });
  b = snapshot();
  restore(b, a);
  lockedB = { ...b, nativeAudioEnabled: false, preservedNativeAudio: {
    sourceTakeId: original!.id, sourceVersionNumber: original!.versionNumber, mediaPath: original!.mediaPath,
    mediaSha256: original!.mediaSha256!, offsetSec: 0, trimInSec: 0, trimOutSec: 4, playbackRate: 1,
    gainDb: 0, capturedDialogue: "",
  } };
});
afterEach(() => {
  store.closeAll();
  rmSync(root, { recursive: true, force: true });
});

it("rechecks a different take's new repair lock before replaying an old native-audio swap", () => {
  markC(true);
  store.closeAll();
  expect(() => restore(a, b)).toThrow("返修");
  expect(snapshot()).toEqual(a);
  expect(load().takes.filter(t => t.kind === "video" && t.isSelected).map(t => t.id)).toEqual([a.selectedVideoTakeId]);
  markC(false);
  restore(a, b);
  expect(snapshot()).toEqual(b);
});

it("rejects obsolete approval even with no outstanding repairs", () => {
  markC(false);
  store.updateShot({projectId,shotId,visualPrompt:"从夹层重夹后平抽"});
  expect(() => restore(a,{...a,selectedVideoTakeId:rejectedId})).toThrow("审片依据已变化");
  expect(snapshot()).toEqual(a);
});

it("binds a limited splice to the original attempt, frames and revision, preserving preview and safe undo", () => {
  const ws = load(), shot = ws.shots.find(s => s.id === shotId)!, episodeId = shot.episodeId;
  const base = ws.takes.find(t => t.id === a.selectedVideoTakeId)!;
  const child = ws.takes.find(t => t.id === b.selectedVideoTakeId)!;
  const take = ws.takes.find(t => t.id === rejectedId)!;
  const context = reviewContext({ projectId, shot, take });
  saveCandidateReview(store, { projectId, episodeId, shotId, takeId: take.id, mediaSha256: take.mediaSha256!,
    expectedRevision: 0, stamp: context.stamp, marks: context.beats.map(() => "fail"), note: "后段退回", screening: "",
    attempts: [{ id: "pull", action: "抽出", start: 1, contact: 1.1, motion: 1.3, end: 2.25, outcome: "完成",
      pauseChoice: "待比较", note: "本次抽出完成", localUse: { from: .5, to: 3.25 } }] });
  const source = load().takes.find(t => t.id === rejectedId)!;
  const note = (first: number, releasedAttemptId: string) => retakeNote("局部补拍", projectId, base, child.mediaSha256!, {
    first, releasedAttemptId, choice: { token: "local", label: "C", fps: 24, frames: 96, targetFirst: 52, length: 45,
      source: { takeId: source.id, sha: source.mediaSha256!, confirmedLocalUse: true, revision: source.candidateReview!.revision } },
  });
  const providerInfo = "FFmpeg 无损帧级拼接", promptSnapshot = note(19, "pull");
  const limited = { ...child, providerInfo, promptSnapshot };
  const issue = (prompt = promptSnapshot, sources = [source]) =>
    retakeReleaseIssue(projectId, shot, sources, { ...limited, promptSnapshot: prompt });
  expect(issue()).toBeNull();
  expect(issue(note(1, "pull"))).toContain("另批");
  expect(issue(note(19, "absent"))).toContain("另批");
  expect(issue(promptSnapshot, [])).toContain("另批");
  expect(issue(promptSnapshot, [{ ...source, rejected: true }])).toContain("另批");
  expect(issue(promptSnapshot, [{ ...source, candidateReview: undefined }])).toContain("另批");
  expect(issue(promptSnapshot.slice(0, -2))).toContain("另批");
  expect(issue("普通旧版\n[原速来源] {")).toBeNull();
  expect(retakeReleaseIssue(projectId, shot, [source], limited, t => t.id !== source.id)).toContain("源文件");
  store.withProjectDb(projectId, db => db.run("UPDATE takes SET provider_info=?,prompt_snapshot=? WHERE id=?",
    providerInfo, promptSnapshot, child.id));
  restore(a, lockedB);
  const digest = computeEpisodeExportSnapshotDigest(load(), episodeId);
  markC(true);
  store.closeAll();
  const current = load(), selected = current.shots.find(s => s.id === shotId)!;
  expect(computeEpisodeExportSnapshotDigest(current, episodeId)).not.toBe(digest);
  expect(episodeReviewIssue(current, episodeId)).toContain("另批");
  expect(deliverySelectionIssue(current, selected, true)).toContain("另批");
  expect(deliverySelectionIssue(current, selected, false)).toBeNull();
  restore(lockedB, a);
  expect(() => restore(a, lockedB)).toThrow("另批");
  expect(() => store.selectTake({ projectId, shotId, kind: "video", takeId: child.id })).toThrow("另批");
  expect(() => store.importShotTakeFromPath({ projectId, shotId, kind: "video", durationSec: 4,
    sourceFilePath: join(root, "B.mp4"), preserveExistingSelection: true })).toThrow("另批");
  expect(snapshot()).toEqual(a);
});

it("does not restore other fields through an unchanged picture while repairing", () => {
  markC(true);
  expect(() => restore(a,{...a,trimInSec:0.1})).toThrow("返修");
  expect(() => restore(a,{...a,playbackRate:0.75})).toThrow("返修");
  expect(snapshot()).toEqual(a);
});

it("allows the exact inverse of a pinned-audio switch but never substitutes a sound or crop", () => {
  restore(a, lockedB);
  markC(true);
  store.closeAll();
  restore(lockedB, a);
  expect(snapshot()).toEqual(a);
  for (const target of [
    { ...lockedB, trimInSec: 0.1 }, { ...lockedB, trimOutSec: 3 }, { ...lockedB, durationSec: 3 },
    { ...lockedB, playbackRate: 0.75 }, { ...lockedB, freezeTailSec: 1 }, { ...lockedB, selectedSpeechTakeId: "fake" },
    { ...lockedB, preservedNativeAudio: { ...lockedB.preservedNativeAudio!, offsetSec: 0.1 } },
    { ...lockedB, preservedNativeAudio: { ...lockedB.preservedNativeAudio!, gainDb: 1 } },
    { ...lockedB, preservedNativeAudio: { ...lockedB.preservedNativeAudio!, sourceTakeId: rejectedId } },
    { ...lockedB, preservedNativeAudio: { ...lockedB.preservedNativeAudio!, mediaPath: "assets/other.mp4" } },
  ]) {
    expect(() => restore(a, target)).toThrow("返修");
    expect(snapshot()).toEqual(a);
  }
  restore(a, lockedB);
  expect(snapshot()).toEqual(lockedB);
  writeFileSync(join(load().dirPath, lockedB.preservedNativeAudio!.mediaPath), "changed");
  expect(() => restore(lockedB, a)).toThrow("已变化");
  expect(snapshot()).toEqual(lockedB);
});
