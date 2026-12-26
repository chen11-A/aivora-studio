import { randomUUID } from "node:crypto";
import type { DirectorUndoRecordStatus } from "../../shared/director-v33-types";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { deleteDirectorUndoSnapshot, loadDirectorUndoSnapshot } from "../storage/project-maintenance";
import { readWorkspaceFromDb } from "../storage/project-reader";
import type { ProjectStore } from "../storage/project-store";
import { restoreShotLinkedRows } from "../storage/shot-linked-snapshot";

import { directorUndoStateDigest, hasRemainingAssetReference } from "./director-undo-guard";
import { hasTable, restoreShot, restoreScene, inspectDirectorUndoStatus } from "./director-undo-inspection";
export { inspectDirectorUndoStatus } from "./director-undo-inspection";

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
          `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, duration_sec, created_at, job_id, rating, favorite, rejected, has_audio, width, height)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          tk.jobId ?? null, tk.rating ?? 0, tk.favorite ? 1 : 0, tk.rejected ? 1 : 0,
          tk.hasAudio == null ? null : Number(tk.hasAudio), tk.width ?? null, tk.height ?? null,
        );
      }
      restoreShotLinkedRows(db, snap.shotLinkedRows ?? []);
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
