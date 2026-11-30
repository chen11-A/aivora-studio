import { randomUUID } from "node:crypto";
import { resolveShotTrimWindow } from "../../shared/media-selection";
import type { SqliteDriver } from "./sqlite-driver";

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

/**
 * Non-destructively splits a shot at `splitOffsetSec` (timeline offset within the shot)
 * into Part A (updated original shot) and Part B (newly inserted right-half shot).
 */
export function splitShotAtTimeInDb(
  db: SqliteDriver,
  input: { projectId: string; shotId: string; splitOffsetSec: number },
): { firstShotId: string; secondShotId: string } {
  const row = db.get<Record<string, unknown>>(`SELECT * FROM shots WHERE id = ?`, input.shotId);
  if (!row) throw new Error("镜头不存在");

  const win = resolveShotTrimWindow({
    durationSec: Number(row.duration_sec ?? 3),
    trimInSec: Number(row.trim_in_sec ?? 0),
    trimOutSec: Number(row.trim_out_sec ?? 0),
    playbackRate: Number(row.playback_rate ?? 1),
    freezeTailSec: Number(row.freeze_tail_sec ?? 0),
  });
  const sourceSplitDelta = Number((input.splitOffsetSec * win.playbackRate).toFixed(2));
  const minPartSec = 0.5;
  if (
    !Number.isFinite(sourceSplitDelta) ||
    sourceSplitDelta < minPartSec ||
    win.sourceDurationSec - sourceSplitDelta < minPartSec
  ) {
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

  const secondShotId = `sh_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const now = new Date().toISOString();
  const baseTitle = String(row.title ?? "镜头").replace(/\s*[（(][前后]半[）)]$/, "");
  const partATitle = `${baseTitle}（前半）`;
  const partBTitle = `${baseTitle}（后半）`;

  db.transaction(() => {
    for (let i = existing.length - 1; i > origIdx; i -= 1) {
      db.run(`UPDATE shots SET order_index = ? WHERE id = ?`, i + 1, existing[i]!.id);
    }
    db.run(
      `UPDATE shots
       SET title = ?, duration_sec = ?, trim_in_sec = ?, trim_out_sec = ?, freeze_tail_sec = 0, updated_at = ?
       WHERE id = ?`,
      partATitle,
      partADur,
      win.trimInSec,
      splitPointSource,
      now,
      input.shotId,
    );
    db.run(
      `INSERT INTO shots (
         id, scene_id, episode_id, order_index, title, scale, camera_move, duration_sec,
         trim_in_sec, trim_out_sec, visual_prompt, negative_prompt, dialogue, speaker,
         speaker_asset_id, speaker_status, subtitle, source_span_json, key_beat, key_beat_reason,
         video_plan_mode, video_gen_mode, end_frame_media_path, reference_video_path, native_audio_enabled,
         seam_transition_type, seam_transition_sec, audio_jcut_sec, seam_sfx_type, seam_sfx_volume_db,
         action_sfx_json, overlay_card_json, performance_sheet_json,
         playback_rate, freeze_tail_sec, impact_fx, color_grade_preset, reframe_json,
         character_asset_ids_json, prop_asset_ids_json, required_ref_asset_ids_json,
         selected_image_take_id, selected_video_take_id, selected_speech_take_id, updated_at
       ) VALUES (
         ?, ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, '', ?,
         ?, 'none', '', ?, 0, '',
         ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?,
         '[]', NULL, NULL,
         ?, ?, ?, ?, ?,
         ?, ?, ?,
         NULL, NULL, NULL, ?
       )`,
      secondShotId,
      String(row.scene_id),
      episodeId,
      origIdx + 1,
      partBTitle,
      String(row.scale ?? "中景"),
      String(row.camera_move ?? "固定"),
      partBDur,
      splitPointSource,
      win.trimOutSec,
      String(row.visual_prompt ?? ""),
      String(row.negative_prompt ?? ""),
      String(row.speaker ?? ""),
      (row.speaker_asset_id as string | null) ?? null,
      (row.source_span_json as string | null) ?? null,
      String(row.video_plan_mode ?? "paid_video"),
      String(row.video_gen_mode ?? "first_frame"),
      (row.end_frame_media_path as string | null) ?? null,
      (row.reference_video_path as string | null) ?? null,
      Number(row.native_audio_enabled ?? 1),
      String(row.seam_transition_type ?? "cut"),
      Number(row.seam_transition_sec ?? 0.4),
      Number(row.audio_jcut_sec ?? 0),
      String(row.seam_sfx_type ?? "none"),
      Number(row.seam_sfx_volume_db ?? -10),
      win.playbackRate,
      win.freezeTailSec,
      String(row.impact_fx ?? "none"),
      String(row.color_grade_preset ?? "inherit"),
      (row.reframe_json as string | null) ?? null,
      String(row.character_asset_ids_json ?? "[]"),
      String(row.prop_asset_ids_json ?? "[]"),
      String(row.required_ref_asset_ids_json ?? "[]"),
      now,
    );
    const clonedTakes = cloneShotTakes(db, input.shotId, secondShotId, {
      includeSpeech: false,
      now,
    });
    db.run(
      `UPDATE shots SET selected_image_take_id = ?, selected_video_take_id = ?, selected_speech_take_id = ? WHERE id = ?`,
      clonedTakes.selectedImageTakeId,
      clonedTakes.selectedVideoTakeId,
      clonedTakes.selectedSpeechTakeId,
      secondShotId,
    );
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });

  return { firstShotId: input.shotId, secondShotId };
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
    db.run(
      `INSERT INTO shots (
         id, scene_id, episode_id, order_index, title, scale, camera_move, duration_sec,
         trim_in_sec, trim_out_sec, visual_prompt, negative_prompt, dialogue, speaker,
         speaker_asset_id, speaker_status, subtitle, source_span_json, key_beat, key_beat_reason,
         video_plan_mode, video_gen_mode, end_frame_media_path, reference_video_path, native_audio_enabled,
         seam_transition_type, seam_transition_sec, audio_jcut_sec, seam_sfx_type, seam_sfx_volume_db,
         action_sfx_json, overlay_card_json, performance_sheet_json,
         playback_rate, freeze_tail_sec, impact_fx, color_grade_preset, reframe_json,
         character_asset_ids_json, prop_asset_ids_json, required_ref_asset_ids_json,
         selected_image_take_id, selected_video_take_id, selected_speech_take_id, updated_at
       ) VALUES (
         ?, ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?,
         ?, ?, ?,
         ?, ?, ?, ?, ?,
         ?, ?, ?,
         NULL, NULL, NULL, ?
       )`,
      newShotId,
      String(row.scene_id),
      episodeId,
      origIdx + 1,
      copyTitle,
      String(row.scale ?? "中景"),
      String(row.camera_move ?? "固定"),
      Number(row.duration_sec ?? 3),
      Number(row.trim_in_sec ?? 0),
      Number(row.trim_out_sec ?? 0),
      String(row.visual_prompt ?? ""),
      String(row.negative_prompt ?? ""),
      String(row.dialogue ?? ""),
      String(row.speaker ?? ""),
      (row.speaker_asset_id as string | null) ?? null,
      String(row.speaker_status ?? "none"),
      String(row.subtitle ?? ""),
      (row.source_span_json as string | null) ?? null,
      Number(row.key_beat ?? 0),
      String(row.key_beat_reason ?? ""),
      String(row.video_plan_mode ?? "paid_video"),
      String(row.video_gen_mode ?? "first_frame"),
      (row.end_frame_media_path as string | null) ?? null,
      (row.reference_video_path as string | null) ?? null,
      Number(row.native_audio_enabled ?? 1),
      String(row.seam_transition_type ?? "cut"),
      Number(row.seam_transition_sec ?? 0.4),
      Number(row.audio_jcut_sec ?? 0),
      String(row.seam_sfx_type ?? "none"),
      Number(row.seam_sfx_volume_db ?? -10),
      String(row.action_sfx_json ?? "[]"),
      (row.overlay_card_json as string | null) ?? null,
      (row.performance_sheet_json as string | null) ?? null,
      Number(row.playback_rate ?? 1),
      Number(row.freeze_tail_sec ?? 0),
      String(row.impact_fx ?? "none"),
      String(row.color_grade_preset ?? "inherit"),
      (row.reframe_json as string | null) ?? null,
      String(row.character_asset_ids_json ?? "[]"),
      String(row.prop_asset_ids_json ?? "[]"),
      String(row.required_ref_asset_ids_json ?? "[]"),
      now,
    );
    const clonedTakes = cloneShotTakes(db, input.shotId, newShotId, {
      includeSpeech: true,
      now,
    });
    db.run(
      `UPDATE shots SET selected_image_take_id = ?, selected_video_take_id = ?, selected_speech_take_id = ? WHERE id = ?`,
      clonedTakes.selectedImageTakeId,
      clonedTakes.selectedVideoTakeId,
      clonedTakes.selectedSpeechTakeId,
      newShotId,
    );
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });

  return { newShotId };
}
