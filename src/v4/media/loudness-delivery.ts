import { join } from "node:path";
import { rm } from "node:fs/promises";
import { runMedia } from "./process";
import { WAVE_INPUT_OPTIONS } from "./wave-input";
import { completeLoudnessReport, measureLoudness, normalizeMaster, type LoudnessReport, type LoudnessTarget } from "./loudness";
import type { MediaTools } from "./types";

interface DeliveryCandidate {
  path: string;
  pcmPath: string;
  report: LoudnessReport;
}
const MAX_NORMALIZATION_ATTEMPTS = 4;
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

function peakSafe(candidate: DeliveryCandidate): boolean {
  const { delivery, normalizedPcm, target } = candidate.report;
  return delivery.truePeakDb !== null && normalizedPcm.truePeakDb !== null &&
    Math.max(delivery.truePeakDb, normalizedPcm.truePeakDb) <= target.truePeakDb;
}
function error(candidate: DeliveryCandidate): number {
  return Math.abs((candidate.report.delivery.integratedLufs ?? -Infinity) - candidate.report.target.targetLufs);
}
function better(candidate: DeliveryCandidate, current?: DeliveryCandidate): boolean {
  if (!current || candidate.report.withinTargets) return true;
  if (peakSafe(candidate) !== peakSafe(current)) return peakSafe(candidate);
  if (!peakSafe(candidate)) {
    const over = (c: DeliveryCandidate) => Math.max(c.report.delivery.truePeakDb ?? Infinity,
      c.report.normalizedPcm.truePeakDb ?? Infinity) - c.report.target.truePeakDb;
    if (over(candidate) !== over(current)) return over(candidate) < over(current);
  }
  return error(candidate) < error(current);
}

/** Encode and measure whole-file candidates from lossless PCM, never from rejected AAC.
 * Internal targets are bounded: at most 3 LU correction, 3 dB extra headroom,
 * same requested LRA. A final gain-only safety candidate may sacrifice loudness.
 * All temporaries are confined to the export's owned staging directory.
 */
export async function prepareLoudnessDelivery(
  source: string, staging: string, samples: number, target: LoudnessTarget,
  tools: MediaTools, verifyPcm: (path: string) => Promise<unknown>, signal?: AbortSignal,
): Promise<DeliveryCandidate> {
  let count = 0;
  let effective = { ...target, truePeakDb: Math.max(-9, target.truePeakDb - .5) };
  let best: DeliveryCandidate | undefined;
  async function encode(pcmPath: string, master: Awaited<ReturnType<typeof normalizeMaster>>["report"],
    effectiveTarget: LoudnessTarget): Promise<DeliveryCandidate> {
    count++;
    await verifyPcm(pcmPath);
    const path = join(staging, `loudness-candidate-${count}.m4a`);
    await runMedia(tools.ffmpegPath, ["-hide_banner", "-nostdin", "-loglevel", "error", "-n",
      ...WAVE_INPUT_OPTIONS, "-i", pcmPath, "-map", "0:a:0", "-c:a", "aac", "-ar", "48000", "-ac", "2",
      "-b:a", "192k", "-movie_timescale", "240000", "-f", "mp4", path], signal);
    const delivery = await measureLoudness(path, target, tools, signal);
    return { path, pcmPath, report: completeLoudnessReport({ ...master, target, effectiveTarget }, delivery) };
  }
  async function discard(candidate: DeliveryCandidate): Promise<void> {
    await rm(candidate.path, { force: true });
    if (candidate.pcmPath !== source) await rm(candidate.pcmPath, { force: true });
  }
  for (let i = 0; i < MAX_NORMALIZATION_ATTEMPTS; i++) {
    const master = await normalizeMaster(source, join(staging, `normalized-master-${i}.wav`), samples, effective, tools, signal);
    const candidate = await encode(master.path, master.report, effective);
    if (better(candidate, best)) {
      if (best) await discard(best);
      best = candidate;
    } else await discard(candidate);
    if (candidate.report.status === "silent" || candidate.report.withinTargets) break;
    const { delivery, normalizedPcm } = candidate.report;
    const measuredPeak = Math.max(delivery.truePeakDb!, normalizedPcm.truePeakDb!);
    // Only reduce peak target when actual encoded/PCM measurement needs it.
    const nextPeak = clamp(effective.truePeakDb - Math.max(0, measuredPeak - target.truePeakDb + .2),
      Math.max(-9, target.truePeakDb - 3), target.truePeakDb);
    const nextI = clamp(effective.targetLufs + clamp(target.targetLufs - delivery.integratedLufs!, -2, 2),
      Math.max(-70, target.targetLufs - 3), Math.min(-5, target.targetLufs + 3));
    if (Math.abs(nextPeak - effective.truePeakDb) < .01 && Math.abs(nextI - effective.targetLufs) < .01) break;
    effective = { ...target, targetLufs: nextI, truePeakDb: nextPeak };
  }
  if (!best) throw new Error("未取得 AAC 响度候选");
  if (best.report.status !== "silent" && !peakSafe(best)) {
    // A gain-only last resort preserves dynamics and never claims the LUFS target
    // is satisfied if safety forces it lower. Re-measure the actual AAC again.
    const reduction = Math.max(best.report.delivery.truePeakDb!, best.report.normalizedPcm.truePeakDb!) - target.truePeakDb + .5;
    const pcmPath = join(staging, "peak-safe-master.wav");
    await runMedia(tools.ffmpegPath, ["-hide_banner", "-nostdin", "-loglevel", "error", "-n", ...WAVE_INPUT_OPTIONS,
      "-i", best.pcmPath, "-map", "0:a:0", "-af", `volume=-${reduction}dB`, "-c:a", "pcm_f32le",
      "-f", "wav", pcmPath], signal);
    const pcm = await measureLoudness(pcmPath, target, tools, signal);
    const candidate = await encode(pcmPath, { ...best.report, normalizedPcm: pcm }, best.report.effectiveTarget!);
    if (better(candidate, best)) { await discard(best); best = candidate; }
    else await discard(candidate);
  }
  best.report.attempts = count;
  return best;
}
