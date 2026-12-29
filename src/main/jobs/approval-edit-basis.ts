import { createHash } from "node:crypto";
import type { Shot } from "../../shared/types/domain";

// Editing does not change request deduplication. It does invalidate permission to spend.
export function approvalEditBasis(shot: Shot): string {
  return createHash("sha256").update(JSON.stringify([
    shot.videoPlanMode, shot.selectedImageTakeId, shot.selectedVideoTakeId, shot.modelOverride,
    shot.episodeId, shot.durationSec, shot.trimInSec, shot.trimOutSec, shot.playbackRate, shot.freezeTailSec,
    shot.audioMode, shot.nativeAudioEnabled, shot.selectedSpeechTakeId, shot.speechOffsetSec,
    shot.speechTrimEndSec, shot.preservedNativeAudio, shot.speakerAssetId, shot.dialogueTurns,
  ])).digest("hex");
}
