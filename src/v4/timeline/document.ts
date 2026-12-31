import { compileTransitions, videoFrameContributors, type VideoTransition, type VideoTransitionSpan, type VideoFrameContributor } from "./transition";
import { videoDurationTick, validateVideoTiming, sourceTickAtOffset, type VideoRetime } from "./retime";
import {
  AUDIO_SAMPLE_RATE,
  TICKS_PER_AUDIO_SAMPLE,
  TICKS_PER_SECOND,
  audioSampleAtOrAfterTick,
  frameToTick,
  requireTick,
  ticksPerFrame,
  type FrameRate,
} from "./time";

import {originalSpan,type LockedSource} from "./window";
export type AudioMode = "native" | "tracks" | "mixed";
export type AudioRole = "dialogue" | "ambience" | "sfx" | "music";
export type AudioParticipation = "native-mix" | "clean-ambient" | "replace" | "mute";
export interface VideoAudio {
  readonly participation: AudioParticipation;
  /** Linear amplitude (0..2); not a measured loudness or normalization target. */
  readonly gain?: number;
}

/** A clip ID identifies this placement; assetId identifies immutable source media. */
export interface TimelineClip {
  readonly lockedSource?: LockedSource;
  readonly id: string;
  readonly assetId: string;
  readonly sourceInTick: number;
  readonly sourceOutTick: number;
  readonly timelineStartTick: number;
  /** Stable performance/shot identity, separate from this editable occurrence. */
  readonly shotId?: string;
  /** Original occurrence identity, preserved across split. */
  readonly originClipId?: string;
  readonly takeId?: string;
  /** Explicit video-only source/presentation timing. */
  readonly retime?: VideoRetime;
  readonly transitionIn?: VideoTransition;
  /** Video-only explicit ownership in mixed mode. Clean ambient is an author assertion. */
  readonly audio?: VideoAudio;
  /** Independent audio clip role, required in mixed mode. */
  readonly audioRole?: AudioRole;
  readonly gain?: number;
  /** Independent audio clip mute; gain remains the authored value. */
  readonly muted?: true;
  /** Independent stereo balance; -1 left, 0 unchanged, +1 right. */
  readonly pan?: number;
}

export interface TimelineTrack {
  readonly id: string;
  readonly kind: "video" | "audio";
  /** Independent audio track mute; does not overwrite individual clip gain/mute. */
  readonly muted?: true;
  readonly clips: readonly TimelineClip[];
}

/**
 * One contiguous primary video track and absolute, independent audio tracks.
 * Existing native/tracks modes retain their meaning. Mixed is explicit per occurrence;
 * no source is separated or cleaned automatically. No VFR or arbitrary effects; explicit speed, hold and pre-cut dissolve.
 */
export interface TimelineDocument {
  readonly version: 1;
  readonly frameRate: FrameRate;
  readonly width: number;
  readonly height: number;
  readonly tracks: readonly TimelineTrack[];
  readonly audioMode?: AudioMode;
  /** Placement-based opt-in; never detects speech or separates native audio. */
  readonly dialogueDucking?: true;
}

export interface RenderSpan {
  readonly trackId: string;
  readonly clipId: string;
  readonly assetId: string;
  readonly sourceInTick: number;
  readonly sourceOutTick: number;
  readonly timelineStartTick: number;
  readonly timelineEndTick: number;
}

export interface AudioRenderSpan extends RenderSpan {
  readonly role?: AudioRole;
  readonly gain: number;
  /** Optional for legacy default-center plans; only nonzero balance needs serialization. */
  readonly pan?: number;
}

export interface ActiveNativeAudio {
  readonly participation: "native-mix" | "clean-ambient";
  readonly gain: number;
}

export interface VideoRenderSpan extends RenderSpan {
  readonly lockedSource?: LockedSource;
  readonly shotId?: string;
  /** Original occurrence identity, preserved across split. */
  readonly originClipId?: string;
  readonly takeId?: string;
  /** Explicit video-only source/presentation timing. */
  readonly retime?: VideoRetime;
  readonly transitionIn?: VideoTransition;
  /** Absence means silence from the video occurrence. */
  readonly nativeAudio?: ActiveNativeAudio;
  readonly outputStartFrame: number;
  readonly outputFrames: number;
}

export interface RenderPlan {
  readonly version: 1;
  readonly ticksPerSecond: typeof TICKS_PER_SECOND;
  readonly frameRate: FrameRate;
  readonly width: number;
  readonly height: number;
  readonly audioMode: AudioMode;
  readonly dialogueDucking?: true;
  readonly totalTicks: number;
  readonly totalFrames: number;
  readonly totalAudioSamples48k: number;
  readonly audioSampleRate: typeof AUDIO_SAMPLE_RATE;
  readonly videoSpans: readonly VideoRenderSpan[];
  readonly audioSpans: readonly AudioRenderSpan[];
  readonly transitions: readonly VideoTransitionSpan[];
}

export interface VideoFrameMapping {
  readonly span: VideoRenderSpan;
  readonly frame: number;
  readonly timelineTick: number;
  /** Primary hard-cut source (audio/subtitle anchor); contributors describe actual picture. */
  readonly sourceTick: number;
  readonly contributors: readonly VideoFrameContributor[];
}

function requireId(value: string, label: string, seen?: Set<string>): void {
  if (typeof value !== "string" || value.trim() === "") throw new TypeError(`${label}不能为空`);
  if (seen?.has(value)) throw new Error(`${label}重复：${value}`);
  seen?.add(value);
}

function requireDimension(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${label}必须是正整数`);
}

function requireClipSpan(clip: TimelineClip, trackId: string, seen: Set<string>, presentationDuration?: number): RenderSpan {
  requireId(clip.id, "片段 ID", seen);
  requireId(clip.assetId, "素材 ID");
  requireTick(clip.sourceInTick, "素材入点");
  requireTick(clip.sourceOutTick, "素材出点");
  requireTick(clip.timelineStartTick, "时间线起点");
  const duration = clip.sourceOutTick - clip.sourceInTick;
  if (duration <= 0) throw new RangeError("片段源区间必须为非空半开区间");
  const timelineEndTick = requireTick(clip.timelineStartTick + (presentationDuration ?? duration), "时间线终点");
  return {
    trackId,
    clipId: clip.id,
    assetId: clip.assetId,
    sourceInTick: clip.sourceInTick,
    sourceOutTick: clip.sourceOutTick,
    timelineStartTick: clip.timelineStartTick,
    timelineEndTick,
  };
}

function requireAligned(value: number, interval: number, label: string): void {
  if (value % interval !== 0) throw new RangeError(`${label}未对齐时间基`);
}

const audioRoles = new Set<AudioRole>(["dialogue", "ambience", "sfx", "music"]);

function audioGain(value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > 2) throw new RangeError("音量必须在 0 到 2 之间");
  return value;
}

/** Ordinary independent stereo balance only, not spatial audio or a mono panner. */
export function validateAudioPan(value: number | undefined): number {
  const pan = value === undefined ? 0 : value;
  if (!Number.isFinite(pan) || pan < -1 || pan > 1) throw new RangeError("左右声道平衡必须在 -1 到 1 之间");
  return pan;
}

function nativeAudioFor(clip: TimelineClip, mode: AudioMode): ActiveNativeAudio | undefined {
  if (clip.audioRole !== undefined || clip.gain !== undefined || clip.pan !== undefined || clip.muted !== undefined) throw new Error("画面原声必须使用片段 audio 设置");
  if (mode !== "mixed") {
    if (clip.audio !== undefined) throw new Error("逐片段原声控制必须明确选择 mixed 音频模式");
    return mode === "native" ? Object.freeze({ participation: "native-mix", gain: 1 }) : undefined;
  }
  const audio = clip.audio;
  if (!audio) throw new Error("mixed 模式必须明确每个画面片段的音频归属");
  const gain = audioGain(audio.gain ?? 1);
  if (audio.participation === "native-mix" || audio.participation === "clean-ambient") {
    return Object.freeze({ participation: audio.participation, gain });
  }
  if (audio.participation !== "replace" && audio.participation !== "mute") throw new Error("画面片段音频归属无效");
  return undefined;
}

function overlaps(a: RenderSpan, b: RenderSpan): boolean {
  return a.timelineStartTick < b.timelineEndTick && b.timelineStartTick < a.timelineEndTick;
}

/** Also used by the media trust boundary; no secondary ownership rules in renderer. */
export function validateAudioOwnership(
  plan: Pick<RenderPlan, "audioMode" | "videoSpans" | "audioSpans">,
): void {
  const { audioMode, videoSpans, audioSpans } = plan;
  if (audioMode !== "native" && audioMode !== "tracks" && audioMode !== "mixed") throw new Error("音频模式不受支持");
  if (audioMode === "native" && audioSpans.length) throw new Error("独立音轨必须明确选择 tracks 或 mixed 音频模式");
  for (const video of videoSpans) {
    if (video.lockedSource) {
      originalSpan(video);
      if (video.retime && (video.retime.kind !== "speed" || video.retime.num !== video.retime.den))
        throw Error("保声区间不能变速或定格，请先撤销局部替换。");
    }
    const native = video.nativeAudio;
    if (audioMode === "tracks" && native) throw new Error("tracks 模式画面原声必须静音");
    if (audioMode === "native" && (!native || native.participation !== "native-mix" || native.gain !== 1)) {
      throw new Error("native 模式必须保留原声");
    }
    if (!native) continue;
    if (native.participation !== "native-mix" && native.participation !== "clean-ambient") throw new Error("渲染原声归属无效");
    audioGain(native.gain);
  }
  for (const audio of audioSpans) {
    audioGain(audio.gain);
    validateAudioPan(audio.pan);
    if ((audioMode === "mixed" || audio.role !== undefined) && !audioRoles.has(audio.role!)) throw new Error("mixed 模式必须明确独立音频角色");
    if (!audio.gain || audioMode !== "mixed") continue;
    for (const video of videoSpans) {
      if (!video.nativeAudio?.gain || !overlaps(audio, video)) continue;
      if (audio.assetId === originalSpan(video).assetId) throw new Error("同一素材原声与独立音轨不可同时重复播放；请明确替换或静音原声");
      if (audio.role === "dialogue" && video.nativeAudio.participation === "native-mix") {
        throw new Error("独立对白与原生混音重叠；请明确替换、静音或确认无对白环境原声");
      }
    }
  }
  // Mixing a copy of the same audio asset over itself is not a supported effect.
  if (audioMode === "mixed") {
    const byAsset = new Map<string, AudioRenderSpan[]>();
    for (const audio of audioSpans) {
      if (!audio.gain) continue;
      const previous = byAsset.get(audio.assetId) ?? [];
      if (previous.some((span) => overlaps(span, audio))) throw new Error("同一独立音频素材不可重叠重复播放");
      previous.push(audio);
      byAsset.set(audio.assetId, previous);
    }
  }
}

/**
 * Single authoritative compilation from editable placements to presentation
 * spans. Compilation takes a value snapshot; no plan contains paths or mutable
 * source objects. Source inventory/actual file validity is checked by storage
 * and media consumers where that information is available.
 */
export function validateDialogueDucking(value: unknown): void {
  if (value !== undefined && value !== true) throw new Error("对白优先必须明确启用或省略");
}

export function compileTimeline(document: TimelineDocument): RenderPlan {
  if (document.version !== 1) throw new Error("不支持的时间线文档版本");
  const frameTicks = ticksPerFrame(document.frameRate);
  requireDimension(document.width, "画面宽度");
  requireDimension(document.height, "画面高度");
  if (!Array.isArray(document.tracks)) throw new TypeError("时间线缺少轨道数组");
  validateDialogueDucking(document.dialogueDucking);
  const audioMode = document.audioMode ?? "native";
  if (audioMode !== "native" && audioMode !== "tracks" && audioMode !== "mixed") throw new Error("音频模式不受支持");

  const trackIds = new Set<string>();
  const clipIds = new Set<string>();
  const videoSpans: VideoRenderSpan[] = [];
  const audioSpans: AudioRenderSpan[] = [];
  let totalTicks = 0;
  let videoTracks = 0;

  for (const track of document.tracks) {
    requireId(track.id, "轨道 ID", trackIds);
    if (!Array.isArray(track.clips)) throw new TypeError("轨道缺少片段数组");
    if (track.muted !== undefined && (track.kind !== "audio" || track.muted !== true)) throw new Error("静音只支持独立音轨，必须明确启用或省略");
    if (track.kind === "video") {
      videoTracks += 1;
      if (videoTracks > 1) throw new Error("Phase 0 仅支持一个主画面轨道");
      for (const clip of track.clips) {
        const span = requireClipSpan(clip, track.id, clipIds, videoDurationTick(clip, document.frameRate));
        if (span.timelineStartTick !== totalTicks) {
          throw new Error("Phase 0 主画面轨道片段必须按顺序无缝连接");
        }
        requireAligned(span.timelineStartTick, frameTicks, "画面入点");
        requireAligned(span.timelineEndTick, frameTicks, "画面出点");
        if (clip.shotId !== undefined) requireId(clip.shotId, "镜头 ID");
        if (clip.originClipId !== undefined) requireId(clip.originClipId, "源放置 ID");
        if (clip.takeId !== undefined) requireId(clip.takeId, "候选 ID");
        const nativeAudio = nativeAudioFor(clip, audioMode);
        const videoSpan: VideoRenderSpan = Object.freeze({
          ...span,
          ...(clip.lockedSource!==undefined ? {lockedSource:Object.freeze({...clip.lockedSource})} : {}),
          ...(clip.shotId !== undefined ? { shotId: clip.shotId } : {}),
          ...(clip.originClipId !== undefined ? { originClipId: clip.originClipId } : {}),
          ...(clip.takeId !== undefined ? { takeId: clip.takeId } : {}),
          ...(clip.retime !== undefined ? { retime: Object.freeze({ ...clip.retime }) } : {}),
          ...(clip.transitionIn !== undefined ? { transitionIn: Object.freeze({ ...clip.transitionIn }) } : {}),
          ...(nativeAudio !== undefined ? { nativeAudio } : {}),
          outputStartFrame: span.timelineStartTick / frameTicks,
          outputFrames: (span.timelineEndTick - span.timelineStartTick) / frameTicks,
        });
        validateVideoTiming(videoSpan, document.frameRate);
        videoSpans.push(videoSpan);
        totalTicks = span.timelineEndTick;
      }
    } else if (track.kind === "audio") {
      const spans = track.clips
        .map((clip: TimelineClip): AudioRenderSpan => {
          if (clip.lockedSource!==undefined) throw Error("独立音轨不能冒用画面保声来源。");
          if (clip.audio !== undefined || clip.shotId !== undefined || clip.originClipId !== undefined || clip.takeId !== undefined || clip.retime !== undefined || clip.transitionIn !== undefined) throw new Error("音轨片段不能设置画面专用属性");
          const span = requireClipSpan(clip, track.id, clipIds);
          const pan = validateAudioPan(clip.pan);
          const gain = audioGain(clip.gain ?? 1);
          if (clip.muted !== undefined && clip.muted !== true) throw new Error("片段静音必须明确启用或省略");
          return { ...span, gain: track.muted || clip.muted ? 0 : gain, ...(pan !== 0 ? { pan } : {}),
            ...(clip.audioRole !== undefined ? { role: clip.audioRole } : {}) };
        })
        .sort((a: AudioRenderSpan, b: AudioRenderSpan) => a.timelineStartTick - b.timelineStartTick);
      let previousEnd = 0;
      for (const span of spans) {
        if (audioMode === "native") throw new Error("独立音轨必须明确选择 tracks 或 mixed 音频模式");
        requireAligned(span.timelineStartTick, TICKS_PER_AUDIO_SAMPLE, "音频起点");
        requireAligned(span.timelineEndTick, TICKS_PER_AUDIO_SAMPLE, "音频终点");
        requireAligned(span.sourceInTick, TICKS_PER_AUDIO_SAMPLE, "音频源入点");
        requireAligned(span.sourceOutTick, TICKS_PER_AUDIO_SAMPLE, "音频源出点");
        if (span.timelineStartTick < previousEnd) throw new Error("同一音轨片段不可重叠");
        previousEnd = span.timelineEndTick;
        audioSpans.push(Object.freeze(span));
      }
    } else {
      throw new Error("未知的轨道类型");
    }
  }
  if (audioSpans.some((span) => span.timelineEndTick > totalTicks)) {
    throw new Error("独立音轨超出画面时间线范围");
  }

  validateAudioOwnership({ audioMode, videoSpans, audioSpans });
  const transitions = compileTransitions(videoSpans, document.frameRate);

  return Object.freeze({
    version: 1,
    ticksPerSecond: TICKS_PER_SECOND,
    frameRate: Object.freeze({ num: document.frameRate.num, den: document.frameRate.den }),
    width: document.width,
    height: document.height,
    audioMode,
    ...(document.dialogueDucking ? { dialogueDucking: true as const } : {}),
    totalTicks,
    totalFrames: totalTicks / frameTicks,
    totalAudioSamples48k: audioSampleAtOrAfterTick(totalTicks),
    audioSampleRate: AUDIO_SAMPLE_RATE,
    videoSpans: Object.freeze(videoSpans),
    audioSpans: Object.freeze(audioSpans),
    transitions,
  });
}

/** Get exactly the source tick for an output frame; end is exclusive. */
export function mapVideoFrame(plan: RenderPlan, frame: number): VideoFrameMapping | null {
  requireTick(frame, "输出帧号");
  if (frame >= plan.totalFrames) return null;
  let low = 0;
  let high = plan.videoSpans.length - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const span = plan.videoSpans[mid]!;
    if (frame < span.outputStartFrame) {
      high = mid - 1;
    } else if (frame >= span.outputStartFrame + span.outputFrames) {
      low = mid + 1;
    } else {
      const offsetTick = frameToTick(frame - span.outputStartFrame, plan.frameRate);
      const sourceTick = sourceTickAtOffset(span, offsetTick);
      return {
        span,
        frame,
        timelineTick: span.timelineStartTick + offsetTick,
        sourceTick,
        contributors: videoFrameContributors(plan, span, sourceTick, frame),
      };
    }
  }
  throw new Error("渲染计划缺少请求帧");
}
