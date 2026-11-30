import { resolveShotTrimWindow } from "../../shared/media-selection";
import type { EpisodeSubtitleCue, Shot, ShotTimedCue } from "../../shared/types/domain";
import { buildEpisodeSeamTransitions } from "./seam-plan";
import { clampSeamTransitionSpec } from "./transition-composer";

export type ParsedSrtCue = {
  index: number;
  startSec: number;
  endSec: number;
  text: string;
};

export type EpisodeShotTimelineWindow = {
  shotId: string;
  speaker: string;
  startSec: number;
  endSec: number;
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

/**
 * Computes episode-global finalized shot windows using `resolveShotTrimWindow` + dissolve overlaps
 * so SRT import matches the exact finalized export timebase.
 */
export function computeEpisodeShotWindows(
  epShots: ReadonlyArray<Shot>,
): EpisodeShotTimelineWindow[] {
  const seamMap = buildEpisodeSeamTransitions(epShots);
  const durs = epShots.map((shot) => resolveShotTrimWindow(shot).effectiveDurationSec);
  const windows: EpisodeShotTimelineWindow[] = [];
  let cursor = 0;
  for (let i = 0; i < epShots.length; i += 1) {
    const shot = epShots[i]!;
    const dur = durs[i]!;
    windows.push({
      shotId: shot.id,
      speaker: shot.speaker || "",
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
  return windows;
}

export type PreparedEpisodeSrtTrack = {
  cues: EpisodeSubtitleCue[];
  episodeDurationSec: number;
  crossShotCount: number;
  clippedCount: number;
  droppedCount: number;
  coveredShotIds: string[];
  message: string;
};

/**
 * Prepares an episode-global continuous subtitle track from parsed SRT cues.
 *
 * Unlike per-shot ownership splitting, cues spanning a shot cut (e.g. 4–8s across two 6s shots)
 * retain their exact continuous episode timestamps `[startSec, endSec]` so preview, formal MP4
 * (including Karaoke sweep), and Finishing Pack SRT never truncate, flash, or replay across cuts.
 * Cues exceeding the episode's total duration are explicitly counted and surfaced honestly.
 */
export function prepareEpisodeSrtTrack(input: {
  epShots: ReadonlyArray<Shot>;
  srtCues: ReadonlyArray<ParsedSrtCue>;
  shotWindows?: ReadonlyArray<{ shotId: string; startSec: number; endSec: number; speaker?: string }>;
}): PreparedEpisodeSrtTrack {
  const windows: EpisodeShotTimelineWindow[] =
    input.shotWindows && input.shotWindows.length === input.epShots.length
      ? input.shotWindows.map((w, idx) => ({
          shotId: w.shotId,
          speaker: w.speaker ?? input.epShots[idx]?.speaker ?? "",
          startSec: w.startSec,
          endSec: w.endSec,
        }))
      : computeEpisodeShotWindows(input.epShots);

  const episodeDurationSec =
    windows.length > 0 ? Math.max(...windows.map((w) => w.endSec)) : 0;

  const cues: EpisodeSubtitleCue[] = [];
  const coveredSet = new Set<string>();
  let crossShotCount = 0;
  let clippedCount = 0;
  let droppedCount = 0;

  for (let i = 0; i < input.srtCues.length; i += 1) {
    const raw = input.srtCues[i]!;
    if (episodeDurationSec <= 0 || raw.startSec >= episodeDurationSec - 0.04) {
      droppedCount += 1;
      continue;
    }
    const clampedStart = Number(Math.max(0, raw.startSec).toFixed(3));
    const wasClipped = raw.endSec > episodeDurationSec + 0.02;
    const clampedEnd = Number(Math.min(episodeDurationSec, raw.endSec).toFixed(3));
    if (clampedEnd - clampedStart < 0.05) {
      droppedCount += 1;
      continue;
    }
    if (wasClipped) clippedCount += 1;

    const overlaps = windows.filter(
      (w) => Math.min(w.endSec, clampedEnd) - Math.max(w.startSec, clampedStart) >= 0.05,
    );
    if (overlaps.length >= 2) crossShotCount += 1;
    for (const w of overlaps) coveredSet.add(w.shotId);

    const inferredSpeaker =
      overlaps.length === 1 && overlaps[0]!.speaker ? overlaps[0]!.speaker : undefined;

    cues.push({
      id: `srt_${i + 1}`,
      startSec: clampedStart,
      endSec: clampedEnd,
      text: raw.text,
      ...(inferredSpeaker ? { speaker: inferredSpeaker } : {}),
    });
  }

  const coveredShotIds = [...coveredSet];
  const crossNote = crossShotCount > 0 ? `（含 ${crossShotCount} 条跨镜连续字幕）` : "";
  let message: string;
  if (cues.length === 0) {
    message = "SRT 时间段全部超出当前分集总时长，未导入任何字幕";
  } else if (clippedCount === 0 && droppedCount === 0) {
    message = `已导入整集 SRT 字幕轨：共 ${cues.length} 条字幕${crossNote}，完整保留原始时间戳`;
  } else {
    const warnings: string[] = [];
    if (clippedCount > 0) warnings.push(`${clippedCount} 条超出片尾已截断`);
    if (droppedCount > 0) warnings.push(`${droppedCount} 条超出总时长已忽略`);
    message = `已导入整集 SRT 字幕轨：保留 ${cues.length} 条${crossNote}；注意：${warnings.join("、")}`;
  }

  return {
    cues,
    episodeDurationSec,
    crossShotCount,
    clippedCount,
    droppedCount,
    coveredShotIds,
    message,
  };
}

export type MappedShotSubtitleImport = {
  shotId: string;
  subtitle: string;
  dialogueCues: ShotTimedCue[];
};

/**
 * Legacy helper mapping cues into per-shot slices without dropping cross-shot tails.
 * New episode SRT imports should prefer `prepareEpisodeSrtTrack` + `Episode.subtitleCues`
 * so cross-shot cues render and export continuously without replaying or flashing at cuts.
 */
export function mapEpisodeSrtToShotCues(input: {
  epShots: ReadonlyArray<Shot>;
  srtCues: ReadonlyArray<ParsedSrtCue>;
  shotWindows?: ReadonlyArray<{ shotId: string; startSec: number; endSec: number }>;
}): MappedShotSubtitleImport[] {
  const windows =
    input.shotWindows && input.shotWindows.length === input.epShots.length
      ? input.shotWindows
      : computeEpisodeShotWindows(input.epShots);

  const byShotId = new Map<string, ShotTimedCue[]>();
  for (const w of windows) byShotId.set(w.shotId, []);

  for (const cue of input.srtCues) {
    for (const w of windows) {
      const ovStart = Math.max(w.startSec, cue.startSec);
      const ovEnd = Math.min(w.endSec, cue.endSec);
      if (ovEnd - ovStart < 0.08) continue;
      const localStart = Number(Math.max(0, ovStart - w.startSec).toFixed(3));
      const localEnd = Number(
        Math.max(localStart + 0.05, Math.min(w.endSec - w.startSec, ovEnd - w.startSec)).toFixed(3),
      );
      byShotId.get(w.shotId)!.push({ startSec: localStart, endSec: localEnd, text: cue.text });
    }
  }

  const results: MappedShotSubtitleImport[] = [];
  for (const shot of input.epShots) {
    const cues = (byShotId.get(shot.id) ?? []).sort((a, b) => a.startSec - b.startSec);
    if (cues.length === 0) continue;
    results.push({
      shotId: shot.id,
      subtitle: cues.map((c) => c.text).join(" ").slice(0, 400),
      dialogueCues: cues,
    });
  }
  return results;
}
