import { basename, join } from "node:path";
import { canonicalJson } from "../core/json";
import { renderIndependentStem, type MediaTools } from "../media";
import { checkAbort, runMedia } from "../media/process";
import { localInputOptions, WAVE_INPUT_OPTIONS } from "../media/wave-input";
import { TICKS_PER_AUDIO_SAMPLE, TICKS_PER_SECOND, ticksPerFrame, type RenderPlan } from "../timeline";
import type { CanonicalTimeline, OriginalManifest } from "./kdenlive-exact";

export const AV_STEM_LIMITATIONS = [
  "独立的 Kdenlive AV 兼容候选，不替换通用 OTIO 和原始素材；原始剪辑、采样范围及原素材保存在 original 中。",
  "画面仍为逐帧校验的零入点无损 H.264 MP4，同画幅同 CFR 帧率的方形像素 YUV420P 逐行硬切，不支持原声混音、变速、转场、字幕（含内嵌字幕）或复杂效果。",
  "独立音轨只支持零起点连续 48kHz 双声道 WAV PCM、单位增益居中、整数帧样本；每轨预渲染为整工程零入点 float32 PCM WAV，不再以原片段级剪辑交接。",
  "各独立音轨完整保留 AIVORA 的 48kHz 样本时机；兼容包增加储存与处理时间，接收端混音、编辑以及实际导出精度仍需确认。",
] as const;
export const AV_NORMALIZED_LIMITATIONS = [
  AV_STEM_LIMITATIONS[0], AV_STEM_LIMITATIONS[1],
  "独立音轨支持已校验的连续零起点 48kHz 双声道 WAV PCM 或现有配音的 24kHz 单声道 s16 WAV PCM；单位增益居中、每帧整数样本。配音保持原字节，通过现有 AIVORA 渲染器先标准化为 48kHz 双声道，再按原时间线规范化样本区间裁切。",
  "每条整轨 stem 为 float32 PCM WAV，保留源原生采样证据、原始 tick 与规范化 48kHz 裁切坐标。接收端音轨只可按整轨交接，原片段保存在原包；不保证任意 float32 导出位级相同。",
] as const;
const NORMALIZATION = "aivora-source-audio-48k-stereo-before-trim" as const;
const shaPattern = /^[a-f0-9]{64}$/;
const stemPath = (index: number) => `stems/${String(index + 1).padStart(6, "0")}.wav`;
const SOURCE_CODECS = ["pcm_s16le", "pcm_s24le", "pcm_f32le"] as const;
type PcmCodec = typeof SOURCE_CODECS[number];
const supportedPcm = (codec: unknown): codec is PcmCodec => SOURCE_CODECS.some(c => c === codec);
type NativePcmShape = { codec: PcmCodec; sampleRate: 24000 | 48000; channels: 1 | 2; startSample: 0; sampleCount: number };
type PcmShape = NativePcmShape & { sampleRate: 48000; channels: 2 };
type AudioSource = PcmShape & { assetId: string; originalPath: string; originalSha256: string };
type AudioSpan = {
  clipId: string; assetId: string; originalPath: string; originalSha256: string;
  sourceInSample: number; sourceOutSampleExclusive: number; timelineStartSample: number; timelineEndSampleExclusive: number;
};
type StemFile = {
  trackId: string; path: string; sha256: string; byteLength: number;
  decoded: PcmShape & { codec: "pcm_f32le"; orderedPcmF32Sha256: string };
};
type StemOccurrence = StemFile & { spans: AudioSpan[] };
type NormalizedAudioSource = {
  assetId: string; originalPath: string; originalSha256: string;
  native: NativePcmShape & { timeBase: string; durationTick: number };
  canonical: { sampleRate: 48000; channels: 2; startSample: 0; sampleCount: number };
};
type NormalizedSpan = {
  clipId: string; assetId: string; originalPath: string; originalSha256: string;
  sourceInTick: number; sourceOutTick: number; timelineStartTick: number; timelineEndTick: number;
  sourceInCanonicalSample48k: number; sourceOutCanonicalSample48kExclusive: number;
  timelineStartSample48k: number; timelineEndSample48kExclusive: number;
  sourceInNativeSampleCoordinate: { numerator: number; denominator: number };
  sourceOutNativeSampleCoordinateExclusive: { numerator: number; denominator: number };
};
export type StrictAvStemEvidence = { sources: AudioSource[]; stems: StemOccurrence[]; stemBytes: number };
export type NormalizedAvStemEvidence = {
  normalizationMode: typeof NORMALIZATION; sources: NormalizedAudioSource[];
  stems: (StemFile & { spans: NormalizedSpan[] })[]; stemBytes: number;
};
export type AvStemEvidence = StrictAvStemEvidence | NormalizedAvStemEvidence;
export const isNormalizedAvEvidence = (a: AvStemEvidence): a is NormalizedAvStemEvidence => "normalizationMode" in a;

const invalidPcm = () => new Error("Kdenlive 整轨兼容包需要连续零起点单流 48kHz 双声道 WAV PCM 或 24kHz 单声道 s16 WAV PCM；其他素材请保留通用 OTIO 原包。");
const invalidMapping = () => new Error("Kdenlive 整轨兼容包的音源、样本区间或完整音轨证据与原包不一致。");
function samples(tick: number): number {
  if (!Number.isSafeInteger(tick) || tick < 0 || tick % TICKS_PER_AUDIO_SAMPLE !== 0) throw invalidMapping();
  return tick / TICKS_PER_AUDIO_SAMPLE;
}
export function requireStemPlan(plan: RenderPlan): void {
  if (!plan.audioSpans.length || (plan.audioMode !== "tracks" && plan.audioMode !== "mixed") || plan.audioSampleRate !== 48000 ||
      ticksPerFrame(plan.frameRate) % TICKS_PER_AUDIO_SAMPLE !== 0 ||
      samples(plan.totalTicks) !== plan.totalAudioSamples48k ||
      plan.audioSpans.some(s => s.gain !== 1 || (s.pan ?? 0) !== 0)) {
    throw new Error("Kdenlive 整轨兼容包仅支持独立单位增益居中音轨、每帧整数样本；不改变用户混音。");
  }
  for (const s of plan.audioSpans) {
    const si = samples(s.sourceInTick), so = samples(s.sourceOutTick);
    const ti = samples(s.timelineStartTick), to = samples(s.timelineEndTick);
    if (si >= so || ti >= to || so - si !== to - ti || to > plan.totalAudioSamples48k) throw invalidMapping();
  }
}
function sourceMedia(original: OriginalManifest, assetId: string) {
  const m = original.media.find(i => i.assetId === assetId);
  const a = m?.probe.audio;
  if (!m || m.probe.kind !== "audio" || !a || a.startTick !== 0 ||
      !((a.sampleRate === 48000 && a.channels === 2) || (a.sampleRate === 24000 && a.channels === 1))) throw invalidPcm();
  const ticksPerNativeSample = TICKS_PER_SECOND / a.sampleRate;
  if (!Number.isSafeInteger(a.durationTick) || a.durationTick <= 0 || a.durationTick % ticksPerNativeSample !== 0) throw invalidPcm();
  return { m, sampleCount: a.durationTick / ticksPerNativeSample, canonicalCount: samples(a.durationTick),
    nativeRate: a.sampleRate, nativeChannels: a.channels, durationTick: a.durationTick };
}
const sourceIds = (p: RenderPlan) => [...new Set(p.audioSpans.map(s => s.assetId))];
const trackIds = (p: RenderPlan) => [...new Set(p.audioSpans.map(s => s.trackId))];
type RawPcm = {
  codec_type?: string; codec_name?: string; sample_rate?: string; channels?: number; channel_layout?: string;
  time_base?: string; start_pts?: number | string; duration_ts?: number | string;
};
function positiveInteger(v: unknown): number {
  const n = Number(v);
  if (!/^\d+$/.test(String(v)) || !Number.isSafeInteger(n) || n <= 0) throw invalidPcm();
  return n;
}
async function inspectPcm(path: string, tools: MediaTools, signal?: AbortSignal): Promise<NativePcmShape> {
  const data = JSON.parse(await runMedia(tools.ffprobePath, [
    "-v", "error", ...await localInputOptions(path), "-show_streams", "-show_format", "-of", "json", path,
  ], signal)) as { streams?: RawPcm[]; format?: { format_name?: string } };
  const a = data.streams?.[0];
  if (data.streams?.length !== 1 || data.format?.format_name !== "wav" || a?.codec_type !== "audio" ||
      !supportedPcm(a.codec_name) || (a.start_pts !== undefined && a.start_pts !== "N/A" && String(a.start_pts) !== "0")) throw invalidPcm();
  const stereo = a.sample_rate === "48000" && a.channels === 2;
  const voice = a.sample_rate === "24000" && a.channels === 1 && a.codec_name === "pcm_s16le";
  if (!stereo && !voice || (a.channel_layout && a.channel_layout !== "unknown" && a.channel_layout !== (stereo ? "stereo" : "mono")) ||
      a.time_base !== (stereo ? "1/48000" : "1/24000")) throw invalidPcm();
  const declaredCount = positiveInteger(a.duration_ts);
  let count = 0;
  // Stream frame metadata rather than accumulating an entire PCM file.
  await runMedia(tools.ffprobePath, [
    "-v", "error", ...WAVE_INPUT_OPTIONS, "-select_streams", "a:0",
    "-show_frames", "-show_entries", "frame=best_effort_timestamp,nb_samples", "-of", "compact=p=0:nk=0", path,
  ], signal, line => {
    if (!line.trim()) return;
    const pts = /(?:^|\|)best_effort_timestamp=([^|\r]+)/.exec(line)?.[1];
    const n = /(?:^|\|)nb_samples=([^|\r]+)/.exec(line)?.[1];
    if (pts === undefined || n === undefined || pts !== String(count)) throw invalidPcm();
    count += positiveInteger(n);
    if (!Number.isSafeInteger(count) || count > declaredCount) throw invalidPcm();
  });
  if (count !== declaredCount) throw invalidPcm();
  return { codec: a.codec_name, sampleRate: stereo ? 48000 : 24000, channels: stereo ? 2 : 1, startSample: 0, sampleCount: count };
}
function stereoShape(shape: NativePcmShape): PcmShape {
  if (shape.sampleRate !== 48000 || shape.channels !== 2) throw invalidPcm();
  return { codec: shape.codec, sampleRate: 48000, channels: 2, startSample: 0, sampleCount: shape.sampleCount };
}
function expectedSpans(original: OriginalManifest, trackId: string, sources: AudioSource[]): AudioSpan[] {
  return original.plan.audioSpans.filter(s => s.trackId === trackId).map(s => {
    const m = sources.find(a => a.assetId === s.assetId);
    if (!m || samples(s.sourceOutTick) > m.sampleCount) throw invalidMapping();
    return { clipId: s.clipId, assetId: s.assetId, originalPath: m.originalPath, originalSha256: m.originalSha256,
      sourceInSample: samples(s.sourceInTick), sourceOutSampleExclusive: samples(s.sourceOutTick),
      timelineStartSample: samples(s.timelineStartTick), timelineEndSampleExclusive: samples(s.timelineEndTick) };
  });
}

function normalizedSpans(original: OriginalManifest, trackId: string, sources: NormalizedAudioSource[]): NormalizedSpan[] {
  return original.plan.audioSpans.filter(s => s.trackId === trackId).map(s => {
    const m = sources.find(a => a.assetId === s.assetId);
    // The existing renderer normalizes before atrim. Bound the source range
    // on that 48kHz grid, never compare it to the original native sample count.
    if (!m || samples(s.sourceOutTick) > m.canonical.sampleCount) throw invalidMapping();
    const nativeStep = TICKS_PER_SECOND / m.native.sampleRate;
    return { clipId: s.clipId, assetId: s.assetId, originalPath: m.originalPath, originalSha256: m.originalSha256,
      sourceInTick: s.sourceInTick, sourceOutTick: s.sourceOutTick, timelineStartTick: s.timelineStartTick, timelineEndTick: s.timelineEndTick,
      sourceInCanonicalSample48k: samples(s.sourceInTick), sourceOutCanonicalSample48kExclusive: samples(s.sourceOutTick),
      timelineStartSample48k: samples(s.timelineStartTick), timelineEndSample48kExclusive: samples(s.timelineEndTick),
      sourceInNativeSampleCoordinate: { numerator: s.sourceInTick, denominator: nativeStep },
      sourceOutNativeSampleCoordinateExclusive: { numerator: s.sourceOutTick, denominator: nativeStep } };
  });
}

/** Original standard manifest is from the entire unchanged plan. Resolve
 * every independent stem from those validated copies, not mutable sender files. */
export async function createAvStemEvidence(root: string, original: OriginalManifest, tools: MediaTools,
  registerCreatedFile: (path: string) => void, signal?: AbortSignal): Promise<AvStemEvidence> {
  const canonical = join(root, "original");
  const resolveOriginal = (assetId: string) => {
    const m = original.media.find(i => i.assetId === assetId);
    if (!m) throw invalidMapping();
    return join(canonical, m.path);
  };
  const nativeSources: NormalizedAudioSource[] = [];
  const inspected = new Map<string, NativePcmShape>();
  for (const assetId of sourceIds(original.plan)) {
    checkAbort(signal);
    const { m, sampleCount, nativeRate, nativeChannels, canonicalCount, durationTick } = sourceMedia(original, assetId);
    let actual = inspected.get(m.path);
    if (!actual) {
      actual = await inspectPcm(resolveOriginal(assetId), tools, signal);
      inspected.set(m.path, actual);
    }
    if (actual.sampleCount !== sampleCount || actual.sampleRate !== nativeRate || actual.channels !== nativeChannels) throw invalidMapping();
    nativeSources.push({ assetId, originalPath: "original/" + m.path, originalSha256: m.sha256,
      native: { ...actual, timeBase: "1/" + actual.sampleRate, durationTick },
      canonical: { sampleRate: 48000, channels: 2, startSample: 0, sampleCount: canonicalCount } });
  }
  const normalized = nativeSources.some(s => s.native.sampleRate === 24000);
  const strictSources = normalized ? [] : nativeSources.map(s => (
    { assetId: s.assetId, originalPath: s.originalPath, originalSha256: s.originalSha256, ...stereoShape(s.native) }));
  const files: StemFile[] = [];
  for (const [i, trackId] of trackIds(original.plan).entries()) {
    checkAbort(signal);
    if (normalized) normalizedSpans(original, trackId, nativeSources);
    else expectedSpans(original, trackId, strictSources);
    const path = stemPath(i), output = join(root, path);
    const produced = await renderIndependentStem(original.plan, trackId, resolveOriginal, output, tools, signal);
    registerCreatedFile(output); // published by existing atomic PCM renderer
    const pcm = stereoShape(await inspectPcm(output, tools, signal));
    if (pcm.codec !== "pcm_f32le" || pcm.sampleCount !== original.plan.totalAudioSamples48k) throw invalidMapping();
    // FFmpeg hash muxer hashes the ordered decoded f32le sample bytes.
    // No buffers proportional to the project duration.
    const hash = (await runMedia(tools.ffmpegPath, [
      "-v", "error", "-nostdin", ...WAVE_INPUT_OPTIONS, "-i", output, "-map", "0:a:0",
      "-c:a", "pcm_f32le", "-f", "hash", "-hash", "sha256", "-",
    ], signal)).trim().match(/^SHA256=([a-f0-9]{64})$/)?.[1];
    if (!hash) throw invalidMapping();
    files.push({ trackId, path, sha256: produced.sha256, byteLength: produced.byteLength,
      decoded: { ...pcm, codec: "pcm_f32le", orderedPcmF32Sha256: hash } });
  }
  const stemBytes = files.reduce((n,s) => n + s.byteLength, 0);
  if (normalized) return { normalizationMode: NORMALIZATION, sources: nativeSources,
    stems: files.map(({ decoded, ...file }) => ({ ...file, spans: normalizedSpans(original, file.trackId, nativeSources), decoded })), stemBytes };
  return { sources: strictSources,
    stems: files.map(({ decoded, ...file }) => ({ ...file, spans: expectedSpans(original, file.trackId, strictSources), decoded })), stemBytes };
}

/** Validate evidence against original plan and replace only audio track
 * children with zero-in-point whole-track sources. Original clips remain in
 * the verified standard package with their distinct sample-level provenance. */
export function applyAvStemTimeline(timeline: CanonicalTimeline, original: OriginalManifest, audio: AvStemEvidence): void {
  const ids = sourceIds(original.plan), tracks = trackIds(original.plan);
  if (!Array.isArray(audio?.sources) || !Array.isArray(audio.stems) || audio.sources.length !== ids.length ||
      audio.stems.length !== tracks.length || timeline.tracks.children.length !== tracks.length + 1 ||
      !Number.isSafeInteger(audio.stemBytes) || audio.stemBytes !== audio.stems.reduce((n,s) => n + s.byteLength, 0)) throw invalidMapping();
  for (const [i, assetId] of ids.entries()) {
    const a = audio.sources[i]!;
    const { m, sampleCount, nativeRate, nativeChannels, canonicalCount, durationTick } = sourceMedia(original, assetId);
    if (a.assetId !== assetId || a.originalPath !== "original/" + m.path || a.originalSha256 !== m.sha256) throw invalidMapping();
    if ("native" in a) {
      if (!isNormalizedAvEvidence(audio) || audio.normalizationMode !== NORMALIZATION ||
          !supportedPcm(a.native?.codec) || (nativeRate === 24000 && a.native.codec !== "pcm_s16le") ||
          a.native.sampleRate !== nativeRate || a.native.channels !== nativeChannels || a.native.startSample !== 0 ||
          a.native.sampleCount !== sampleCount || a.native.timeBase !== "1/" + nativeRate ||
          a.native.durationTick !== durationTick ||
          a.canonical?.sampleRate !== 48000 || a.canonical.channels !== 2 || a.canonical.startSample !== 0 ||
          a.canonical.sampleCount !== canonicalCount) throw invalidMapping();
    } else if (isNormalizedAvEvidence(audio) || nativeRate !== 48000 || nativeChannels !== 2 ||
      !supportedPcm(a.codec) || a.sampleRate !== 48000 || a.channels !== 2 || a.startSample !== 0 ||
      a.sampleCount !== sampleCount) throw invalidMapping();
  }
  if (isNormalizedAvEvidence(audio) && !audio.sources.some(s => s.native.sampleRate === 24000)) throw invalidMapping();
  for (const [i, trackId] of tracks.entries()) {
    const s = audio.stems[i]!, t = timeline.tracks.children[i + 1]!;
    if (s.trackId !== trackId || t.kind !== "Audio" || t.name !== trackId || s.path !== stemPath(i) ||
        !shaPattern.test(s.sha256) || !Number.isSafeInteger(s.byteLength) || s.byteLength <= 0 ||
        s.decoded?.codec !== "pcm_f32le" || s.decoded.sampleRate !== 48000 || s.decoded.channels !== 2 ||
        s.decoded.startSample !== 0 || s.decoded.sampleCount !== original.plan.totalAudioSamples48k ||
        !shaPattern.test(s.decoded.orderedPcmF32Sha256) ||
        canonicalJson(s.spans) !== canonicalJson(isNormalizedAvEvidence(audio) ? normalizedSpans(original, trackId, audio.sources) :
          expectedSpans(original, trackId, audio.sources))) throw invalidMapping();
    const template = t.children.find(c => c.OTIO_SCHEMA === "Clip.2");
    if (!template) throw invalidMapping();
    const clip = structuredClone(template);
    const ref = clip.media_references.DEFAULT_MEDIA;
    const range = { OTIO_SCHEMA: "TimeRange.1",
      start_time: { OTIO_SCHEMA: "RationalTime.1", rate: TICKS_PER_SECOND, value: 0 },
      duration: { OTIO_SCHEMA: "RationalTime.1", rate: TICKS_PER_SECOND, value: original.plan.totalTicks } };
    clip.name = "整轨 " + trackId;
    clip.source_range = range;
    clip.metadata = { aivoraKdenliveExactAudioStem: { trackId, stemSha256: s.sha256, originalSpans: s.spans,
      decoded: s.decoded, editingScope: "whole-track-source" } };
    ref.target_url = s.path; ref.name = basename(s.path); ref.available_range = structuredClone(range);
    t.children = [clip];
  }
  timeline.metadata = { ...timeline.metadata, aivoraKdenliveExactAudioStems: {
    mode: "whole-track-exact-sample-stems", originalPackage: "original", receivingClient: "not-tested",
    ...(isNormalizedAvEvidence(audio) ? { normalizationMode: NORMALIZATION, sourceRangeDomain: "canonical-48k-after-normalization" } : {}),
  } };
}
