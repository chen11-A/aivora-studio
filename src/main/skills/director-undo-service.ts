import { randomUUID } from "node:crypto";
import type {
  DirectorUndoArchiveSummary,
  DirectorUndoRecordStatus,
} from "../../shared/director-v33-types";
import type { ProjectWorkspace } from "../../shared/types/domain";
import {
  deleteDirectorUndoSnapshot,
  loadDirectorUndoSnapshot,
  type PersistedDirectorUndoSnapshot,
} from "../storage/project-maintenance";
import { readWorkspaceFromDb } from "../storage/project-reader";
import type { ProjectStore } from "../storage/project-store";
import { restoreShotLinkedRows } from "../storage/shot-linked-snapshot";
import { decodeSqlSnapshotValue } from "../storage/sql-row-snapshot";
import type { SqliteDriver, SqlParam } from "../storage/sqlite-driver";
import { directorUndoStateDigest, hasRemainingAssetReference } from "./director-undo-guard";

function hasTable(db: SqliteDriver, tableName: string): boolean {
  return Boolean(
    db.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
      tableName,
    ),
  );
}

// Restore, don't replay an edit: updateShotInDb would retime audio/cues and
// revalidate previously split clips against today's manual-edit limits.
function restoreShot(db: SqliteDriver, sh: PersistedDirectorUndoSnapshot["shots"][number], now: string): void {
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

function restoreScene(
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

function parseArchiveSummary(row: {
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

export function migrateLegacyDirectorUndoToReadOnly(
  projects: ProjectStore,
  input: { projectId: string; episodeId: string; undoToken?: string | null },
): { ok: boolean; status: DirectorUndoRecordStatus; message: string } {
  const beforeStatus = inspectDirectorUndoStatus(projects, input.projectId, input.episodeId);
  if (!beforeStatus.canMigrateToReadOnly) {
    return {
      ok: false,
      status: beforeStatus,
      message:
        beforeStatus.status === "restorable"
          ? "当前撤销记录已具备完整校验快照，无需迁移。"
          : beforeStatus.status === "migrated_readonly"
            ? "该旧撤销记录已迁移为只读快照归档。"
            : "当前分集没有需要安全迁移的旧撤销记录。",
    };
  }

  const targetToken = input.undoToken?.trim() || beforeStatus.undoToken || `legacy_${randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();

  projects.withProjectDb(input.projectId, (db, dirPath) => {
    if (!hasTable(db, "director_undo_readonly_archives")) {
      throw new Error("缺少 director_undo_readonly_archives 表，请先升级工程库架构。");
    }
    db.transaction(() => {
      const ws = readWorkspaceFromDb(db, input.projectId, dirPath);
      const epScenes = ws.scenes.filter((s) => s.episodeId === input.episodeId);
      const epShots = ws.shots.filter((s) => s.episodeId === input.episodeId);
      const epShotIds = new Set(epShots.map((s) => s.id));
      const epTakes = ws.takes.filter((t) => epShotIds.has(t.shotId));

      const legacySnapRow = db.get<{ undo_token: string; snapshot_json: string; created_at: string }>(
        `SELECT undo_token, snapshot_json, created_at FROM director_undo_snapshots WHERE episode_id = ? AND project_id = ?`,
        input.episodeId,
        input.projectId,
      );
      const appliedRows = db.all<{
        proposal_id: string;
        script_sha256: string;
        dependency_sha256: string;
        undo_token: string | null;
        applied_at: string;
      }>(
        `SELECT proposal_id, script_sha256, dependency_sha256, undo_token, applied_at
         FROM applied_director_proposals
         WHERE project_id = ? AND episode_id = ?
         ORDER BY applied_at DESC`,
        input.projectId,
        input.episodeId,
      );

      const reason =
        beforeStatus.status === "legacy_unverified"
          ? "旧版撤销快照缺少拆镜后状态校验摘要或关键字段，已冻结为只读归档以防止误还原覆盖后续工作。"
          : "历史拆镜记录缺少原始撤销快照，已生成当前分集只读归档以保留核对证据，禁止误还原。";

      const payload = {
        readOnly: true,
        migratedAt: now,
        sourceStatus: beforeStatus.status,
        reason,
        legacySnapshotRaw: legacySnapRow?.snapshot_json ?? null,
        legacySnapshotCreatedAt: legacySnapRow?.created_at ?? null,
        appliedProposals: appliedRows,
        currentEpisodeReadOnlySnapshot: {
          episodeId: input.episodeId,
          scenes: epScenes.map((s) => ({ id: s.id, orderIndex: s.orderIndex, title: s.title })),
          shots: epShots.map((s) => ({
            id: s.id,
            sceneId: s.sceneId,
            orderIndex: s.orderIndex,
            title: s.title,
            scale: s.scale,
            cameraMove: s.cameraMove,
            durationSec: s.durationSec,
            dialogue: s.dialogue,
            speaker: s.speaker,
          })),
          takes: epTakes.map((t) => ({
            id: t.id,
            shotId: t.shotId,
            kind: t.kind,
            mediaPath: t.mediaPath,
            mediaSha256: t.mediaSha256,
          })),
        },
      };

      db.run(
        `INSERT OR REPLACE INTO director_undo_readonly_archives
           (id, project_id, episode_id, undo_token, source_status, reason, readonly_snapshot_json, migrated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        `ro_undo_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
        input.projectId,
        input.episodeId,
        targetToken,
        beforeStatus.status,
        reason,
        JSON.stringify(payload),
        now,
      );

      if (legacySnapRow) {
        db.run(
          `DELETE FROM director_undo_snapshots WHERE episode_id = ? AND project_id = ?`,
          input.episodeId,
          input.projectId,
        );
      }
    });
  });

  const afterStatus = inspectDirectorUndoStatus(projects, input.projectId, input.episodeId);
  return {
    ok: true,
    status: afterStatus,
    message: "已为旧撤销记录安全生成只读快照归档，当前分集内容未改动且不会误还原。",
  };
}

export function undoDirectorApplyInDb(
  projects: ProjectStore,
  input: { projectId: string; undoToken: string },
): {
  ok: boolean;
  readOnlyArchive?: boolean;
  legacyMissingSnapshot?: boolean;
  workspace?: ProjectWorkspace;
  message: string;
} {
  const preCheck = projects.withProjectDb(input.projectId, (db) => {
    if (hasTable(db, "director_undo_readonly_archives")) {
      const archived = db.get<{ id: string }>(
        `SELECT id FROM director_undo_readonly_archives WHERE project_id = ? AND undo_token = ?`,
        input.projectId,
        input.undoToken,
      );
      if (archived) {
        return { kind: "readonly_archive" as const };
      }
    }
    const snap = loadDirectorUndoSnapshot(db, input.undoToken);
    if (!snap) {
      const orphanApplied = db.get<{ proposal_id: string }>(
        `SELECT proposal_id FROM applied_director_proposals WHERE project_id = ? AND undo_token = ?`,
        input.projectId,
        input.undoToken,
      );
      if (orphanApplied) {
        return { kind: "missing_snapshot" as const };
      }
      return { kind: "not_found" as const };
    }
    if (snap.projectId !== input.projectId) {
      return { kind: "not_found" as const };
    }
    if (
      !snap.postApplyDigest ||
      !Array.isArray(snap.scenes) ||
      !Array.isArray(snap.shots) ||
      !Array.isArray(snap.takes)
    ) {
      return { kind: "legacy_unverified" as const };
    }
    return { kind: "ok" as const, snap };
  });

  if (preCheck.kind === "readonly_archive") {
    return {
      ok: false,
      readOnlyArchive: true,
      message:
        "该旧撤销记录已安全迁移为只读快照归档，因缺少原始变更校验摘要无法自动还原，现有分集内容已保护不变。",
    };
  }
  if (preCheck.kind === "missing_snapshot") {
    return {
      ok: false,
      legacyMissingSnapshot: true,
      message:
        "该旧撤销记录缺少有效快照，为防止误还原已拒绝撤销；请在剧本页点击「安全迁移为只读快照」冻结归档。",
    };
  }
  if (preCheck.kind === "legacy_unverified") {
    return {
      ok: false,
      legacyMissingSnapshot: true,
      message:
        "该旧撤销记录缺少拆镜后状态校验摘要，为防止覆盖拆镜后的新工作已拒绝自动还原；请安全迁移为只读快照归档。",
    };
  }
  if (preCheck.kind === "not_found") {
    return { ok: false, message: "撤销快照已失效或不存在" };
  }

  const snap = preCheck.snap;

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
      if (
        snap.postApplyDigest &&
        directorUndoStateDigest(db, snap.episodeId, snap.createdAssetIds) !== snap.postApplyDigest
      ) {
        blocked = true;
        return;
      }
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

      if (hasTable(db, "director_split_dialogue_approvals")) {
        db.run(`DELETE FROM director_split_dialogue_approvals WHERE episode_id = ?`, snap.episodeId);
      }
      db.run(`DELETE FROM shots WHERE episode_id = ?`, snap.episodeId);
      db.run(`DELETE FROM scenes WHERE episode_id = ?`, snap.episodeId);
      for (const sc of snap.scenes) restoreScene(db, sc);
      for (const sh of snap.shots) restoreShot(db, sh, now);
      restoreShotLinkedRows(db, snap.shotLinkedRows ?? []);
      const hasProvTable = hasTable(db, "director_character_provenance");
      for (const assetId of snap.createdAssetIds) {
        if (referencedElsewhere.has(assetId) || hasRemainingAssetReference(db, assetId)) continue;
        const row = db.get<{ locked_ref: number; media_path: string | null }>(
          `SELECT locked_ref, media_path FROM assets WHERE id = ?`,
          assetId,
        );
        if (!row) continue;
        const mediaPath = row.media_path ? String(row.media_path).toLowerCase() : "";
        const hasCustomRaster = Boolean(mediaPath) && !mediaPath.endsWith(".svg");
        if (Number(row.locked_ref) === 1 || hasCustomRaster) continue;
        if (hasProvTable) {
          db.run(`DELETE FROM director_character_provenance WHERE asset_id = ?`, assetId);
        }
        db.run(`DELETE FROM assets WHERE id = ?`, assetId);
      }
      for (const review of snap.firstFrameReviews ?? []) {
        db.run("INSERT INTO first_frame_critical_reviews (shot_id,input_digest,conditions_json,confirmed_at) VALUES (?,?,?,?)",
          review.shot_id, review.input_digest, review.conditions_json, review.confirmed_at);
      }
      for (const approval of snap.dialogueApprovals ?? []) {
        db.run(
          `INSERT INTO dialogue_adaptation_approvals (shot_id, proposal_id, input_digest, approved_at) VALUES (?, ?, ?, ?)`,
          approval.shot_id,
          approval.proposal_id,
          approval.input_digest,
          approval.approved_at,
        );
      }
      for (const tk of snap.takes) {
        db.run(
          `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, duration_sec, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      db.run(
        `UPDATE episodes SET applied_script_digest = ? WHERE id = ?`,
        snap.previousAppliedScriptDigest ?? null,
        snap.episodeId,
      );
      deleteDirectorUndoSnapshot(db, input.undoToken);
      db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
    });
  });

  if (blocked) {
    return {
      ok: false,
      message: "拆镜后分集、镜头、场次、素材或关联记录已修改；为保护后续工作，已阻止整集撤销。",
    };
  }

  return {
    ok: true,
    workspace: projects.openProject(input.projectId),
    message: "已撤销本次导演拆镜，恢复原镜头表与历史版本",
  };
}
