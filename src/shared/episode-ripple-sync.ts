import type { EpisodeBgmCue, EpisodeSubtitleCue } from "./types/domain";

/**
 * Shifts episode-wide SRT subtitle cues at or after `fromTimeSec` by `deltaSec` (ripple sync).
 * Cues overlapping `fromTimeSec` stretch/shrink their `endSec` cleanly without inverting `endSec <= startSec`.
 */
export function rippleEpisodeSubtitleCues(
  cues: ReadonlyArray<EpisodeSubtitleCue>,
  fromTimeSec: number,
  deltaSec: number,
): EpisodeSubtitleCue[] {
  if (!Number.isFinite(deltaSec) || Math.abs(deltaSec) < 0.001 || cues.length === 0) {
    return cues.map((c) => ({ ...c }));
  }
  const pivot = Math.max(0, fromTimeSec);
  const out: EpisodeSubtitleCue[] = [];
  for (const cue of cues) {
    const dur = Math.max(0.05, cue.endSec - cue.startSec);
    if (cue.endSec <= pivot + 0.001) {
      out.push({ ...cue });
      continue;
    }
    if (cue.startSec >= pivot - 0.001) {
      const nextStart = Number(Math.max(pivot, cue.startSec + deltaSec).toFixed(3));
      const nextEnd = Number((nextStart + dur).toFixed(3));
      out.push({ ...cue, startSec: nextStart, endSec: nextEnd });
      continue;
    }
    // Cue spans across the pivot cut point: keep startSec anchored and stretch/clamp endSec
    const nextEnd = Number(Math.max(cue.startSec + 0.08, cue.endSec + deltaSec).toFixed(3));
    out.push({ ...cue, endSec: nextEnd });
  }
  return out;
}

export type ShotTopologyChangeOp = {
  /**
   * - `insert`: new shot inserted BEFORE `shotIndex` (shifts cues starting at `>= shotIndex`, expands spanning cues).
   * - `split` | `duplicate`: shot AT `shotIndex` splits/duplicates into `[shotIndex, shotIndex + 1]` (expands any cue covering `shotIndex`, shifts later cues `+1`).
   * - `delete`: shot AT `shotIndex` removed (shifts cues after `shotIndex` by `-1`, drops 1-shot cue ONLY if it exclusively covered `shotIndex` and cannot clamp).
   */
  kind: "insert" | "split" | "duplicate" | "delete";
  shotIndex: number;
  newShotCount: number;
};

/**
 * Keeps `EpisodeBgmCue` `[startShotIndex, endShotIndex]` aligned whenever shots are inserted,
 * split, duplicated, or deleted on the timeline.
 */
export function remapEpisodeBgmCuesOnShotTopologyChange(
  cues: ReadonlyArray<EpisodeBgmCue>,
  op: ShotTopologyChangeOp,
): EpisodeBgmCue[] {
  if (cues.length === 0 || op.newShotCount <= 0) return [];
  const maxIdx = Math.max(0, op.newShotCount - 1);
  const idx = Math.max(0, op.shotIndex);
  const clamp = (v: number) => Math.max(0, Math.min(maxIdx, v));

  const out: EpisodeBgmCue[] = [];
  for (const cue of cues) {
    let s = cue.startShotIndex;
    let e = Math.max(s, cue.endShotIndex);

    if (op.kind === "insert") {
      if (s >= idx) {
        s += 1;
        e += 1;
      } else if (e >= idx) {
        e += 1;
      }
    } else if (op.kind === "split" || op.kind === "duplicate") {
      if (s > idx) {
        s += 1;
        e += 1;
      } else if (e >= idx) {
        // Cue covers the split/duplicated shot -> expand end to cover both halves!
        e += 1;
      }
    } else if (op.kind === "delete") {
      if (s === idx && e === idx) {
        // Single-shot BGM cue whose sole shot was deleted
        continue;
      }
      if (s > idx) s -= 1;
      if (e >= idx && e > s) e -= 1;
      else if (e > idx) e -= 1;
    }

    const cs = clamp(s);
    const ce = Math.max(cs, clamp(e));
    out.push({ ...cue, startShotIndex: cs, endShotIndex: ce });
  }
  return out;
}
