import { z } from "zod";
import { PreservedNativeAudioSchema, ShotSchema, type Shot } from "./types/domain";

export const TakeSelectionSnapshotSchema = z.object({
  selectedVideoTakeId: z.string().nullable(), selectedSpeechTakeId: z.string().nullable(),
  nativeAudioEnabled: z.boolean(), preservedNativeAudio: PreservedNativeAudioSchema.nullable(),
  durationSec: ShotSchema.shape.durationSec, trimInSec: ShotSchema.shape.trimInSec, trimOutSec: ShotSchema.shape.trimOutSec,
  playbackRate: z.number(), freezeTailSec: z.number(),
});
export type TakeSelectionSnapshot = z.infer<typeof TakeSelectionSnapshotSchema>;
export function takeSelectionSnapshot(shot: Shot): TakeSelectionSnapshot {
  return { selectedVideoTakeId: shot.selectedVideoTakeId, selectedSpeechTakeId: shot.selectedSpeechTakeId,
    nativeAudioEnabled: shot.nativeAudioEnabled ?? true, preservedNativeAudio: shot.preservedNativeAudio ?? null,
    durationSec: shot.durationSec, trimInSec: shot.trimInSec, trimOutSec: shot.trimOutSec,
    playbackRate: shot.playbackRate ?? 1, freezeTailSec: shot.freezeTailSec ?? 0 };
}
