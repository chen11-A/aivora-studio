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

/** A clip ID identifies this placement; assetId identifies immutable source media. */
export interface TimelineClip {
  readonly id: string;
  readonly assetId: string;
  readonly sourceInTick: number;
  readonly sourceOutTick: number;
  readonly timelineStartTick: number;
}

export interface TimelineTrack {
  readonly id: string;
  readonly kind: "video" | "audio";
  readonly clips: readonly TimelineClip[];
}

/**
 * Phase 0 supports a single contiguous primary video track and independent audio
 * tracks. Native sound or explicit tracks are mutually exclusive. Nothing here
 * implies VFR, effects, transitions or velocity curves are already supported.
 */
export interface TimelineDocument {
  readonly version: 1;
  readonly frameRate: FrameRate;
  readonly width: number;
  readonly height: number;
  readonly tracks: readonly TimelineTrack[];
  readonly audioMode?: "native" | "tracks";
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

export interface VideoRenderSpan extends RenderSpan {
  readonly outputStartFrame: number;
  readonly outputFrames: number;
}

export interface RenderPlan {
  readonly version: 1;
  readonly ticksPerSecond: typeof TICKS_PER_SECOND;
  readonly frameRate: FrameRate;
  readonly width: number;
  readonly height: number;
  readonly audioMode: "native" | "tracks";
  readonly totalTicks: number;
  readonly totalFrames: number;
  readonly totalAudioSamples48k: number;
  readonly audioSampleRate: typeof AUDIO_SAMPLE_RATE;
  readonly videoSpans: readonly VideoRenderSpan[];
  readonly audioSpans: readonly RenderSpan[];
}

export interface VideoFrameMapping {
  readonly span: VideoRenderSpan;
  readonly frame: number;
  readonly timelineTick: number;
  readonly sourceTick: number;
}

function requireId(value: string, label: string, seen?: Set<string>): void {
  if (typeof value !== "string" || value.trim() === "") throw new TypeError(`${label}不能为空`);
  if (seen?.has(value)) throw new Error(`${label}重复：${value}`);
  seen?.add(value);
}

function requireDimension(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${label}必须是正整数`);
}

function requireClipSpan(clip: TimelineClip, trackId: string, seen: Set<string>): RenderSpan {
  requireId(clip.id, "片段 ID", seen);
  requireId(clip.assetId, "素材 ID");
  requireTick(clip.sourceInTick, "素材入点");
  requireTick(clip.sourceOutTick, "素材出点");
  requireTick(clip.timelineStartTick, "时间线起点");
  const duration = clip.sourceOutTick - clip.sourceInTick;
  if (duration <= 0) throw new RangeError("片段源区间必须为非空半开区间");
  const timelineEndTick = requireTick(clip.timelineStartTick + duration, "时间线终点");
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

/**
 * Single authoritative compilation from editable placements to presentation
 * spans. Compilation takes a value snapshot; no plan contains paths or mutable
 * source objects. Source inventory/actual file validity is checked by storage
 * and media consumers where that information is available.
 */
export function compileTimeline(document: TimelineDocument): RenderPlan {
  if (document.version !== 1) throw new Error("不支持的时间线文档版本");
  const frameTicks = ticksPerFrame(document.frameRate);
  requireDimension(document.width, "画面宽度");
  requireDimension(document.height, "画面高度");
  if (!Array.isArray(document.tracks)) throw new TypeError("时间线缺少轨道数组");
  const audioMode = document.audioMode ?? "native";
  if (audioMode !== "native" && audioMode !== "tracks") throw new Error("音频模式不受支持");

  const trackIds = new Set<string>();
  const clipIds = new Set<string>();
  const videoSpans: VideoRenderSpan[] = [];
  const audioSpans: RenderSpan[] = [];
  let totalTicks = 0;
  let videoTracks = 0;

  for (const track of document.tracks) {
    requireId(track.id, "轨道 ID", trackIds);
    if (!Array.isArray(track.clips)) throw new TypeError("轨道缺少片段数组");
    if (track.kind === "video") {
      videoTracks += 1;
      if (videoTracks > 1) throw new Error("Phase 0 仅支持一个主画面轨道");
      for (const clip of track.clips) {
        const span = requireClipSpan(clip, track.id, clipIds);
        if (span.timelineStartTick !== totalTicks) {
          throw new Error("Phase 0 主画面轨道片段必须按顺序无缝连接");
        }
        requireAligned(span.timelineStartTick, frameTicks, "画面入点");
        requireAligned(span.timelineEndTick, frameTicks, "画面出点");
        videoSpans.push(Object.freeze({
          ...span,
          outputStartFrame: span.timelineStartTick / frameTicks,
          outputFrames: (span.timelineEndTick - span.timelineStartTick) / frameTicks,
        }));
        totalTicks = span.timelineEndTick;
      }
    } else if (track.kind === "audio") {
      const spans = track.clips
        .map((clip: TimelineClip) => requireClipSpan(clip, track.id, clipIds))
        .sort((a: RenderSpan, b: RenderSpan) => a.timelineStartTick - b.timelineStartTick);
      let previousEnd = 0;
      for (const span of spans) {
        if (audioMode !== "tracks") throw new Error("独立音轨必须明确选择 tracks 音频模式");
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

  return Object.freeze({
    version: 1,
    ticksPerSecond: TICKS_PER_SECOND,
    frameRate: Object.freeze({ num: document.frameRate.num, den: document.frameRate.den }),
    width: document.width,
    height: document.height,
    audioMode,
    totalTicks,
    totalFrames: totalTicks / frameTicks,
    totalAudioSamples48k: audioSampleAtOrAfterTick(totalTicks),
    audioSampleRate: AUDIO_SAMPLE_RATE,
    videoSpans: Object.freeze(videoSpans),
    audioSpans: Object.freeze(audioSpans),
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
      return {
        span,
        frame,
        timelineTick: span.timelineStartTick + offsetTick,
        sourceTick: span.sourceInTick + offsetTick,
      };
    }
  }
  throw new Error("渲染计划缺少请求帧");
}
