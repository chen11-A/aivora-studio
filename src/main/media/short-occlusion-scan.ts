import type { ShortExcursion } from "../../shared/types/shot-review-frames";
import { probeFfmpegStatus, runMediaBinaryBuffer } from "./ffmpeg-locator";

const SIDE = 32;
const BYTES = SIDE * SIDE * 3;
const LIMIT = 4096;

export type ScanWindow = { file: string; start: number; end: number };
export type CropScan = { times: number[]; hints: ShortExcursion[]; warning?: string };

export function videoArgs({ file, start, end }: ScanWindow, filter: string) {
  if (!Number.isFinite(start) || start < 0 || !Number.isFinite(end) || end <= start || end - start > 120)
    throw new Error("复核区间无效或超过 120 秒。");
  const duration = (end - start).toFixed(6);
  return ["-nostdin", "-hide_banner", "-nostats", "-xerror", "-protocol_whitelist", "file,pipe",
    "-ss", start.toFixed(6), "-t", duration, "-i", file, "-map", "0:v:0", "-an", "-sn", "-dn",
    "-vf", "trim=start=0:end=" + duration + "," + filter + ",settb=1/1000000,showinfo=checksum=0",
    "-fps_mode", "passthrough", "-frames:v", String(LIMIT + 1)];
}

export function presentationTimes(stderr: string, window: ScanWindow): number[] {
  const microseconds = /showinfo[^\]]*\]\s+config in time_base:\s*1\/1000000\b/.test(stderr);
  const pts = Array.from(stderr.matchAll(/showinfo[^\]]*\]\s+n:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\s*([-+\deE.]+)/g),
    m => ({ n: Number(m[1]), t: microseconds ? Number(m[2]) / 1e6 : Number(m[3]) }));
  if (!pts.length || pts.length > LIMIT || pts.some(({ n, t }, i) => n !== i || !Number.isFinite(t) ||
    t < 0 || t >= window.end - window.start + 0.00001 || (i && t <= pts[i - 1]!.t)))
    throw new Error("帧时码不完整或区间超过 4096 帧。");
  return pts.map(p => p.t);
}

// Measure a local change and return, not just the whole-frame mean. An ordinary
// hard cut has a different endpoint and should not count as a transient occlusion.
export function findShortExcursions(rgb: Buffer, count: number): ShortExcursion[] {
  if (rgb.length !== count * BYTES) throw new Error("解码帧与时码数量不一致。");
  const hints: ShortExcursion[] = [];
  const delta = (a: number, b: number, pixel: number) => {
    const left = a * BYTES + pixel, right = b * BYTES + pixel;
    return Math.max(Math.abs(rgb[left]! - rgb[right]!), Math.abs(rgb[left + 1]! - rgb[right + 1]!),
      Math.abs(rgb[left + 2]! - rgb[right + 2]!));
  };
  for (let i = 1; i + 1 < count; i++) {
    let best: ShortExcursion | undefined;
    for (let y = 0; y < SIDE; y += 4) {
      for (let x = 0; x < SIDE; x += 4) {
        const diff = (a: number, b: number) => {
          let sum = 0;
          for (let r = y; r < y + 4; r++) for (let c = x; c < x + 4; c++)
            sum += delta(a, b, (r * SIDE + c) * 3);
          return sum / 16;
        };
        const jump = diff(i - 1, i);
        if (jump < 40) continue;
        for (let next = i + 1; next <= i + 6 && next < count; next++) {
          const drift = diff(i - 1, next);
          if (drift > jump * 0.36) continue;
          const contrast = Math.round(Math.min(jump, diff(next - 1, next)) - drift);
          if (contrast >= 32 && contrast > (best?.contrast ?? 0))
            best = { start: i, end: next - 1, contrast };
          break;
        }
      }
    }
    if (best) hints.push(best);
  }
  return hints;
}

export async function scanCrop(window: ScanWindow): Promise<CropScan> {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath) throw new Error("无法访问本地媒体引擎。");
  const args = videoArgs(window, "scale=32:32:flags=area,format=rgb24");
  const out = await runMediaBinaryBuffer(ff.ffmpegPath, [...args, "-c:v", "rawvideo", "-threads:v", "1",
    "-f", "rawvideo", "pipe:1"], { maxBytes: BYTES * (LIMIT + 1), timeoutMs: 45_000 });
  const times = presentationTimes(out.stderr, window);
  const hints = findShortExcursions(out.stdout, times.length);
  const span = window.end - window.start;
  const sparse = times.length < 3 || times[0]! > 0.1 || span - times[times.length - 1]! > 0.1 ||
    times.some((t, i) => i > 0 && t - times[i - 1]! > 0.1);
  return { times, hints, warning: sparse ? "首尾覆盖不足或帧间隔超过 0.1 秒，请核对实际时长及缺帧。" : undefined };
}

export async function sourceScreening(window: ScanWindow, rate: number, issues: string[]) {
  try {
    const { hints, times, warning } = await scanCrop(window);
    if (warning) issues.push(warning);
    for (const hint of hints.slice(0, 6)) {
      const t = times[hint.start]!;
      issues.push("疑似短遮挡或闪变 · 裁后第 " + (hint.start + 1) + "–" + (hint.end + 1) +
        " 帧，源 " + (window.start + t).toFixed(3) + " 秒，镜内约 " + (t / rate).toFixed(3) + " 秒。请逐帧核对。");
    }
    return {
      times,
      summary: "本机对 " + times.length + " 个解码帧检查局部突变，发现 " + hints.length +
        " 处线索。仅筛查 1–6 帧的突变，接触、持续脱手和遮挡状态未知，请人工复核。",
      coverage: { startSec: window.start, endSec: window.end,
        ptsSec: times.map(t => Number((window.start + t).toFixed(6))),
        occlusion: "unknown" as const, warning },
    };
  } catch {
    issues.push("本地帧差筛查未完成，短遮挡待复核。");
    return { summary: "逐帧覆盖不足，遮挡状态未知。", times: undefined, coverage: undefined };
  }
}
