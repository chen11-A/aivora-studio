import type { Asset, Shot, Take } from "./types/domain";

export function resolveSelectedSpeechTake(shot: Shot, takes: Take[]): Take | null {
  if (!shot.selectedSpeechTakeId) return null;
  return (
    takes.find((t) => t.id === shot.selectedSpeechTakeId && t.shotId === shot.id && t.kind === "speech") ??
    null
  );
}

export function resolveShotSpeechVoiceId(
  shot: Pick<Shot, "speaker" | "speakerAssetId">,
  assets: Asset[],
): string {
  if (shot.speakerAssetId) {
    const byId = assets.find((a) => a.id === shot.speakerAssetId && a.kind === "character");
    if (byId?.voiceId) return byId.voiceId;
  }
  const speaker = shot.speaker.trim();
  if (speaker) {
    const matched = assets.find((a) => a.kind === "character" && a.name.trim() === speaker);
    if (matched?.voiceId) return matched.voiceId;
  }
  return "alloy";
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

export function buildSpeechSnapshot(text: string, voiceId: string, speechStyle?: string): string {
  if (speechStyle?.trim()) {
    return SPEECH_V2 + JSON.stringify({ voiceId: voiceId.trim() || "alloy", text: text.trim(), speechStyle: speechStyle.trim() });
  }
  return `[voice:${voiceId.trim() || "alloy"}] ${text.trim()}`;
}

export function parseSpeechSnapshot(raw: string | null | undefined): { voiceId: string | null; text: string; speechStyle?: string } {
  const trimmed = (raw ?? "").trim();
  if (trimmed.startsWith(SPEECH_V2)) {
    try {
      const snap = JSON.parse(trimmed.slice(SPEECH_V2.length));
      if (typeof snap?.text === "string" && typeof snap.voiceId === "string" && typeof snap.speechStyle === "string") {
        return { text: snap.text, voiceId: snap.voiceId, speechStyle: snap.speechStyle };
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
        const valid = saved.length === turns.length && saved.every((item, index) => {
          const turn = turns[index];
          const actor = assets.find((asset) => asset.kind === "character" && asset.id === item.speakerAssetId);
          const matches = turn?.speakerAssetId ? turn.speakerAssetId === item.speakerAssetId : Boolean(actor && turn?.speaker.trim() === actor.name && assets.filter((asset) => asset.kind === "character" && asset.name === actor.name).length === 1);
          return turn?.id === item.id && matches && turn.text.trim() === item.text && (turn.offsetSec ?? null) === (item.offsetSec ?? null) && (turn.trimEndSec ?? null) === (item.trimEndSec ?? null) && actor?.voiceId?.trim() === item.voiceId;
        });
        return valid ? { state: "ready", label: "逐句配音已完成" } : { state: "stale", label: "逐句对白或声线已改·待重配" };
      } catch { return { state: "stale", label: "逐句配音记录损坏·待重配" }; }
    }
    const snap = parseSpeechSnapshot(speechTake.promptSnapshot);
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
