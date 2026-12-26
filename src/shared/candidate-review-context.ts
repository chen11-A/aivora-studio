import { deterministicDigestHex } from "./script-sync";
import { resolveShotTrimWindow } from "./media-selection";
import type { Shot, Take } from "./types/domain";
import type { CandidateVerdict } from "./types/candidate-video-review";

export const REVIEW_BLOCKED = "此版需返修，请先在 A/B 对比篮重新审片。";

export type ReviewTarget = {
  projectId: string;
  shot: Shot;
  take: Pick<Take, "id" | "mediaSha256" | "mediaPath" | "createdAt">;
};

export function reviewContext({ projectId, shot, take }: ReviewTarget) {
  const beats = shot.performanceSheet?.beats.length ? shot.performanceSheet.beats
    : [{ timeRange: "", action: shot.visualPrompt || "核对本镜动作和衔接" }];
  // Bind the actual shooting contract, excluding timestamps, authoring metadata and
  // review outcomes. A technique change can leave every beat and media byte intact.
  const sheet = shot.performanceSheet;
  const contract = deterministicDigestHex(JSON.stringify([
    sheet?.technique, sheet?.profile, sheet?.amplitude, sheet?.intent, sheet?.openingState,
    sheet?.keepConstraints, sheet?.endingState, sheet?.continuityIn, sheet?.continuityOut,
    sheet?.allowedChanges, sheet?.upstreamSeam, shot.scale, shot.cameraMove,
    shot.frameCadence, shot.visibleTextConstraint,
    // Keep prior silent takes valid. Dialogue observations cannot survive a new
    // speaker, wording, timing or dubbed take. Native preservation is checked
    // separately since applying the visual can itself pin the prior sound.
    ...(shot.dialogue || shot.speaker || shot.dialogueTurns?.length || shot.dialogueCues?.length ||
      shot.selectedSpeechTakeId ? ["dialogue-v1", shot.dialogue, shot.speaker, shot.speakerAssetId,
        shot.speakerStatus, shot.dialogueTurns ?? [], shot.dialogueCues ?? [], shot.selectedSpeechTakeId,
        shot.speechOffsetSec ?? 0, shot.speechTrimEndSec ?? null] : []),
  ]));
  const stamp = JSON.stringify([take.mediaSha256, take.mediaPath, take.createdAt, shot.visualPrompt,
    shot.selectedImageTakeId, resolveShotTrimWindow(shot), beats,
    projectId, shot.episodeId, shot.id, take.id, shot.trimInSec, shot.trimOutSec, shot.durationSec,
    shot.playbackRate ?? 1, shot.freezeTailSec ?? 0, "performance-v2", contract]);
  return { stamp, beats };
}

// v1 had no project-side evidence. Keep exact, identified failures as historical
// notes, even after edits. Never infer an approval from a local cache.
export function legacyFailureMatches(take: ReviewTarget["take"], record: CandidateVerdict) {
  if (!record.marks.includes("fail") || !record.note.trim() || !take.createdAt ||
      !take.mediaSha256 || !/^[a-f0-9]{64}$/i.test(take.mediaSha256)) return false;
  try {
    const values: unknown = JSON.parse(record.stamp);
    return Array.isArray(values) && values.length === 7 && values[0] === take.mediaSha256 &&
      values[1] === take.mediaPath && values[2] === take.createdAt &&
      Array.isArray(values[6]) && values[6].length === record.marks.length;
  } catch { return false; }
}
