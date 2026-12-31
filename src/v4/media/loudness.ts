import { runMedia } from "./process";
import { localInputOptions } from "./wave-input";
import type { MediaTools } from "./types";

export interface LoudnessTarget {
  targetLufs: number;
  truePeakDb: number;
  lra: number;
}
export interface LoudnessMeasurement {
  integratedLufs: number | null;
  truePeakDb: number | null;
  lra: number | null;
}
export interface LoudnessReport {
  status: "normalized" | "silent";
  target: LoudnessTarget;
  before: LoudnessMeasurement;
  normalizedPcm: LoudnessMeasurement;
  delivery: LoudnessMeasurement;
  withinTargets: boolean;
  normalizationType?: "linear" | "dynamic";
  /** Actual bounded PCM/AAC trials; only the selected AAC is muxed into delivery. */
  attempts?: number;
  effectiveTarget?: LoudnessTarget;
}
type LoudnormJson = Record<string, string>;

export function validateLoudnessTarget(target: LoudnessTarget): void {
  const { targetLufs: i, truePeakDb: p, lra } = target;
  if (!Number.isFinite(i) || i < -70 || i > -5 ||
      !Number.isFinite(p) || p < -9 || p > 0 ||
      !Number.isFinite(lra) || lra < 1 || lra > 50) throw new Error("响度目标超出 loudnorm 有效范围");
}
function filter(target: LoudnessTarget): string {
  return `loudnorm=I=${target.targetLufs}:TP=${target.truePeakDb}:LRA=${target.lra}`;
}
function measureNumber(value: unknown): number | null {
  if (value === "-inf" || value === "inf") return null;
  if (typeof value !== "string" || value.trim() === "" || !Number.isFinite(Number(value))) throw new Error("响度测量返回无效数值");
  return Number(value);
}
function measured(json: LoudnormJson): LoudnessMeasurement {
  return { integratedLufs: measureNumber(json.input_i), truePeakDb: measureNumber(json.input_tp),
    lra: measureNumber(json.input_lra) };
}

/** Parse the actual FFmpeg JSON measurement, not a requested target or encoder metadata. */
async function runLoudnorm(
  source: string, af: string, output: readonly string[], tools: MediaTools, signal?: AbortSignal,
): Promise<LoudnormJson> {
  let json: LoudnormJson | undefined;
  let pending: string | undefined;
  let invalidSamples = false, finiteCheck = false;
  await runMedia(tools.ffmpegPath, [
    "-hide_banner", "-nostdin", "-nostats", "-loglevel", "info", "-n",
    ...await localInputOptions(source), "-i", source, "-map", "0:a:0",
    "-af", "aformat=sample_fmts=flt,astats=metadata=0:reset=0," + af, ...output,
  ], signal, undefined, (line) => {
    const count = /Number of (?:NaNs|Infs):\s*([0-9.]+)/.exec(line);
    if (count) { finiteCheck = true; if (Number(count[1]) > 0) invalidSamples = true; }
    const trimmed = line.trim();
    if (trimmed === "{") pending = "{";
    else if (pending !== undefined) {
      pending += trimmed;
      if (pending.length > 16384) throw new Error("响度测量返回过大");
      if (trimmed === "}") {
        const value = JSON.parse(pending) as LoudnormJson;
        if ("input_i" in value) json = value;
        pending = undefined;
      }
    }
  });
  if (!json || !finiteCheck || invalidSamples) throw new Error("音频含无效样本或无法取得实际响度测量");
  return json;
}

export async function measureLoudness(
  source: string, target: LoudnessTarget, tools: MediaTools, signal?: AbortSignal,
): Promise<LoudnessMeasurement> {
  validateLoudnessTarget(target);
  return measured(await runLoudnorm(source, filter(target) + ":print_format=json", ["-f", "null", "-"], tools, signal));
}

interface NormalizedMaster {
  path: string;
  report: Omit<LoudnessReport, "delivery" | "withinTargets">;
}

/** Two-pass EBU R128 over mixed floating PCM. Silence is left alone; a non-silent
 * signal below the measurement gate or non-finite data is not arbitrarily amplified.
 */
export async function normalizeMaster(
  source: string, destination: string, samples: number, target: LoudnessTarget,
  tools: MediaTools, signal?: AbortSignal,
): Promise<NormalizedMaster> {
  validateLoudnessTarget(target);
  const first = await runLoudnorm(source, filter(target) + ":print_format=json", ["-f", "null", "-"], tools, signal);
  const before = measured(first);
  if (before.integratedLufs === null && before.truePeakDb === null) {
    // Zero signal is not a -16 LUFS recording; explicitly report silence.
    if (first.input_i !== "-inf" || first.input_tp !== "-inf") throw new Error("响度无法测量");
    return { path: source, report: { status: "silent", target, before, normalizedPcm: before } };
  }
  const measuredI = before.integratedLufs, measuredTP = before.truePeakDb, measuredLRA = before.lra;
  const threshold = measureNumber(first.input_thresh), offset = measureNumber(first.target_offset);
  if (measuredI === null || measuredTP === null || measuredLRA === null || threshold === null || offset === null) {
    throw new Error("非静音音频低于响度测量门限或测量无效，未自动增益");
  }
  const af = filter(target) +
    `:measured_I=${measuredI}:measured_TP=${measuredTP}:measured_LRA=${measuredLRA}:measured_thresh=${threshold}:offset=${offset}:linear=true:print_format=json,aresample=48000,atrim=end_sample=${samples},asetpts=N/SR/TB`;
  const second = await runLoudnorm(source, af, ["-c:a", "pcm_f32le", "-ar", "48000", "-ac", "2", "-f", "wav", destination], tools, signal);
  const normalizationType = second.normalization_type;
  if (normalizationType !== "linear" && normalizationType !== "dynamic") throw new Error("响度二遍处理方式未知");
  const normalizedPcm = await measureLoudness(destination, target, tools, signal);
  if (normalizedPcm.integratedLufs === null || normalizedPcm.truePeakDb === null) {
    throw new Error("响度二遍处理后信号无法测量，未发布输出");
  }
  return { path: destination, report: { status: "normalized", target, before, normalizedPcm, normalizationType } };
}

export function completeLoudnessReport(
  input: Omit<LoudnessReport, "delivery" | "withinTargets">, delivery: LoudnessMeasurement,
): LoudnessReport {
  if (input.status === "normalized" && (delivery.integratedLufs === null || delivery.truePeakDb === null)) {
    throw new Error("AAC 交付信号无法测量，未发布输出");
  }
  if (input.status === "silent" && (delivery.integratedLufs !== null || delivery.truePeakDb !== null)) {
    throw new Error("静音工作母版的 AAC 交付出现非静音，未发布输出");
  }
  const withinTargets = input.status === "normalized" &&
    delivery.integratedLufs !== null && delivery.truePeakDb !== null &&
    Math.abs(delivery.integratedLufs - input.target.targetLufs) <= 1 &&
    delivery.truePeakDb <= input.target.truePeakDb &&
    input.normalizedPcm.truePeakDb !== null && input.normalizedPcm.truePeakDb <= input.target.truePeakDb;
  return { ...input, delivery, withinTargets };
}
