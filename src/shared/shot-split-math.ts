import { resolveShotTrimWindow } from "./media-selection";
import type { Shot, ShotTimedCue, SubtitleAlignmentStatus } from "./types/domain";

const MIN_HALF_SEC = 0.5;
const CUE_BOUNDARY_EPS_SEC = 0.05;
const SILENCE_SPEECH_THRESHOLD_SEC = 0.08;

export type ShotSplitTimingInput = Pick<Shot, "durationSec" | "trimInSec" | "trimOutSec"> & {
  playbackRate?: number;
  freezeTailSec?: number;
};

export type ShotSplitPlan =
  | {
      ok: true;
      origWin: ReturnType<typeof resolveShotTrimWindow>;
      splitTimelineSec: number;
      splitPointSource: number;
      partADur: number;
      partBDur: number;
      partAWin: ReturnType<typeof resolveShotTrimWindow>;
      partBWin: ReturnType<typeof resolveShotTrimWindow>;
    }
  | {
      ok: false;
      reason: string;
    };

/**
 * Single source of truth for non-destructive shot splitting across all playback rates (`0.5x`–`2.0x`)
 * and `freezeTailSec` values.
 *
 * Guarantees TWO hard invariants whenever `{ ok: true }` is returned:
 * 1. Both post-playback halves (and underlying source segments) are `>= 0.50s` without clamping.
 * 2. `partAWin.effectiveDurationSec + partBWin.effectiveDurationSec === origWin.effectiveDurationSec`
 *    (0.00s total-duration drift — downstream shots, audio, and subtitles never shift).
 */
export function planShotSplit(
  shot: ShotSplitTimingInput,
  splitOffsetSec: number,
): ShotSplitPlan {
  const origWin = resolveShotTrimWindow(shot);
  if (!Number.isFinite(splitOffsetSec)) {
    return { ok: false, reason: "拆镜时间点无效" };
  }
  const requestedTimelineSec = Number(splitOffsetSec.toFixed(2));
  if (
    requestedTimelineSec < MIN_HALF_SEC ||
    origWin.activePlaybackSec - requestedTimelineSec < MIN_HALF_SEC
  ) {
    const inFreezeTail =
      origWin.freezeTailSec > 0.05 &&
      requestedTimelineSec > origWin.activePlaybackSec - MIN_HALF_SEC;
    return {
      ok: false,
      reason: inFreezeTail
        ? "拆镜点不可落在末帧定格段内，且按当前倍速播放前后两段均须至少保留 0.5 秒"
        : "拆镜点距离首尾过近：按当前倍速播放，前后两段均须至少保留 0.5 秒",
    };
  }

  const baseSourceDelta = Number((requestedTimelineSec * origWin.playbackRate).toFixed(2));
  const candidateOffsets = [0, 0.01, -0.01, 0.02, -0.02];

  for (const nudge of candidateOffsets) {
    const partADur = Number((baseSourceDelta + nudge).toFixed(2));
    const partBDur = Number((origWin.sourceDurationSec - partADur).toFixed(2));
    if (partADur < MIN_HALF_SEC || partBDur < MIN_HALF_SEC) continue;
    // Reject any half that resolveShotTrimWindow would silently clamp upward to 0.5s
    if (partADur / origWin.playbackRate < MIN_HALF_SEC - 1e-6) continue;
    if (partBDur / origWin.playbackRate < MIN_HALF_SEC - 1e-6) continue;

    const splitPointSource = Number((origWin.trimInSec + partADur).toFixed(2));
    const partAWin = resolveShotTrimWindow({
      durationSec: partADur,
      trimInSec: origWin.trimInSec,
      trimOutSec: splitPointSource,
      playbackRate: origWin.playbackRate,
      freezeTailSec: 0,
    });
    const partBWin = resolveShotTrimWindow({
      durationSec: partBDur,
      trimInSec: splitPointSource,
      trimOutSec: origWin.trimOutSec,
      playbackRate: origWin.playbackRate,
      freezeTailSec: origWin.freezeTailSec,
    });

    const combinedDur = Number(
      (partAWin.effectiveDurationSec + partBWin.effectiveDurationSec).toFixed(2),
    );
    if (
      combinedDur === origWin.effectiveDurationSec &&
      partAWin.effectiveDurationSec >= MIN_HALF_SEC &&
      partBWin.activePlaybackSec >= MIN_HALF_SEC
    ) {
      return {
        ok: true,
        origWin,
        splitTimelineSec: partAWin.effectiveDurationSec,
        splitPointSource,
        partADur,
        partBDur,
        partAWin,
        partBWin,
      };
    }
  }

  return {
    ok: false,
    reason:
      "当前倍速与素材时长下该拆点会导致拆后总时长变化，请调整拆镜位置（前后两段按当前倍速播放均须 ≥ 0.5 秒且总时长不变）",
  };
}

/**
 * Splits Chinese/English text proportionally at `ratio` in (0, 1) while preferring nearby
 * punctuation or word boundaries. Only used as a draft heuristic — callers MUST NOT mark
 * ratio-guessed splits as `"aligned"`.
 */
export function splitTextByTimelineRatio(text: string, ratio: number): [string, string] {
  const trimmed = text.trim();
  if (!trimmed) return ["", ""];
  const chars = Array.from(trimmed);
  if (chars.length <= 1) return [trimmed, ""];
  const clampedRatio = Math.max(0.1, Math.min(0.9, ratio));
  const target = Math.max(1, Math.min(chars.length - 1, Math.round(chars.length * clampedRatio)));
  const windowRadius = Math.max(3, Math.round(chars.length * 0.22));
  const isBreakAfter = (ch: string) => /[，。！？；、…,.!?;:：]/.test(ch);

  let bestIdx = -1;
  let bestDist = Infinity;
  const lo = Math.max(1, target - windowRadius);
  const hi = Math.min(chars.length - 1, target + windowRadius);
  for (let i = lo; i <= hi; i += 1) {
    const prev = chars[i - 1] ?? "";
    const cur = chars[i] ?? "";
    if (isBreakAfter(prev) || /\s/.test(cur)) {
      const dist = Math.abs(i - target);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
  }
  const splitIdx = bestIdx > 0 && bestIdx < chars.length ? bestIdx : target;
  const partA = chars.slice(0, splitIdx).join("").trim();
  const partB = chars.slice(splitIdx).join("").trim();
  if (!partA) return [trimmed, ""];
  return [partA, partB];
}

export type ShotTextSplitResult = {
  partADialogue: string;
  partBDialogue: string;
  partASubtitle: string;
  partBSubtitle: string;
  partACues: ShotTimedCue[];
  partBCues: ShotTimedCue[];
  partAAlignmentStatus: SubtitleAlignmentStatus;
  partBAlignmentStatus: SubtitleAlignmentStatus;
  overallAlignment: SubtitleAlignmentStatus;
};

function overlapDuration(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

function normalizeShotWindows(
  windows: ReadonlyArray<{ start: number; end: number }>,
  totalDurationSec: number,
): Array<{ start: number; end: number }> {
  return windows
    .map((w) => ({
      start: Number(Math.max(0, Math.min(totalDurationSec, w.start)).toFixed(3)),
      end: Number(Math.max(0, Math.min(totalDurationSec, w.end)).toFixed(3)),
    }))
    .filter((w) => w.end - w.start > 0.03)
    .sort((a, b) => a.start - b.start);
}

/**
 * Splits shot dialogue/subtitle honestly across `splitTimelineSec`:
 * 1. If explicit `dialogueCues` exist -> cuts strictly by cue timestamps. Marks `"aligned"` when
 *    no cue straddles the cut, or `"needs_review"` if the cut slices through the middle of a cue.
 * 2. Else if real `speechActivityWindows` (from FFmpeg `silencedetect`) isolate all speech to
 *    strictly one side of the cut (e.g. a 3s leading pause cut at 2s) -> puts zero text on the
 *    silent half and keeps the full text (anchored to the detected speech span) on the speaking
 *    half as `"aligned"`.
 * 3. Otherwise (no word-level timestamps at the cut point) -> produces a ratio-estimated draft
 *    split AND marks both non-empty halves `"needs_review"` so guessed subtitles are NEVER treated
 *    as aligned.
 */
export function splitShotTextByTiming(input: {
  dialogue: string;
  subtitle: string;
  dialogueCues?: ReadonlyArray<ShotTimedCue> | null;
  speechActivityWindows?: ReadonlyArray<{ start: number; end: number }> | null;
  splitTimelineSec: number;
  totalDurationSec: number;
}): ShotTextSplitResult {
  const origDialogue = input.dialogue.trim();
  const origSubtitle = input.subtitle.trim();
  const split = input.splitTimelineSec;
  const total = Math.max(0.5, input.totalDurationSec);

  if (!origDialogue && !origSubtitle) {
    return {
      partADialogue: "",
      partBDialogue: "",
      partASubtitle: "",
      partBSubtitle: "",
      partACues: [],
      partBCues: [],
      partAAlignmentStatus: "aligned",
      partBAlignmentStatus: "aligned",
      overallAlignment: "aligned",
    };
  }

  // 1. Explicit timed cues take top priority
  const validCues = (input.dialogueCues ?? [])
    .filter((c) => c.text.trim().length > 0 && c.endSec > c.startSec + 0.02)
    .sort((a, b) => a.startSec - b.startSec);

  if (validCues.length > 0) {
    const partACues: ShotTimedCue[] = [];
    const partBCues: ShotTimedCue[] = [];
    let hadStraddle = false;

    for (const cue of validCues) {
      if (cue.endSec <= split + CUE_BOUNDARY_EPS_SEC) {
        const clampedEnd = Number(Math.min(split, cue.endSec).toFixed(3));
        if (clampedEnd > cue.startSec + 0.02) {
          partACues.push({
            startSec: Number(Math.max(0, cue.startSec).toFixed(3)),
            endSec: clampedEnd,
            text: cue.text.trim(),
          });
        }
      } else if (cue.startSec >= split - CUE_BOUNDARY_EPS_SEC) {
        const startB = Number(Math.max(0, cue.startSec - split).toFixed(3));
        const endB = Number(Math.max(startB + 0.05, cue.endSec - split).toFixed(3));
        partBCues.push({ startSec: startB, endSec: endB, text: cue.text.trim() });
      } else {
        hadStraddle = true;
        const innerRatio = (split - cue.startSec) / Math.max(0.05, cue.endSec - cue.startSec);
        const [leftText, rightText] = splitTextByTimelineRatio(cue.text, innerRatio);
        if (leftText) {
          partACues.push({
            startSec: Number(Math.max(0, cue.startSec).toFixed(3)),
            endSec: Number(split.toFixed(3)),
            text: leftText,
          });
        }
        if (rightText) {
          partBCues.push({
            startSec: 0,
            endSec: Number(Math.max(0.05, cue.endSec - split).toFixed(3)),
            text: rightText,
          });
        }
      }
    }

    const joinedA = partACues.map((c) => c.text).join("");
    const joinedB = partBCues.map((c) => c.text).join("");
    const cueTextMatchesDialogue = !origDialogue || origDialogue === origSubtitle;
    let partADialogue = origDialogue ? joinedA : "";
    let partBDialogue = origDialogue ? joinedB : "";
    if (origDialogue && !cueTextMatchesDialogue) {
      if (!joinedA) {
        partADialogue = "";
        partBDialogue = origDialogue;
      } else if (!joinedB) {
        partADialogue = origDialogue;
        partBDialogue = "";
      } else {
        const ratio = joinedA.length / Math.max(1, joinedA.length + joinedB.length);
        [partADialogue, partBDialogue] = splitTextByTimelineRatio(origDialogue, ratio);
      }
    }

    const partASubtitle = origSubtitle ? joinedA : "";
    const partBSubtitle = origSubtitle ? joinedB : "";
    const statusA: SubtitleAlignmentStatus =
      hadStraddle && (partASubtitle || partADialogue) ? "needs_review" : "aligned";
    const statusB: SubtitleAlignmentStatus =
      hadStraddle && (partBSubtitle || partBDialogue) ? "needs_review" : "aligned";
    return {
      partADialogue,
      partBDialogue,
      partASubtitle,
      partBSubtitle,
      partACues,
      partBCues,
      partAAlignmentStatus: statusA,
      partBAlignmentStatus: statusB,
      overallAlignment: hadStraddle ? "needs_review" : "aligned",
    };
  }

  // 2. Real acoustic speech-activity windows (from FFmpeg silencedetect)
  const speechWins = input.speechActivityWindows
    ? normalizeShotWindows(input.speechActivityWindows, total)
    : [];

  if (speechWins.length > 0) {
    const spokenBefore = speechWins.reduce(
      (sum, w) => sum + overlapDuration(w.start, w.end, 0, split),
      0,
    );
    const spokenAfter = speechWins.reduce(
      (sum, w) => sum + overlapDuration(w.start, w.end, split, total),
      0,
    );
    const displayText = origSubtitle || origDialogue;

    // Leading silence: all actual speech occurs strictly AFTER the cut -> Part A stays silent/empty!
    if (spokenBefore <= SILENCE_SPEECH_THRESHOLD_SEC && spokenAfter > SILENCE_SPEECH_THRESHOLD_SEC) {
      const afterStart = Math.max(split, speechWins[0]!.start);
      const afterEnd = Math.min(total, speechWins[speechWins.length - 1]!.end);
      const partBCues: ShotTimedCue[] = displayText
        ? [
            {
              startSec: Number(Math.max(0, afterStart - split).toFixed(3)),
              endSec: Number(Math.max(0.1, afterEnd - split).toFixed(3)),
              text: displayText,
            },
          ]
        : [];
      return {
        partADialogue: "",
        partBDialogue: origDialogue,
        partASubtitle: "",
        partBSubtitle: origSubtitle,
        partACues: [],
        partBCues,
        partAAlignmentStatus: "aligned",
        partBAlignmentStatus: "aligned",
        overallAlignment: "aligned",
      };
    }

    // Trailing silence: all actual speech occurs strictly BEFORE the cut -> Part B stays silent/empty!
    if (spokenAfter <= SILENCE_SPEECH_THRESHOLD_SEC && spokenBefore > SILENCE_SPEECH_THRESHOLD_SEC) {
      const beforeStart = Math.max(0, speechWins[0]!.start);
      const beforeEnd = Math.min(split, speechWins[speechWins.length - 1]!.end);
      const partACues: ShotTimedCue[] = displayText
        ? [
            {
              startSec: Number(beforeStart.toFixed(3)),
              endSec: Number(Math.max(beforeStart + 0.1, beforeEnd).toFixed(3)),
              text: displayText,
            },
          ]
        : [];
      return {
        partADialogue: origDialogue,
        partBDialogue: "",
        partASubtitle: origSubtitle,
        partBSubtitle: "",
        partACues,
        partBCues: [],
        partAAlignmentStatus: "aligned",
        partBAlignmentStatus: "aligned",
        overallAlignment: "aligned",
      };
    }

    // Speech exists on BOTH sides without word-level timestamps -> estimate by spoken time, flag needs_review!
    if (spokenBefore + spokenAfter > SILENCE_SPEECH_THRESHOLD_SEC) {
      const spokenRatio = spokenBefore / (spokenBefore + spokenAfter);
      const [partADialogue, partBDialogue] = splitTextByTimelineRatio(origDialogue, spokenRatio);
      const [partASubtitle, partBSubtitle] = splitTextByTimelineRatio(origSubtitle, spokenRatio);
      return {
        partADialogue,
        partBDialogue,
        partASubtitle,
        partBSubtitle,
        partACues: [],
        partBCues: [],
        partAAlignmentStatus: partADialogue || partASubtitle ? "needs_review" : "aligned",
        partBAlignmentStatus: partBDialogue || partBSubtitle ? "needs_review" : "aligned",
        overallAlignment: "needs_review",
      };
    }
  }

  // 3. Fallback when neither timed cues nor acoustic speech isolation exist:
  //    Never present a character-ratio guess as aligned — mark both non-empty halves `needs_review`.
  const ratio = split / total;
  const [partADialogue, partBDialogue] = splitTextByTimelineRatio(origDialogue, ratio);
  const [partASubtitle, partBSubtitle] = splitTextByTimelineRatio(origSubtitle, ratio);
  return {
    partADialogue,
    partBDialogue,
    partASubtitle,
    partBSubtitle,
    partACues: [],
    partBCues: [],
    partAAlignmentStatus: partADialogue || partASubtitle ? "needs_review" : "aligned",
    partBAlignmentStatus: partBDialogue || partBSubtitle ? "needs_review" : "aligned",
    overallAlignment: "needs_review",
  };
}

