import { existsSync } from "node:fs";
import {
  isAmbientOnlyPreservedAudioTake,
  resolveEffectiveSpeechTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import type { ShotTimedCue } from "../../shared/types/domain";
import type { ProjectStore } from "../storage/project-store";
import { detectSpeechActivityWindows } from "./audio-contract";
import { probeMedia } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { resolveConfinedMediaPath } from "./media-protocol";

/**
 * Splits Chinese/English subtitle text into natural clause chunks at punctuation boundaries.
 */
export function splitSubtitleIntoClauses(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const raw = trimmed
    .split(/(?<=[，。！？；、…,.!?;:：])\s*/u)
    .map((s) => s.trim())
    .filter(Boolean);
  return raw.length > 0 ? raw : [trimmed];
}

/**
 * Maps a shot's subtitle text onto acoustically detected speech activity windows
 * (`[start, end]` in shot-local seconds).
 * - Single speech window: anchors the subtitle cleanly to `[start, end]`, eliminating
 *   leading/trailing silence gaps so subtitles never appear before speech begins.
 * - Multiple speech windows: distributes clauses proportionally across real speech bursts.
 */
export function alignSubtitleTextToSpeechWindows(input: {
  text: string;
  speechWindows: ReadonlyArray<{ start: number; end: number }>;
  shotDurationSec: number;
}): ShotTimedCue[] {
  const text = input.text.trim();
  if (!text) return [];
  const maxDur = Math.max(0.2, input.shotDurationSec);
  const wins = input.speechWindows
    .map((w) => ({
      start: Number(Math.max(0, Math.min(maxDur, w.start)).toFixed(3)),
      end: Number(Math.max(0, Math.min(maxDur, w.end)).toFixed(3)),
    }))
    .filter((w) => w.end - w.start >= 0.08)
    .sort((a, b) => a.start - b.start);

  if (wins.length === 0) return [];
  if (wins.length === 1) {
    return [{ startSec: wins[0]!.start, endSec: wins[0]!.end, text }];
  }

  const clauses = splitSubtitleIntoClauses(text);
  if (clauses.length === 1) {
    return [{ startSec: wins[0]!.start, endSec: wins[wins.length - 1]!.end, text }];
  }

  if (clauses.length === wins.length) {
    return clauses.map((c, idx) => ({
      startSec: wins[idx]!.start,
      endSec: wins[idx]!.end,
      text: c,
    }));
  }

  // Group clauses into `wins.length` buckets proportional to each burst's duration
  const totalSpeechSec = wins.reduce((s, w) => s + (w.end - w.start), 0);
  const cues: ShotTimedCue[] = [];
  let cursor = 0;
  for (let i = 0; i < wins.length && cursor < clauses.length; i += 1) {
    const w = wins[i]!;
    const remainingWins = wins.length - i;
    const remainingClauses = clauses.length - cursor;
    let takeCount = 1;
    if (i === wins.length - 1) {
      takeCount = remainingClauses;
    } else if (remainingClauses > remainingWins) {
      const share = (w.end - w.start) / Math.max(0.1, totalSpeechSec);
      takeCount = Math.max(
        1,
        Math.min(remainingClauses - (remainingWins - 1), Math.round(clauses.length * share)),
      );
    }
    const chunk = clauses.slice(cursor, cursor + takeCount).join("");
    cursor += takeCount;
    if (chunk) {
      cues.push({ startSec: w.start, endSec: w.end, text: chunk });
    }
  }
  return cues;
}

/**
 * Runs local bundled FFmpeg `silencedetect` on a shot's effective speech audio take and
 * returns shot-local `[start, end]` speech-active windows (0-token, deterministic).
 */
export async function detectShotLocalSpeechWindows(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
  opts?: { skipIfHasExplicitCues?: boolean },
): Promise<Array<{ start: number; end: number }> | undefined> {
  try {
    const ws = projects.openProject(projectId);
    const shot = ws.shots.find((s) => s.id === shotId);
    if (!shot) return undefined;
    if (opts?.skipIfHasExplicitCues && (shot.dialogueCues?.length ?? 0) > 0) return undefined;
    if (!shot.dialogue.trim() && !shot.subtitle.trim()) return undefined;
    const speech = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take;
    if (!speech || isAmbientOnlyPreservedAudioTake(speech)) return undefined;
    const speechAbs = resolveConfinedMediaPath(ws.dirPath, speech.mediaPath);
    if (!speechAbs || !existsSync(speechAbs)) return undefined;
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) return undefined;
    const probed = await probeMedia(speechAbs, ff.ffprobePath);
    const rawDur = Number(probed.format?.duration ?? speech.durationSec ?? 0);
    if (!Number.isFinite(rawDur) || rawDur <= 0.1) return undefined;
    const rawWins = await detectSpeechActivityWindows({
      audioPath: speechAbs,
      totalDurationSec: rawDur,
      ffmpegPath: ff.ffmpegPath,
      run: (cmd, args) => runMediaBinary(cmd, args),
    });
    const offset = Math.max(0, shot.speechOffsetSec ?? 0);
    const win = resolveShotTrimWindow(shot);
    const endCap =
      shot.speechTrimEndSec !== undefined &&
      shot.speechTrimEndSec !== null &&
      shot.speechTrimEndSec > offset
        ? Math.min(shot.speechTrimEndSec, offset + win.effectiveDurationSec)
        : offset + win.effectiveDurationSec;
    return rawWins
      .map((w) => ({
        start: Number(Math.max(0, w.start - offset).toFixed(3)),
        end: Number(Math.max(0, Math.min(endCap, w.end) - offset).toFixed(3)),
      }))
      .filter((w) => w.end - w.start > 0.04);
  } catch {
    return undefined;
  }
}
