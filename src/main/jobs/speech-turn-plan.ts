import { resolveSpeechOwner } from "../../shared/speech-selection";
import type { Asset, Shot } from "../../shared/types/domain";

export type LockedSpeechTurn = {
  id: string;
  speakerAssetId: string;
  speaker: string;
  text: string;
  voiceId: string;
  emotionTag: string;
  isOffScreen: boolean;
  offsetSec?: number;
  trimEndSec?: number | null;
};

const comparable = (text: string) => text.replace(/[\s\p{P}\p{S}]/gu, "");

/** Legacy rows remain editable, but an invalid explicit ID must not fall back to a namesake's voice. */
export function invalidShotSpeaker(shot: Pick<Shot, "speaker" | "speakerAssetId" | "dialogueTurns">, assets: Asset[]): boolean {
  if (!shot.dialogueTurns?.length) return !resolveSpeechOwner(shot, assets);
  return Boolean(shot.speakerAssetId) && !assets.some(
    actor => actor.kind === "character" && actor.id === shot.speakerAssetId && actor.name.trim() === shot.speaker.trim(),
  );
}

/** Include the resolved cast and trim in the plan hash, including legacy name-only turns. */
export function speechTurnBindings(shot: Shot, assets: Asset[]): string {
  return JSON.stringify((shot.dialogueTurns ?? []).map(turn => {
    const matches = assets.filter(actor => actor.kind === "character" && actor.name.trim() === turn.speaker.trim());
    const id = turn.speakerAssetId || (matches.length === 1 ? matches[0]!.id : null);
    return [turn.id, id, turn.offsetSec ?? null, turn.trimEndSec ?? null];
  }));
}

/** Resolve every speaker and voice before any paid request. Ambiguity never falls back to a default voice. */
export function prepareSpeechTurns(
  shot: Pick<Shot, "dialogue" | "dialogueTurns"> & Partial<Pick<Shot, "speaker" | "speakerAssetId">>,
  assets: Asset[],
): LockedSpeechTurn[] {
  const turns = shot.dialogueTurns ?? [];
  if (!turns.length) throw new Error("缺少已确认的逐句对白");
  if (new Set(turns.map((turn) => turn.id)).size !== turns.length) {
    throw new Error("对白轮次 ID 重复");
  }
  if (comparable(turns.map((turn) => turn.text).join("")) !== comparable(shot.dialogue)) {
    throw new Error("逐句对白与镜头对白不一致，请先核对");
  }
  return turns.map((turn) => {
    if (!turn.text.trim()) throw new Error("对白轮次为空");
    const candidates = assets.filter(
      (asset) =>
        asset.kind === "character" &&
        (turn.speakerAssetId ? asset.id === turn.speakerAssetId : asset.name === turn.speaker.trim()),
    );
    if (candidates.length !== 1) {
      throw new Error(`对白「${turn.id}」的角色未确认或存在歧义`);
    }
    const actor = candidates[0]!;
    if (turn.speaker.trim() && turn.speaker.trim() !== actor.name) {
      throw new Error(`对白「${turn.id}」的角色名称与身份不一致`);
    }
    if (turns.length === 1 && (
      (shot.speakerAssetId && actor.id !== shot.speakerAssetId) ||
      (shot.speaker?.trim() && actor.name.trim() !== shot.speaker.trim())
    )) {
      throw new Error("单句角色与镜头说话人不一致，请重新确认");
    }
    if (!actor.voiceId?.trim()) {
      throw new Error(`角色「${actor.name}」尚未绑定声线`);
    }
    return {
      id: turn.id,
      speakerAssetId: actor.id,
      speaker: actor.name,
      text: turn.text.trim(),
      voiceId: actor.voiceId.trim(),
      emotionTag: turn.emotionTag?.trim() ?? "",
      isOffScreen: Boolean(turn.isOffScreen),
      ...(turn.offsetSec !== undefined ? { offsetSec: turn.offsetSec } : {}),
      ...(turn.trimEndSec != null ? { trimEndSec: turn.trimEndSec } : {}),
    };
  });
}
