import { previewTimelineSnapshotKey } from "../../shared/preview-timeline";
import { isEpisodeFrozen } from "../../shared/rework-impact";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import type { ProjectStore } from "./project-store";
import type { SqliteDriver } from "./sqlite-driver";

// Only a rejection made here can be undone here. Any later metadata owner
// writing rejected (notably seam-wide discards) invalidates the local receipt.
export function installLocalRejectionJournal(db: SqliteDriver) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS local_rejection (
      take_id TEXT PRIMARY KEY, shot_id TEXT NOT NULL, episode_id TEXT NOT NULL,
      project_id TEXT NOT NULL, media_sha256 TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS invalidate_local_rejection
    AFTER UPDATE OF rejected ON takes
    BEGIN DELETE FROM local_rejection WHERE take_id = OLD.id; END;
    CREATE TRIGGER IF NOT EXISTS remove_local_rejection
    AFTER DELETE ON takes
    BEGIN DELETE FROM local_rejection WHERE take_id = OLD.id; END;
    CREATE TRIGGER IF NOT EXISTS no_rejected_video_selection
    BEFORE UPDATE OF selected_video_take_id ON shots
    WHEN NEW.selected_video_take_id IS NOT OLD.selected_video_take_id
     AND EXISTS (SELECT 1 FROM takes WHERE id = NEW.selected_video_take_id AND rejected = 1)
    BEGIN SELECT RAISE(ABORT, '该候选已被拒绝，请先撤销拒绝。'); END;
  `);
}

export type LocalRejectionScope = {
  shotId: string; episodeId: string; expectedTimeline: string;
};

export function assertTakeMutable(ws: ProjectWorkspace, id: string, removing = false) {
  const take = ws.takes.find(t => t.id === id);
  const shot = ws.shots.find(s => s.id === take?.shotId);
  if (!shot || !take) throw new Error("找不到镜头或候选版本。");
  if (shot.locked || isEpisodeFrozen(ws, shot.episodeId)) throw new Error("镜头或分集已冻结，不能更改候选。");
  if (removing && (take.isSelected || ws.shots.some(s =>
    [s.selectedVideoTakeId, s.selectedImageTakeId, s.selectedSpeechTakeId, s.preservedNativeAudio?.sourceTakeId].includes(id) ||
    (s.preservedNativeAudio && (s.preservedNativeAudio.mediaPath === take.mediaPath ||
      s.preservedNativeAudio.mediaSha256 === take.mediaSha256)) ||
    (s.seamState?.seamContinuations ?? s.performanceSheet?.seamContinuations ?? []).some(c =>
      c.candidateTakeId === id && c.status !== "discarded"))))
    throw new Error("该版本正用于画面、原声或接缝，请先解除关联。");
  return { shot, take };
}

export function updateLocalRejection(projects: ProjectStore, input: {
  projectId: string; takeId: string; rejected?: boolean; decision?: LocalRejectionScope;
}): { ok: boolean; workspace?: ProjectWorkspace; message: string } {
  try {
    projects.withProjectDb(input.projectId, db => db.transaction(() => {
      const ws = projects.openProject(input.projectId);
      const { shot, take } = assertTakeMutable(ws, input.takeId, true);
      const scope = input.decision;
      if (!scope || scope.episodeId !== shot.episodeId || scope.shotId !== shot.id || take.kind !== "video" ||
          typeof input.rejected !== "boolean" || !!take.rejected === input.rejected ||
          previewTimelineSnapshotKey(ws, shot.episodeId) !== scope.expectedTimeline)
        throw new Error("候选或分集已变化，请核对后重试。");
      if (!take.mediaSha256 || hashConfinedFile(ws.dirPath, take.mediaPath) !== take.mediaSha256)
        throw new Error("无法核对候选文件，请先检查素材。");
      const ids = [take.id, shot.id, shot.episodeId, input.projectId, take.mediaSha256] as const;
      if (!input.rejected && !db.get(
        "SELECT 1 FROM local_rejection WHERE take_id=? AND shot_id=? AND episode_id=? AND project_id=? AND media_sha256=?",
        ...ids,
      )) throw new Error("此版没有本镜拒绝记录，不能撤销其他来源的弃用。");
      db.run("UPDATE takes SET rejected=? WHERE id=? AND shot_id=?", input.rejected ? 1 : 0, take.id, shot.id);
      const now = new Date().toISOString();
      if (input.rejected) db.run(
        "INSERT INTO local_rejection (take_id,shot_id,episode_id,project_id,media_sha256,created_at) VALUES(?,?,?,?,?,?)",
        ...ids, now,
      );
      db.run("UPDATE projects SET updated_at=? WHERE id=?", now, input.projectId);
    }));
    return { ok: true, workspace: projects.openProject(input.projectId),
      message: input.rejected ? "已拒绝，保留素材，随时可撤销本次拒绝。" : "已撤销拒绝，仍为候选。原审片结论保持有效。" };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : "未能更新候选。" };
  }
}
