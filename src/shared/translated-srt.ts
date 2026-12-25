export type TimedTranslatedCue = {
  cueId: string;
  shotId: string;
  orderIndex: number;
  speaker: string;
  original: string;
  translated: string;
  startSec: number | null;
  endSec: number | null;
};

function fmtSrtClock(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = String(Math.floor(ms / 3_600_000)).padStart(2, "0");
  const m = String(Math.floor((ms % 3_600_000) / 60_000)).padStart(2, "0");
  const s = String(Math.floor((ms % 60_000) / 1000)).padStart(2, "0");
  const r = String(ms % 1000).padStart(3, "0");
  return `${h}:${m}:${s},${r}`;
}

export function isTranslatedSrtReady(cues: ReadonlyArray<TimedTranslatedCue>): boolean {
  if (!cues.length) return false;
  if (new Set(cues.map((cue) => cue.cueId)).size !== cues.length) return false;
  return cues.every(
    (cue) =>
      Boolean(cue.cueId) &&
      cue.translated.trim().length > 0 &&
      typeof cue.startSec === "number" &&
      Number.isFinite(cue.startSec) &&
      cue.startSec >= 0 &&
      typeof cue.endSec === "number" &&
      Number.isFinite(cue.endSec) &&
      cue.endSec > cue.startSec,
  );
}

/**
 * Formats finalized timeline cues as exact-millisecond SRT matching the exported MP4 clock.
 * Throws if any cue is missing a translation or lacks valid finalized timing coordinates.
 */
export function buildTranslatedSrt(cues: ReadonlyArray<TimedTranslatedCue>): string {
  if (!isTranslatedSrtReady(cues)) {
    throw new Error("译制字幕存在缺句或缺少有效的成片时间坐标，不能导出 SRT。");
  }
  return cues
    .map(
      (cue, index) =>
        `${index + 1}\n${fmtSrtClock(cue.startSec!)} --> ${fmtSrtClock(cue.endSec!)}\n${cue.translated.trim()}\n`,
    )
    .join("\n");
}
