import type { Asset, Shot, Take } from "./types/domain";

export function resolveSelectedSpeechTake(shot: Shot, takes: Take[]): Take | null {
  if (!shot.selectedSpeechTakeId) return null;
  return (
    takes.find((t) => t.id === shot.selectedSpeechTakeId && t.shotId === shot.id && t.kind === "speech") ??
    null
  );
}

type SpeechActor = Pick<Asset, "kind" | "id" | "name" | "voiceId">;
type SpeechSource = Pick<Shot, "speaker" | "speakerAssetId" | "dialogue" | "dialogueTurns">;
type SpeechOwner = Pick<Shot, "speaker" | "speakerAssetId"> & {
  turns?: Array<{ id: string; speaker: string; speakerAssetId: string | null; voiceId: string; text: string }>;
};

/** Never borrow a voice from a namesake, even if the chosen actor has no voice yet. */
export function resolveSpeechOwner(
  shot: { speaker: string; speakerAssetId?: string | null },
  assets: readonly SpeechActor[],
): { speaker: string; speakerAssetId: string | null; voiceId: string } | null {
  const speaker = shot.speaker.trim();
  const unbound = { speaker, speakerAssetId: null, voiceId: "alloy" };
  if (speaker === "旁白") return shot.speakerAssetId ? null : unbound;
  let actor: SpeechActor | undefined;
  if (shot.speakerAssetId) {
    actor = assets.find((a) => a.id === shot.speakerAssetId && a.kind === "character");
    if (!actor || (speaker && actor.name.trim() !== speaker)) return null;
  } else {
    if (!speaker) return unbound;
    const named = assets.filter((a) => a.name.trim() === speaker);
    const cast = named.filter((a) => a.kind === "character");
    if (!named.length) return unbound;
    if (cast.length !== 1) return null;
    actor = cast[0]!;
  }
  return { speaker: actor.name.trim(), speakerAssetId: actor.id, voiceId: actor.voiceId?.trim() || "alloy" };
}

export function resolveShotSpeechVoiceId(
  shot: Pick<Shot, "speaker" | "speakerAssetId">,
  assets: Asset[],
): string {
  return resolveSpeechOwner(shot, assets)?.voiceId ?? "alloy";
}

const normalizedWords = (text: string) => text.replace(/[\s\p{P}\p{S}]/gu, "");

function captureOwner(shot: SpeechSource, assets: readonly SpeechActor[]): SpeechOwner | null {
  const actor = resolveSpeechOwner(shot, assets);
  if (!actor) return null;
  const owner: SpeechOwner = { speaker: actor.speaker, speakerAssetId: actor.speakerAssetId };
  const lines = shot.dialogueTurns ?? [];
  if (!lines.length) return owner;
  if (new Set(lines.map((line) => line.id)).size !== lines.length ||
      normalizedWords(lines.map((line) => line.text).join("")) !== normalizedWords(shot.dialogue)) return null;
  owner.turns = [];
  for (const line of lines) {
    const source = resolveSpeechOwner(line, assets);
    if (!source || !source.speaker || !line.text.trim()) return null;
    if (lines.length === 1 && actor.speaker &&
        (source.speakerAssetId !== actor.speakerAssetId || source.speaker !== actor.speaker)) return null;
    owner.turns.push({ id: line.id, ...source, text: line.text.trim() });
  }
  return owner;
}

export function buildImportedSpeechSnapshot(
  shot: SpeechSource & Pick<Shot, "subtitle" | "speechStyle">,
  assets: readonly SpeechActor[],
): string {
  const owner = captureOwner(shot, assets);
  if (!owner) throw new Error("配音对应的角色不明确或逐句对白已变化，请先核对台词并指定角色。");
  const text = shot.dialogue.trim() || shot.subtitle.trim();
  return text ? buildSpeechSnapshot(text, resolveSpeechOwner(shot, assets)!.voiceId, shot.speechStyle, owner) : "";
}

export const PRESERVED_ORIGINAL_AUDIO_PREFIX = "[orig-video-audio]";

export function buildPreservedOriginalAudioSnapshot(
  dialogue: string,
  opts?: { sourceSpeechTakeId?: string | null; sourceVoiceId?: string | null },
): string {
  const mixTag = opts?.sourceSpeechTakeId ? `:mix:${opts.sourceSpeechTakeId}` : "";
  const prefix = `[orig-video-audio${mixTag}]`;
  const clean = dialogue.trim();
  if (!clean) return prefix;
  const body = opts?.sourceSpeechTakeId && opts?.sourceVoiceId ? buildSpeechSnapshot(clean, opts.sourceVoiceId) : clean;
  return `${prefix} ${body}`;
}

export function parsePreservedOriginalAudioSnapshot(raw: string | null | undefined): {
  isPreservedOriginal: boolean;
  isMixedWithSpeech: boolean;
  sourceSpeechTakeId: string | null;
  sourceVoiceId: string | null;
  capturedDialogue: string;
} {
  const trimmed = (raw ?? "").trim();
  const match = trimmed.match(/^\[orig-video-audio(?::mix:([^\]]+))?\](?:\s*([\s\S]*))?$/);
  if (!match) {
    return { isPreservedOriginal: false, isMixedWithSpeech: false, sourceSpeechTakeId: null, sourceVoiceId: null, capturedDialogue: "" };
  }
  const sourceSpeechTakeId = match[1]?.trim() || null;
  const parsedSuffix = parseSpeechSnapshot(match[2] ?? "");
  return {
    isPreservedOriginal: true,
    isMixedWithSpeech: Boolean(sourceSpeechTakeId),
    sourceSpeechTakeId,
    sourceVoiceId: parsedSuffix.voiceId,
    capturedDialogue: parsedSuffix.text,
  };
}

export function isAmbientOnlyPreservedAudioTake(take: Pick<Take, "promptSnapshot"> | null | undefined): boolean {
  if (!take) return false;
  const parsed = parsePreservedOriginalAudioSnapshot(take.promptSnapshot);
  return parsed.isPreservedOriginal && !parsed.capturedDialogue;
}

const SPEECH_V2 = "[speech-v2]";
const SPEECH_V3 = "[speech-v3]";

export function buildMultiSpeechSnapshot(turns: Array<{ id: string; speakerAssetId: string; speaker: string; text: string; voiceId: string; offsetSec?: number; trimEndSec?: number | null }>, cues: Array<{ turnId: string; startSec: number; endSec: number }> = []): string {
  return SPEECH_V3 + JSON.stringify(turns.map(({ id, speakerAssetId, speaker, text, voiceId, offsetSec, trimEndSec }) => ({ id, speakerAssetId, speaker, text, voiceId, offsetSec: offsetSec ?? null, trimEndSec: trimEndSec ?? null, timing: cues.find((cue) => cue.turnId === id) ?? null })));
}

export function readMultiSpeechCues(snapshot: string): Array<{ speaker: string; text: string; startSec: number; endSec: number }> {
  if (!snapshot.startsWith(SPEECH_V3)) return [];
  try {
    const data = JSON.parse(snapshot.slice(SPEECH_V3.length)) as Array<{ speaker?: unknown; text?: unknown; timing?: { startSec?: unknown; endSec?: unknown } }>;
    if (!Array.isArray(data)) return [];
    return data.flatMap((item) => {
      const start = item.timing?.startSec, end = item.timing?.endSec;
      if (typeof item.text !== "string" || typeof item.speaker !== "string" || typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return [];
      return [{ speaker: item.speaker, text: item.text, startSec: start, endSec: end }];
    });
  } catch { return []; }
}

export function buildSpeechSnapshot(text: string, voiceId: string, speechStyle?: string, owner?: SpeechOwner): string {
  if (speechStyle?.trim() || owner) {
    const identity = owner && { speaker: owner.speaker, speakerAssetId: owner.speakerAssetId, turns: owner.turns };
    return SPEECH_V2 + JSON.stringify({ voiceId: voiceId.trim() || "alloy", text: text.trim(), speechStyle: speechStyle?.trim() ?? "", owner: identity });
  }
  return `[voice:${voiceId.trim() || "alloy"}] ${text.trim()}`;
}

export function parseSpeechSnapshot(raw: string | null | undefined): { voiceId: string | null; text: string; speechStyle?: string; owner?: SpeechOwner } {
  const trimmed = (raw ?? "").trim();
  if (trimmed.startsWith(SPEECH_V2)) {
    try {
      const snap = JSON.parse(trimmed.slice(SPEECH_V2.length));
      if (typeof snap?.text === "string" && typeof snap.voiceId === "string" && typeof snap.speechStyle === "string") {
        return { text: snap.text, voiceId: snap.voiceId, speechStyle: snap.speechStyle, ...(snap.owner !== undefined ? { owner: snap.owner } : {}) };
      }
    } catch { /* fall through to the legacy format */ }
  }
  const match = trimmed.match(/^\[voice:([^\]]+)\]\s*([\s\S]*)$/);
  return match ? { voiceId: match[1]!.trim(), text: match[2]!.trim() } : { voiceId: null, text: trimmed };
}

export type ShotSpeechFreshness = { state: "none" | "missing" | "stale" | "ready"; label: string; styleChanged?: boolean };

/** Pure local (0-token) speech freshness detector; ambient-only preserved audio never masks newly added dialogue. */
export function evaluateShotSpeechStatus(shot: Shot, takes: Take[], assets: Asset[]): ShotSpeechFreshness {
  const curText = shot.dialogue.trim();
  const speechTake = resolveSelectedSpeechTake(shot, takes);
  const pna = shot.nativeAudioEnabled === false ? (shot.preservedNativeAudio ?? null) : null;
  const preservedOrig = parsePreservedOriginalAudioSnapshot(speechTake?.promptSnapshot);
  if (speechTake && preservedOrig.isPreservedOriginal) {
    if (!preservedOrig.capturedDialogue) return curText ? { state: "missing", label: "缺配音" } : { state: "none", label: "已保留环境声" };
    if (!curText) return { state: "none", label: "无台词" };
    if (preservedOrig.capturedDialogue !== curText) return { state: "stale", label: "台词已改·待重配" };
    if (preservedOrig.sourceVoiceId && preservedOrig.sourceVoiceId !== resolveShotSpeechVoiceId(shot, assets)) {
      return { state: "stale", label: "声线已改·待重配" };
    }
    return { state: "ready", label: "已保留原声" };
  }
  if (!curText) {
    return pna && !pna.capturedDialogue.trim() ? { state: "none", label: "已保留环境声" } : { state: "none", label: "无台词" };
  }
  if (speechTake) {
    if (speechTake.promptSnapshot?.startsWith(SPEECH_V3)) {
      try {
        const saved = JSON.parse(speechTake.promptSnapshot.slice(SPEECH_V3.length)) as Array<{ id: string; speakerAssetId: string; text: string; voiceId: string; offsetSec?: number | null; trimEndSec?: number | null }>;
        const turns = shot.dialogueTurns ?? [];
        const valid = saved.length > 0 && saved.length === turns.length && captureOwner(shot, assets) !== null && saved.every((item, index) => {
          const turn = turns[index];
          const actor = assets.find((asset) => asset.kind === "character" && asset.id === item.speakerAssetId);
          const matches = turn?.speakerAssetId ? turn.speakerAssetId === item.speakerAssetId : Boolean(actor && turn?.speaker.trim() === actor.name && assets.filter((asset) => asset.kind === "character" && asset.name === actor.name).length === 1);
          return turn?.id === item.id && matches && turn.text.trim() === item.text && (turn.offsetSec ?? null) === (item.offsetSec ?? null) && (turn.trimEndSec ?? null) === (item.trimEndSec ?? null) && actor?.voiceId?.trim() === item.voiceId;
        });
        return valid ? { state: "ready", label: "逐句配音已完成" } : { state: "stale", label: "逐句对白或声线已改·待重配" };
      } catch { return { state: "stale", label: "逐句配音记录损坏·待重配" }; }
    }
    const snap = parseSpeechSnapshot(speechTake.promptSnapshot);
    const current = captureOwner(shot, assets);
    if (!current || (snap.owner !== undefined && JSON.stringify(snap.owner) !== JSON.stringify(current))) {
      return { state: "stale", label: "说话人或逐句归属已变·待核对" };
    }
    if (!snap.text) return { state: "ready", label: "已配音" };
    if (snap.text !== curText) return { state: "stale", label: "台词已改·待重配" };
    if (snap.voiceId && snap.voiceId !== resolveShotSpeechVoiceId(shot, assets)) return { state: "stale", label: "声线已改·待重配" };
    // New direction is a suggestion for the next take, not permission to mute or regenerate the approved one.
    if ((snap.speechStyle ?? "") !== (shot.speechStyle?.trim() ?? "")) {
      return { state: "ready", label: "读法已改，仍使用原配音", styleChanged: true };
    }
    return { state: "ready", label: "已配音" };
  }
  if (pna) {
    if (!pna.capturedDialogue.trim()) return { state: "missing", label: "缺配音" };
    return pna.capturedDialogue.trim() === curText ? { state: "ready", label: "已保留原声" } : { state: "stale", label: "台词已改·待重配" };
  }
  return { state: "missing", label: "缺配音" };
}

export type EffectiveSpeechResolution = {
  take: Take | null;
  rawSelectedTake: Take | null;
  status: ShotSpeechFreshness;
  hasPreservedSilentSpeech: boolean;
};

/** Single source of truth for speech playback, readiness, content QC, and MP4 export. */
export function resolveEffectiveSpeechTake(shot: Shot, takes: Take[], assets: Asset[]): EffectiveSpeechResolution {
  const rawSelectedTake = resolveSelectedSpeechTake(shot, takes);
  if (shot.audioMode === "native_dialogue") {
    const status = evaluateShotSpeechStatus({ ...shot, selectedSpeechTakeId: null }, takes, assets);
    return { take: null, rawSelectedTake, status, hasPreservedSilentSpeech: false };
  }
  const status = evaluateShotSpeechStatus(shot, takes, assets);
  if (status.state === "none") {
    const keepAmbient = Boolean(rawSelectedTake && isAmbientOnlyPreservedAudioTake(rawSelectedTake));
    return {
      take: keepAmbient ? rawSelectedTake : null,
      rawSelectedTake,
      status,
      hasPreservedSilentSpeech: Boolean(rawSelectedTake && !keepAmbient),
    };
  }
  if (status.state === "ready" && rawSelectedTake) {
    return { take: rawSelectedTake, rawSelectedTake, status, hasPreservedSilentSpeech: false };
  }
  return { take: null, rawSelectedTake, status, hasPreservedSilentSpeech: false };
}
