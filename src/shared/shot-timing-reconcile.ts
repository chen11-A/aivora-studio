import type { resolveShotTrimWindow } from "./media-selection";
import type { ShotTimedCue, SubtitleAlignmentStatus } from "./types/domain";

export type ShotTimingAttachments = {
  speechOffsetSec: number;
  speechTrimEndSec: number | null;
  dialogueCues: ShotTimedCue[];
  subtitleAlignmentStatus: SubtitleAlignmentStatus;
  actionSfxCues: Array<{ id: string; kind: string; offsetSec: number; volumeDb?: number }>;
  overlayCard: {
    preset: string;
    title: string;
    subtitle: string;
    accentColor: string;
    startSec: number;
    durationSec: number;
  } | null;
};

/**
 * Reconciles shot-local time attachments (`dialogueCues`, `actionSfxCues`, `overlayCard`, and
 * split-window `speechOffsetSec`) whenever a shot's trim window or `playbackRate` changes,
 * preventing out-of-bounds 50ms cue crams or silent audio-subtitle drift.
 */
export function reconcileShotTimingOnUpdate(input: {
  prevWin: ReturnType<typeof resolveShotTrimWindow>;
  nextWin: ReturnType<typeof resolveShotTrimWindow>;
  attachments: ShotTimingAttachments;
  explicitOverrides: {
    speechOffsetSec?: boolean;
    dialogueCues?: boolean;
    subtitleAlignmentStatus?: boolean;
    actionSfxCues?: boolean;
    overlayCard?: boolean;
  };
}): ShotTimingAttachments {
  const { prevWin, nextWin, attachments, explicitOverrides } = input;
  const deltaSourceIn = Number((nextWin.trimInSec - prevWin.trimInSec).toFixed(3));
  const deltaTimelineIn = Number((deltaSourceIn / prevWin.playbackRate).toFixed(3));
  const speedScale = prevWin.playbackRate / nextWin.playbackRate;
  const maxDur = nextWin.effectiveDurationSec;

  // Keep split/windowed speech synced when left trim shifts
  let speechOffsetSec = attachments.speechOffsetSec;
  const isWindowedSpeech =
    attachments.speechOffsetSec > 0.001 || attachments.speechTrimEndSec !== null;
  if (!explicitOverrides.speechOffsetSec && isWindowedSpeech && Math.abs(deltaTimelineIn) >= 0.01) {
    speechOffsetSec = Number(Math.max(0, attachments.speechOffsetSec + deltaTimelineIn).toFixed(3));
    if (attachments.speechTrimEndSec !== null && speechOffsetSec >= attachments.speechTrimEndSec - 0.05) {
      speechOffsetSec = Number(Math.max(0, attachments.speechTrimEndSec - 0.1).toFixed(3));
    }
  }

  // Re-anchor & bound timed subtitle cues (standalone speech plays at 1x, so shift by -deltaTimelineIn only)
  let dialogueCues = attachments.dialogueCues;
  let subtitleAlignmentStatus = attachments.subtitleAlignmentStatus;
  if (!explicitOverrides.dialogueCues && dialogueCues.length > 0) {
    let wasClippedOrDropped = false;
    const nextCues: ShotTimedCue[] = [];
    for (const cue of dialogueCues) {
      const shiftedStart = Number((cue.startSec - deltaTimelineIn).toFixed(3));
      const shiftedEnd = Number((cue.endSec - deltaTimelineIn).toFixed(3));
      if (shiftedEnd <= 0.04 || shiftedStart >= maxDur - 0.04) {
        wasClippedOrDropped = true;
        continue;
      }
      const clampedStart = Number(Math.max(0, shiftedStart).toFixed(3));
      const clampedEnd = Number(Math.min(maxDur, shiftedEnd).toFixed(3));
      if (clampedStart > shiftedStart + 0.05 || clampedEnd < shiftedEnd - 0.05) {
        wasClippedOrDropped = true;
      }
      if (clampedEnd - clampedStart >= 0.05) {
        nextCues.push({ startSec: clampedStart, endSec: clampedEnd, text: cue.text });
      } else {
        wasClippedOrDropped = true;
      }
    }
    dialogueCues = nextCues;
    if (wasClippedOrDropped && !explicitOverrides.subtitleAlignmentStatus) {
      subtitleAlignmentStatus = "needs_review";
    }
  }

  // Re-anchor & rescale action SFX cues (tied to visual frames in the video)
  let actionSfxCues = attachments.actionSfxCues;
  if (!explicitOverrides.actionSfxCues && actionSfxCues.length > 0) {
    actionSfxCues = actionSfxCues
      .map((c) => {
        const shifted = (c.offsetSec - deltaTimelineIn) * speedScale;
        const offsetSec = Number(shifted.toFixed(3));
        if (offsetSec < 0 || offsetSec > 30 || offsetSec >= maxDur)
          throw Error("这次剪辑会将动作音效移出可用范围，请先调整或移除音效。");
        return { ...c, offsetSec };
      });
  }

  // Re-anchor & clamp 2D overlay card cleanly
  let overlayCard = attachments.overlayCard;
  if (!explicitOverrides.overlayCard && overlayCard) {
    const shiftedStart = Number((overlayCard.startSec - deltaTimelineIn).toFixed(2));
    const shiftedEnd = Number((shiftedStart + overlayCard.durationSec).toFixed(2));
    if (shiftedEnd <= 0.1 || shiftedStart >= maxDur - 0.1) {
      overlayCard = null;
    } else {
      const clampedStart = Number(Math.max(0, shiftedStart).toFixed(2));
      const clampedDur = Number(
        Math.max(0.4, Math.min(overlayCard.durationSec, maxDur - clampedStart)).toFixed(2),
      );
      overlayCard = { ...overlayCard, startSec: clampedStart, durationSec: clampedDur };
    }
  }

  return {
    speechOffsetSec,
    speechTrimEndSec: attachments.speechTrimEndSec,
    dialogueCues,
    subtitleAlignmentStatus,
    actionSfxCues,
    overlayCard,
  };
}
