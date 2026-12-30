import { basename, join } from "node:path";
import { canonicalJson } from "../core/json";
import { renderIndependentStem, type MediaTools } from "../media";
import { checkAbort, LOCAL_INPUT_OPTIONS, runMedia } from "../media/process";
import { TICKS_PER_AUDIO_SAMPLE, TICKS_PER_SECOND, ticksPerFrame, type RenderPlan } from "../timeline";
import type { CanonicalTimeline, OriginalManifest } from "./kdenlive-exact";

export const AV_STEM_LIMITATIONS = [
  "独立的 Kdenlive AV 兼容候选，不替换通用 OTIO 和原始素材；原始剪辑、采样范围及原素材保存在 original 中。",
  "画面仍为逐帧校验的零入点无损 H.264 MP4，同画幅同 CFR 帧率的方形像素 YUV420P 逐行硬切，不支持原声混音、变速、转场、字幕（含内嵌字幕）或复杂效果。",
  "独立音轨只支持零起点连续 48kHz 双声道 WAV PCM、单位增益居中、整数帧样本；每轨预渲染为整工程零入点 float32 PCM WAV，不再以原片段级剪辑交接。",
  "各独立音轨完整保留 AIVORA 的 48kHz 样本时机；兼容包增加储存与处理时间，接收端混音、编辑以及实际导出精度仍需确认。",
] as const;
const shaPattern = /^[a-f0-9]{64}$/;
const stemPath = (index: number) => `stems/${String(index + 1).padStart(6, "0")}.wav`;
const SOURCE_CODECS = ["pcm_s16le", "pcm_s24le", "pcm_f32le"] as const;
type PcmCodec = typeof SOURCE_CODECS[number];
const supportedPcm = (codec: unknown): codec is PcmCodec => SOURCE_CODECS.some(c => c === codec);
type PcmShape = { codec: PcmCodec; sampleRate: 48000; channels: 2; startSample: 0; sampleCount: number };
type AudioSource = PcmShape & { assetId: string; originalPath: string; originalSha256: string };
type AudioSpan = {
  clipId: string; assetId: string; originalPath: string; originalSha256: string;
  sourceInSample: number; sourceOutSampleExclusive: number; timelineStartSample: number; timelineEndSampleExclusive: number;
};
type StemOccurrence = {
  trackId: string; path: string; sha256: string; byteLength: number; spans: AudioSpan[];
  decoded: PcmShape & { codec: "pcm_f32le"; orderedPcmF32Sha256: string };
};
export type AvStemEvidence = { sources: AudioSource[]; stems: StemOccurrence[]; stemBytes: number };

const invalidPcm = () => new Error("Kdenlive 整轨兼容包需要零起点、连续样本、单音频流的 48kHz 双声道 WAV PCM；请保留通用 OTIO 原包。");
const invalidMapping = () => new Error("Kdenlive 整轨兼容包的音源、样本区间或完整音轨证据与原包不一致。");
function samples(tick: number): number {
  if (!Number.isSafeInteger(tick) || tick < 0 || tick % TICKS_PER_AUDIO_SAMPLE !== 0) throw invalidMapping();
  return tick / TICKS_PER_AUDIO_SAMPLE;
}
export function requireStemPlan(plan: RenderPlan): void {
  if (!plan.audioSpans.length || plan.audioMode !== "tracks" || plan.audioSampleRate !== 48000 ||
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
  if (!m || m.probe.kind !== "audio" || !a || a.sampleRate !== 48000 || a.channels !== 2 ||
      a.startTick !== 0 || samples(a.durationTick) <= 0) throw invalidPcm();
  return { m, sampleCount: samples(a.durationTick) };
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
async function inspectPcm(path: string, tools: MediaTools, signal?: AbortSignal): Promise<PcmShape> {
  const data = JSON.parse(await runMedia(tools.ffprobePath, [
    "-v", "error", ...LOCAL_INPUT_OPTIONS, "-show_streams", "-show_format", "-of", "json", path,
  ], signal)) as { streams?: RawPcm[]; format?: { format_name?: string } };
  const a = data.streams?.[0];
  if (data.streams?.length !== 1 || data.format?.format_name !== "wav" || a?.codec_type !== "audio" ||
      !supportedPcm(a.codec_name) || a.sample_rate !== "48000" || a.channels !== 2 ||
      (a.channel_layout && a.channel_layout !== "unknown" && a.channel_layout !== "stereo") ||
      a.time_base !== "1/48000" || (a.start_pts !== undefined && a.start_pts !== "N/A" && String(a.start_pts) !== "0")) throw invalidPcm();
  const declaredCount = positiveInteger(a.duration_ts);
  let count = 0;
  // Stream frame metadata rather than accumulating an entire PCM file.
  await runMedia(tools.ffprobePath, [
    "-v", "error", ...LOCAL_INPUT_OPTIONS, "-select_streams", "a:0",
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
  return { codec: a.codec_name, sampleRate: 48000, channels: 2, startSample: 0, sampleCount: count };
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
  const sources: AudioSource[] = [];
  const inspected = new Map<string, PcmShape>();
  for (const assetId of sourceIds(original.plan)) {
    checkAbort(signal);
    const { m, sampleCount } = sourceMedia(original, assetId);
    let actual = inspected.get(m.path);
    if (!actual) {
      actual = await inspectPcm(resolveOriginal(assetId), tools, signal);
      inspected.set(m.path, actual);
    }
    if (actual.sampleCount !== sampleCount) throw invalidMapping();
    sources.push({ assetId, originalPath: "original/" + m.path, originalSha256: m.sha256, ...actual });
  }
  const stems: StemOccurrence[] = [];
  for (const [i, trackId] of trackIds(original.plan).entries()) {
    checkAbort(signal);
    const spans = expectedSpans(original, trackId, sources);
    const path = stemPath(i), output = join(root, path);
    const produced = await renderIndependentStem(original.plan, trackId, resolveOriginal, output, tools, signal);
    registerCreatedFile(output); // published by existing atomic PCM renderer
    const pcm = await inspectPcm(output, tools, signal);
    if (pcm.codec !== "pcm_f32le" || pcm.sampleCount !== original.plan.totalAudioSamples48k) throw invalidMapping();
    // FFmpeg hash muxer hashes the ordered decoded f32le sample bytes.
    // No buffers proportional to the project duration.
    const hash = (await runMedia(tools.ffmpegPath, [
      "-v", "error", "-nostdin", ...LOCAL_INPUT_OPTIONS, "-i", output, "-map", "0:a:0",
      "-c:a", "pcm_f32le", "-f", "hash", "-hash", "sha256", "-",
    ], signal)).trim().match(/^SHA256=([a-f0-9]{64})$/)?.[1];
    if (!hash) throw invalidMapping();
    stems.push({ trackId, path, sha256: produced.sha256, byteLength: produced.byteLength, spans,
      decoded: { ...pcm, codec: "pcm_f32le", orderedPcmF32Sha256: hash } });
  }
  return { sources, stems, stemBytes: stems.reduce((n,s) => n + s.byteLength, 0) };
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
    const { m, sampleCount } = sourceMedia(original, assetId);
    if (a.assetId !== assetId || a.originalPath !== "original/" + m.path || a.originalSha256 !== m.sha256 ||
        !supportedPcm(a.codec) || a.sampleRate !== 48000 || a.channels !== 2 || a.startSample !== 0 ||
        a.sampleCount !== sampleCount) throw invalidMapping();
  }
  for (const [i, trackId] of tracks.entries()) {
    const s = audio.stems[i]!, t = timeline.tracks.children[i + 1]!;
    if (s.trackId !== trackId || t.kind !== "Audio" || t.name !== trackId || s.path !== stemPath(i) ||
        !shaPattern.test(s.sha256) || !Number.isSafeInteger(s.byteLength) || s.byteLength <= 0 ||
        s.decoded?.codec !== "pcm_f32le" || s.decoded.sampleRate !== 48000 || s.decoded.channels !== 2 ||
        s.decoded.startSample !== 0 || s.decoded.sampleCount !== original.plan.totalAudioSamples48k ||
        !shaPattern.test(s.decoded.orderedPcmF32Sha256) ||
        canonicalJson(s.spans) !== canonicalJson(expectedSpans(original, trackId, audio.sources))) throw invalidMapping();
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
  } };
}
