import { formatTimestamp, wrapSubtitleText } from "./subtitles";

type Cue = { start: number; end: number; text: string };
const ms = (sec: number) => Math.round(sec * 1000);

// Use the rendered media window, including overlap handles. Never stretch a boundary cue.
export function clipSubtitles(cues: readonly Cue[], start: number, duration: number, total: number, portrait = false) {
  if (![start, duration, total].every(Number.isFinite) || start < 0 || duration <= 0 || start >= total)
    throw Error("字幕切片时间无效");
  const origin = ms(start);
  const stop = Math.min(origin + ms(duration), ms(total));
  if (stop <= origin) throw Error("字幕切片不足一毫秒");
  const entries = cues.flatMap(cue => {
    if (!Number.isFinite(cue.start) || !Number.isFinite(cue.end) || cue.end <= cue.start)
      throw Error("字幕时间范围无效");
    const from = Math.max(origin, ms(cue.start)) - origin;
    const to = Math.min(stop, ms(cue.end)) - origin;
    if (to <= from) return [];
    const lines = wrapSubtitleText(cue.text, portrait ? 16 : 22);
    return lines.length ? [{ from, to, lines }] : [];
  }).sort((a, b) => a.from - b.from);
  const stamp = (t: number) => formatTimestamp(t / 1000, false);
  const srt = entries.map(({ from, to, lines }, i) =>
    [String(i + 1), stamp(from) + " --> " + stamp(to), ...lines, ""].join("\n")).join("\n");
  return { srt, originMs: origin, endExclusiveMs: stop, cueCount: entries.length };
}
