import { effectiveEpisodeSubtitleCues } from "../../shared/episode-subtitle-track";
import { readMultiSpeechCues } from "../../shared/speech-selection";
import {
  resolveActiveVisualTake,
  resolveEffectiveSpeechTake,
  resolvePreviewVisualTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import type { ColorGradePreset, ProjectWorkspace, Shot, Take } from "../../shared/types/domain";
import { resolveEffectiveColorGrade } from "../../shared/types/v24-cinematics";
import type { ShotTimelineWindow } from "./export-qc";
import { resolveSpeechPreservingDurationSec } from "./export-segment";
import { mapWithConcurrency } from "./parallel-map";
import { buildEpisodeSeamTransitions, realignTimelineAfterTransitions } from "./seam-plan";
import { clampSeamTransitionSpec, type SeamTransitionSpec } from "./transition-composer";

const SPEECH_PROBE_CONCURRENCY = 4;

export type PlannedOutgoingTransition = {
  type: "dissolve" | "dip_to_black";
  durationSec: number;
  overlapReductionSec: number;
  audioCrossfadeMs: number;
};

export type PlannedEpisodeShot = {
  index: number;
  shot: Shot;
  confirmedTake: Take | null;
  previewTake: Take | null;
  speechTake: Take | null;
  win: ReturnType<typeof resolveShotTrimWindow>;
  renderDurationSec: number;
  spokenDurationSec: number | null;
  effectiveColorGrade: ColorGradePreset;
  rawStartSec: number;
  rawEndSec: number;
  recordStartSec: number;
  recordEndSec: number;
  outgoingTransition: PlannedOutgoingTransition | null;
};

export type FinalizedEpisodeTimelinePlan = {
  episodeId: string;
  episodeColorGrade: ColorGradePreset;
  shots: PlannedEpisodeShot[];
  seamTransitions: Record<number, SeamTransitionSpec>;
  perSeamReductionSec: number[];
  totalReductionSec: number;
  rawTotalDurationSec: number;
  totalDurationSec: number;
  shotWindows: ShotTimelineWindow[];
  cues: Array<{ shotId: string; start: number; end: number; speaker: string; text: string }>;
  dialogueIntervals: Array<{ start: number; end: number }>;
  exemptFreezeIntervals: Array<{ start: number; end: number }>;
};

export function shiftIntervalsByShotReductions(
  intervals: Array<{ shotId: string; start: number; end: number }>,
  shotWindowsBefore: ReadonlyArray<{ shotId: string }>,
  perSeamReductionSec: ReadonlyArray<number>,
): Array<{ start: number; end: number }> {
  const shiftByShotId = new Map<string, number>();
  let cum = 0;
  for (let i = 0; i < shotWindowsBefore.length; i += 1) {
    shiftByShotId.set(shotWindowsBefore[i]!.shotId, cum);
    if (i < perSeamReductionSec.length) {
      cum = Number((cum + (perSeamReductionSec[i] ?? 0)).toFixed(3));
    }
  }
  return intervals.map((iv) => {
    const shift = shiftByShotId.get(iv.shotId) ?? 0;
    const start = Math.max(0, Number((iv.start - shift).toFixed(3)));
    const end = Math.max(start + 0.05, Number((iv.end - shift).toFixed(3)));
    return { start, end };
  });
}

/**
 * Builds shot subtitle cues in episode raw timeline coordinates.
 * Honors explicit `shot.dialogueCues` (skipping cues past `rawEndSec` instead of cramming
 * them into a 50ms flash) and falls back to the shot's full `[rawStartSec, rawEndSec]` window.
 */
export function buildShotSubtitleCues(
  shot: Shot,
  rawStartSec: number,
  rawEndSec: number,
  speechTake?: Take | null,
): Array<{ shotId: string; start: number; end: number; speaker: string; text: string }> {
  const shotDur = Math.max(0.05, rawEndSec - rawStartSec);
  const timedCues = (shot.dialogueCues ?? []).filter(
    (c) => c.text.trim().length > 0 && c.endSec > c.startSec + 0.02,
  );
  if (timedCues.length > 0) {
    const out: Array<{ shotId: string; start: number; end: number; speaker: string; text: string }> = [];
    for (const cue of timedCues) {
      if (cue.startSec >= shotDur - 0.04 || cue.endSec <= 0.04) continue;
      const cueStart = Number(Math.max(rawStartSec, rawStartSec + cue.startSec).toFixed(3));
      const cueEnd = Number(Math.min(rawEndSec, rawStartSec + cue.endSec).toFixed(3));
      if (cueEnd - cueStart < 0.05) continue;
      out.push({
        shotId: shot.id,
        start: cueStart,
        end: cueEnd,
        speaker: shot.speaker || "",
        text: cue.text.trim(),
      });
    }
    return out;
  }
  if (shot.audioMode !== "native_dialogue" && speechTake?.promptSnapshot) {
    const trimStart = Math.max(0, shot.speechOffsetSec ?? 0);
    const trimEnd = shot.speechTrimEndSec ?? Number.POSITIVE_INFINITY;
    const out = readMultiSpeechCues(speechTake.promptSnapshot).flatMap((cue) => {
      const start = Math.max(cue.startSec, trimStart);
      const end = Math.min(cue.endSec, trimEnd, trimStart + shotDur);
      if (end - start < 0.05) return [];
      return [{ shotId: shot.id, start: Number((rawStartSec + start - trimStart).toFixed(3)), end: Number((rawStartSec + end - trimStart).toFixed(3)), speaker: cue.speaker, text: cue.text }];
    });
    if (out.length) return out;
  }
  if (!shot.subtitle.trim()) return [];
  return [
    {
      shotId: shot.id,
      start: rawStartSec,
      end: rawEndSec,
      speaker: shot.speaker || "",
      text: shot.subtitle.trim(),
    },
  ];
}

export function buildShotDialogueDuckIntervals(
  shot: Shot,
  rawStartSec: number,
  rawEndSec: number,
  spokenDurationSec: number | null,
): Array<{ shotId: string; start: number; end: number }> {
  const timed = buildShotSubtitleCues(shot, rawStartSec, rawEndSec);
  if ((shot.dialogueCues?.length ?? 0) > 0 && timed.length > 0) {
    return timed.map((c) => ({ shotId: shot.id, start: c.start, end: c.end }));
  }
  if (spokenDurationSec !== null && spokenDurationSec > 0.05) {
    return [
      {
        shotId: shot.id,
        start: rawStartSec,
        end: Number(Math.min(rawEndSec, rawStartSec + spokenDurationSec).toFixed(3)),
      },
    ];
  }
  if (shot.audioMode === "native_dialogue" && shot.dialogue.trim()) {
    return [{ shotId: shot.id, start: rawStartSec, end: rawEndSec }];
  }
  return [];
}

export function resolveEpisodeSubtitleTrackCues(
  episode: { subtitleCues?: ReadonlyArray<{ startSec: number; endSec: number; text: string; speaker?: string }> } | null | undefined,
  totalDurationSec: number,
): Array<{ shotId: string; start: number; end: number; speaker: string; text: string }> {
  const raw = episode?.subtitleCues ?? [];
  if (raw.length === 0 || totalDurationSec <= 0.05) return [];
  const out: Array<{ shotId: string; start: number; end: number; speaker: string; text: string }> = [];
  for (const c of raw) {
    const text = c.text.trim();
    if (!text) continue;
    if (c.startSec >= totalDurationSec - 0.04 || c.endSec <= 0.04) continue;
    const start = Number(Math.max(0, c.startSec).toFixed(3));
    const end = Number(Math.min(totalDurationSec, c.endSec).toFixed(3));
    if (end - start < 0.05) continue;
    out.push({
      shotId: "__episode__",
      start,
      end,
      speaker: c.speaker ?? "",
      text,
    });
  }
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * Single shared finalized timeline planner consumed by BOTH formal MP4 export (`export-pipeline.ts`)
 * and Standard Finishing Pack export (`finishing-pack.ts`).
 *
 * Guarantees that shot durations (speech-preserving + speed + freeze tail), localized `dissolve`
 * overlaps, downstream ripple shifts, subtitle timings (including continuous cross-shot episode SRT),
 * dialogue intervals, and total duration stay 100% identical between rendered MP4 and NLE interchange files.
 */
export async function buildFinalizedEpisodeTimelinePlan(params: {
  workspace: ProjectWorkspace;
  projectDir: string;
  episodeId: string;
  ffprobePath: string;
  seamTransitions?: Record<number, SeamTransitionSpec>;
  signal?: AbortSignal;
}): Promise<FinalizedEpisodeTimelinePlan> {
  const { workspace, projectDir, episodeId, ffprobePath, signal } = params;
  const epShots = workspace.shots
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const activeEpisode = workspace.episodes.find((e) => e.id === episodeId);
  const episodeColorGrade = activeEpisode?.colorGradePreset ?? "none";

  const shots: PlannedEpisodeShot[] = [];
  const shotWindows: ShotTimelineWindow[] = [];
  const cues: Array<{ shotId: string; start: number; end: number; speaker: string; text: string }> = [];
  const dialogueIntervals: Array<{ shotId?: string; start: number; end: number }> = [];
  const taggedFreezeIntervals: Array<{ shotId: string; start: number; end: number }> = [];

  const preparedShots = await mapWithConcurrency(
    epShots,
    SPEECH_PROBE_CONCURRENCY,
    async (shot) => {
      const confirmedTake = resolveActiveVisualTake(shot, workspace.takes);
      const previewTake = confirmedTake ?? resolvePreviewVisualTake(shot, workspace.takes);
      const speechTake = resolveEffectiveSpeechTake(shot, workspace.takes, workspace.assets).take;
      const win = resolveShotTrimWindow(shot);
      const timing = shot.audioMode === "native_dialogue" ? {
        renderDurationSec: win.effectiveDurationSec,
        spokenDurationSec: null,
      } : await resolveSpeechPreservingDurationSec({
        nominalDurationSec: win.effectiveDurationSec,
        speechTake,
        speechOffsetSec: shot.speechOffsetSec ?? 0,
        speechTrimEndSec: shot.speechTrimEndSec ?? null,
        dialogueText: shot.dialogue,
        projectDir,
        ffprobePath,
        signal,
      });
      return { shot, confirmedTake, previewTake, speechTake, win, timing };
    },
  );

  let rawCursorSec = 0;
  for (let i = 0; i < preparedShots.length; i += 1) {
    const { shot, confirmedTake, previewTake, speechTake, win, timing } = preparedShots[i]!;
    const effDur = timing.renderDurationSec;
    const rawStartSec = Number(rawCursorSec.toFixed(3));
    const rawEndSec = Number((rawCursorSec + effDur).toFixed(3));
    const effectiveColorGrade = resolveEffectiveColorGrade(episodeColorGrade, shot.colorGradePreset);

    shots.push({
      index: i + 1,
      shot,
      confirmedTake,
      previewTake,
      speechTake,
      win,
      renderDurationSec: effDur,
      spokenDurationSec: timing.spokenDurationSec,
      effectiveColorGrade,
      rawStartSec,
      rawEndSec,
      recordStartSec: rawStartSec,
      recordEndSec: rawEndSec,
      outgoingTransition: null,
    });
    shotWindows.push({
      shotId: shot.id,
      shotIndex: i + 1,
      shotTitle: shot.title,
      startSec: rawStartSec,
      endSec: rawEndSec,
    });
    if (win.freezeTailSec > 0.05) {
      taggedFreezeIntervals.push({
        shotId: shot.id,
        start: Number((rawStartSec + win.activePlaybackSec).toFixed(3)),
        // Speech-preserving padding beyond the authored tail is not an intentional freeze.
        end: Number((rawStartSec + win.effectiveDurationSec).toFixed(3)),
      });
    }
    cues.push(...buildShotSubtitleCues(shot, rawStartSec, rawEndSec, speechTake));
    dialogueIntervals.push(
      ...buildShotDialogueDuckIntervals(shot, rawStartSec, rawEndSec, timing.spokenDurationSec),
    );
    rawCursorSec = Number((rawCursorSec + effDur).toFixed(3));
  }

  const seamTransitions = params.seamTransitions ?? buildEpisodeSeamTransitions(epShots);
  const perSeamReductionSec = new Array<number>(Math.max(0, shots.length - 1)).fill(0);
  let totalReductionSec = 0;

  for (let i = 0; i < shots.length - 1; i += 1) {
    const spec = seamTransitions[i];
    if (!spec || spec.type === "cut") continue;
    const clamped = clampSeamTransitionSpec(spec);
    if (clamped.type === "cut") continue;
    const durA = Math.max(0.5, shots[i]!.renderDurationSec);
    const durB = Math.max(0.5, shots[i + 1]!.renderDurationSec);
    // Match `renderLocalizedSeamTransition` duration clamp AND guarantee Clip B also has handle room
    const maxSafeDissolve =
      clamped.type === "dissolve"
        ? Math.max(0.3, Math.min(durA - 0.1, durB - 0.1))
        : Math.max(0.3, durA - 0.1);
    const vDur = Number(Math.min(clamped.videoDurationSec, maxSafeDissolve).toFixed(2));
    const reduction = clamped.type === "dissolve" ? vDur : 0;
    perSeamReductionSec[i] = reduction;
    totalReductionSec = Number((totalReductionSec + reduction).toFixed(3));
    shots[i]!.outgoingTransition = {
      type: clamped.type,
      durationSec: vDur,
      overlapReductionSec: reduction,
      audioCrossfadeMs: clamped.type === "dissolve" ? Math.round(vDur * 1000) : clamped.audioCrossfadeMs,
    };
  }

  const exemptFreezeIntervals = shiftIntervalsByShotReductions(
    taggedFreezeIntervals,
    shotWindows,
    perSeamReductionSec,
  );
  if (totalReductionSec > 0) {
    realignTimelineAfterTransitions({
      shotWindows,
      cues,
      dialogueIntervals,
      perSeamReductionSec,
    });
  }
  for (let i = 0; i < shots.length; i += 1) {
    shots[i]!.recordStartSec = shotWindows[i]!.startSec;
    shots[i]!.recordEndSec = shotWindows[i]!.endSec;
  }

  const totalDurationSec =
    shots.length > 0
      ? Math.max(0.2, Number((rawCursorSec - totalReductionSec).toFixed(3)))
      : 0;

  // Authoritative episode-global SRT track (already in finalized episode coordinates):
  // preserves cross-shot continuous cues without splitting, replaying, or double-shifting.
  const epTrackCues = resolveEpisodeSubtitleTrackCues({ subtitleCues: effectiveEpisodeSubtitleCues(workspace, episodeId) }, totalDurationSec);
  const finalCues = epTrackCues.length > 0 ? epTrackCues : cues;
  if (epTrackCues.length > 0) {
    for (const c of epTrackCues) {
      dialogueIntervals.push({ start: c.start, end: c.end });
    }
  }

  return {
    episodeId,
    episodeColorGrade,
    shots,
    seamTransitions,
    perSeamReductionSec,
    totalReductionSec,
    rawTotalDurationSec: rawCursorSec,
    totalDurationSec,
    shotWindows,
    cues: finalCues,
    dialogueIntervals,
    exemptFreezeIntervals,
  };
}
