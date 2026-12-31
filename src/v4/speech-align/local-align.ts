import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { probeMedia, type MediaTools } from "../media";
import { checkAbort, fingerprint, publishNew, runMedia } from "../media/process";
import { requireTick, TICKS_PER_SECOND, ticksToSeconds } from "../timeline/time";
import type { SpeechPlacement } from "./evidence";

export interface ExtractedClipWav {
  readonly path: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly sampleRate: 24000;
  readonly sampleCount: number;
  readonly durationTick: number;
}

export interface LocalAlignedToken {
  readonly text: string;
  readonly clipStartTick: number;
  readonly clipEndTick: number;
  readonly timelineStartTick: number;
  readonly timelineEndTick: number;
}

export interface LocalForcedAlignmentResult {
  readonly audioSha256: string;
  readonly placement: SpeechPlacement;
  readonly expectedText: string;
  readonly tokens: readonly LocalAlignedToken[];
  readonly confidence: number;
  readonly degradedToLineLevel: boolean;
  readonly method: "local-pcm-energy-envelope";
  readonly reason: string;
}

/**
 * Extracts an exact `[sourceInTick, sourceOutTick]` subrange from any audio or video file
 * into a zero-start 24,000 Hz mono 16-bit PCM WAV (`TICKS_PER_SECOND % 24000 === 0`, 10 ticks/sample).
 */
export async function extractClipMonoWav(
  sourcePath: string,
  sourceInTick: number,
  sourceOutTick: number,
  outputPath: string,
  tools: MediaTools,
  signal?: AbortSignal,
): Promise<ExtractedClipWav> {
  requireTick(sourceInTick, "提取音频起点");
  requireTick(sourceOutTick, "提取音频终点");
  if (sourceOutTick <= sourceInTick) {
    throw new Error("提取音频区间终点必须大于起点。");
  }
  const startSec = ticksToSeconds(sourceInTick);
  const durSec = ticksToSeconds(sourceOutTick - sourceInTick);

  await publishNew(outputPath, ".wav", signal, async (tempPath) => {
    await runMedia(tools.ffmpegPath, [
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-ss",
      startSec.toFixed(6),
      "-t",
      durSec.toFixed(6),
      "-i",
      sourcePath,
      "-vn",
      "-sn",
      "-dn",
      "-ac",
      "1",
      "-ar",
      "24000",
      "-c:a",
      "pcm_s16le",
      "-f",
      "wav",
      tempPath,
    ], signal);
  });

  const fp = await fingerprint(outputPath, signal);
  const probed = await probeMedia(outputPath, tools, signal);
  if (probed.kind !== "audio" || probed.audio?.sampleRate !== 24000 || probed.audio.channels !== 1) {
    throw new Error("自动提取的单声道 24kHz WAV 校验未通过。");
  }
  const sampleCount = Math.round(probed.durationTick / (TICKS_PER_SECOND / 24000));
  return {
    path: outputPath,
    sha256: fp.sha256,
    byteLength: fp.byteLength,
    sampleRate: 24000,
    sampleCount,
    durationTick: probed.durationTick,
  };
}

function tokenizeScriptUnits(text: string): string[] {
  const clean = text.trim();
  if (!clean) return [];
  const matches = clean.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu);
  return matches ? [...matches] : [];
}

function parseWavPcm16Mono(bytes: Buffer): { sampleRate: number; samples: Int16Array } {
  if (bytes.length < 44 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("本地对齐输入不是标准 RIFF WAVE 文件。");
  }
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let audioFormat = 0;
  let dataSlice: Buffer | undefined;

  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const len = bytes.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    const bodyEnd = Math.min(bytes.length, bodyStart + len);
    if (id === "fmt " && len >= 16) {
      audioFormat = bytes.readUInt16LE(bodyStart);
      channels = bytes.readUInt16LE(bodyStart + 2);
      sampleRate = bytes.readUInt32LE(bodyStart + 4);
      bitsPerSample = bytes.readUInt16LE(bodyStart + 14);
    } else if (id === "data") {
      dataSlice = bytes.subarray(bodyStart, bodyEnd);
      break;
    }
    offset = bodyStart + len + (len % 2);
  }
  if (audioFormat !== 1 || channels !== 1 || bitsPerSample !== 16 || sampleRate <= 0 || !dataSlice) {
    throw new Error("本地能量对齐需要 16-bit 单声道线性 PCM WAV（可先通过 extractClipMonoWav 转换）。");
  }
  const count = Math.floor(dataSlice.length / 2);
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i++) {
    samples[i] = dataSlice.readInt16LE(i * 2);
  }
  return { sampleRate, samples };
}

/**
 * Deterministic local energy-envelope forced alignment for mono PCM WAVs:
 * - Segments active speech energy islands at 10ms resolution and distributes expected syllable/word tokens.
 * - Strictly degrades to line-level plain subtitles (`degradedToLineLevel: true`, `tokens: []`) when SNR
 *   or voiced coverage is below confidence threshold (`< 0.65`), NEVER fabricating high-confidence word highlights!
 */
export async function alignTranscriptLocallyByEnergy(
  wavPath: string,
  expectedText: string,
  placement: SpeechPlacement,
  signal?: AbortSignal,
): Promise<LocalForcedAlignmentResult> {
  checkAbort(signal);
  const bytes = await readFile(wavPath, { signal });
  const audioSha256 = createHash("sha256").update(bytes).digest("hex");
  const units = tokenizeScriptUnits(expectedText);
  if (!units.length) {
    return {
      audioSha256,
      placement,
      expectedText,
      tokens: [],
      confidence: 0,
      degradedToLineLevel: true,
      method: "local-pcm-energy-envelope",
      reason: "台词无可对齐字词，保持整句字幕。",
    };
  }

  const { sampleRate, samples } = parseWavPcm16Mono(bytes);
  const frameSamples = Math.max(1, Math.floor(sampleRate * 0.01)); // 10ms window
  const frameCount = Math.floor(samples.length / frameSamples);
  if (frameCount < 6) {
    return {
      audioSha256,
      placement,
      expectedText,
      tokens: [],
      confidence: 0,
      degradedToLineLevel: true,
      method: "local-pcm-energy-envelope",
      reason: "音频片段过短（不足 60ms），已自动降级为整句字幕。",
    };
  }

  const rms: number[] = [];
  for (let f = 0; f < frameCount; f++) {
    let sumSq = 0;
    const base = f * frameSamples;
    for (let i = 0; i < frameSamples; i++) {
      const v = (samples[base + i] ?? 0) / 32768;
      sumSq += v * v;
    }
    rms.push(Math.sqrt(sumSq / frameSamples));
  }

  const sorted = [...rms].sort((a, b) => a - b);
  const noiseFloor = sorted[Math.floor(sorted.length * 0.15)] ?? 0;
  const peak = sorted[Math.floor(sorted.length * 0.92)] ?? 0;
  const snrRatio = peak / Math.max(noiseFloor, 0.0008);
  const activeThreshold = Math.max(0.012, noiseFloor + (peak - noiseFloor) * 0.22);

  const activeMask = rms.map((v) => v >= activeThreshold);
  const activeFrames = activeMask.filter(Boolean).length;
  const activeRatio = activeFrames / frameCount;

  // Detect contiguous voiced islands (bridging gaps <= 30ms = 3 frames).
  const bridged = [...activeMask];
  for (let i = 1; i < bridged.length - 1; i++) {
    if (!bridged[i] && bridged[i - 1] && (bridged[i + 1] || bridged[i + 2])) {
      bridged[i] = true;
    }
  }
  const islands: { startFrame: number; endFrame: number; energyWeight: number }[] = [];
  let idx = 0;
  while (idx < bridged.length) {
    if (!bridged[idx]) {
      idx += 1;
      continue;
    }
    const start = idx;
    let energySum = 0;
    while (idx < bridged.length && bridged[idx]) {
      energySum += rms[idx] ?? 0;
      idx += 1;
    }
    if (idx - start >= 2) {
      islands.push({ startFrame: start, endFrame: idx, energyWeight: energySum });
    }
  }

  // Compute honest confidence from SNR + voiced coverage + syllable density plausibility.
  const snrScore = Math.max(0, Math.min(1, (snrRatio - 2.0) / 8.0));
  const coverageScore = activeRatio >= 0.12 && activeRatio <= 0.96 ? 1 : activeRatio >= 0.06 ? 0.45 : 0;
  const firstFrame = islands[0]?.startFrame ?? 0;
  const lastFrame = islands.at(-1)?.endFrame ?? 0;
  const spanSec = ((lastFrame - firstFrame) * frameSamples) / sampleRate;
  const charsPerSec = spanSec > 0 ? units.length / spanSec : 99;
  const rateScore = charsPerSec >= 1.2 && charsPerSec <= 9.5 ? 1 : charsPerSec <= 13 ? 0.55 : 0.15;
  const confidence = Number((0.45 * snrScore + 0.30 * coverageScore + 0.25 * rateScore).toFixed(3));

  if (!islands.length || confidence < 0.65) {
    return {
      audioSha256,
      placement,
      expectedText,
      tokens: [],
      confidence,
      degradedToLineLevel: true,
      method: "local-pcm-energy-envelope",
      reason: `本地能量包络置信度不足（${(confidence * 100).toFixed(0)}% < 65%），已自动降级为整句普通字幕，不伪造逐字高亮。`,
    };
  }

  // Allocate units proportionally across voiced islands by island duration so inter-phrase pauses are respected!
  const totalIslandFrames = islands.reduce((acc, isl) => acc + (isl.endFrame - isl.startFrame), 0);
  const counts = islands.map((isl) => Math.max(0, Math.round((units.length * (isl.endFrame - isl.startFrame)) / totalIslandFrames)));
  let assigned = counts.reduce((a, b) => a + b, 0);
  while (assigned < units.length) {
    // Add to island with largest frames-per-unit ratio
    let best = 0;
    let bestScore = -1;
    for (let i = 0; i < islands.length; i++) {
      const ratio = (islands[i]!.endFrame - islands[i]!.startFrame) / ((counts[i] ?? 0) + 1);
      if (ratio > bestScore) { bestScore = ratio; best = i; }
    }
    counts[best]! += 1;
    assigned += 1;
  }
  while (assigned > units.length) {
    let best = 0;
    for (let i = 0; i < counts.length; i++) {
      if ((counts[i] ?? 0) > (counts[best] ?? 0)) best = i;
    }
    counts[best]! -= 1;
    assigned -= 1;
  }

  const ticksPerFrameWindow = Math.round((frameSamples * TICKS_PER_SECOND) / sampleRate);
  const tokens: LocalAlignedToken[] = [];
  let unitCursor = 0;
  for (let i = 0; i < islands.length; i++) {
    const count = counts[i] ?? 0;
    if (count <= 0) continue;
    const isl = islands[i]!;
    const islStartTick = Math.min(placement.clipDurationTick, isl.startFrame * ticksPerFrameWindow);
    const islEndTick = Math.min(placement.clipDurationTick, Math.max(islStartTick + count, isl.endFrame * ticksPerFrameWindow));
    const spanTick = islEndTick - islStartTick;
    for (let k = 0; k < count && unitCursor < units.length; k++) {
      const cStart = islStartTick + Math.floor((spanTick * k) / count);
      const cEnd = islStartTick + Math.floor((spanTick * (k + 1)) / count);
      tokens.push({
        text: units[unitCursor]!,
        clipStartTick: cStart,
        clipEndTick: Math.max(cStart + 1, cEnd),
        timelineStartTick: placement.timelineStartTick + cStart,
        timelineEndTick: placement.timelineStartTick + Math.max(cStart + 1, cEnd),
      });
      unitCursor += 1;
    }
  }

  return {
    audioSha256,
    placement,
    expectedText,
    tokens,
    confidence,
    degradedToLineLevel: false,
    method: "local-pcm-energy-envelope",
    reason: `本地能量包络对齐完成（置信度 ${(confidence * 100).toFixed(0)}% · 需人工复核后方可开启逐词高亮）。`,
  };
}
