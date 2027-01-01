import { realpath } from "node:fs/promises";
import { probeMedia, type MediaProbe, type MediaTools } from "../media";
import { checkAbort, fingerprint, LOCAL_INPUT_OPTIONS, runMedia } from "../media/process";
import { TICKS_PER_SECOND, ticksPerFrame, type FrameRate } from "../timeline/time";
import { LetterboxCollector } from "./letterbox";

export type QualityPurpose = "animatic" | "production";
export interface TimeInterval { startTick: number; endTick: number }
export interface QualityIssue {
  code: "decode" | "expected-mismatch" | "black" | "freeze" | "letterbox-change" | "letterbox-unavailable" |
    "silence" | "no-audio" | "audio-offset" | "loudness" | "true-peak" | "loudness-unavailable";
  severity: "warning" | "blocking" | "intentional";
  message: string;
  interval?: TimeInterval;
}
export interface QualityOptions {
  purpose: QualityPurpose;
  expected?: { totalFrames: number; totalTicks: number; frameRate: FrameRate; width: number; height: number };
  intentionalFreezes?: readonly TimeInterval[];
  intentionalBlack?: readonly TimeInterval[];
  intentionalSilence?: readonly TimeInterval[];
  blackSeconds?: number;
  freezeSeconds?: number;
  silenceSeconds?: number;
  targetLufs?: number;
  toleranceLufs?: number;
  maxTruePeakDbtp?: number;
}
export interface QualityReport {
  purpose: QualityPurpose;
  technicalStatus: "pass" | "warning" | "fail";
  creativeStatus: "unreviewed";
  productionReady: false;
  sha256: string;
  byteLength: number;
  probe: MediaProbe | null;
  loudness: { integratedLufs: number | null; truePeakDbtp: number | null };
  issues: QualityIssue[];
  expectedCompared: boolean;
}

const ticks = (seconds: number) => Math.round(seconds * TICKS_PER_SECOND);
function positive(value: number): number {
  if (!Number.isFinite(value) || value <= 0) throw new Error("质检时间阈值必须为正数");
  return value;
}
function finite(value: number): number {
  if (!Number.isFinite(value)) throw new Error("质检响度阈值无效");
  return value;
}
function validateIntentions(intervals: readonly TimeInterval[] = []): void {
  for (const { startTick, endTick } of intervals) {
    if (!Number.isSafeInteger(startTick) || !Number.isSafeInteger(endTick) || startTick < 0 || endTick <= startTick) {
      throw new Error("导演明确标记的刻意停顿区间无效");
    }
  }
}

class IntervalCollector {
  readonly intervals: TimeInterval[] = [];
  private start: number | null = null;
  constructor(private readonly key: string) {}
  read(line: string): void {
    const prefix = this.key;
    if (line.startsWith(prefix + "_start=")) this.start = Number(line.slice((prefix + "_start=").length));
    if (line.startsWith(prefix + "_end=")) this.finish(Number(line.slice((prefix + "_end=").length)));
  }
  finish(end: number): void {
    if (this.start === null) return;
    if (Number.isFinite(this.start) && Number.isFinite(end) && end > this.start) {
      this.intervals.push({ startTick: ticks(Math.max(0, this.start)), endTick: ticks(end) });
    }
    this.start = null;
  }
}

function recordIntervals(
  issues: QualityIssue[], intervals: TimeInterval[], minTick: number, durationTick: number,
  intentions: readonly TimeInterval[], code: "black" | "freeze" | "silence", message: string,
): void {
  for (const i of intervals) {
    const interval = { startTick: Math.min(durationTick, i.startTick), endTick: Math.min(durationTick, i.endTick) };
    // Detector values are decimal seconds, round to project tick at the IO boundary.
    // Deliberate exceptions are explicit half-open timeline intervals, not automatic blanket exemptions.
    if (interval.endTick - interval.startTick < minTick) continue;
    const intentional = intentions.some(x => x.startTick <= interval.startTick && x.endTick >= interval.endTick);
    issues.push({ code, interval, severity: intentional ? "intentional" : "warning",
      message: intentional ? message + "（导演已明确标记）" : message });
  }
}

/** Read-only technical QC. A technical pass is never creative approval; preview
 * assets and intentional pauses remain distinguishable in the returned report.
 */
export async function inspectOutput(path: string, tools: MediaTools, options: QualityOptions, signal?: AbortSignal): Promise<QualityReport> {
  if (options.purpose !== "animatic" && options.purpose !== "production") throw new Error("缺少成片用途（预演或正式）");
  const blackSeconds = positive(options.blackSeconds ?? 0.5);
  const freezeSeconds = positive(options.freezeSeconds ?? 1);
  const silenceSeconds = positive(options.silenceSeconds ?? 2);
  const targetLufs = finite(options.targetLufs ?? -16);
  const toleranceLufs = positive(options.toleranceLufs ?? 1);
  const maxTruePeakDbtp = finite(options.maxTruePeakDbtp ?? -1.5);
  validateIntentions(options.intentionalFreezes);
  validateIntentions(options.intentionalBlack);
  validateIntentions(options.intentionalSilence);
  const source = await realpath(path);
  const identity = await fingerprint(source, signal);
  const issues: QualityIssue[] = [];
  let probe: MediaProbe | null = null;
  let integratedLufs: number | null = null;
  let truePeakDbtp: number | null = null;
  let expectedCompared = false;
  try {
    probe = await probeMedia(source, tools, signal);
    if (!probe.video) throw new Error("文件没有可解码的视频帧");
    const v = probe.video;
    if (options.expected) {
      expectedCompared = true;
      const e = options.expected;
      if (v.frameCount !== e.totalFrames || probe.durationTick !== e.totalTicks ||
          v.width !== e.width || v.height !== e.height ||
          v.frameRate.num * e.frameRate.den !== e.frameRate.num * v.frameRate.den || v.startTick !== 0) {
        issues.push({ code: "expected-mismatch", severity: "blocking", message: "实际视频帧数、时长、尺寸、帧率或起点不符合渲染快照" });
      }
    }
    const black = new IntervalCollector("lavfi.black");
    const freeze = new IntervalCollector("lavfi.freezedetect.freeze");
    const base = ["-hide_banner", "-v", "error", "-xerror", "-nostdin", ...LOCAL_INPUT_OPTIONS, "-i", source];
    // A static interval ending exactly at EOF is measured by the final
    // frame's exclusive end, not only the final frame's presentation timestamp.
    const frameTicks = ticksPerFrame(v.frameRate);
    const freezeDetectorSeconds = Math.max(0.000001, freezeSeconds - frameTicks / TICKS_PER_SECOND);
    const letterbox = new LetterboxCollector(frameTicks, v.frameCount);
    const video = [...base, "-map", `0:${v.streamIndex}`, "-an", "-vf"];
    const detectors = `setpts=PTS-STARTPTS,blackdetect=d=${blackSeconds}:pix_th=0.10,freezedetect=n=-60dB:d=${freezeDetectorSeconds},metadata=print:file=-:direct=1`;
    let started = false;
    const readIntervals = (line: string) => { black.read(line); freeze.read(line); };
    try {
      await runMedia(tools.ffmpegPath, [...video, `${detectors},${letterbox.filter}`, "-fps_mode", "passthrough",
        "-f", "null", "-"], signal, line => {
        started = true;
        readIntervals(line);
        letterbox.read(line);
      });
    } catch (error) {
      // A custom FFmpeg build may lack an optional filter. Only a graph setup
      // failure can fall back to the original pass. Never retry a decode error.
      checkAbort(signal);
      if (started || !(error instanceof Error) || !/No such filter: ['"]?(cropdetect|signalstats)\b/i.test(error.message)) throw error;
      await runMedia(tools.ffmpegPath, [...video, detectors, "-f", "null", "-"], signal, readIntervals);
    }
    black.finish(probe.durationTick / TICKS_PER_SECOND);
    freeze.finish(probe.durationTick / TICKS_PER_SECOND);
    recordIntervals(issues, black.intervals, ticks(blackSeconds), probe.durationTick, options.intentionalBlack ?? [], "black", "检测到黑屏");
    recordIntervals(issues, freeze.intervals, ticks(freezeSeconds), probe.durationTick, options.intentionalFreezes ?? [], "freeze", options.purpose === "animatic" ? "预演静态画面（不是正式动作验收证据）" : "检测到持续静帧");
    issues.push(...letterbox.finish());
    if (!probe.audio) {
      issues.push({ code: "no-audio", severity: options.purpose === "production" ? "blocking" : "warning", message: "文件没有音轨" });
    } else {
      const a = probe.audio;
      const offsetTick = a.startTick - v.startTick;
      // AAC frames may have priming/end padding. One video frame or 1024 source samples is tolerated.
      const toleranceTick = Math.max(ticksPerFrame(v.frameRate), Math.ceil(1024 * TICKS_PER_SECOND / a.sampleRate));
      if (Math.abs(offsetTick) > toleranceTick || Math.abs(offsetTick + a.durationTick - probe.durationTick) > toleranceTick) {
        issues.push({ code: "audio-offset", severity: "warning", message: "音轨与画面起止时间存在超过允许编解码误差的差异" });
      }
      const silence = new IntervalCollector("lavfi.silence");
      let loudnessJson = "";
      let collecting = false;
      await runMedia(tools.ffmpegPath, [...base, "-loglevel", "info", "-map", `0:${a.streamIndex}`, "-vn", "-af",
        `asetpts=PTS-STARTPTS,silencedetect=n=-50dB:d=${silenceSeconds},ametadata=print:file=-:direct=1,loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json`,
        "-f", "null", "-"], signal, line => silence.read(line), line => {
        const trimmed = line.trim();
        if (trimmed === "{") { collecting = true; loudnessJson = ""; }
        if (collecting) {
          loudnessJson += trimmed;
          if (loudnessJson.length > 4096) throw new Error("响度测量数据异常");
          if (trimmed === "}") collecting = false;
        }
      });
      silence.finish(a.durationTick / TICKS_PER_SECOND);
      // Local audio PTS are shifted back to the video master for issue display.
      const aligned = silence.intervals.map(i => ({ startTick: Math.max(0, i.startTick + offsetTick), endTick: Math.max(0, i.endTick + offsetTick) }));
      recordIntervals(issues, aligned, ticks(silenceSeconds), probe.durationTick, options.intentionalSilence ?? [], "silence", "检测到持续无声");
      // Whole-input FFmpeg loudnorm summary, not time-window metadata that can
      // omit a final fractional window. The normalization output is discarded.
      const measurement = JSON.parse(loudnessJson) as { input_i?: string; input_tp?: string };
      const measuredLufs = Number(measurement.input_i);
      const measuredPeak = Number(measurement.input_tp);
      if (Number.isFinite(measuredLufs)) integratedLufs = measuredLufs;
      if (Number.isFinite(measuredPeak)) truePeakDbtp = measuredPeak;
      if (integratedLufs === null || truePeakDbtp === null) {
        issues.push({ code: "loudness-unavailable", severity: "warning", message: "音频过短或无有效信号，无法完整测量响度/真峰值" });
      }
      if (integratedLufs !== null && Math.abs(integratedLufs - targetLufs) > toleranceLufs) {
        issues.push({ code: "loudness", severity: "warning", message: `实测响度 ${integratedLufs.toFixed(2)} LUFS，超出目标 ${targetLufs}±${toleranceLufs}` });
      }
      if (truePeakDbtp !== null && truePeakDbtp > maxTruePeakDbtp) {
        issues.push({ code: "true-peak", severity: "blocking", message: `实测真峰值 ${truePeakDbtp.toFixed(2)} dBTP，超过 ${maxTruePeakDbtp}` });
      }
    }
  } catch (error) {
    checkAbort(signal);
    issues.push({ code: "decode", severity: "blocking", message: error instanceof Error ? error.message : "媒体解码检查失败" });
  }
  const after = await fingerprint(source, signal);
  if (identity.sha256 !== after.sha256 || identity.byteLength !== after.byteLength) throw new Error("质检期间文件内容已变化，报告失效");
  return {
    purpose: options.purpose, technicalStatus: issues.some(i => i.severity === "blocking") ? "fail" :
      issues.some(i => i.severity === "warning") ? "warning" : "pass",
    creativeStatus: "unreviewed", productionReady: false, ...identity, probe, issues, expectedCompared,
    loudness: { integratedLufs, truePeakDbtp },
  };
}
