import { recordVideoAudio } from "./video-audio-evidence";
import { guardEpisodeEdit, guardShotEdit } from "./frozen-edit";
import { randomUUID } from "node:crypto";
import { isRhythmPath, resolveShotTrimWindow } from "../../shared/media-selection";
import { reconcileShotTimingOnUpdate } from "../../shared/shot-timing-reconcile";
import { renumberShotTitleOrdinal } from "../../shared/shot-title-ordinal";
import {
  UpdateShotInputSchema,
  type Shot,
  type ShotTimedCue,
  type TakeKind,
  type UpdateShotInput,
} from "../../shared/types/domain";
import { videoAdoptionTiming } from "./video-adoption-timing";
import { assertShotSpeakerReferences } from "../speaker-references";
import { remapEpisodeBgmCuesInDb } from "./bgm-cues-store";
import { writeCinematicFrameSvg } from "./demo-seed";
import { resolvePersistedShotSeamColumns } from "./shot-seam-storage";
import type { SqliteDriver } from "./sqlite-driver";
import { markDependentDownstreamSeamsNeedsReview } from "./upstream-seam-invalidation";
import { persistShotV3FieldsInDb } from "./v3-row-parsers";
import { ensureShotScene } from "./shot-scene-validation";
import { assertShotUnlocked, assertShotUpdateAllowedWhenLocked } from "./shot-lock-ops";
import { assertStoredTakeCoverage } from "./assert-take-coverage";
import { guardRepairAdoption } from "./repair-adoption";
import { assertCandidateReviewAllowsSelection } from "./candidate-video-reviews";
function takeColumn(kind: TakeKind): string {
  if (kind === "image") return "selected_image_take_id";
  if (kind === "video") return "selected_video_take_id";
  return "selected_speech_take_id";
}
/**
 * Re-normalizes `order_index` (0..N-1) and synchronizes auto-generated `镜 XX · ...` title
 * prefixes for every shot in an episode so insertions, moves, deletes, splits, and duplicates
 * never produce duplicate or out-of-sync shot numbers. Custom titles without `镜 XX` are untouched.
 */
export function syncEpisodeShotOrdinalsInDb(db: SqliteDriver, episodeId: string): void {
  const rows = db.all<{ id: string; order_index: number; title: string }>(
    `SELECT id, order_index, title FROM shots WHERE episode_id = ? ORDER BY order_index ASC, id ASC`,
    episodeId,
  );
  rows.forEach((row, idx) => {
    const nextTitle = renumberShotTitleOrdinal(row.title, idx + 1);
    if (row.order_index !== idx || nextTitle !== row.title) {
      db.run(`UPDATE shots SET order_index = ?, title = ? WHERE id = ?`, idx, nextTitle, row.id);
    }
  });
}
export function createShotInDb(
  db: SqliteDriver,
  input: { projectId: string; episodeId: string; sceneId: string; beforeShotId?: string | null },
): Shot {
  const now = new Date().toISOString();
  const existing = db.all<{ id: string; scene_id: string }>(
    `SELECT id, scene_id FROM shots WHERE episode_id = ? ORDER BY order_index ASC, id ASC`,
    input.episodeId,
  );
  const id = `sh_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const targetIdx = input.beforeShotId
    ? existing.findIndex((s) => s.id === input.beforeShotId)
    : -1;
  const insertIdx = targetIdx >= 0 ? targetIdx : existing.length;
  const requestedSceneId = targetIdx >= 0 ? existing[targetIdx]!.scene_id : input.sceneId;
  const sceneId = requestedSceneId || `sc_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const title = `镜 ${String(insertIdx + 1).padStart(2, "0")} · 新镜头`;
  db.transaction(() => {
    guardEpisodeEdit(db, input.projectId, input.episodeId);
    ensureShotScene(db, input, sceneId, !requestedSceneId);
    for (let i = existing.length - 1; i >= insertIdx; i -= 1) {
      db.run(`UPDATE shots SET order_index = ? WHERE id = ?`, i + 1, existing[i]!.id);
    }
    db.run(
      `INSERT INTO shots (id, scene_id, episode_id, order_index, title, scale, camera_move, duration_sec, visual_prompt, updated_at)
       VALUES (?, ?, ?, ?, ?, '中景', '固定', 3, '', ?)`,
      id, sceneId, input.episodeId, insertIdx, title, now,
    );
    syncEpisodeShotOrdinalsInDb(db, input.episodeId);
    remapEpisodeBgmCuesInDb(db, input.episodeId, { kind: "insert", shotIndex: insertIdx, newShotCount: existing.length + 1 });
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });
  return {
    id, sceneId, episodeId: input.episodeId, orderIndex: insertIdx, title,
    scale: "中景", cameraMove: "固定", durationSec: 3, trimInSec: 0, trimOutSec: 0,
    visualPrompt: "", negativePrompt: "", dialogue: "", speechStyle: "", speaker: "",
    speakerAssetId: null, speakerStatus: "none", subtitle: "", sourceSpan: null,
    keyBeat: false, keyBeatReason: "", videoPlanMode: "paid_video", characterAssetIds: [],
    selectedImageTakeId: null, selectedVideoTakeId: null, selectedSpeechTakeId: null, updatedAt: now,
  };
}
export function moveShotInDb(
  db: SqliteDriver,
  input: { projectId: string; shotId: string; direction: "up" | "down" },
): void {
  const row = db.get<{ episode_id: string }>(`SELECT episode_id FROM shots WHERE id = ?`, input.shotId);
  if (!row) throw new Error("镜头不存在");
  const list = db.all<{ id: string }>(
    `SELECT id FROM shots WHERE episode_id = ? ORDER BY order_index ASC, id ASC`,
    row.episode_id,
  );
  const idx = list.findIndex((s) => s.id === input.shotId);
  const swapIdx = input.direction === "up" ? idx - 1 : idx + 1;
  if (idx < 0 || swapIdx < 0 || swapIdx >= list.length) return;
  const temp = list[idx]!;
  list[idx] = list[swapIdx]!;
  list[swapIdx] = temp;
  const now = new Date().toISOString();
  db.transaction(() => {
    guardShotEdit(db, input.projectId, input.shotId);
    list.forEach((item, i) => {
      db.run(`UPDATE shots SET order_index = ? WHERE id = ?`, i, item.id);
    });
    syncEpisodeShotOrdinalsInDb(db, row.episode_id);
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });
}
export function deleteShotInDb(
  db: SqliteDriver,
  input: { projectId: string; shotId: string },
): void {
  const row = db.get<{ episode_id: string }>(`SELECT episode_id FROM shots WHERE id = ?`, input.shotId);
  if (!row) throw new Error("镜头不存在");
  assertShotUnlocked(db, input.shotId, "删除镜头");
  const list = db.all<{ id: string }>(
    `SELECT id FROM shots WHERE episode_id = ? ORDER BY order_index ASC, id ASC`,
    row.episode_id,
  );
  if (list.length <= 1) {
    throw new Error("当前分集至少需保留 1 个镜头");
  }
  const delIdx = list.findIndex((s) => s.id === input.shotId);
  const remaining = list.filter((s) => s.id !== input.shotId);
  const now = new Date().toISOString();
  db.transaction(() => {
    guardShotEdit(db, input.projectId, input.shotId);
    db.run(`DELETE FROM shots WHERE id = ?`, input.shotId);
    remaining.forEach((item, i) => {
      db.run(`UPDATE shots SET order_index = ? WHERE id = ?`, i, item.id);
    });
    syncEpisodeShotOrdinalsInDb(db, row.episode_id);
    if (delIdx >= 0) {
      remapEpisodeBgmCuesInDb(db, row.episode_id, { kind: "delete", shotIndex: delIdx, newShotCount: remaining.length });
    }
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });
}
export function updateShotInDb(db: SqliteDriver, rawInput: UpdateShotInput): string {
  const input = UpdateShotInputSchema.parse(rawInput);
  const now = new Date().toISOString();
  const row = db.get<Record<string, unknown>>(`SELECT * FROM shots WHERE id = ?`, input.shotId);
  if (!row) throw new Error("镜头不存在");
  assertShotUpdateAllowedWhenLocked(row, input);
  if (input.selectedImageTakeId && isRhythmPath(db.get<{ media_path: string }>("SELECT media_path FROM takes WHERE id=?", input.selectedImageTakeId)?.media_path))
    throw new Error("本地节奏占位只能预演，不能设为首帧。");
  const nextTrimIn = input.trimInSec !== undefined ? input.trimInSec : Number(row.trim_in_sec ?? 0);
  const nextTrimOut = input.trimOutSec !== undefined ? input.trimOutSec : Number(row.trim_out_sec ?? 0);
  const isSplitSubClip = nextTrimIn > 0 && nextTrimOut > nextTrimIn + 0.05;
  const effectiveTrimOut =
    input.durationSec !== undefined && input.trimOutSec === undefined
      ? isSplitSubClip ? Number((nextTrimIn + input.durationSec).toFixed(3)) : 0
      : nextTrimOut;
  // A performance-sheet or metadata save must preserve an explicit shot length even when the source cut is shorter.
  const editingTrim = input.trimInSec !== undefined || input.trimOutSec !== undefined;
  const nextDuration =
    input.durationSec !== undefined
      ? input.durationSec
      : editingTrim && effectiveTrimOut > nextTrimIn + 0.2
        ? Number((effectiveTrimOut - nextTrimIn).toFixed(2))
        : Number(row.duration_sec ?? 3);
  const nextCharIdsJson =
    input.characterAssetIds !== undefined
      ? JSON.stringify(input.characterAssetIds)
      : String(row.character_asset_ids_json ?? "[]");
  const nextPropIdsJson =
    input.propAssetIds !== undefined
      ? JSON.stringify(input.propAssetIds)
      : String(row.prop_asset_ids_json ?? "[]");
  const nextReqRefIdsJson =
    input.requiredRefAssetIds !== undefined
      ? JSON.stringify(input.requiredRefAssetIds)
      : String(row.required_ref_asset_ids_json ?? "[]");
  const nextDialogue = input.dialogue ?? String(row.dialogue ?? "");
  const nextSpeaker = input.speaker ?? String(row.speaker ?? "");
  const nextSpeakerAssetId =
    input.speakerAssetId !== undefined
      ? input.speakerAssetId
      : input.speaker !== undefined && !input.speaker.trim()
        ? null
        : ((row.speaker_asset_id as string | null) ?? null);
  let nextSpeakerStatus = input.speakerStatus ?? String(row.speaker_status ?? "none");
  if (
    input.speakerStatus === undefined &&
    (input.speaker !== undefined ||
      input.speakerAssetId !== undefined ||
      input.dialogue !== undefined)
  ) {
    if (!nextDialogue.trim()) {
      nextSpeakerStatus = nextSpeaker.trim() || nextSpeakerAssetId ? "confirmed" : "none";
    } else if (nextSpeaker.trim() || nextSpeakerAssetId) {
      nextSpeakerStatus = "confirmed";
    } else {
      nextSpeakerStatus = "unconfirmed";
    }
  }
  const nextSourceSpanJson =
    input.sourceSpan !== undefined
      ? input.sourceSpan
        ? JSON.stringify(input.sourceSpan)
        : null
      : ((row.source_span_json as string | null) ?? null);
  const nextKeyBeat =
    input.keyBeat !== undefined ? (input.keyBeat ? 1 : 0) : Number(row.key_beat ?? 0);
  const nextKeyBeatReason = input.keyBeatReason ?? String(row.key_beat_reason ?? "");
  const nextVideoPlanMode = input.videoPlanMode ?? String(row.video_plan_mode ?? "paid_video");
  const sanitizeAssetRel = (val: string | null | undefined): string | null => {
    if (!val) return null;
    const norm = val.trim().replaceAll("\\", "/");
    if (isRhythmPath(norm)) throw new Error("节奏占位不能作为镜头参考。");
    if (!norm.startsWith("assets/") || norm.includes("..") || /^[a-zA-Z]:/.test(norm)) {
      throw new Error("镜头辅助素材路径必须位于当前工程 assets/ 目录内");
    }
    return norm;
  };
  const rawMode = input.videoGenMode ?? String(row.video_gen_mode ?? "first_frame");
  const nextVideoGenMode =
    rawMode === "first_last" || rawMode === "multimodal_ref" ? rawMode : "first_frame";
  const nextEndFramePath =
    input.endFrameMediaPath !== undefined
      ? sanitizeAssetRel(input.endFrameMediaPath)
      : ((row.end_frame_media_path as string | null) ?? null);
  const nextRefVideoPath =
    input.referenceVideoPath !== undefined
      ? sanitizeAssetRel(input.referenceVideoPath)
      : ((row.reference_video_path as string | null) ?? null);
  const nextNativeAudio =
    input.nativeAudioEnabled !== undefined
      ? (input.nativeAudioEnabled ? 1 : 0)
      : row.native_audio_enabled === undefined ? 1 : Number(row.native_audio_enabled);
  const nextPreservedNativeAudioJson =
    input.preservedNativeAudio !== undefined
      ? input.preservedNativeAudio
        ? JSON.stringify({ ...input.preservedNativeAudio, mediaPath: sanitizeAssetRel(input.preservedNativeAudio.mediaPath)! })
        : null
      : input.nativeAudioEnabled === true ? null : ((row.preserved_native_audio_json as string | null) ?? null);
  const rawSeam = input.seamTransitionType ?? String(row.seam_transition_type ?? "cut");
  const nextSeamType = rawSeam === "tail_match" || rawSeam === "dissolve" || rawSeam === "dip_to_black" ? rawSeam : "cut";
  const rawSeamSec = input.seamTransitionSec !== undefined ? input.seamTransitionSec : Number(row.seam_transition_sec ?? 0.4);
  const nextSeamSec = Number(Math.max(0.3, Math.min(0.8, Number.isFinite(rawSeamSec) ? rawSeamSec : 0.4)).toFixed(2));
  const rawJcut = input.audioJcutSec !== undefined ? input.audioJcutSec : Number(row.audio_jcut_sec ?? 0);
  const nextAudioJcut = Number(Math.max(-0.8, Math.min(0.8, Number.isFinite(rawJcut) ? rawJcut : 0)).toFixed(2));
  const rawSfx = input.seamSfxType ?? String(row.seam_sfx_type ?? "none");
  const nextSeamSfxType = rawSfx === "whoosh" || rawSfx === "hit" || rawSfx === "riser" || rawSfx === "chime" ? rawSfx : "none";
  const rawSfxVol = input.seamSfxVolumeDb !== undefined ? input.seamSfxVolumeDb : Number(row.seam_sfx_volume_db ?? -10);
  const nextSeamSfxVol = Number(Math.max(-30, Math.min(0, Number.isFinite(rawSfxVol) ? rawSfxVol : -10)).toFixed(1));
  const seamCols = resolvePersistedShotSeamColumns({
    row, inputPerformanceSheet: input.performanceSheet, inputContinuityPlan: input.continuityPlan,
    inputSeamState: input.seamState, inputAudioMode: input.audioMode,
  });
  const nextPerfSheetJson = seamCols.performanceSheetJson;
  const nextSpatialBlockingJson =
    input.spatialBlocking !== undefined
      ? input.spatialBlocking
        ? JSON.stringify({
            ...input.spatialBlocking,
            bakedRefVideoPath: sanitizeAssetRel(input.spatialBlocking.bakedRefVideoPath),
            bakedFirstFramePath: sanitizeAssetRel(input.spatialBlocking.bakedFirstFramePath),
            bakedLastFramePath: sanitizeAssetRel(input.spatialBlocking.bakedLastFramePath),
          })
        : null
      : ((row.spatial_blocking_json as string | null) ?? null);
  const nextActionSfxJson = input.actionSfxCues !== undefined ? JSON.stringify(input.actionSfxCues) : String(row.action_sfx_json ?? "[]");
  const nextOverlayCardJson = input.overlayCard !== undefined ? (input.overlayCard ? JSON.stringify(input.overlayCard) : null) : ((row.overlay_card_json as string | null) ?? null);
  const rawRate = input.playbackRate !== undefined ? input.playbackRate : Number(row.playback_rate ?? 1);
  const nextPlaybackRate = Number(Math.max(0.5, Math.min(2, Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1)).toFixed(2));
  const rawFreeze = input.freezeTailSec !== undefined ? input.freezeTailSec : Number(row.freeze_tail_sec ?? 0);
  const nextFreezeTailSec = Number(Math.max(0, Math.min(3, Number.isFinite(rawFreeze) ? rawFreeze : 0)).toFixed(2));
  const rawImpact = input.impactFx ?? String(row.impact_fx ?? "none");
  const nextImpactFx = rawImpact === "shake_light" || rawImpact === "shake_heavy" || rawImpact === "impact_flash" ? rawImpact : "none";
  const rawGrade = input.colorGradePreset ?? String(row.color_grade_preset ?? "inherit");
  const nextColorGrade =
    rawGrade === "none" || rawGrade === "noir_suspense" || rawGrade === "warm_ancient" ||
    rawGrade === "cyber_neon" || rawGrade === "vintage_film" || rawGrade === "bw_flashback"
      ? rawGrade
      : "inherit";
  const nextReframeJson =
    input.reframe !== undefined
      ? input.reframe
        ? JSON.stringify({
            zoom: Number(Math.max(1, Math.min(2.5, input.reframe.zoom)).toFixed(2)),
            panX: Number(Math.max(-1, Math.min(1, input.reframe.panX)).toFixed(2)),
            panY: Number(Math.max(-1, Math.min(1, input.reframe.panY)).toFixed(2)),
          })
        : null
      : ((row.reframe_json as string | null) ?? null);
  const prevWin = resolveShotTrimWindow({
    durationSec: Number(row.duration_sec ?? 3),
    trimInSec: Number(row.trim_in_sec ?? 0),
    trimOutSec: Number(row.trim_out_sec ?? 0),
    playbackRate: Number(row.playback_rate ?? 1),
    freezeTailSec: Number(row.freeze_tail_sec ?? 0),
  });
  const nextWin = resolveShotTrimWindow({
    durationSec: nextDuration,
    trimInSec: nextTrimIn,
    trimOutSec: effectiveTrimOut,
    playbackRate: nextPlaybackRate,
    freezeTailSec: nextFreezeTailSec,
  });
  const parseJson = <T,>(raw: unknown, fb: T): T => {
    if (!raw || typeof raw !== "string") return fb;
    try { return JSON.parse(raw) as T; } catch { return fb; }
  };
  let nextSpeechOffsetSec =
    input.speechOffsetSec !== undefined
      ? Number(Math.max(0, input.speechOffsetSec).toFixed(3))
      : Number(row.speech_offset_sec ?? 0);
  const nextSpeechTrimEndSec =
    input.speechTrimEndSec !== undefined
      ? input.speechTrimEndSec === null
        ? null
        : Number(Math.max(0, input.speechTrimEndSec).toFixed(3))
      : row.speech_trim_end_sec === null || row.speech_trim_end_sec === undefined
        ? null
        : Number(row.speech_trim_end_sec);
  const nextSubtitle = input.subtitle ?? String(row.subtitle ?? "");
  const subtitleEdited =
    (input.subtitle !== undefined && input.subtitle !== String(row.subtitle ?? "")) ||
    (input.dialogue !== undefined && input.dialogue !== String(row.dialogue ?? ""));
  let nextDialogueCuesJson =
    input.dialogueCues !== undefined
      ? input.dialogueCues.length > 0
        ? JSON.stringify(input.dialogueCues)
        : null
      : subtitleEdited
        ? null
        : ((row.dialogue_cues_json as string | null) ?? null);
  let nextSubtitleAlignStatus: "aligned" | "needs_review" =
    input.subtitleAlignmentStatus !== undefined
      ? input.subtitleAlignmentStatus
      : subtitleEdited || input.dialogueCues !== undefined
        ? "aligned"
        : String(row.subtitle_alignment_status ?? "aligned") === "needs_review"
          ? "needs_review"
          : "aligned";
  let finalActionSfxJson = nextActionSfxJson;
  let finalOverlayCardJson = nextOverlayCardJson;
  const timingChanged =
    Math.abs(nextWin.trimInSec - prevWin.trimInSec) >= 0.01 ||
    Math.abs(nextWin.effectiveDurationSec - prevWin.effectiveDurationSec) >= 0.01 ||
    Math.abs(nextWin.playbackRate - prevWin.playbackRate) >= 0.01;
  if (timingChanged) {
    const rec = reconcileShotTimingOnUpdate({
      prevWin,
      nextWin,
      attachments: {
        speechOffsetSec: nextSpeechOffsetSec,
        speechTrimEndSec: nextSpeechTrimEndSec,
        dialogueCues: parseJson<ShotTimedCue[]>(nextDialogueCuesJson, []),
        subtitleAlignmentStatus: nextSubtitleAlignStatus,
        actionSfxCues: parseJson(finalActionSfxJson, []),
        overlayCard: parseJson(finalOverlayCardJson, null),
      },
      explicitOverrides: {
        speechOffsetSec: input.speechOffsetSec !== undefined,
        dialogueCues: input.dialogueCues !== undefined,
        subtitleAlignmentStatus: input.subtitleAlignmentStatus !== undefined,
        actionSfxCues: input.actionSfxCues !== undefined,
        overlayCard: input.overlayCard !== undefined,
      },
    });
    nextSpeechOffsetSec = rec.speechOffsetSec;
    nextDialogueCuesJson = rec.dialogueCues.length > 0 ? JSON.stringify(rec.dialogueCues) : null;
    nextSubtitleAlignStatus = rec.subtitleAlignmentStatus;
    finalActionSfxJson = JSON.stringify(rec.actionSfxCues);
    finalOverlayCardJson = rec.overlayCard ? JSON.stringify(rec.overlayCard) : null;
  }

  db.transaction(() => {
    guardShotEdit(db, input.projectId, input.shotId);
    assertShotSpeakerReferences(db, input);
    if (input.selectedVideoTakeId && input.selectedVideoTakeId !== row.selected_video_take_id) {
      assertCandidateReviewAllowsSelection(db, input.shotId, input.selectedVideoTakeId);
      guardRepairAdoption(db, { ...input, takeId: input.selectedVideoTakeId });
    }
    db.run(
      `UPDATE shots SET title = ?, scale = ?, camera_move = ?, duration_sec = ?,
       trim_in_sec = ?, trim_out_sec = ?, speech_offset_sec = ?, speech_trim_end_sec = ?, visual_prompt = ?,
       negative_prompt = ?, dialogue = ?, speech_style = ?, speaker = ?, speaker_asset_id = ?, speaker_status = ?,
       subtitle = ?, dialogue_cues_json = ?, subtitle_alignment_status = ?, source_span_json = ?, key_beat = ?, key_beat_reason = ?, video_plan_mode = ?,
       video_gen_mode = ?, end_frame_media_path = ?, reference_video_path = ?, native_audio_enabled = ?, preserved_native_audio_json = ?,
       seam_transition_type = ?, seam_transition_sec = ?, audio_jcut_sec = ?,
       seam_sfx_type = ?, seam_sfx_volume_db = ?, action_sfx_json = ?, overlay_card_json = ?,
       playback_rate = ?, freeze_tail_sec = ?, impact_fx = ?, color_grade_preset = ?, reframe_json = ?,
       performance_sheet_json = ?, spatial_blocking_json = ?,
       character_asset_ids_json = ?, prop_asset_ids_json = ?, required_ref_asset_ids_json = ?,
       selected_image_take_id = ?, selected_video_take_id = ?, selected_speech_take_id = ?, updated_at = ?
       WHERE id = ?`,
      input.title ?? String(row.title), input.scale ?? String(row.scale), input.cameraMove ?? String(row.camera_move),
      nextDuration, nextTrimIn, effectiveTrimOut, nextSpeechOffsetSec, nextSpeechTrimEndSec,
      input.visualPrompt ?? String(row.visual_prompt ?? ""), input.negativePrompt ?? String(row.negative_prompt ?? ""),
      nextDialogue, input.speechStyle ?? String(row.speech_style ?? ""), nextSpeaker, nextSpeakerAssetId, nextSpeakerStatus,
      nextSubtitle, nextDialogueCuesJson, nextSubtitleAlignStatus, nextSourceSpanJson,
      nextKeyBeat, nextKeyBeatReason, nextVideoPlanMode, nextVideoGenMode,
      nextEndFramePath, nextRefVideoPath, nextNativeAudio, nextPreservedNativeAudioJson,
      nextSeamType, nextSeamSec, nextAudioJcut, nextSeamSfxType, nextSeamSfxVol,
      finalActionSfxJson, finalOverlayCardJson, nextPlaybackRate, nextFreezeTailSec,
      nextImpactFx, nextColorGrade, nextReframeJson, nextPerfSheetJson, nextSpatialBlockingJson,
      nextCharIdsJson, nextPropIdsJson, nextReqRefIdsJson,
      input.selectedImageTakeId !== undefined ? input.selectedImageTakeId : (row.selected_image_take_id as string | null),
      input.selectedVideoTakeId !== undefined ? input.selectedVideoTakeId : (row.selected_video_take_id as string | null),
      input.selectedSpeechTakeId !== undefined ? input.selectedSpeechTakeId : (row.selected_speech_take_id as string | null),
      now, input.shotId,
    );
    persistShotV3FieldsInDb(db, input.shotId, {
      locked: input.locked, frameCadence: input.frameCadence, visibleTextConstraint: input.visibleTextConstraint,
      dialogueTurns: input.dialogueTurns, assetVariantMap: input.assetVariantMap, modelOverride: input.modelOverride,
      continuityPlanJson: seamCols.continuityPlanJson, seamStateJson: seamCols.seamStateJson, audioMode: seamCols.audioMode,
    });
    const videoTakeChanged = input.selectedVideoTakeId !== undefined && input.selectedVideoTakeId !== (row.selected_video_take_id as string | null);
    const trimChanged = Math.abs(nextTrimIn - Number(row.trim_in_sec ?? 0)) > 0.05 || Math.abs(effectiveTrimOut - Number(row.trim_out_sec ?? 0)) > 0.05;
    if (videoTakeChanged || trimChanged) {
      markDependentDownstreamSeamsNeedsReview(db, {
        sourceShotId: input.shotId,
        reason: videoTakeChanged ? "上一镜已切换采用视频版本，当前接缝待复核" : "上一镜已调整实际采用裁切区间，当前接缝待复核",
        now,
      });
    }
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });
  return input.shotId;
}
export function selectTakeInDb(
  db: SqliteDriver,
  input: { projectId: string; shotId: string; takeId: string; kind: TakeKind; verifiedDurationSec?: number },
  prepared?: "preserved", audioProbe?: { digest: string; present: boolean },
): void {
  assertShotUnlocked(db, input.shotId, "切换采用版本");
  const exists = db.get<{ id: string; duration_sec: number | null; rejected: number; media_path: string }>(
    `SELECT id, duration_sec, rejected, media_path FROM takes WHERE id = ? AND shot_id = ? AND kind = ?`, input.takeId, input.shotId, input.kind,
  );
  if (!exists) throw new Error("指定的候选版本不存在或不属于当前镜头");
  if (isRhythmPath(exists.media_path)) throw new Error("本地节奏占位只能预演，不能采用。");
  if (exists.rejected) throw new Error("该候选已被拒绝，不能采用。");
  if (input.kind === "video") assertStoredTakeCoverage(db, input.shotId, exists.media_path, input.verifiedDurationSec ?? exists.duration_sec);
  const now = new Date().toISOString();
  const column = takeColumn(input.kind);
  db.transaction(() => {
    guardShotEdit(db, input.projectId, input.shotId);
    if (input.kind === "video") assertCandidateReviewAllowsSelection(db, input.shotId, input.takeId);
    if (input.kind === "video") guardRepairAdoption(db, input, prepared);
    if (audioProbe) recordVideoAudio(db, input.shotId, input.takeId, audioProbe);
    if (input.verifiedDurationSec !== undefined) db.run("UPDATE takes SET duration_sec = ? WHERE id = ? AND shot_id = ?", input.verifiedDurationSec, input.takeId, input.shotId);
    db.run(`UPDATE takes SET is_selected = 0 WHERE shot_id = ? AND kind = ?`, input.shotId, input.kind);
    db.run(`UPDATE takes SET is_selected = 1 WHERE id = ? AND shot_id = ?`, input.takeId, input.shotId);
    const autoTrim = input.kind === "video" && !prepared
      ? videoAdoptionTiming(db, input.shotId, input.verifiedDurationSec ?? exists.duration_sec)
      : null;
    if (autoTrim) db.run(`UPDATE shots SET ${column} = ?, duration_sec = ?, trim_out_sec = ?, updated_at = ? WHERE id = ?`, input.takeId, autoTrim.nextDurationSec, autoTrim.nextTrimOutSec, now, input.shotId);
    else db.run(`UPDATE shots SET ${column} = ?, updated_at = ? WHERE id = ?`, input.takeId, now, input.shotId);
    if (input.kind === "video" || input.kind === "image") {
      markDependentDownstreamSeamsNeedsReview(db, {
        sourceShotId: input.shotId,
        reason: input.kind === "video" ? "上一镜已切换采用视频版本，当前接缝待复核（未覆盖本镜任何已选素材）" : "上一镜已切换采用首帧版本，当前接缝待复核（未覆盖本镜任何已选素材）",
        now,
      });
    }
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });
}

export function addSyntheticTakeInDb(
  db: SqliteDriver,
  projectDir: string,
  input: { projectId: string; shotId: string; kind: TakeKind; label?: string },
): void {
  const now = new Date().toISOString();
  const proj = db.get<{ aspect_ratio: string }>(`SELECT aspect_ratio FROM projects WHERE id = ?`, input.projectId);
  const shot = db.get<{ title: string; visual_prompt: string }>(`SELECT title, visual_prompt FROM shots WHERE id = ?`, input.shotId);
  if (!shot) throw new Error("镜头不存在");
  const maxVer = db.get<{ v: number | null }>(`SELECT MAX(version_number) AS v FROM takes WHERE shot_id = ? AND kind = ?`, input.shotId, input.kind)?.v ?? 0;
  const nextVer = Number(maxVer) + 1;
  const palettes: Array<[string, string, string]> = [["#101827", "#1E3A5F", "#3B82F6"], ["#1D1916", "#45230C", "#F59E0B"], ["#111C1B", "#134E4A", "#10B981"]];
  const frame = writeCinematicFrameSvg(projectDir, {
    title: `${shot.title}（版本 ${nextVer}）`,
    subtitle: shot.visual_prompt.slice(0, 42) || "本地多版本候选画帧",
    tag: input.label || `版本 ${nextVer}`,
    palette: palettes[(nextVer - 1) % palettes.length]!,
    aspectRatio: proj?.aspect_ratio === "9:16" ? "9:16" : "16:9",
  });
  const takeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  db.transaction(() => {
    guardShotEdit(db, input.projectId, input.shotId);
    db.run(
      `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '阶段 1 本地候选', 0, ?)`,
      takeId, input.shotId, input.kind, nextVer, frame.mediaPath, frame.mediaSha256, shot.visual_prompt, now,
    );
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });
}
