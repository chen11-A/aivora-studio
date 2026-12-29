import type { DirectorUndoArchiveSummary, DirectorUndoRecordStatus } from "../../shared/director-v33-types";

import { type PersistedDirectorUndoSnapshot } from "../storage/project-maintenance";

import type { ProjectStore } from "../storage/project-store";

import { decodeSqlSnapshotValue } from "../storage/sql-row-snapshot";
import type { SqliteDriver, SqlParam } from "../storage/sqlite-driver";

export function hasTable(db: SqliteDriver, tableName: string): boolean {
  return Boolean(
    db.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
      tableName,
    ),
  );
}

// Restore, don't replay an edit: updateShotInDb would retime audio/cues and
// revalidate previously split clips against today's manual-edit limits.
export function restoreShot(db: SqliteDriver, sh: PersistedDirectorUndoSnapshot["shots"][number], now: string): void {
  if (sh.rawShotRow) {
    const columns = db
      .all<{ name: string }>("PRAGMA table_info(shots)")
      .map((column) => column.name)
      .filter((name) => Object.hasOwn(sh.rawShotRow!, name));
    const quoted = columns.map((name) => `"${name.replaceAll('"', '""')}"`);
    db.run(
      `INSERT INTO shots (${quoted.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
      ...columns.map((name) => decodeSqlSnapshotValue(sh.rawShotRow![name]!)),
    );
    return;
  }
  const json = (value: unknown) => value == null ? null : JSON.stringify(value);
  // Only these static program-defined columns may enter SQL. Snapshot values are always bound.
  const row = {
    id: sh.id, scene_id: sh.sceneId, episode_id: sh.episodeId, order_index: sh.orderIndex,
    title: sh.title, scale: sh.scale, camera_move: sh.cameraMove, duration_sec: sh.durationSec,
    trim_in_sec: sh.trimInSec ?? 0, trim_out_sec: sh.trimOutSec ?? 0,
    visual_prompt: sh.visualPrompt, negative_prompt: sh.negativePrompt,
    dialogue: sh.dialogue, speaker: sh.speaker, speaker_asset_id: sh.speakerAssetId ?? null,
    speaker_status: sh.speakerStatus ?? "none", speech_style: sh.speechStyle ?? "", subtitle: sh.subtitle,
    source_span_json: json(sh.sourceSpan), source_anchor: sh.sourceAnchor ?? null,
    key_beat: sh.keyBeat ? 1 : 0, key_beat_reason: sh.keyBeatReason ?? "",
    video_plan_mode: sh.videoPlanMode ?? "paid_video",
    character_asset_ids_json: JSON.stringify(sh.characterAssetIds ?? []),
    prop_asset_ids_json: JSON.stringify(sh.propAssetIds ?? []),
    required_ref_asset_ids_json: JSON.stringify(sh.requiredRefAssetIds ?? []),
    selected_image_take_id: sh.selectedImageTakeId ?? null,
    selected_video_take_id: sh.selectedVideoTakeId ?? null,
    selected_speech_take_id: sh.selectedSpeechTakeId ?? null,
    shot_spec_json: sh.shotSpecJson ?? null, approval_status: sh.approvalStatus ?? "draft",
    end_frame_media_path: sh.endFrameMediaPath ?? null, reference_video_path: sh.referenceVideoPath ?? null,
    video_gen_mode: sh.videoGenMode ?? "first_frame", native_audio_enabled: sh.nativeAudioEnabled === false ? 0 : 1,
    preserved_native_audio_json: json(sh.preservedNativeAudio),
    seam_transition_type: sh.seamTransitionType ?? "cut", seam_transition_sec: sh.seamTransitionSec ?? 0.4,
    audio_jcut_sec: sh.audioJcutSec ?? 0, seam_sfx_type: sh.seamSfxType ?? "none",
    seam_sfx_volume_db: sh.seamSfxVolumeDb ?? -10, action_sfx_json: JSON.stringify(sh.actionSfxCues ?? []),
    overlay_card_json: json(sh.overlayCard), performance_sheet_json: json(sh.performanceSheet),
    spatial_blocking_json: json(sh.spatialBlocking),
    playback_rate: sh.playbackRate ?? 1, freeze_tail_sec: sh.freezeTailSec ?? 0,
    impact_fx: sh.impactFx ?? "none", color_grade_preset: sh.colorGradePreset ?? "inherit",
    reframe_json: json(sh.reframe), speech_offset_sec: sh.speechOffsetSec ?? 0,
    speech_trim_end_sec: sh.speechTrimEndSec ?? null,
    dialogue_cues_json: sh.dialogueCues?.length ? json(sh.dialogueCues) : null,
    subtitle_alignment_status: sh.subtitleAlignmentStatus ?? "aligned",
    dialogue_turns_json: json(sh.dialogueTurns), asset_variant_map_json: json(sh.assetVariantMap),
    model_override_json: json(sh.modelOverride), continuity_plan_json: json(sh.continuityPlan),
    seam_state_json: json(sh.seamState), audio_mode: sh.audioMode ?? null,
    updated_at: now,
  } satisfies Record<string, SqlParam>;
  const columns = Object.keys(row);
  db.run(`INSERT INTO shots (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`, ...Object.values(row));
}

export function restoreScene(
  db: SqliteDriver,
  scene: PersistedDirectorUndoSnapshot["scenes"][number],
): void {
  if (scene.rawSceneRow) {
    const columns = db
      .all<{ name: string }>("PRAGMA table_info(scenes)")
      .map((column) => column.name)
      .filter((name) => Object.hasOwn(scene.rawSceneRow!, name));
    db.run(
      `INSERT INTO scenes (${columns.map((name) => `"${name.replaceAll('"', '""')}"`).join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
      ...columns.map((name) => decodeSqlSnapshotValue(scene.rawSceneRow![name]!)),
    );
    return;
  }
  db.run(
    `INSERT INTO scenes (id, episode_id, order_index, title, location_asset_id, summary, paragraph_start, paragraph_end, source_anchor)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    scene.id,
    scene.episodeId,
    scene.orderIndex,
    scene.title,
    scene.locationAssetId,
    scene.summary,
    scene.paragraphStart,
    scene.paragraphEnd,
    scene.sourceAnchor ?? null,
  );
}

export function parseArchiveSummary(row: {
  id: string;
  undo_token: string;
  source_status: string;
  reason: string;
  readonly_snapshot_json: string;
  migrated_at: string;
}): DirectorUndoArchiveSummary {
  let sceneCount = 0;
  let shotCount = 0;
  let takeCount = 0;
  try {
    const parsed = JSON.parse(row.readonly_snapshot_json) as {
      currentEpisodeReadOnlySnapshot?: {
        scenes?: unknown[];
        shots?: unknown[];
        takes?: unknown[];
      };
    };
    sceneCount = parsed.currentEpisodeReadOnlySnapshot?.scenes?.length ?? 0;
    shotCount = parsed.currentEpisodeReadOnlySnapshot?.shots?.length ?? 0;
    takeCount = parsed.currentEpisodeReadOnlySnapshot?.takes?.length ?? 0;
  } catch {
    // fallback zero counts
  }
  return {
    id: row.id,
    undoToken: row.undo_token,
    sourceStatus: row.source_status,
    reason: row.reason,
    migratedAt: row.migrated_at,
    sceneCount,
    shotCount,
    takeCount,
  };
}

export function inspectDirectorUndoStatus(
  projects: ProjectStore,
  projectId: string,
  episodeId: string,
): DirectorUndoRecordStatus {
  return projects.withProjectDb(projectId, (db) => {
    const snapRow = db.get<{ undo_token: string; snapshot_json: string }>(
      `SELECT undo_token, snapshot_json FROM director_undo_snapshots WHERE episode_id = ? AND project_id = ?`,
      episodeId,
      projectId,
    );
    if (snapRow) {
      let parsed: PersistedDirectorUndoSnapshot | null = null;
      try {
        parsed = JSON.parse(String(snapRow.snapshot_json)) as PersistedDirectorUndoSnapshot;
      } catch {
        parsed = null;
      }
      if (
        parsed &&
        parsed.projectId === projectId &&
        parsed.episodeId === episodeId &&
        Array.isArray(parsed.scenes) &&
        Array.isArray(parsed.shots) &&
        Array.isArray(parsed.takes) &&
        Boolean(parsed.postApplyDigest)
      ) {
        return {
          status: "restorable",
          undoToken: snapRow.undo_token,
          canUndo: true,
          canMigrateToReadOnly: false,
          message: "当前分集具备完整校验快照，可安全撤销最近一次导演拆镜。",
          readonlyArchive: null,
        };
      }
      return {
        status: "legacy_unverified",
        undoToken: snapRow.undo_token,
        canUndo: false,
        canMigrateToReadOnly: true,
        message:
          "检测到旧版撤销记录缺少完整快照或拆镜后校验摘要，为防止误还原覆盖后续工作已阻止自动撤销；可安全迁移为只读归档快照。",
        readonlyArchive: null,
      };
    }

    const latestArchive = hasTable(db, "director_undo_readonly_archives")
      ? db.get<{
          id: string;
          undo_token: string;
          source_status: string;
          reason: string;
          readonly_snapshot_json: string;
          migrated_at: string;
        }>(
          `SELECT id, undo_token, source_status, reason, readonly_snapshot_json, migrated_at
           FROM director_undo_readonly_archives
           WHERE project_id = ? AND episode_id = ?
           ORDER BY migrated_at DESC LIMIT 1`,
          projectId,
          episodeId,
        )
      : undefined;

    const latestApplied = db.get<{ proposal_id: string; undo_token: string | null; applied_at: string }>(
      `SELECT proposal_id, undo_token, applied_at
       FROM applied_director_proposals
       WHERE project_id = ? AND episode_id = ?
       ORDER BY applied_at DESC LIMIT 1`,
      projectId,
      episodeId,
    );

    if (latestApplied && latestApplied.undo_token) {
      const alreadyArchived = hasTable(db, "director_undo_readonly_archives")
        ? db.get<{
            id: string;
            undo_token: string;
            source_status: string;
            reason: string;
            readonly_snapshot_json: string;
            migrated_at: string;
          }>(
            `SELECT id, undo_token, source_status, reason, readonly_snapshot_json, migrated_at
             FROM director_undo_readonly_archives
             WHERE project_id = ? AND undo_token = ?`,
            projectId,
            latestApplied.undo_token,
          )
        : undefined;
      if (alreadyArchived) {
        return {
          status: "migrated_readonly",
          undoToken: alreadyArchived.undo_token,
          canUndo: false,
          canMigrateToReadOnly: false,
          message: "旧撤销记录已安全迁移为只读快照归档（仅供核对追溯，不会误还原覆盖当前分集）。",
          readonlyArchive: parseArchiveSummary(alreadyArchived),
        };
      }
      return {
        status: "missing_snapshot",
        undoToken: latestApplied.undo_token,
        canUndo: false,
        canMigrateToReadOnly: true,
        message:
          "检测到历史拆镜撤销记录缺失快照，无法安全自动还原；可点击「安全迁移为只读快照」冻结只读归档并保护现有分镜。",
        readonlyArchive: latestArchive ? parseArchiveSummary(latestArchive) : null,
      };
    }

    if (latestArchive) {
      return {
        status: "migrated_readonly",
        undoToken: latestArchive.undo_token,
        canUndo: false,
        canMigrateToReadOnly: false,
        message: "已保留历史只读快照归档（仅供核对追溯，不执行自动还原）。",
        readonlyArchive: parseArchiveSummary(latestArchive),
      };
    }

    return {
      status: "none",
      undoToken: null,
      canUndo: false,
      canMigrateToReadOnly: false,
      message: "当前分集暂无可撤销的拆镜记录。",
      readonlyArchive: null,
    };
  });
}
