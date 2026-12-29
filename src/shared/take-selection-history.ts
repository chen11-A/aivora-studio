import { z } from "zod";
import { PreservedNativeAudioSchema, ShotSchema, type ProjectWorkspace, type Shot } from "./types/domain";
import { resolveActivePreservedNativeAudio, resolveEffectiveSpeechTake, resolveShotTrimWindow } from "./media-selection";
import { hasRepair } from "./repair-triage";
import { reviewContext } from "./candidate-review-context";
import { retakeReleaseIssue, type CheckReleaseFile } from "./retake-release";

export const TakeSelectionSnapshotSchema = z.object({
  selectedVideoTakeId: z.string().nullable(), selectedSpeechTakeId: z.string().nullable(),
  nativeAudioEnabled: z.boolean(), preservedNativeAudio: PreservedNativeAudioSchema.nullable(),
  durationSec: ShotSchema.shape.durationSec, trimInSec: ShotSchema.shape.trimInSec, trimOutSec: ShotSchema.shape.trimOutSec,
  playbackRate: z.number().min(0.5).max(2), freezeTailSec: z.number().min(0).max(3),
});
export type TakeSelectionSnapshot = z.infer<typeof TakeSelectionSnapshotSchema>;
export function takeSelectionSnapshot(shot: Shot): TakeSelectionSnapshot {
  return { selectedVideoTakeId: shot.selectedVideoTakeId, selectedSpeechTakeId: shot.selectedSpeechTakeId,
    nativeAudioEnabled: shot.nativeAudioEnabled ?? true, preservedNativeAudio: shot.preservedNativeAudio ?? null,
    durationSec: shot.durationSec, trimInSec: shot.trimInSec, trimOutSec: shot.trimOutSec,
    playbackRate: shot.playbackRate ?? 1, freezeTailSec: shot.freezeTailSec ?? 0 };
}

// Undo and redo both arrive as snapshots. Neither a direction supplied by the
// renderer nor an old keepOriginalAudio flag proves the proposed sound is safe.
export function checkSelectionRestore(ws: ProjectWorkspace, shot: Shot, target: TakeSelectionSnapshot, verify?: CheckReleaseFile) {
  const current = takeSelectionSnapshot(shot);
  const video = ws.takes.find(t => t.id === target.selectedVideoTakeId && t.kind === "video" && t.shotId === shot.id);
  if (target.selectedVideoTakeId && (!video || video.rejected || video.candidateReview?.blocked ||
      video.candidateReview?.verdict?.marks.includes("fail")))
    throw new Error("原画面已不存在、被拒绝或需返修，无法恢复。");
  const proposed = { ...shot, ...target };
  // Check only the proposed picture so a revoked excerpt can still be undone.
  const release = retakeReleaseIssue(ws.project.id, proposed, ws.takes, video, verify);
  if (release) throw Error(release);
  const verdict = video?.candidateReview?.verdict;
  if (video && verdict && verdict.stamp !== reviewContext({ projectId: ws.project.id, shot: proposed, take: video }).stamp)
    throw new Error("该版审片依据已变化，请先在 A/B 对比篮重新审片。");
  if (!hasRepair(ws.project.id, shot, ws.takes)) return null;
  const problem = "本镜返修已锁定原声和剪点，无法恢复这次选版。请重新核对并保声采用。";
  if (!video || current.durationSec !== target.durationSec || current.trimInSec !== target.trimInSec ||
      current.trimOutSec !== target.trimOutSec || current.playbackRate !== target.playbackRate ||
      current.freezeTailSec !== target.freezeTailSec || current.selectedSpeechTakeId !== target.selectedSpeechTakeId)
    throw new Error(problem);

  const speech = shot.audioMode === "native_dialogue" ? null : resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take;
  const locked = current.nativeAudioEnabled ? target : current;
  const original = current.nativeAudioEnabled ? current : target;
  const source = resolveActivePreservedNativeAudio({ ...shot, ...locked }, !!speech);
  if (locked.nativeAudioEnabled || (!source && !speech)) throw new Error(problem);
  if (!original.nativeAudioEnabled) {
    // Picture-only change while the same prior sound stays pinned.
    if (JSON.stringify(current.preservedNativeAudio) !== JSON.stringify(target.preservedNativeAudio))
      throw new Error(problem);
  } else if (source) {
    // A native -> B + A pinned, or the exact inverse. Compare the actual
    // original version, bytes and sound window, not just the take number.
    const take = ws.takes.find(t => t.id === original.selectedVideoTakeId && t.kind === "video" && t.shotId === shot.id);
    const win = resolveShotTrimWindow(shot);
    if (original.preservedNativeAudio || !take || take.rejected || take.hasAudio === false ||
        source.sourceTakeId !== take.id || source.mediaPath !== take.mediaPath ||
        source.mediaSha256 !== take.mediaSha256 || source.offsetSec !== 0 || source.gainDb !== 0 ||
        source.trimInSec !== win.trimInSec || source.trimOutSec !== win.trimOutSec ||
        source.playbackRate !== win.playbackRate || source.capturedDialogue !== (speech ? "" : shot.dialogue.trim()) ||
        (speech && shot.audioMode !== "ambient_plus_vo")) throw new Error(problem);
  } else if (original.preservedNativeAudio || locked.preservedNativeAudio || shot.audioMode === "ambient_plus_vo") {
    // An independent dub may mask native audio in auto or dub mode only.
    throw new Error(problem);
  }
  return { video, speech, source };
}
