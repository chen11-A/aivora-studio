import { TICKS_PER_SECOND } from "../timeline/time";
import type { QualityIssue } from "./index";

const MAX_SAMPLES = 86_400;
const MAX_CHANGES = 128;
const SAMPLE_HEIGHT = 100;

type Sample = { index: number; top?: number; lastRow?: number; mean?: number; high?: number };
type Run = { first: number; last: number; size: number; from?: number };

// Cropdetect reports the first and last inclusive non-black rows. Measure on
// a fixed-height, limited-range Y plane so row counts also express percentages.
// A dim image, one dark edge or an ambiguous composition breaks the comparison.
function bandSize({ top, lastRow, mean, high }: Sample): number | undefined {
  if (top === undefined || lastRow === undefined || mean === undefined || high === undefined ||
      !Number.isInteger(top) || !Number.isInteger(lastRow) || top < 0 || lastRow >= SAMPLE_HEIGHT ||
      !Number.isFinite(mean) || !Number.isFinite(high) || mean < 38 || high < 60) return;
  const bottom = SAMPLE_HEIGHT - 1 - lastRow;
  if (Math.max(top, bottom) <= 2) return 0;
  if (Math.min(top, bottom) < 5 || Math.max(top, bottom) > 30 || Math.abs(top - bottom) > 2) return;
  return Math.round((top + bottom) / 2);
}

/** Downstream of the full-rate black/freeze metadata tap. No extra decode,
 * binary stdout or stored thumbnails. CFR was validated by probeMedia. */
export class LetterboxCollector {
  readonly filter: string;
  private readonly sampleTicks: number;
  private readonly stableSpan: number;
  private sample?: Sample;
  private run?: Run;
  private receivedMetadata = false;
  private readonly changes: QualityIssue[] = [];
  private omitted = 0;

  constructor(private readonly frameTicks: number, private readonly frameCount: number) {
    const step = Math.max(1, Math.ceil(TICKS_PER_SECOND / (6 * frameTicks)), Math.ceil(frameCount / MAX_SAMPLES));
    this.sampleTicks = step * frameTicks;
    // Require at least three observations spanning at least 0.4s on BOTH sides.
    this.stableSpan = Math.max(2, Math.ceil(0.4 * TICKS_PER_SECOND / this.sampleTicks));
    this.filter = [
      "metadata=mode=delete", // do not emit earlier black/freeze markers a second time
      `select='not(mod(n,${step}))'`,
      `scale=160:${SAMPLE_HEIGHT}:flags=area:out_range=tv`, "format=yuv420p",
      "cropdetect=limit=21:round=2:reset=1:skip=0", "signalstats",
      "metadata=print:file=-:direct=1",
    ].join(",");
  }

  read(line: string): void {
    if (line.startsWith("frame:")) {
      this.flush();
      const index = Number(/^frame:\s*(\d+)\s/.exec(line)?.[1]);
      if (Number.isSafeInteger(index)) this.sample = { index };
      return;
    }
    if (line.startsWith("lavfi.black_start=") || line.startsWith("lavfi.black_end=")) {
      this.run = undefined;
      return;
    }
    if (!this.sample || (!line.startsWith("lavfi.cropdetect.y") && !line.startsWith("lavfi.signalstats.Y"))) return;
    const [key, value] = line.split("=", 2);
    switch (key) {
      case "lavfi.cropdetect.y1": this.sample.top = Number(value); break;
      case "lavfi.cropdetect.y2": this.sample.lastRow = Number(value); break;
      case "lavfi.signalstats.YAVG": this.sample.mean = Number(value); break;
      case "lavfi.signalstats.YHIGH": this.sample.high = Number(value); break;
    }
  }

  finish(): QualityIssue[] {
    this.flush();
    if (!this.receivedMetadata) return [{ code: "letterbox-unavailable", severity: "warning",
      message: "未取得画幅检测数据，请人工核对上下黑边变化。" }];
    if (!this.omitted) return this.changes;
    return [...this.changes, { code: "letterbox-change", severity: "warning",
      message: `另有 ${this.omitted} 处上下黑边变化，请复核全片画幅。` }];
  }

  private flush(): void {
    const sample = this.sample;
    this.sample = undefined;
    // The upstream metadata tap emits separate headers on black/freeze events.
    if (!sample || sample.mean === undefined) return;
    if (sample.top !== undefined && sample.lastRow !== undefined && sample.high !== undefined) this.receivedMetadata = true;
    const size = bandSize(sample);
    const i = sample.index;
    if (size === undefined || i * this.sampleTicks >= this.frameCount * this.frameTicks) {
      this.run = undefined;
      return;
    }
    const prior = this.run;
    if (!prior || i !== prior.last + 1) {
      this.run = { first: i, last: i, size };
    } else if (Math.abs(size - prior.size) > 1) {
      const changed = prior.last - prior.first >= this.stableSpan && Math.abs(size - prior.size) >= 4;
      this.run = { first: i, last: i, size, from: changed ? prior.size : undefined };
    } else {
      prior.last = i;
      if (prior.from === undefined || i - prior.first !== this.stableSpan) return;
      if (this.changes.length >= MAX_CHANGES) { this.omitted++; return; }
      const startTick = prior.first * this.sampleTicks;
      const describe = (percent: number) => percent ? `上下各约占画高 ${percent}%` : "未见宽黑边";
      this.changes.push({
        code: "letterbox-change", severity: "warning",
        interval: { startTick, endTick: i * this.sampleTicks + this.frameTicks },
        message: `约 ${(startTick / TICKS_PER_SECOND).toFixed(3)} 秒处上下黑边变化（${describe(prior.from)} → ${describe(prior.size)}），请回看切点，确认画幅变化是否有意。`,
      });
    }
  }
}
