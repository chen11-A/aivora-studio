import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import { resolveEffectiveSpeechTake } from "../../shared/speech-selection";
import type { ProjectStore } from "../storage/project-store";

export type AudioFirstSyncShotResult = {
  shotId: string;
  title: string;
  oldDurationSec: number;
  newDurationSec: number;
  speechDurationSec: number;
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
 * Audio-First Batch Duration Sync:
 * Scans all shots in an episode that already have a confirmed speech take with real probed duration,
 * and updates `shots.durationSec` = ceil((speech + leadPad + tailPad) * 2) / 2 clamped [1.5, 30]
 * so downstream video generation never truncates dialogue or triggers FFmpeg `tpad` last-frame freeze.
 */
export function syncEpisodeShotDurationsToSpeech(params: {
  projects: ProjectStore;
  projectId: string;
  episodeId: string;
  leadPadSec?: number;
  tailPadSec?: number;
  onlyExpand?: boolean;
}): AudioFirstSyncResult {
  const leadPad = Math.max(0, Math.min(2.0, params.leadPadSec ?? 0.25));
  const tailPad = Math.max(0.15, Math.min(2.5, params.tailPadSec ?? 0.55));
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
    const rawTarget = (shot.speechOffsetSec ?? leadPad) + speechDur + tailPad;
    const rounded = Math.max(1.5, Math.min(30, Math.ceil(rawTarget * 2) / 2));
    if (params.onlyExpand && rounded <= shot.durationSec + 0.05) continue;
    if (Math.abs(rounded - shot.durationSec) < 0.05) continue;

    params.projects.updateShot({
      projectId: params.projectId,
      shotId: shot.id,
      durationSec: rounded,
    });
    changes.push({
      shotId: shot.id,
      title: shot.title,
      oldDurationSec: shot.durationSec,
      newDurationSec: rounded,
      speechDurationSec: Number(speechDur.toFixed(2)),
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
        ? `已按真实配音时长同步 ${changes.length} 个镜头时长（含气口留白），避免出片后末帧定格`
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
