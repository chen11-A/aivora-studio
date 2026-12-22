import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import { resolveActiveVisualTake } from "../../shared/media-selection";
import { resolveEffectiveSpeechTake } from "../../shared/speech-selection";
import { computeAnimaticTargetDurationSec } from "../jobs/animatic-timing";
import type { ProjectStore } from "../storage/project-store";

export type AudioFirstSyncShotResult = {
  shotId: string;
  title: string;
  oldDurationSec: number;
  newDurationSec: number;
  speechDurationSec: number;
  autoTrimmedOutSec?: number;
};

export type AudioFirstSyncResult = {
  ok: boolean;
  updatedCount: number;
  skippedUnvoicedCount: number;
  changes: AudioFirstSyncShotResult[];
  workspace?: ProjectWorkspace;
  message: string;
};

/**
 * Audio-First Batch Duration Sync (Animatic Timing):
 * Scans all shots in an episode that have a confirmed speech take with real probed duration,
 * updates `shots.durationSec` = ceilToTenth(offset + speechDur + tailPad) clamped [1.5, 30],
 * and if an over-long provider-bucketed video take is already selected without manual trim,
 * lands `trimOutSec` onto the speech-paced target to eliminate 2–4s frozen statue tails.
 */
export function syncEpisodeShotDurationsToSpeech(params: {
  projects: ProjectStore;
  projectId: string;
  episodeId: string;
  leadPadSec?: number;
  tailPadSec?: number;
  onlyExpand?: boolean;
}): AudioFirstSyncResult {
  const leadPad = Math.max(0, Math.min(2.0, params.leadPadSec ?? 0));
  const tailPad = Math.max(0.1, Math.min(2.5, params.tailPadSec ?? 0.35));
  const ws = params.projects.openProject(params.projectId);
  const epShots = ws.shots
    .filter((s) => s.episodeId === params.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);

  const changes: AudioFirstSyncShotResult[] = [];
  let skippedUnvoicedCount = 0;

  for (const shot of epShots) {
    const speechTake = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take;
    const speechDur = speechTake?.durationSec ?? null;
    if (!speechTake || !speechDur || speechDur <= 0.1) {
      skippedUnvoicedCount += 1;
      continue;
    }
    const targetSec = computeAnimaticTargetDurationSec({
      speechDurationSec: speechDur,
      speechOffsetSec: shot.speechOffsetSec ?? leadPad,
      tailPadSec: tailPad,
    });
    const nextDur = params.onlyExpand ? Math.max(shot.durationSec, targetSec) : targetSec;

    const activeVisual = resolveActiveVisualTake(shot, ws.takes);
    const videoDur = activeVisual?.kind === "video" ? (activeVisual.durationSec ?? null) : null;
    const shouldAutoTrimVideo =
      videoDur !== null &&
      videoDur > nextDur + 0.15 &&
      shot.trimInSec <= 0.01 &&
      (shot.trimOutSec <= 0.01 || Math.abs(shot.trimOutSec - shot.durationSec) <= 0.05);

    const durChanged = Math.abs(nextDur - shot.durationSec) >= 0.05;
    if (!durChanged && !shouldAutoTrimVideo) continue;

    params.projects.updateShot({
      projectId: params.projectId,
      shotId: shot.id,
      durationSec: nextDur,
      ...(shouldAutoTrimVideo ? { trimOutSec: nextDur } : {}),
    });
    changes.push({
      shotId: shot.id,
      title: shot.title,
      oldDurationSec: shot.durationSec,
      newDurationSec: nextDur,
      speechDurationSec: Number(speechDur.toFixed(2)),
      ...(shouldAutoTrimVideo ? { autoTrimmedOutSec: nextDur } : {}),
    });
  }

  return {
    ok: true,
    updatedCount: changes.length,
    skippedUnvoicedCount,
    changes,
    workspace: params.projects.openProject(params.projectId),
    message:
      changes.length > 0
        ? `已按真实配音时长定拍同步 ${changes.length} 个镜头（含尾音气口留白与防雕像自动出点）`
        : "所有已配音镜头时长均已匹配，无需调整",
  };
}

export type RadioCutCue = {
  shotId: string;
  title: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  speaker: string;
  dialogue: string;
  speechMediaPath: string | null;
  speechDurationSec: number | null;
  imageMediaPath: string | null;
};

/**
 * Builds an Audio-First "Radio Cut" animatic timeline for zero-cost episode pacing review
 * BEFORE calling paid video models.
 */
export function buildRadioCutAnimaticTimeline(ws: ProjectWorkspace, episodeId: string): {
  totalDurationSec: number;
  cues: RadioCutCue[];
} {
  const ordered: Shot[] = ws.shots
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  let cursor = 0;
  const cues: RadioCutCue[] = [];
  for (const shot of ordered) {
    const sp = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take;
    const img = shot.selectedImageTakeId
      ? ws.takes.find((t) => t.id === shot.selectedImageTakeId)
      : ws.takes.find((t) => t.shotId === shot.id && t.kind === "image" && t.isSelected);
    const dur = Math.max(0.5, shot.durationSec);
    cues.push({
      shotId: shot.id,
      title: shot.title,
      startSec: Number(cursor.toFixed(2)),
      endSec: Number((cursor + dur).toFixed(2)),
      durationSec: dur,
      speaker: shot.speaker,
      dialogue: shot.dialogue,
      speechMediaPath: sp?.mediaPath ?? null,
      speechDurationSec: sp?.durationSec ?? null,
      imageMediaPath: img?.mediaPath ?? null,
    });
    cursor += dur;
  }
  return { totalDurationSec: Number(cursor.toFixed(2)), cues };
}
