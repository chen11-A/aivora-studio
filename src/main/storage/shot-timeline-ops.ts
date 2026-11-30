import { randomUUID } from "node:crypto";
import { buildSpeechSnapshot, parseSpeechSnapshot, resolveShotTrimWindow } from "../../shared/media-selection";
import type {
  SeamSfxKind,
  ShotActionSfx,
  ShotOverlayCard,
  ShotSeamType,
  SpeakerStatus,
} from "../../shared/types/domain";
import type { ShotSplitRestoreSnapshot } from "../../shared/types/v24-ipc";
import type { SqliteDriver } from "./sqlite-driver";

/**
 * Splits Chinese/English dialogue or subtitle text proportionally at `ratio` in (0, 1)
 * while preferring nearby punctuation or word boundaries so neither half loses content.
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

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function resolveSplitSpeakerStatus(
  text: string,
  speaker: string,
  speakerAssetId: string | null,
): SpeakerStatus {
  if (!text.trim()) return speaker.trim() || speakerAssetId ? "confirmed" : "none";
  return speaker.trim() || speakerAssetId ? "confirmed" : "unconfirmed";
}

/**
 * Atomically reorders all shots in an episode according to `orderedShotIds`.
 * Validates exact set equality so callers cannot drop or inject foreign shot IDs.
 */
export function reorderEpisodeShotsInDb(
  db: SqliteDriver,
  input: { projectId: string; episodeId: string; orderedShotIds: string[] },
): void {
  const existing = db.all<{ id: string }>(
    `SELECT id FROM shots WHERE episode_id = ? ORDER BY order_index ASC, id ASC`,
    input.episodeId,
  );
  if (existing.length === 0) throw new Error("当前分集没有可排序的镜头");
  const existingSet = new Set(existing.map((r) => r.id));
  if (
    input.orderedShotIds.length !== existing.length ||
    new Set(input.orderedShotIds).size !== existing.length ||
    input.orderedShotIds.some((id) => !existingSet.has(id))
  ) {
    throw new Error("重排镜头列表与当前分集镜头不匹配");
  }
  const now = new Date().toISOString();
  db.transaction(() => {
    input.orderedShotIds.forEach((shotId, idx) => {
      db.run(`UPDATE shots SET order_index = ?, updated_at = ? WHERE id = ?`, idx, now, shotId);
    });
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });
}

function cloneShotTakes(
  db: SqliteDriver,
  sourceShotId: string,
  targetShotId: string,
  opts: { includeSpeech: boolean; now: string },
): {
  selectedImageTakeId: string | null;
  selectedVideoTakeId: string | null;
  selectedSpeechTakeId: string | null;
} {
  const takes = db.all<Record<string, unknown>>(
    `SELECT * FROM takes WHERE shot_id = ? ORDER BY version_number ASC`,
    sourceShotId,
  );
  const idMap = new Map<string, string>();
  for (const tk of takes) {
    const kind = String(tk.kind);
    if (kind === "speech" && !opts.includeSpeech) continue;
    const newId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    idMap.set(String(tk.id), newId);
    db.run(
      `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, duration_sec, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      newId,
      targetShotId,
      kind,
      Number(tk.version_number ?? 1),
      String(tk.media_path),
      (tk.media_sha256 as string | null) ?? null,
      String(tk.prompt_snapshot ?? ""),
      String(tk.provider_info ?? ""),
      Number(tk.is_selected ?? 0),
      tk.duration_sec === null || tk.duration_sec === undefined ? null : Number(tk.duration_sec),
      opts.now,
    );
  }
  const srcRow = db.get<Record<string, unknown>>(
    `SELECT selected_image_take_id, selected_video_take_id, selected_speech_take_id FROM shots WHERE id = ?`,
    sourceShotId,
  );
  const mapOrNull = (v: unknown) => (v && idMap.has(String(v)) ? idMap.get(String(v))! : null);
  return {
    selectedImageTakeId: mapOrNull(srcRow?.selected_image_take_id),
    selectedVideoTakeId: mapOrNull(srcRow?.selected_video_take_id),
    selectedSpeechTakeId: opts.includeSpeech ? mapOrNull(srcRow?.selected_speech_take_id) : null,
  };
}

function insertClonedShotRow(
  db: SqliteDriver,
  row: Record<string, unknown>,
  overrides: {
    id: string;
    episodeId: string;
    orderIndex: number;
    title: string;
    durationSec: number;
    trimInSec: number;
    trimOutSec: number;
    speechOffsetSec: number;
    speechTrimEndSec: number | null;
    dialogue: string;
    subtitle: string;
    speakerStatus: string;
    keyBeat: number;
    keyBeatReason: string;
    seamTransitionType: string;
    seamTransitionSec: number;
    audioJcutSec: number;
    seamSfxType: string;
    seamSfxVolumeDb: number;
    actionSfxJson: string;
    overlayCardJson: string | null;
    performanceSheetJson: string | null;
    playbackRate: number;
    freezeTailSec: number;
    impactFx: string;
    now: string;
  },
): void {
  db.run(
    `INSERT INTO shots (
       id, scene_id, episode_id, order_index, title, scale, camera_move, duration_sec,
       trim_in_sec, trim_out_sec, speech_offset_sec, speech_trim_end_sec,
       visual_prompt, negative_prompt, dialogue, speaker,
       speaker_asset_id, speaker_status, subtitle, source_span_json, key_beat, key_beat_reason,
       video_plan_mode, video_gen_mode, end_frame_media_path, reference_video_path, native_audio_enabled,
       seam_transition_type, seam_transition_sec, audio_jcut_sec, seam_sfx_type, seam_sfx_volume_db,
       action_sfx_json, overlay_card_json, performance_sheet_json,
       playback_rate, freeze_tail_sec, impact_fx, color_grade_preset, reframe_json,
       character_asset_ids_json, prop_asset_ids_json, required_ref_asset_ids_json,
       selected_image_take_id, selected_video_take_id, selected_speech_take_id, updated_at
     ) VALUES (
       ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
       ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?
     )`,
    overrides.id, String(row.scene_id), overrides.episodeId, overrides.orderIndex, overrides.title,
    String(row.scale ?? "中景"), String(row.camera_move ?? "固定"), overrides.durationSec,
    overrides.trimInSec, overrides.trimOutSec, overrides.speechOffsetSec, overrides.speechTrimEndSec,
    String(row.visual_prompt ?? ""), String(row.negative_prompt ?? ""), overrides.dialogue,
    String(row.speaker ?? ""), (row.speaker_asset_id as string | null) ?? null, overrides.speakerStatus,
    overrides.subtitle, (row.source_span_json as string | null) ?? null, overrides.keyBeat,
    overrides.keyBeatReason, String(row.video_plan_mode ?? "paid_video"), String(row.video_gen_mode ?? "first_frame"),
    (row.end_frame_media_path as string | null) ?? null, (row.reference_video_path as string | null) ?? null,
    Number(row.native_audio_enabled ?? 1), overrides.seamTransitionType, overrides.seamTransitionSec,
    overrides.audioJcutSec, overrides.seamSfxType, overrides.seamSfxVolumeDb, overrides.actionSfxJson,
    overrides.overlayCardJson, overrides.performanceSheetJson, overrides.playbackRate, overrides.freezeTailSec,
    overrides.impactFx, String(row.color_grade_preset ?? "inherit"),
    (row.reframe_json as string | null) ?? null, String(row.character_asset_ids_json ?? "[]"),
    String(row.prop_asset_ids_json ?? "[]"), String(row.required_ref_asset_ids_json ?? "[]"), overrides.now,
  );
}

/**
 * Non-destructively splits a shot at `splitOffsetSec` (timeline offset within the shot)
 * into Part A (updated original shot) and Part B (newly inserted right-half shot) while
 * keeping pre-split and post-split audio/video identical.
 * Returns an atomic `ShotSplitRestoreSnapshot` for lossless Ctrl+Z undo.
 */
export function splitShotAtTimeInDb(
  db: SqliteDriver,
  input: { projectId: string; shotId: string; splitOffsetSec: number },
): { firstShotId: string; secondShotId: string; snapshot: ShotSplitRestoreSnapshot } {
  const row = db.get<Record<string, unknown>>(`SELECT * FROM shots WHERE id = ?`, input.shotId);
  if (!row) throw new Error("镜头不存在");

  const win = resolveShotTrimWindow({
    durationSec: Number(row.duration_sec ?? 3),
    trimInSec: Number(row.trim_in_sec ?? 0),
    trimOutSec: Number(row.trim_out_sec ?? 0),
    playbackRate: Number(row.playback_rate ?? 1),
    freezeTailSec: Number(row.freeze_tail_sec ?? 0),
  });
  const splitTimelineSec = Number(input.splitOffsetSec.toFixed(2));
  const sourceSplitDelta = Number((splitTimelineSec * win.playbackRate).toFixed(2));
  if (!Number.isFinite(sourceSplitDelta) || sourceSplitDelta < 0.5 || win.sourceDurationSec - sourceSplitDelta < 0.5) {
    throw new Error("拆镜点距离首尾过近，前后两段均须至少保留 0.5 秒");
  }

  const splitPointSource = Number((win.trimInSec + sourceSplitDelta).toFixed(2));
  const partADur = Number((splitPointSource - win.trimInSec).toFixed(2));
  const partBDur = Number((win.trimOutSec - splitPointSource).toFixed(2));
  const episodeId = String(row.episode_id);
  const existing = db.all<{ id: string }>(
    `SELECT id FROM shots WHERE episode_id = ? ORDER BY order_index ASC, id ASC`,
    episodeId,
  );
  const origIdx = existing.findIndex((s) => s.id === input.shotId);
  if (origIdx < 0) throw new Error("找不到镜头在分集中的排序位置");

  const origSpeechOffset = Number(Math.max(0, Number(row.speech_offset_sec ?? 0) || 0).toFixed(3));
  const origSpeechTrimEnd =
    row.speech_trim_end_sec === null || row.speech_trim_end_sec === undefined
      ? null
      : Number(Math.max(0, Number(row.speech_trim_end_sec) || 0).toFixed(3));
  const splitSpeechBoundary = Number((origSpeechOffset + splitTimelineSec).toFixed(3));
  const partASpeechTrimEnd =
    origSpeechTrimEnd !== null ? Math.min(origSpeechTrimEnd, splitSpeechBoundary) : splitSpeechBoundary;

  const origDialogue = String(row.dialogue ?? "");
  const origSubtitle = String(row.subtitle ?? "");
  const origSpeaker = String(row.speaker ?? "");
  const origSpeakerAssetId = (row.speaker_asset_id as string | null) ?? null;
  const origSpeakerStatus = String(row.speaker_status ?? "none") as SpeakerStatus;
  const splitRatio = splitTimelineSec / Math.max(0.5, win.effectiveDurationSec);
  const [partADialogue, partBDialogue] = splitTextByTimelineRatio(origDialogue, splitRatio);
  const [partASubtitle, partBSubtitle] = splitTextByTimelineRatio(origSubtitle, splitRatio);
  const partASpeakerStatus = resolveSplitSpeakerStatus(partADialogue, origSpeaker, origSpeakerAssetId);
  const partBSpeakerStatus = resolveSplitSpeakerStatus(partBDialogue, origSpeaker, origSpeakerAssetId);

  const origActionSfx = parseJsonSafe<ShotActionSfx[]>(row.action_sfx_json, []);
  const partAActionSfx = origActionSfx.filter((c) => c.offsetSec < splitTimelineSec);
  const partBActionSfx = origActionSfx
    .filter((c) => c.offsetSec >= splitTimelineSec)
    .map((c) => ({ ...c, offsetSec: Number(Math.max(0, c.offsetSec - splitTimelineSec).toFixed(2)) }));

  const origOverlay = parseJsonSafe<ShotOverlayCard | null>(row.overlay_card_json, null);
  let partAOverlay: ShotOverlayCard | null = null;
  let partBOverlay: ShotOverlayCard | null = null;
  if (origOverlay) {
    if (origOverlay.startSec >= splitTimelineSec) {
      partBOverlay = { ...origOverlay, startSec: Number(Math.max(0, origOverlay.startSec - splitTimelineSec).toFixed(2)) };
    } else {
      const clampedDur = Number(Math.max(0.4, Math.min(origOverlay.durationSec, splitTimelineSec - origOverlay.startSec)).toFixed(2));
      partAOverlay = { ...origOverlay, durationSec: clampedDur };
    }
  }

  const selectedSpeechTakeId = (row.selected_speech_take_id as string | null) ?? null;
  const speechSnapRow = selectedSpeechTakeId
    ? db.get<{ prompt_snapshot: string }>(
        `SELECT prompt_snapshot FROM takes WHERE id = ?`,
        selectedSpeechTakeId,
      )
    : null;
  const origSpeechSnap = speechSnapRow?.prompt_snapshot ?? null;
  const parsedSpeechSnap = origSpeechSnap ? parseSpeechSnapshot(origSpeechSnap) : null;
  const shouldSyncSpeechSnap = Boolean(
    parsedSpeechSnap?.text && parsedSpeechSnap.text === origDialogue.trim(),
  );
  const formatSplitSpeechSnap = (text: string): string => {
    if (!shouldSyncSpeechSnap || !parsedSpeechSnap) return origSpeechSnap ?? "";
    return parsedSpeechSnap.voiceId ? buildSpeechSnapshot(text, parsedSpeechSnap.voiceId) : text.trim();
  };

  const snapshot: ShotSplitRestoreSnapshot = {
    episodeId,
    title: String(row.title ?? "镜头"),
    durationSec: Number(row.duration_sec ?? 3),
    trimInSec: Number(row.trim_in_sec ?? 0),
    trimOutSec: Number(row.trim_out_sec ?? 0),
    speechOffsetSec: origSpeechOffset,
    speechTrimEndSec: origSpeechTrimEnd,
    dialogue: origDialogue,
    subtitle: origSubtitle,
    speaker: origSpeaker,
    speakerAssetId: origSpeakerAssetId,
    speakerStatus: origSpeakerStatus,
    freezeTailSec: win.freezeTailSec,
    seamTransitionType: String(row.seam_transition_type ?? "cut") as ShotSeamType,
    seamTransitionSec: Number(row.seam_transition_sec ?? 0.4),
    audioJcutSec: Number(row.audio_jcut_sec ?? 0),
    seamSfxType: String(row.seam_sfx_type ?? "none") as SeamSfxKind,
    seamSfxVolumeDb: Number(row.seam_sfx_volume_db ?? -10),
    actionSfxCues: origActionSfx,
    overlayCard: origOverlay,
    speechPromptSnapshot: origSpeechSnap,
  };

  const secondShotId = `sh_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const now = new Date().toISOString();
  const baseTitle = String(row.title ?? "镜头").replace(/\s*[（(][前后]半[）)]$/, "");

  db.transaction(() => {
    for (let i = existing.length - 1; i > origIdx; i -= 1) {
      db.run(`UPDATE shots SET order_index = ? WHERE id = ?`, i + 1, existing[i]!.id);
    }
    db.run(
      `UPDATE shots
       SET title = ?, duration_sec = ?, trim_in_sec = ?, trim_out_sec = ?,
           speech_offset_sec = ?, speech_trim_end_sec = ?,
           dialogue = ?, subtitle = ?, speaker_status = ?,
           freeze_tail_sec = 0,
           seam_transition_type = 'cut', seam_transition_sec = 0.4,
           audio_jcut_sec = 0, seam_sfx_type = 'none', seam_sfx_volume_db = -10,
           action_sfx_json = ?, overlay_card_json = ?, updated_at = ?
       WHERE id = ?`,
      `${baseTitle}（前半）`, partADur, win.trimInSec, splitPointSource,
      origSpeechOffset, partASpeechTrimEnd, partADialogue, partASubtitle, partASpeakerStatus,
      JSON.stringify(partAActionSfx), partAOverlay ? JSON.stringify(partAOverlay) : null, now, input.shotId,
    );
    insertClonedShotRow(db, row, {
      id: secondShotId, episodeId, orderIndex: origIdx + 1, title: `${baseTitle}（后半）`,
      durationSec: partBDur, trimInSec: splitPointSource, trimOutSec: win.trimOutSec,
      speechOffsetSec: splitSpeechBoundary, speechTrimEndSec: origSpeechTrimEnd,
      dialogue: partBDialogue, subtitle: partBSubtitle, speakerStatus: partBSpeakerStatus,
      keyBeat: 0, keyBeatReason: "",
      seamTransitionType: snapshot.seamTransitionType, seamTransitionSec: snapshot.seamTransitionSec,
      audioJcutSec: snapshot.audioJcutSec, seamSfxType: snapshot.seamSfxType, seamSfxVolumeDb: snapshot.seamSfxVolumeDb,
      actionSfxJson: JSON.stringify(partBActionSfx), overlayCardJson: partBOverlay ? JSON.stringify(partBOverlay) : null,
      performanceSheetJson: null, playbackRate: win.playbackRate, freezeTailSec: win.freezeTailSec, impactFx: "none", now,
    });
    const clonedTakes = cloneShotTakes(db, input.shotId, secondShotId, { includeSpeech: true, now });
    db.run(
      `UPDATE shots SET selected_image_take_id = ?, selected_video_take_id = ?, selected_speech_take_id = ? WHERE id = ?`,
      clonedTakes.selectedImageTakeId, clonedTakes.selectedVideoTakeId, clonedTakes.selectedSpeechTakeId, secondShotId,
    );
    if (shouldSyncSpeechSnap && selectedSpeechTakeId) {
      db.run(`UPDATE takes SET prompt_snapshot = ? WHERE id = ?`, formatSplitSpeechSnap(partADialogue), selectedSpeechTakeId);
      if (clonedTakes.selectedSpeechTakeId) {
        db.run(`UPDATE takes SET prompt_snapshot = ? WHERE id = ?`, formatSplitSpeechSnap(partBDialogue), clonedTakes.selectedSpeechTakeId);
      }
    }
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });

  return { firstShotId: input.shotId, secondShotId, snapshot };
}

/**
 * Atomically undoes a `splitShotAtTimeInDb` operation by restoring Part A from its pre-split
 * snapshot, deleting Part B (plus its cloned takes), and re-normalizing episode order indices.
 */
export function unsplitShotInDb(
  db: SqliteDriver,
  input: { projectId: string; firstShotId: string; secondShotId: string; snapshot: ShotSplitRestoreSnapshot },
): void {
  const firstRow = db.get<{ id: string; episode_id: string; selected_speech_take_id: string | null }>(
    `SELECT id, episode_id, selected_speech_take_id FROM shots WHERE id = ?`,
    input.firstShotId,
  );
  if (!firstRow) throw new Error("无法撤销拆镜：原前半段镜头已不存在");
  const now = new Date().toISOString();
  const snap = input.snapshot;

  db.transaction(() => {
    db.run(
      `UPDATE shots
       SET title = ?, duration_sec = ?, trim_in_sec = ?, trim_out_sec = ?,
           speech_offset_sec = ?, speech_trim_end_sec = ?,
           dialogue = ?, subtitle = ?, speaker = ?, speaker_asset_id = ?, speaker_status = ?,
           freeze_tail_sec = ?,
           seam_transition_type = ?, seam_transition_sec = ?, audio_jcut_sec = ?,
           seam_sfx_type = ?, seam_sfx_volume_db = ?,
           action_sfx_json = ?, overlay_card_json = ?, updated_at = ?
       WHERE id = ?`,
      snap.title, snap.durationSec, snap.trimInSec, snap.trimOutSec,
      snap.speechOffsetSec, snap.speechTrimEndSec,
      snap.dialogue, snap.subtitle, snap.speaker, snap.speakerAssetId, snap.speakerStatus,
      snap.freezeTailSec, snap.seamTransitionType, snap.seamTransitionSec, snap.audioJcutSec,
      snap.seamSfxType, snap.seamSfxVolumeDb,
      JSON.stringify(snap.actionSfxCues), snap.overlayCard ? JSON.stringify(snap.overlayCard) : null,
      now, input.firstShotId,
    );
    if (snap.speechPromptSnapshot !== undefined && snap.speechPromptSnapshot !== null && firstRow.selected_speech_take_id) {
      db.run(`UPDATE takes SET prompt_snapshot = ? WHERE id = ?`, snap.speechPromptSnapshot, firstRow.selected_speech_take_id);
    }
    db.run(`DELETE FROM takes WHERE shot_id = ?`, input.secondShotId);
    db.run(`DELETE FROM shots WHERE id = ?`, input.secondShotId);

    const remaining = db.all<{ id: string }>(
      `SELECT id FROM shots WHERE episode_id = ? ORDER BY order_index ASC, id ASC`,
      firstRow.episode_id,
    );
    remaining.forEach((s, idx) => db.run(`UPDATE shots SET order_index = ? WHERE id = ?`, idx, s.id));
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });
}

/**
 * Inserts a full copy of a shot (including cloned takes and cinematic settings) right after it.
 */
export function duplicateShotInDb(
  db: SqliteDriver,
  input: { projectId: string; shotId: string },
): { newShotId: string } {
  const row = db.get<Record<string, unknown>>(`SELECT * FROM shots WHERE id = ?`, input.shotId);
  if (!row) throw new Error("镜头不存在");
  const episodeId = String(row.episode_id);
  const existing = db.all<{ id: string }>(
    `SELECT id FROM shots WHERE episode_id = ? ORDER BY order_index ASC, id ASC`,
    episodeId,
  );
  const origIdx = existing.findIndex((s) => s.id === input.shotId);
  if (origIdx < 0) throw new Error("找不到镜头在分集中的排序位置");

  const newShotId = `sh_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const now = new Date().toISOString();
  const copyTitle = `${String(row.title ?? "镜头").replace(/\s*·\s*副本$/, "")} · 副本`;

  db.transaction(() => {
    for (let i = existing.length - 1; i > origIdx; i -= 1) {
      db.run(`UPDATE shots SET order_index = ? WHERE id = ?`, i + 1, existing[i]!.id);
    }
    insertClonedShotRow(db, row, {
      id: newShotId, episodeId, orderIndex: origIdx + 1, title: copyTitle,
      durationSec: Number(row.duration_sec ?? 3), trimInSec: Number(row.trim_in_sec ?? 0),
      trimOutSec: Number(row.trim_out_sec ?? 0), speechOffsetSec: Number(row.speech_offset_sec ?? 0),
      speechTrimEndSec:
        row.speech_trim_end_sec === null || row.speech_trim_end_sec === undefined
          ? null
          : Number(row.speech_trim_end_sec),
      dialogue: String(row.dialogue ?? ""), subtitle: String(row.subtitle ?? ""),
      speakerStatus: String(row.speaker_status ?? "none"), keyBeat: Number(row.key_beat ?? 0),
      keyBeatReason: String(row.key_beat_reason ?? ""),
      seamTransitionType: String(row.seam_transition_type ?? "cut"),
      seamTransitionSec: Number(row.seam_transition_sec ?? 0.4), audioJcutSec: Number(row.audio_jcut_sec ?? 0),
      seamSfxType: String(row.seam_sfx_type ?? "none"), seamSfxVolumeDb: Number(row.seam_sfx_volume_db ?? -10),
      actionSfxJson: String(row.action_sfx_json ?? "[]"),
      overlayCardJson: (row.overlay_card_json as string | null) ?? null,
      performanceSheetJson: (row.performance_sheet_json as string | null) ?? null,
      playbackRate: Number(row.playback_rate ?? 1), freezeTailSec: Number(row.freeze_tail_sec ?? 0),
      impactFx: String(row.impact_fx ?? "none"), now,
    });
    const clonedTakes = cloneShotTakes(db, input.shotId, newShotId, { includeSpeech: true, now });
    db.run(
      `UPDATE shots SET selected_image_take_id = ?, selected_video_take_id = ?, selected_speech_take_id = ? WHERE id = ?`,
      clonedTakes.selectedImageTakeId, clonedTakes.selectedVideoTakeId, clonedTakes.selectedSpeechTakeId, newShotId,
    );
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });

  return { newShotId };
}
