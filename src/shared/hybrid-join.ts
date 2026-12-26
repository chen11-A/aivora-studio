// Local excerpt measurements. These are not delivered-episode or object-recognition results.
export type JoinClock = { beforeSec: number; afterSec: number; centerSec: number; durationSec: number };
export type JoinProbe = {
  clock: JoinClock;
  width: number; height: number; duration: number;
  frames: { rgb: Uint8Array; at: number }[];
  sound?: number[];
  notes: string[];
};

export function joinClock(a: number, b: number, type: string, seconds: number, reduction?: number): JoinClock {
  const room = Math.max(.15, Math.min(a,b) - .08);
  const span = Math.max(.3, Math.min(.8, seconds));
  const dissolve = type === "dissolve" ? reduction ?? Math.min(span, Math.max(.3, room)) : 0;
  const dip = type === "dip_to_black" ? Math.min(span / 2, room) : 0;
  return {beforeSec: a - dissolve - dip, afterSec: a + dip, centerSec: a - dissolve / 2,
    durationSec: Math.round((a + b - dissolve) * 1000) / 1000};
}

// Sample just outside the transition, never compare two mixed frames or the fallback black.
export function joinSamples(clock: JoinClock, count: number) {
  const a = Math.floor((clock.beforeSec - .06) * 30);
  const b = Math.ceil((clock.afterSec + .06) * 30);
  if (a < 1 || b + 1 >= count || b <= a) return [];
  return [Math.max(0, a - 5), a, b, Math.min(count - 1, b + 5)];
}

export function soundLevels(pcm: Int16Array) {
  // Mono 12 kHz. One bin per frame on the 30 fps preview clock.
  const result: number[] = [];
  for (let i = 0; i + 400 <= pcm.length; i += 400) {
    let power = 0;
    for (let j = i; j < i + 400; j++) power += (pcm[j]! / 32768) ** 2;
    result.push(Math.round(10 * Math.log10(Math.max(1e-9, power / 400))));
  }
  return result;
}

// Coordinates are normalized to the same region of the two displayed compositions.
export function joinDelta(a: Uint8Array, b: Uint8Array, w: number, h: number, zone: number) {
  if (w*h*3 !== a.length || a.length !== b.length) return;
  let pixels = 0, light = 0, warmth = 0, changed = 0;
  for (let y=0; y<h; y++) for (let x=0; x<w; x++) {
    if (zone >= 0 && Math.floor(y*3/h)*3 + Math.floor(x*3/w) !== zone) continue;
    const i = (y*w+x)*3;
    const r = b[i]! - a[i]!, g = b[i+1]! - a[i+1]!, blue = b[i+2]! - a[i+2]!;
    light += .2126*r + .7152*g + .0722*blue;
    warmth += r - blue;
    if (Math.abs(r) + Math.abs(g) + Math.abs(blue) > 90) changed++;
    pixels++;
  }
  if (pixels) return {light: Math.round(light/pixels), redBlue: Math.round(warmth/pixels),
    changed: Math.round(changed*100/pixels)};
}
