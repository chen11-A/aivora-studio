/**
 * Film presentation time is an integer tick count. 240000 ticks/second represent
 * the normal cinema/video rates (including 24000/1001 and 30000/1001) and 48 kHz
 * PCM exactly, without accumulating floating-point seconds.
 *
 * Imported source PTS may use another timebase; the first slice samples CFR
 * sources by holding the last source frame at or before the requested tick.
 */
export const TICKS_PER_SECOND = 240_000;
export const AUDIO_SAMPLE_RATE = 48_000;
export const TICKS_PER_AUDIO_SAMPLE = TICKS_PER_SECOND / AUDIO_SAMPLE_RATE;

export interface FrameRate {
  readonly num: number;
  readonly den: number;
}

export function requireTick(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label}必须是非负安全整数 tick`);
  }
  return value;
}

function requirePositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label}必须是正整数`);
  }
  return value;
}

export function requireFrameRate(rate: FrameRate): void {
  if (!rate || typeof rate !== "object") throw new TypeError("缺少帧率");
  requirePositiveInteger(rate.num, "帧率分子");
  requirePositiveInteger(rate.den, "帧率分母");
}

function safeNumber(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${label}超出安全整数范围`);
  }
  return Number(value);
}

/** Only the output timeline rate must have an exact integer frame period. */
export function ticksPerFrame(rate: FrameRate): number {
  requireFrameRate(rate);
  const numerator = BigInt(TICKS_PER_SECOND) * BigInt(rate.den);
  const denominator = BigInt(rate.num);
  if (numerator % denominator !== 0n) {
    throw new RangeError("输出帧率不能用当前时间基精确表示");
  }
  return safeNumber(numerator / denominator, "帧长");
}

export function frameToTick(frame: number, rate: FrameRate): number {
  requireTick(frame, "帧号");
  return safeNumber(BigInt(frame) * BigInt(ticksPerFrame(rate)), "时间点");
}

/** Source CFR PTS hold: output(t) samples source frame floor(t * fps). */
export function sourceFrameAtTick(tick: number, rate: FrameRate): number {
  requireTick(tick, "源时间");
  requireFrameRate(rate);
  return safeNumber(
    (BigInt(tick) * BigInt(rate.num)) / (BigInt(TICKS_PER_SECOND) * BigInt(rate.den)),
    "源帧号",
  );
}

/** Native and explicit audio output uses sample start timestamps in [0, end). */
export function audioSampleAtOrAfterTick(tick: number): number {
  requireTick(tick, "音频时间");
  return safeNumber(
    (BigInt(tick) + BigInt(TICKS_PER_AUDIO_SAMPLE - 1)) / BigInt(TICKS_PER_AUDIO_SAMPLE),
    "音频样本",
  );
}

/** Presentation-only/IO boundary conversion, not used for edit arithmetic. */
export function ticksToSeconds(tick: number): number {
  return requireTick(tick, "时间") / TICKS_PER_SECOND;
}

/** Quantize seconds at import/UI boundary. Output frames snap explicitly using frameToTick. */
export function secondsToTicks(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new RangeError("秒数必须是非负有限数值");
  }
  return requireTick(Math.round(seconds * TICKS_PER_SECOND), "时间");
}
