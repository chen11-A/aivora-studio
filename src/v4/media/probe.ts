import { realpath, stat } from "node:fs/promises";
import { localInputOptions } from "./wave-input";
import { resolve } from "node:path";
import {
  checkAbort, frameTicks, LOCAL_INPUT_OPTIONS, MEDIA_TICKS_PER_SECOND, runMedia,
} from "./process";
import type { MediaFrameRate, MediaProbe, MediaTools } from "./types";

type Stream = {
  index: number;
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  time_base?: string;
  start_pts?: number | string;
  duration_ts?: number | string;
  sample_rate?: string;
  channels?: number;
  disposition?: { attached_pic?: number };
};

const cache = new Map<string, { identity: string; probe: MediaProbe; uniformVideoDimensions?: boolean }>();

function rate(value: string | undefined): MediaFrameRate {
  if (!value || !/^\d+\/\d+$/.test(value)) throw new Error("素材缺少有效时间基或帧率");
  const [num, den] = value.split("/").map(Number);
  if (!num || !den || !Number.isSafeInteger(num) || !Number.isSafeInteger(den)) {
    throw new Error("素材时间基无效");
  }
  return { num, den };
}

function integer(value: unknown): bigint {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new Error("素材时间戳超出整数精度");
  }
  if (!/^-?\d+$/.test(String(value))) throw new Error("素材缺少有效整数时间戳");
  return BigInt(String(value));
}

function safeTick(value: bigint): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error("素材时间超出项目范围");
  return n;
}

function ptsTick(pts: bigint, base: MediaFrameRate): number {
  const numerator = pts * BigInt(base.num) * BigInt(MEDIA_TICKS_PER_SECOND);
  const denominator = BigInt(base.den);
  // Normalize source timestamp relative to media origin at the nearest representable tick.
  const sign = numerator < 0n ? -1n : 1n;
  const magnitude = numerator * sign;
  return safeTick(sign * ((magnitude + denominator / 2n) / denominator));
}

function durationOf(stream: Stream, containerDuration?: string): number {
  if (stream.duration_ts !== undefined && stream.duration_ts !== "N/A") {
    const base = rate(stream.time_base);
    const duration = integer(stream.duration_ts);
    const result = safeTick(duration * BigInt(base.num) * BigInt(MEDIA_TICKS_PER_SECOND) / BigInt(base.den));
    if (result > 0) return result;
  }
  if (!containerDuration || !/^\d+(?:\.\d+)?$/.test(containerDuration)) {
    throw new Error("无法确认素材音频时长");
  }
  const [whole, frac = ""] = containerDuration.split(".");
  const scale = 10n ** BigInt(frac.length);
  const result = safeTick(
    (integer(whole) * scale + BigInt(frac || "0")) * BigInt(MEDIA_TICKS_PER_SECOND) / scale,
  );
  if (result <= 0) throw new Error("素材音频时长无效");
  return result;
}

async function inspectCfr(
  path: string,
  stream: Stream,
  tools: MediaTools,
  signal?: AbortSignal,
): Promise<{ video: NonNullable<MediaProbe["video"]>; uniformDimensions: boolean }> {
  const fps = rate(stream.r_frame_rate);
  const ticks = frameTicks(fps);
  const base = rate(stream.time_base);
  const num = BigInt(fps.den) * BigInt(base.den);
  const den = BigInt(fps.num) * BigInt(base.num);
  let first: bigint | undefined;
  let previous: bigint | undefined;
  let count = 0, uniformDimensions = true;
  await runMedia(tools.ffprobePath, [
    "-v", "error", ...LOCAL_INPUT_OPTIONS, "-select_streams", String(stream.index),
    "-show_frames", "-show_entries", "frame=best_effort_timestamp,width,height",
    "-of", "compact=p=0:nk=0", path,
  ], signal, (line) => {
    const match = /(?:^|\|)best_effort_timestamp=([^|\r]+)/.exec(line);
    if (!match) {
      if (line.includes("best_effort_timestamp")) throw new Error("素材缺少帧时间戳");
      return;
    }
    const width = /(?:^|\|)width=(\d+)/.exec(line);
    const height = /(?:^|\|)height=(\d+)/.exec(line);
    if(!width||!height||Number(width[1])!==stream.width||Number(height[1])!==stream.height)uniformDimensions=false;
    const pts = integer(match[1]);
    if (first === undefined) first = pts;
    if (previous !== undefined && pts <= previous) throw new Error("素材帧时间没有严格递增");
    const error = (pts - first) * den - BigInt(count) * num;
    const magnitude = error < 0n ? -error : error;
    // Exact packet timebase: require exact PTS. Coarser timebase: accept only
    // the sub-native-tick timestamp quantization of the same CFR sequence.
    if (num % den === 0n ? magnitude !== 0n : magnitude >= den) {
      throw new Error("Phase 0 暂不支持 VFR 或非连续视频时间戳");
    }
    previous = pts;
    count++;
  });
  if (first === undefined || count === 0 || !Number.isSafeInteger(count * ticks) ||
      !Number.isSafeInteger(stream.width) || !Number.isSafeInteger(stream.height) ||
      !stream.width || !stream.height || stream.width < 1 || stream.height < 1) {
    throw new Error("素材没有可验证的视频帧");
  }
  return { uniformDimensions, video: {
    streamIndex: stream.index,
    ...(stream.codec_name ? { codec: stream.codec_name } : {}),
    width: stream.width,
    height: stream.height,
    frameRate: fps,
    frameCount: count,
    constantFrameRate: true,
    startTick: ptsTick(first, base),
  }};
}

/** Probe actual container and decoded frame timestamps; never infer CFR from nominal FPS. */
export async function probeMedia(
  path: string,
  tools: MediaTools,
  signal?: AbortSignal,
  options: { requireUniformVideoDimensions?: boolean } = {},
): Promise<MediaProbe> {
  checkAbort(signal);
  const file = await realpath(resolve(path));
  const info = await stat(file);
  if (!info.isFile() || info.size === 0) throw new Error("素材文件不存在或为空");
  const identity = [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs, tools.ffprobePath].join(":");
  const previous = cache.get(file);
  const requireDimensions = (probe:MediaProbe, uniform:boolean|undefined) => {
    if(options.requireUniformVideoDimensions&&probe.video&&uniform!==true)
      throw new Error("控制视频实际解码帧宽高不一致。");
  };
  if (previous?.identity === identity) {
    requireDimensions(previous.probe,previous.uniformVideoDimensions);
    return structuredClone(previous.probe);
  }
  const data = JSON.parse(await runMedia(tools.ffprobePath, [
    "-v", "error", ...await localInputOptions(file), "-show_streams", "-show_format",
    "-of", "json", file,
  ], signal)) as { streams?: Stream[]; format?: { format_name?: string; duration?: string } };
  const streams = data.streams ?? [];
  const videoStream = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const audioStream = streams.find((s) => s.codec_type === "audio");
  if (!videoStream && !audioStream) throw new Error("素材不含可用视频或音频");
  const singleImage = data.format?.format_name === "png_pipe" || data.format?.format_name === "jpeg_pipe";
  let image: MediaProbe["image"];
  if (singleImage) {
    if (!videoStream || audioStream || !["png", "mjpeg"].includes(videoStream.codec_name ?? "")) {
      throw new Error("静态素材必须是单张 PNG 或 JPEG");
    }
    const decoded: NonNullable<MediaProbe["image"]>[] = [];
    await runMedia(tools.ffprobePath, [
      "-v", "error", ...LOCAL_INPUT_OPTIONS, "-select_streams", String(videoStream.index),
      "-show_frames", "-show_entries", "frame=width,height", "-of", "compact=p=0:nk=0", file,
    ], signal, (line) => {
      const width = /(?:^|\|)width=(\d+)/.exec(line);
      const height = /(?:^|\|)height=(\d+)/.exec(line);
      if (!width || !height) return;
      if (decoded.length > 0) throw new Error("静态素材含多个帧");
      decoded.push({ streamIndex: videoStream.index, width: Number(width[1]), height: Number(height[1]) });
    });
    image = decoded[0];
    if (!image || image.width < 1 || image.height < 1 ||
        !Number.isSafeInteger(image.width) || !Number.isSafeInteger(image.height)) {
      throw new Error("静态素材未通过单帧解码校验");
    }
  }
  const inspection = !singleImage && videoStream ? await inspectCfr(file, videoStream, tools, signal) : undefined;
  const video=inspection?.video;
  let audio: MediaProbe["audio"];
  if (audioStream) {
    const sampleRate = Number(audioStream.sample_rate);
    if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 ||
        !audioStream.channels || !Number.isSafeInteger(audioStream.channels) || audioStream.channels <= 0) {
      throw new Error("音频格式无效");
    }
    const base = rate(audioStream.time_base);
    audio = {
      streamIndex: audioStream.index,
      ...(audioStream.codec_name ? { codec: audioStream.codec_name } : {}),
      sampleRate,
      channels: audioStream.channels,
      startTick: audioStream.start_pts === undefined || audioStream.start_pts === "N/A"
        ? 0 : ptsTick(integer(audioStream.start_pts), base),
      durationTick: durationOf(audioStream, data.format?.duration),
    };
  }
  const probe: MediaProbe = {
    kind: image ? "image" : video ? "video" : "audio",
    durationTick: image ? 0 : video ? video.frameCount * frameTicks(video.frameRate) : audio!.durationTick,
    container: data.format?.format_name ?? "unknown",
    ...(image ? { image } : {}),
    ...(video ? { video } : {}),
    ...(audio ? { audio } : {}),
  };
  checkAbort(signal);
  // Do not expose cached state to a mutating caller; compare regular-file identity on reuse.
  if (cache.size >= 32) {
    const first = cache.keys().next().value;
    if (first !== undefined) cache.delete(first);
  }
  cache.set(file, { identity, probe: structuredClone(probe),uniformVideoDimensions:inspection?.uniformDimensions });
  requireDimensions(probe,inspection?.uniformDimensions);
  return probe;
}
