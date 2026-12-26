import { isAmbientOnlyPreservedAudioTake, resolveEffectiveSpeechTake } from "../../shared/speech-selection";
import { computeAutoTrimOnVideoAdoption } from "../jobs/animatic-timing";
import { readShotByIdFromDb, rowToAsset, rowToTake } from "./project-reader";
import type { SqliteDriver } from "./sqlite-driver";

/** Read only this shot's speech and cast inside the adoption transaction. Never rewrite its independent audio. */
export function videoAdoptionTiming(db: SqliteDriver, shotId: string, videoDurationSec: number | null) {
  const shot = readShotByIdFromDb(db, shotId);
  if (!shot?.selectedSpeechTakeId || shot.audioMode === "native_dialogue") return null;
  if (shot.trimInSec > 0.01 || shot.trimOutSec > 0.01 || (shot.playbackRate ?? 1) !== 1 || (shot.freezeTailSec ?? 0) > 0) return null;
  const row = db.get<Record<string, unknown>>(
    "SELECT * FROM takes WHERE id = ? AND shot_id = ? AND kind = 'speech' AND COALESCE(rejected, 0) = 0",
    shot.selectedSpeechTakeId, shotId,
  );
  if (!row) return null;
  const actors = db.all<Record<string, unknown>>("SELECT * FROM assets WHERE kind = 'character' ORDER BY updated_at DESC").map(rowToAsset);
  const speech = resolveEffectiveSpeechTake(shot, [rowToTake(row)], actors).take;
  if (!speech?.durationSec || isAmbientOnlyPreservedAudioTake(speech)) return null;
  // Offset is the source seek position, not a delay added to the timeline.
  const end = Math.min(speech.durationSec, shot.speechTrimEndSec ?? speech.durationSec);
  const speechDurationSec = Math.max(0, end - Math.max(0, shot.speechOffsetSec ?? 0));
  return computeAutoTrimOnVideoAdoption({
    shotDurationSec: shot.durationSec, trimInSec: shot.trimInSec, trimOutSec: shot.trimOutSec,
    speechDurationSec, videoDurationSec,
  });
}
