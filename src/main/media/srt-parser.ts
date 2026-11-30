import { resolveShotTrimWindow } from "../../shared/media-selection";
import type { Shot, ShotTimedCue } from "../../shared/types/domain";
import { buildEpisodeSeamTransitions } from "./seam-plan";
import { clampSeamTransitionSpec } from "./transition-composer";

export type ParsedSrtCue = {
  index: number;
  startSec: number;
  endSec: number;
  text: string;
};

function parseSrtTimestamp(raw: string): number | null {
  const m = raw.trim().match(/^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const ms = Number(m[4]!.padEnd(3, "0").slice(0, 3));
  if ([h, min, sec, ms].some((n) => !Number.isFinite(n))) return null;
  return Number((h * 3600 + min * 60 + sec + ms / 1000).toFixed(3));
}

/**
 * Pure, zero-dependency UTF-8 SRT parser supporting BOM, CRLF/LF, comma/dot ms,
 * multi-line subtitle blocks, and basic inline HTML tags (`<i>`, `<b>`, `<font>`).
 */
export function parseSrtCues(rawContent: string): ParsedSrtCue[] {
  const normalized = rawContent.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const blocks = normalized.split(/\n{2,}/);
  const cues: ParsedSrtCue[] = [];

  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length < 2) continue;

    let timeLineIdx = 0;
    if (/^\d+$/.test(lines[0]!)) timeLineIdx = 1;
    const timeLine = lines[timeLineIdx];
    if (!timeLine || !timeLine.includes("-->")) continue;
    const [rawStart, rawEnd] = timeLine.split("-->");
    if (!rawStart || !rawEnd) continue;

    const startSec = parseSrtTimestamp(rawStart);
    const endSec = parseSrtTimestamp(rawEnd.trim().split(/\s+/)[0] ?? "");
    if (startSec === null || endSec === null || endSec <= startSec + 0.02) continue;

    const text = lines
      .slice(timeLineIdx + 1)
      .join(" ")
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;

    cues.push({
      index: cues.length + 1,
      startSec,
      endSec,
      text: text.slice(0, 400),
    });
  }

  return cues.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
}

export type MappedShotSubtitleImport = {
  shotId: string;
  subtitle: string;
  dialogueCues: ShotTimedCue[];
};

/**
 * Maps episode-global SRT cues onto each shot's local `[0, effectiveDurationSec]` window
 * using the exact `resolveShotTrimWindow` + dissolve-overlap timebase so exported and
 * re-imported SRTs round-trip cleanly.
 */
export function mapEpisodeSrtToShotCues(input: {
  epShots: ReadonlyArray<Shot>;
  srtCues: ReadonlyArray<ParsedSrtCue>;
  shotWindows?: ReadonlyArray<{ shotId: string; startSec: number; endSec: number }>;
}): MappedShotSubtitleImport[] {
  const windows: Array<{ shotId: string; startSec: number; endSec: number }> = [];
  if (input.shotWindows && input.shotWindows.length === input.epShots.length) {
    windows.push(...input.shotWindows);
  } else {
    const seamMap = buildEpisodeSeamTransitions(input.epShots);
    const durs = input.epShots.map((shot) => resolveShotTrimWindow(shot).effectiveDurationSec);
    let cursor = 0;
    for (let i = 0; i < input.epShots.length; i += 1) {
      const shot = input.epShots[i]!;
      const dur = durs[i]!;
      windows.push({
        shotId: shot.id,
        startSec: Number(cursor.toFixed(3)),
        endSec: Number((cursor + dur).toFixed(3)),
      });
      const seam = seamMap[i];
      let overlapReduction = 0;
      if (seam && seam.type === "dissolve" && i + 1 < durs.length) {
        const clamped = clampSeamTransitionSpec(seam);
        const maxSafe = Math.max(0.3, Math.min(dur - 0.1, durs[i + 1]! - 0.1));
        overlapReduction = Number(Math.min(clamped.videoDurationSec, maxSafe).toFixed(2));
      }
      cursor = Number(Math.max(0, cursor + dur - overlapReduction).toFixed(3));
    }
  }

  const byShotId = new Map<string, ShotTimedCue[]>();
  for (const w of windows) byShotId.set(w.shotId, []);

  for (const cue of input.srtCues) {
    // Assign each cue to the shot(s) it significantly overlaps (prefer primary owner if tiny edge graze < 0.08s)
    const overlaps = windows
      .map((w) => {
        const ovStart = Math.max(w.startSec, cue.startSec);
        const ovEnd = Math.min(w.endSec, cue.endSec);
        return { w, ovStart, ovEnd, overlapSec: Math.max(0, ovEnd - ovStart) };
      })
      .filter((o) => o.overlapSec >= 0.08);
    if (overlaps.length === 0) continue;

    // Pick the shot with the largest overlap for single-shot ownership (avoids duplicating the same sentence across two shots)
    overlaps.sort((a, b) => b.overlapSec - a.overlapSec);
    const winner = overlaps[0]!;
    const localStart = Number(Math.max(0, winner.ovStart - winner.w.startSec).toFixed(3));
    const localEnd = Number(
      Math.max(localStart + 0.05, Math.min(winner.w.endSec - winner.w.startSec, winner.ovEnd - winner.w.startSec)).toFixed(3),
    );
    byShotId.get(winner.w.shotId)!.push({
      startSec: localStart,
      endSec: localEnd,
      text: cue.text,
    });
  }

  const updates: MappedShotSubtitleImport[] = [];
  for (const shot of input.epShots) {
    const cues = (byShotId.get(shot.id) ?? []).sort((a, b) => a.startSec - b.startSec);
    if (cues.length === 0) continue;
    updates.push({
      shotId: shot.id,
      subtitle: cues.map((c) => c.text).join(" "),
      dialogueCues: cues,
    });
  }
  return updates;
}
