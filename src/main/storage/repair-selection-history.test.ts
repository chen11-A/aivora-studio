import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { reviewContext } from "../../shared/candidate-review-context";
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
