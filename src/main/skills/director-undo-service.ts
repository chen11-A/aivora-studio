import type { ProjectWorkspace } from "../../shared/types/domain";
import {
  deleteDirectorUndoSnapshot,
  loadDirectorUndoSnapshot,
  type PersistedDirectorUndoSnapshot,
} from "../storage/project-maintenance";
import type { SqliteDriver, SqlParam } from "../storage/sqlite-driver";
import type { ProjectStore } from "../storage/project-store";
import { directorUndoStateDigest, hasRemainingAssetReference } from "./director-undo-guard";
import { decodeSqlSnapshotValue } from "../storage/sql-row-snapshot";
import { restoreShotLinkedRows } from "../storage/shot-linked-snapshot";

// Restore, don't replay an edit: updateShotInDb would retime audio/cues and
// revalidate previously split clips against today's manual-edit limits.
function restoreShot(db: SqliteDriver, sh: PersistedDirectorUndoSnapshot["shots"][number], now: string): void {
  if (sh.rawShotRow) {
    const columns = db.all<{ name: string }>("PRAGMA table_info(shots)")
      .map((column) => column.name).filter((name) => Object.hasOwn(sh.rawShotRow!, name));
    const quoted = columns.map((name) => `"${name.replaceAll('"', '""')}"`);
    db.run(`INSERT INTO shots (${quoted.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
      ...columns.map((name) => decodeSqlSnapshotValue(sh.rawShotRow![name]!)));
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

function restoreScene(db: SqliteDriver, scene: PersistedDirectorUndoSnapshot["scenes"][number]): void {
  if (scene.rawSceneRow) {
    const columns = db.all<{ name: string }>("PRAGMA table_info(scenes)").map(column => column.name).filter(name => Object.hasOwn(scene.rawSceneRow!, name));
    db.run(`INSERT INTO scenes (${columns.map(name => `"${name.replaceAll('"', '""')}"`).join(",")}) VALUES (${columns.map(() => "?").join(",")})`, ...columns.map(name => decodeSqlSnapshotValue(scene.rawSceneRow![name]!)));
    return;
  }
  db.run(`INSERT INTO scenes (id, episode_id, order_index, title, location_asset_id, summary, paragraph_start, paragraph_end, source_anchor, location_zone_id, location_zone_label, scene_ref_asset_ids_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, scene.id, scene.episodeId, scene.orderIndex, scene.title, scene.locationAssetId, scene.summary, scene.paragraphStart, scene.paragraphEnd, scene.sourceAnchor ?? null, scene.locationZoneId ?? null, scene.locationZoneLabel ?? null, JSON.stringify(scene.sceneReferenceAssetIds ?? []));
}

export function undoDirectorApplyInDb(
  projects: ProjectStore,
  input: { projectId: string; undoToken: string },
): { ok: boolean; workspace?: ProjectWorkspace; message: string } {
  const snap = projects.withProjectDb(input.projectId, (db) =>
    loadDirectorUndoSnapshot(db, input.undoToken),
  );
  if (!snap || snap.projectId !== input.projectId) {
    return { ok: false, message: "撤销快照已失效或不存在" };
  }
  if (!snap.shotLinkedRows) return { ok: false, message: "旧撤销记录缺少镜头关联快照，无法安全还原；请保留当前作品并人工处理。" };
  if (!snap.postApplyDigest) return { ok: false, message: "旧撤销记录缺少采纳后状态，无法安全核对后续编辑；请保留当前作品并人工处理。" };

  const postApplyTakes = projects.withProjectDb(input.projectId, (db) => {
    const snapTakeIds = new Set(snap.takes.map((t) => t.id));
    const currentTakes = db.all<{ id: string; shot_id: string; title: string }>(
      `SELECT t.id, t.shot_id, s.title
       FROM takes t
       JOIN shots s ON t.shot_id = s.id
       WHERE s.episode_id = ?`,
      snap.episodeId,
    );
    return currentTakes.filter((t) => !snapTakeIds.has(t.id));
  });
  if (postApplyTakes.length > 0) {
    const affectedTitles = [...new Set(postApplyTakes.map((t) => t.title))].slice(0, 3).join("、");
    const suffix = new Set(postApplyTakes.map((t) => t.shot_id)).size > 3 ? "等" : "";
    return {
      ok: false,
      message: `检测到拆镜后已有镜头新增了版本（${affectedTitles}${suffix}，共 ${postApplyTakes.length} 个新版本），为防止丢失新素材已阻止整集回滚；请直接保留当前版本或在分镜页微调镜头。`,
    };
  }

  const now = new Date().toISOString();
  let blocked = false;
  projects.withProjectDb(input.projectId, (db) => {
    db.transaction(() => {
      if (directorUndoStateDigest(db, snap.episodeId, snap.createdAssetIds) !== snap.postApplyDigest) { blocked = true; return; }
      const otherEpisodeShots = db.all<{ character_asset_ids_json: string | null }>(
        `SELECT character_asset_ids_json FROM shots WHERE episode_id != ?`,
        snap.episodeId,
      );
      const referencedElsewhere = new Set<string>();
      for (const row of otherEpisodeShots) {
        try {
          const parsed = JSON.parse(String(row.character_asset_ids_json ?? "[]")) as unknown;
          if (Array.isArray(parsed)) {
            for (const id of parsed) {
              if (typeof id === "string") referencedElsewhere.add(id);
            }
          }
        } catch {
          // ignore malformed JSON
        }
      }
      db.run(`DELETE FROM shots WHERE episode_id = ?`, snap.episodeId);
      db.run(`DELETE FROM scenes WHERE episode_id = ?`, snap.episodeId);
      for (const sc of snap.scenes) restoreScene(db, sc);
      for (const sh of snap.shots) restoreShot(db, sh, now);
      restoreShotLinkedRows(db, snap.shotLinkedRows ?? []);
      for (const assetId of snap.createdAssetIds) {
        if (referencedElsewhere.has(assetId) || hasRemainingAssetReference(db, assetId)) continue;
        const row = db.get<{ locked_ref: number; media_path: string | null }>("SELECT locked_ref, media_path FROM assets WHERE id = ?", assetId);
        const mediaPath = row?.media_path?.toLowerCase() ?? "";
        if (!row || Number(row.locked_ref) === 1 || (mediaPath && !mediaPath.endsWith(".svg"))) continue;
        db.run("DELETE FROM assets WHERE id = ?", assetId);
      }
      for (const approval of snap.dialogueApprovals ?? []) db.run(
        `INSERT INTO dialogue_adaptation_approvals (shot_id, proposal_id, input_digest, approved_at) VALUES (?, ?, ?, ?)`,
        approval.shot_id, approval.proposal_id, approval.input_digest, approval.approved_at,
      );
      for (const review of snap.firstFrameReviews ?? []) db.run(
        `INSERT INTO first_frame_critical_reviews (shot_id, input_digest, conditions_json, confirmed_at) VALUES (?, ?, ?, ?)`,
        review.shot_id, review.input_digest, review.conditions_json, review.confirmed_at,
      );
      for (const tk of snap.takes) {
        db.run(
          `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, duration_sec, created_at, visual_spec_snapshot_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          tk.id,
          tk.shotId,
          tk.kind,
          tk.versionNumber,
          tk.mediaPath,
          tk.mediaSha256,
          tk.promptSnapshot,
          tk.providerInfo,
          tk.isSelected ? 1 : 0,
          tk.durationSec,
          tk.createdAt,
          tk.visualSpecSnapshot ? JSON.stringify(tk.visualSpecSnapshot) : null,
        );
      }
      const restoredTakeIds = snap.takes.map((t) => t.id);
      for (const takeId of restoredTakeIds) {
        db.run(
          `DELETE FROM archived_takes WHERE episode_id = ? AND take_id = ?`,
          snap.episodeId,
          takeId,
        );
      }
      db.run(`DELETE FROM applied_director_proposals WHERE undo_token = ?`, input.undoToken);
      db.run(`UPDATE episodes SET applied_script_digest = ? WHERE id = ?`, snap.previousAppliedScriptDigest ?? null, snap.episodeId);
      deleteDirectorUndoSnapshot(db, input.undoToken);
      db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
    });
  });

  if (blocked) return { ok: false, message: "拆镜后分集、镜头、场次、素材或关联记录已修改；为保护后续工作，已阻止整集撤销。" };

  return {
    ok: true,
    workspace: projects.openProject(input.projectId),
    message: "已撤销本次导演拆镜，恢复原镜头表与历史版本",
  };
}
