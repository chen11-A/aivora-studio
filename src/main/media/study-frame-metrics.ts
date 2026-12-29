import type { StudyFrameMetrics } from "../../shared/reference-study";

const side = 32;
const pixels = side * side;
const cell = (x: number, y: number) => (x >> 3) + (y >> 3) * 4;

// A high-contrast internal rule is a cue to check for panels, never a semantic label.
function hasRule(image: Uint8Array, step: number, along: number) {
  for (let a = 6; a < side - 6; a++) {
    let dark = 0, white = 0;
    for (let b = 1; b < side - 1; b++) {
      const p = a * step + b * along;
      const v = image[p]!;
      const left = image[p - 2 * step]!, right = image[p + 2 * step]!;
      if (v < 60 && v + 40 < Math.min(left, right)) dark++;
      if (v > 195 && v - 40 > Math.max(left, right)) white++;
    }
    if (Math.max(dark, white) >= 24) return true;
  }
  return false;
}

// Compare the central common support under small integer translations, removing
// the frame-wide brightness change. Reject ambiguous shifts and moving foregrounds
// that improve the match in only one part of the frame.
function shift(prev: Uint8Array, curr: Uint8Array, lift: number) {
  function error(dx: number, dy: number) {
    const offset = dy * side + dx;
    let sum = 0;
    for (let y = 2; y < 30; y += 2) {
      for (let x = 2; x < 30; x += 2) {
        const p = y * side + x;
        sum += Math.abs(curr[p]! - prev[p - offset]! - lift);
      }
    }
    return sum;
  }
  const base = error(0, 0);
  if (base < 196 * 4) return 0;
  let best = base, second = base, offset = 0;
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      if (!dy && !dx) continue;
      const cost = error(dx, dy);
      if (cost < best) {
        second = best;
        best = cost;
        offset = dy * side + dx;
      } else second = Math.min(second, cost);
    }
  }
  if (best > base * 0.68 || second - best < 196) return 0;
  const gains = [0, 0, 0, 0];
  for (let y = 2; y < 30; y++) {
    for (let x = 2; x < 30; x++) {
      const q = (x >> 4) + (y >> 4) * 2;
      const p = y * side + x;
      const v = curr[p]! - lift;
      gains[q] = gains[q]! + Math.abs(v - prev[p]!) - Math.abs(v - prev[p - offset]!);
    }
  }
  return gains.filter(value => value > 196).length >= 3 ? offset : 0;
}

// Input is the exact same 32 × 32 RGB stream used to measure cuts. No extra decoder,
// filenames, cached keyframes, speech recognition or persisted visual descriptors.
export function measureStudyFrames(rgb: Uint8Array): StudyFrameMetrics[] {
  const result: StudyFrameMetrics[] = [];
  let prev: Uint8Array | undefined;
  for (let base = 0; base < rgb.length; base += pixels * 3) {
    const image = new Uint8Array(pixels);
    let sum = 0, square = 0, sides = 0;
    for (let p = 0; p < pixels; p++) {
      const i = base + p * 3;
      const v = (77 * rgb[i]! + 150 * rgb[i + 1]! + 29 * rgb[i + 2]! + 128) >> 8;
      image[p] = v;
      sum += v;
      square += v * v;
      sides += (p % side < 16 ? -v : v);
    }
    const mean = sum / pixels;
    const metric: StudyFrameMetrics = {
      light: Math.round(mean), contrast: Math.round(Math.sqrt(Math.max(0, square / pixels - mean ** 2))),
      rightMinusLeft: Math.round(2 * sides / pixels),
      gutter: hasRule(image, 1, side) ? "vertical" : hasRule(image, side, 1) ? "horizontal" : null,
      dx: 0, dy: 0, changedPercent: 0, localDelta: 0, hotspot: 0,
    };
    if (prev) {
      const lift = metric.light - result.at(-1)!.light;
      const offset = shift(prev, image, lift);
      metric.dy = Math.round(offset / side);
      metric.dx = offset - metric.dy * side;
      const errors = new Uint16Array(16);
      const sizes = new Uint8Array(16);
      let changed = 0, compared = 0;
      for (let y = Math.max(0, metric.dy); y < Math.min(side, side + metric.dy); y++) {
        for (let x = Math.max(0, metric.dx); x < Math.min(side, side + metric.dx); x++) {
          const p = y * side + x;
          const delta = Math.abs(image[p]! - prev[p - offset]! - lift);
          const c = cell(x, y);
          sizes[c] = sizes[c]! + 1;
          errors[c] = errors[c]! + delta;
          if (delta >= 18) changed++;
          compared++;
        }
      }
      metric.changedPercent = Math.round(100 * changed / compared);
      for (let c = 0; c < 16; c++) {
        const avg = Math.round(errors[c]! / sizes[c]!);
        if (avg > metric.localDelta) {
          metric.localDelta = avg;
          metric.hotspot = c;
        }
      }
    }
    prev = image;
    result.push(metric);
  }
  return result;
}
