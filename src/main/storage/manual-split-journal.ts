import type { ManualSplitUndo, ShotSplitRestoreSnapshot } from "../../shared/types/v24-ipc";
import { splitShotAtTimeInDb, unsplitShotInDb } from "./shot-timeline-ops";
import { encodeSqlRow } from "./sql-row-snapshot";
import type { SqliteDriver, SqlParam } from "./sqlite-driver";

type SplitInput = Parameters<typeof splitShotAtTimeInDb>[1];

// Speech detection can yield to other edits. Compare the actual source and
// submitted shot again inside the transaction before computing either half.
export function manualSplitBasis(db: SqliteDriver, input: SplitInput): string {
  const shot = db.get<Record<string, SqlParam>>(
    `SELECT s.* FROM shots s JOIN episodes e ON e.id=s.episode_id
     JOIN scenes c ON c.id=s.scene_id AND c.episode_id=e.id
     WHERE e.project_id=? AND s.id=?`, input.projectId, input.shotId,
  );
  if (!shot || !Number.isFinite(input.splitOffsetSec)) throw new Error("拆镜位置或镜头归属无效。");
  const takes = db.all<Record<string, SqlParam>>(
    "SELECT * FROM takes WHERE shot_id=? ORDER BY id", input.shotId,
  );
  return JSON.stringify([encodeSqlRow(shot), takes.map(encodeSqlRow)]);
}

// Only interactive splits create undo commands. Long-take assignment uses
// the same split primitive inside its own, larger operation.
export function splitWithJournal(db: SqliteDriver, input: SplitInput, basis: string) {
  return db.transaction(() => {
    if (manualSplitBasis(db, input) !== basis) throw new Error("拆镜准备期间镜头或素材已变化，请重新定位。");
    const result = splitShotAtTimeInDb(db, input);
    const { firstShotId, secondShotId, snapshot } = result;
    if (!snapshot.postSplitDigest) throw new Error("无法保存拆镜撤销记录，已取消拆镜。");
    db.run(
      `INSERT INTO manual_split_undo
        (project_id, episode_id, first_id, second_id, offset_sec, created_ms, digest, snapshot_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      input.projectId, snapshot.episodeId, firstShotId, secondShotId, input.splitOffsetSec,
      Date.now(), snapshot.postSplitDigest, JSON.stringify(snapshot),
    );
    db.run(
      `DELETE FROM manual_split_undo WHERE project_id=? AND seq NOT IN
       (SELECT seq FROM manual_split_undo WHERE project_id=? ORDER BY seq DESC LIMIT 50)`,
      input.projectId, input.projectId,
    );
    return result;
  });
}

type Entry = {
  episode_id: string; first_id: string; second_id: string;
  offset_sec: number; created_ms: number; digest: string;
};

// Load only handles. The original dialogue and other snapshot data stay
// in the project database and never enter the browser's selection journal.
export function listManualSplitUndo(db: SqliteDriver, projectId: string): ManualSplitUndo[] {
  const rows = db.all<Entry>(
    `SELECT u.episode_id, u.first_id, u.second_id, u.offset_sec, u.created_ms, u.digest
     FROM manual_split_undo u
     JOIN episodes e ON e.id=u.episode_id AND e.project_id=u.project_id
     JOIN shots a ON a.id=u.first_id AND a.episode_id=e.id
     JOIN shots b ON b.id=u.second_id AND b.episode_id=e.id
     WHERE u.project_id=? ORDER BY u.seq DESC LIMIT 50`, projectId,
  );
  return rows.reverse().filter(r =>
    Number.isFinite(r.offset_sec) && r.offset_sec > 0 && Number.isSafeInteger(r.created_ms) &&
    typeof r.digest === "string" && /^[a-f0-9]{64}$/.test(r.digest),
  ).map(r => ({
    kind: "shot_split", projectId, episodeId: r.episode_id,
    firstShotId: r.first_id, secondShotId: r.second_id, splitOffsetSec: r.offset_sec,
    timestampMs: r.created_ms, label: "无损拆镜",
    snapshot: { episodeId: r.episode_id, postSplitDigest: r.digest },
  }));
}

type UndoInput = Pick<ManualSplitUndo, "projectId" | "firstShotId" | "secondShotId" | "snapshot">;

export function unsplitWithJournal(db: SqliteDriver, input: UndoInput): void {
  db.transaction(() => {
    const { projectId, firstShotId, secondShotId } = input;
    const { postSplitDigest, episodeId } = input.snapshot;
    if (!postSplitDigest || !episodeId) throw new Error("撤销记录缺少拆镜校验信息。");
    const record = db.get<{ seq: number; snapshot_json: string }>(
      `SELECT seq, snapshot_json FROM manual_split_undo WHERE project_id=? AND episode_id=?
       AND first_id=? AND second_id=? AND digest=?`,
      projectId, episodeId, firstShotId, secondShotId, postSplitDigest,
    );
    if (!record) throw new Error("拆镜记录已失效或已撤销，请重新打开作品。");
    const snapshot = JSON.parse(record.snapshot_json) as ShotSplitRestoreSnapshot;
    if (snapshot.episodeId !== episodeId || snapshot.postSplitDigest !== postSplitDigest)
      throw new Error("拆镜记录与原始快照不符，已保留当前内容。");
    // unsplitShotInDb verifies the snapshot and live rows with splitStateDigest,
    // including candidates, linked records and episode cues. A conflict rolls back both operations.
    unsplitShotInDb(db, { projectId, firstShotId, secondShotId, snapshot });
    const removed = db.run("DELETE FROM manual_split_undo WHERE seq=? AND project_id=?", record.seq, projectId);
    if (Number(removed.changes) !== 1) throw new Error("撤销记录已变化，操作已回滚。");
  });
}
