import { createHash } from "node:crypto";
import { currentDirectorProposal } from "../film";
import { compileTimeline, type TimelineDocument, TICKS_PER_SECOND, TICKS_PER_AUDIO_SAMPLE } from "../timeline";
import { compileSubtitles } from "../subtitles";
import { compareTranscript, type ExpectedTurn, type SpeechEvidence, type SpeechPlacement, type SpeechWord } from "../speech-align/evidence";
import type { TranscriptionResult } from "../speech-align/adapter";
import type { DispatchRecord } from "../providers/ledger";
import { canonicalJson, detached } from "./json";
import type { ProjectContent } from "./types";

export interface SpeechBindingSelector {
  episodeId?: string;
  lineId: string;
  language: string;
  audioClipId: string;
}
export interface SpeechEvidenceBinding {
  bindingId: string;
  projectId: string;
  episodeId: string;
  scriptRevision: string;
  outlineId: string;
  proposalId: string;
  lineId: string;
  beatId: string;
  shotId: string;
  takeId?: string;
  selectedTakeId?: string;
  originClipId: string;
  videoAssetId: string;
  videoSha256: string;
  lineSourceInTick: number;
  lineSourceOutTick: number;
  language: string;
  variantRevision: number;
  variantManual: boolean;
  sourceText: string;
  variantText: string;
  voiceAssetId: string;
  voiceSha256: string;
  voiceByteLength: number;
  audioClipId: string;
  placement: SpeechPlacement;
  cueStartTick: number;
  cueEndTick: number;
  pictureBasis: string;
  expectedTurns: ExpectedTurn[];
}
export interface StoredSpeechEvidence {
  recordId: string;
  createdAt: string;
  binding: SpeechEvidenceBinding;
  result: TranscriptionResult;
  status: "current" | "stale";
  review: "unreviewed";
  evidenceOnly: true;
}
export type SpeechLedgerReceipt = Pick<DispatchRecord, "request_id" | "target_revision" | "response_id" | "state" | "model" | "model_version">;

function hash(value: unknown): string { return createHash("sha256").update(canonicalJson(value)).digest("hex"); }
function sha(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function nonempty(value: unknown): value is string { return typeof value === "string" && Boolean(value.trim()); }
function tick(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0; }

function pictureBasis(plan: ReturnType<typeof compileTimeline>): string {
  // Include the full compiled picture spans, including later speed/dissolve fields, unlike a duration-only check.
  return hash([plan.frameRate, plan.width, plan.height, plan.totalTicks, plan.videoSpans]);
}

/**
 * Bind a selected, already placed, independently imported voice WAV to a complete subtitle cue.
 * Initially only the exact registered short audio asset is accepted; do not upload a larger
 * original when a subrange is requested. A user can import an explicitly isolated short clip.
 */
export function prepareSpeechEvidenceBinding<T>(snapshot: ProjectContent<T>, selector: SpeechBindingSelector): SpeechEvidenceBinding {
  const episodeId = selector.episodeId ?? snapshot.production.activeEpisodeId;
  if (!episodeId || episodeId !== snapshot.production.activeEpisodeId) throw new Error("请先选择当前分集的音频和字幕。");
  const document = snapshot.production.subtitleDocuments.find((item) => item.episodeId === episodeId)?.document;
  if (!document || document.language !== selector.language) throw new Error("当前字幕语种或分集已变化。");
  const line = document.lines.find((entry) => entry.id === selector.lineId);
  const variant = line?.variants.find((entry) => entry.language === selector.language);
  const voice = variant?.voice;
  if (!line || !variant || !voice) throw new Error("请选择已导入独立配音的当前原文行及语种。");
  const outline = snapshot.film.outline;
  const proposal = currentDirectorProposal(snapshot.film);
  const beat = outline?.beats.find((item) => item.id === line.beatId);
  if (!outline || outline.scriptRevision !== snapshot.film.scriptRevision || !proposal ||
      !proposal.shots.some((shot) => shot.id === line.shotId && shot.beatIds.includes(line.beatId)) ||
      !beat || beat.kind !== "dialogue" || !beat.speakerId || beat.text !== line.sourceText) {
    throw new Error("字幕行的原文台词、说话人或导演修订已变化。");
  }
  const voiceAsset = snapshot.assets.find((asset) => asset.id === voice.assetId && asset.kind === "audio");
  const video = snapshot.assets.find((asset) => asset.id === line.videoAssetId && asset.kind === "video");
  if (!voiceAsset || !video || !tick(voiceAsset.durationTick) || voiceAsset.durationTick <= 0 ||
      voice.sourceInTick !== 0 || voice.sourceOutTick !== voiceAsset.durationTick ||
      voiceAsset.byteLength > 16 * 1024 * 1024) {
    throw new Error("仅支持与已放置配音范围完全一致的短段独立 WAV 素材。");
  }
  const selectedTakeId = snapshot.production.takeSelections.find((entry) => entry.shotId === line.shotId)?.takeId;
  if (line.takeId !== undefined && line.takeId !== selectedTakeId) throw new Error("字幕绑定的镜头候选已变化。");
  const plan = compileTimeline(snapshot.timeline as unknown as TimelineDocument);
  const compiled = compileSubtitles({ ...document, lines: [line] }, plan);
  const cues = compiled.cues;
  if (compiled.issues.some((issue) => issue.severity === "error") || cues.length !== 1 ||
      cues[0]!.sourceInTick !== line.sourceInTick || cues[0]!.sourceOutTick !== line.sourceOutTick) {
    throw new Error("当前剪点已经改变字幕完整区间，必须先复核。");
  }
  const cue = cues[0]!;
  const audio = plan.audioSpans.find((span) => span.clipId === selector.audioClipId);
  if (!audio || audio.assetId !== voice.assetId ||
      audio.sourceInTick !== voice.sourceInTick || audio.sourceOutTick !== voice.sourceOutTick ||
      audio.timelineStartTick < cue.startTick || audio.timelineEndTick > cue.endTick ||
      audio.timelineEndTick - audio.timelineStartTick !== voiceAsset.durationTick ||
      audio.timelineStartTick % TICKS_PER_AUDIO_SAMPLE !== 0) {
    throw new Error("实际独立配音时间线区间与字幕或素材不匹配。");
  }
  const record: Omit<SpeechEvidenceBinding, "bindingId"> = {
    projectId: snapshot.project.id, episodeId, scriptRevision: snapshot.film.scriptRevision,
    outlineId: outline.id, proposalId: proposal.id, lineId: line.id, beatId: line.beatId, shotId: line.shotId,
    ...(line.takeId === undefined ? {} : { takeId: line.takeId }),
    ...(selectedTakeId === undefined ? {} : { selectedTakeId }),
    originClipId: line.originClipId, videoAssetId: line.videoAssetId, videoSha256: video.sha256,
    lineSourceInTick: line.sourceInTick, lineSourceOutTick: line.sourceOutTick, language: selector.language,
    variantRevision: variant.revision, variantManual: variant.manual, sourceText: line.sourceText, variantText: variant.text,
    voiceAssetId: voiceAsset.id, voiceSha256: voiceAsset.sha256, voiceByteLength: voiceAsset.byteLength,
    audioClipId: selector.audioClipId, placement: { timelineStartTick: audio.timelineStartTick,
      clipDurationTick: voiceAsset.durationTick, sourceInTick: 0 },
    cueStartTick: cue.startTick, cueEndTick: cue.endTick, pictureBasis: pictureBasis(plan),
    expectedTurns: [{ lineId: line.id, characterId: beat.speakerId, text: variant.text }],
  };
  return { ...record, bindingId: hash(record) };
}

function bindingHash(binding: SpeechEvidenceBinding): string {
  const { bindingId, ...body } = binding;
  if (!sha(bindingId) || hash(body) !== bindingId) throw new Error("ASR 本地字幕/音频绑定摘要已变化。");
  return bindingId;
}
export function isSpeechBindingCurrent<T>(snapshot: ProjectContent<T>, binding: SpeechEvidenceBinding): boolean {
  try {
    return bindingHash(binding) === prepareSpeechEvidenceBinding(snapshot, binding).bindingId;
  } catch { return false; }
}

function lexical(text: string): string { return text.normalize("NFKC").replace(/[\p{P}\p{Z}\s]/gu, "").toLowerCase(); }

/** Recheck parsed provider coordinates; never derive missing word times from script or text length. */
function validateWords(evidence: SpeechEvidence, binding: SpeechEvidenceBinding): void {
  const { timelineStartTick, clipDurationTick } = binding.placement;
  let lastEnd = 0;
  const timed: SpeechWord[] = [];
  if (!Array.isArray(evidence.words) || !Array.isArray(evidence.segments)) throw new Error("ASR 字词证据结构无效。");
  for (const word of evidence.words) {
    if (!nonempty(word.text) || word.confidence !== null || !(word.speakerLabel === null || nonempty(word.speakerLabel)) ||
        !(word.languageCode === null || nonempty(word.languageCode))) throw new Error("ASR 字词、说话人标签或置信度证据无效。");
    const endpoints = [word.clipStartTick, word.clipEndTick, word.startTick, word.endTick, word.sourceStartTick, word.sourceEndTick];
    if (endpoints.every((entry) => entry === null)) continue;
    const { clipStartTick: start, clipEndTick: end } = word;
    if (!endpoints.every(tick) || start === null || end === null || start < lastEnd || end <= start || end > clipDurationTick ||
        word.startTick !== timelineStartTick + start || word.endTick !== timelineStartTick + end ||
        word.sourceStartTick !== start || word.sourceEndTick !== end) throw new Error("ASR 字词时间与已批准原声/时间线区间错配。");
    lastEnd = end;
    timed.push(word);
  }
  const complete = timed.length > 0 && timed.length === evidence.words.length &&
    lexical(timed.map((word) => word.text).join("")) === lexical(evidence.transcript);
  if (evidence.timingStatus !== (complete ? "word-evidence" : timed.length ? "partial" : "unavailable") ||
      evidence.timingCoverage !== (complete ? "complete-text" : timed.length ? "partial-text" : "no-timing")) {
    throw new Error("ASR 字词时间覆盖状态与实际返回证据不一致。");
  }
  const grouped: SpeechWord[] = [];
  for (const segment of evidence.segments) {
    if (!segment.words.length || segment.boundarySource !== "grouped-provider-word-offsets" ||
        segment.startTick !== segment.words[0]!.startTick || segment.endTick !== segment.words.at(-1)!.endTick ||
        segment.words.some((word: SpeechWord, index: number) => word.speakerLabel !== segment.speakerLabel || word.startTick === null ||
          (index > 0 && word.startTick - segment.words[index - 1]!.endTick! > TICKS_PER_SECOND / 2)) ||
        (!complete && segment.words.length !== 1)) throw new Error("ASR 语段时间不是已返回字词时间的可验证聚合。");
    grouped.push(...segment.words);
  }
  if (canonicalJson(grouped) !== canonicalJson(timed)) throw new Error("ASR 语段遗漏或改变了实际返回字词。");
}

export function buildStoredSpeechEvidence<T>(
  snapshot: ProjectContent<T>, binding: SpeechEvidenceBinding, result: TranscriptionResult,
  receipt: SpeechLedgerReceipt, voiceVerified: boolean,
): StoredSpeechEvidence {
  bindingHash(binding);
  const e = result.evidence;
  if (binding.projectId !== snapshot.project.id || !snapshot.episodes.some((item) => item.id === binding.episodeId)) {
    throw new Error("ASR 证据与当前工程或分集身份错配。");
  }
  const asset = snapshot.assets.find((item) => item.id === binding.voiceAssetId);
  if (!asset || !voiceVerified || asset.kind !== "audio" || asset.sha256 !== binding.voiceSha256 ||
      asset.byteLength !== binding.voiceByteLength || asset.durationTick !== binding.placement.clipDurationTick) {
    throw new Error("ASR 绑定的已导入原声音频摘要或时长无法核实。");
  }
  if (!sha(result.requestId) || !nonempty(result.responseId) || result.responseId !== e.responseId ||
      !["candidate", "stale"].includes(result.kind) || !receipt ||
      receipt.request_id !== result.requestId || receipt.target_revision !== binding.bindingId ||
      receipt.response_id !== result.responseId || receipt.state !== result.kind ||
      receipt.model !== e.requestedModel || receipt.model_version !== e.requestedModel ||
      !(e.returnedModel === null || e.returnedModel === e.requestedModel)) {
    throw new Error("ASR 结果缺少与本地绑定一致的实际供应商账本回执。");
  }
  if (e.audioSha256 !== binding.voiceSha256 || e.placement.timelineStartTick !== binding.placement.timelineStartTick ||
      e.placement.clipDurationTick !== binding.placement.clipDurationTick || (e.placement.sourceInTick ?? 0) !== 0 ||
      !Number.isSafeInteger(e.sampleRate) || e.sampleRate <= 0 || TICKS_PER_SECOND % e.sampleRate !== 0 ||
      !Number.isSafeInteger(e.sampleCount) || e.sampleCount <= 0 ||
      e.sampleCount * (TICKS_PER_SECOND / e.sampleRate) !== binding.placement.clipDurationTick ||
      canonicalJson(e.expectedTurns) !== canonicalJson(binding.expectedTurns) ||
      typeof e.transcript !== "string" || e.speakerIdentity !== "unverified" || e.providerConfidence !== null ||
      e.review !== "unreviewed" || canonicalJson(e.comparison) !== canonicalJson(compareTranscript(binding.expectedTurns, e.transcript))) {
    throw new Error("ASR 实际原声、样本范围、源台词或未审核证据错配。");
  }
  validateWords(e, binding);
  return detached({
    recordId: hash([binding.bindingId, result.requestId, result.responseId]),
    createdAt: new Date().toISOString(), binding, result,
    status: result.kind === "candidate" && isSpeechBindingCurrent(snapshot, binding) ? "current" : "stale",
    review: "unreviewed", evidenceOnly: true,
  });
}

export function speechEvidenceAtSnapshot<T>(
  snapshot: ProjectContent<T>, stored: StoredSpeechEvidence, voiceVerified = true,
): StoredSpeechEvidence {
  return stored.status === "current" && voiceVerified && isSpeechBindingCurrent(snapshot, stored.binding)
    ? detached(stored) : detached({ ...stored, status: "stale" as const });
}

export interface SpeechCueSuggestion {
  lineId: string;
  language: string;
  characterId: string;
  observedSpeakerLabel: string | null;
  wordIndexes: number[];
  recognizedWords: string[];
  startTick: number;
  endTick: number;
  evidenceRecordId: string;
  review: "suggestion-only";
}
/** Explicit reviewer chooses a known character and specific actual timed words; no write/approval side effect. */
export function suggestSpeechCue<T>(
  stored: StoredSpeechEvidence, snapshot: ProjectContent<T>, selection: { wordIndexes: readonly number[]; characterId: string },
): SpeechCueSuggestion {
  if (speechEvidenceAtSnapshot(snapshot, stored).status !== "current") throw new Error("ASR 证据已过期，须重新核验。");
  const { binding } = stored;
  if (selection.characterId !== binding.expectedTurns[0]?.characterId || !selection.wordIndexes.length ||
      selection.wordIndexes.some((index, i) => !tick(index) || (i > 0 && index !== selection.wordIndexes[i - 1]! + 1))) {
    throw new Error("请明确选择当前台词角色和连续的实际 ASR 字词；不可自动映射说话人。");
  }
  const selected = selection.wordIndexes.map((index) => stored.result.evidence.words[index]);
  const first = selected[0], last = selected.at(-1);
  if (!first || !last || first.startTick === null || last.endTick === null ||
      selected.some((word) => !word || word.startTick === null || word.endTick === null || word.speakerLabel !== first.speakerLabel) ||
      !stored.result.evidence.segments.some((segment) => segment.words.some((word) => canonicalJson(word) === canonicalJson(first)) &&
        segment.words.some((word) => canonicalJson(word) === canonicalJson(last))) ||
      first.startTick < binding.cueStartTick || last.endTick > binding.cueEndTick) {
    throw new Error("选择包含无真实时间、多说话人或跨间断区间，不能作为同一建议字幕。");
  }
  return { lineId: binding.lineId, language: binding.language, characterId: selection.characterId,
    observedSpeakerLabel: first.speakerLabel, wordIndexes: [...selection.wordIndexes], recognizedWords: selected.map((word) => word!.text),
    startTick: first.startTick, endTick: last.endTick, evidenceRecordId: stored.recordId, review: "suggestion-only" };
}
