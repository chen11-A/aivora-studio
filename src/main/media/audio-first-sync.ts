import { createHash } from "node:crypto";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import { isAmbientOnlyPreservedAudioTake } from "../../shared/speech-selection";
import { isEpisodeFrozen } from "../../shared/rework-impact";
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
  speechTakeId: string;
  timingBasis?: string;
  visualTakeId: string | null;
  visualDurationSec: number | null;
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
  shotId?: string;
  dryRun?: boolean;
  expectedTimingBasis?: string;
  expectedShotUpdatedAt?: string;
  expectedSpeechTakeId?: string;
  expectedSpeechDurationSec?: number;
  expectedVisualTakeId?: string | null;
  expectedVisualDurationSec?: number | null;
}): AudioFirstSyncResult {
  const leadPad = Math.max(0, Math.min(2.0, params.leadPadSec ?? 0));
  const tailPad = Math.max(0.1, Math.min(2.5, params.tailPadSec ?? 0.35));
  const ws = params.projects.openProject(params.projectId);
  const epShots = ws.shots
    .filter((s) => s.episodeId === params.episodeId && (!params.shotId || s.id === params.shotId))
    .sort((a, b) => a.orderIndex - b.orderIndex);
  if (params.shotId && epShots.length !== 1) return { ok: false, updatedCount: 0, skippedUnvoicedCount: 0, changes: [], message: "目标镜头不存在或不属于该集" };

  const changes: AudioFirstSyncShotResult[] = [];
  let skippedUnvoicedCount = 0;

  for (const shot of epShots) {
    const speechTake = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take;
    const speechDur = speechTake?.durationSec == null ? null : Math.max(0,
      Math.min(speechTake.durationSec, shot.speechTrimEndSec ?? speechTake.durationSec) - (shot.speechOffsetSec ?? 0));
    const activeVisual = resolveActiveVisualTake(shot, ws.takes);
    const videoDur = activeVisual?.kind === "video" ? (activeVisual.durationSec ?? null) : null;
    if (params.expectedShotUpdatedAt !== undefined && (shot.updatedAt !== params.expectedShotUpdatedAt || speechTake?.id !== params.expectedSpeechTakeId || speechDur !== params.expectedSpeechDurationSec || (activeVisual?.id ?? null) !== params.expectedVisualTakeId || videoDur !== params.expectedVisualDurationSec))
      return { ok: false, updatedCount: 0, skippedUnvoicedCount: 0, changes: [], message: "镜头或声音版本已变化，请重新预览对齐。" };
    if (shot.locked || ws.readOnlyReason || isEpisodeFrozen(ws, shot.episodeId) || shot.trimInSec ||
        (shot.trimOutSec && Math.abs(shot.trimOutSec - shot.durationSec) > 0.05) ||
        (shot.playbackRate ?? 1) !== 1 || shot.freezeTailSec) {
      if (params.shotId) throw new Error("本镜已锁定、签核或手动处理时长，请先核对时间轴。");
      continue;
    }
    if (!speechTake || !speechDur || speechDur <= 0.1 || isAmbientOnlyPreservedAudioTake(speechTake)) {
      if (params.shotId) throw new Error("没有可用于定长的已采用对白。原生对白随原片，请在时间轴核对。");
      skippedUnvoicedCount += 1;
      continue;
    }
    if (speechDur + leadPad > 30) {
      if (params.shotId) throw new Error("本段声音超过单镜长度上限，请先拆句或调整裁点。");
      continue;
    }
    const targetSec = computeAnimaticTargetDurationSec({
      speechDurationSec: speechDur,
      speechOffsetSec: leadPad,
      tailPadSec: tailPad,
    });
    const nextDur = params.onlyExpand ? Math.max(shot.durationSec, targetSec) : targetSec;

    const shouldAutoTrimVideo =
      videoDur !== null &&
      videoDur > nextDur + 0.15 &&
      shot.trimInSec <= 0.01 &&
      (shot.trimOutSec <= 0.01 || Math.abs(shot.trimOutSec - shot.durationSec) <= 0.05);

    const durChanged = Math.abs(nextDur - shot.durationSec) >= 0.05;
    if (!durChanged && !shouldAutoTrimVideo) continue;

    let timingBasis: string | undefined;
    if (params.shotId) {
      const audio = hashConfinedFile(ws.dirPath, speechTake.mediaPath);
      const visual = activeVisual && hashConfinedFile(ws.dirPath, activeVisual.mediaPath);
      if (!audio || (activeVisual && !visual)) throw new Error("无法读取本镜媒体，请检查文件。");
      timingBasis = createHash("sha256").update(JSON.stringify([ws.project.id, shot, audio, visual,
        speechTake.id, activeVisual?.id, speechDur, nextDur, shouldAutoTrimVideo])).digest("hex");
      if (params.expectedTimingBasis !== undefined && params.expectedTimingBasis !== timingBasis)
        throw new Error("本镜媒体或时长已变化，请重新预览。");
    }
    if (!params.dryRun) params.projects.updateShot({
      projectId: params.projectId,
      shotId: shot.id,
      durationSec: nextDur,
      ...(shouldAutoTrimVideo ? { trimOutSec: nextDur } : {}),
    });
    changes.push({
      timingBasis,
      shotId: shot.id,
      title: shot.title,
      oldDurationSec: shot.durationSec,
      newDurationSec: nextDur,
      speechDurationSec: speechDur,
      speechTakeId: speechTake.id,
      visualTakeId: activeVisual?.id ?? null,
      visualDurationSec: videoDur,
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
        ? `${params.dryRun ? "将" : "已"}按真实配音时长定拍同步 ${changes.length} 个镜头（含尾音气口留白与防雕像自动出点）`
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
