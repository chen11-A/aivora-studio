import type { SqliteDriver } from "./sqlite-driver";
import type { ProjectWorkspace } from "../../shared/types/domain";

type Image = { mediaPath: string; mediaSha256: string };

export function installEndFrames(db: SqliteDriver) {
  db.exec(`CREATE TABLE IF NOT EXISTS end_frame_candidates (
    shot_id TEXT NOT NULL, episode_id TEXT NOT NULL, media_path TEXT NOT NULL,
    sha TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (shot_id, sha)
  )`);
}

// Keep late returns off the shot and out of the first-frame take pool, even on recovery.
export function retainEndFrame(db: SqliteDriver, shotId: string, media: Image) {
  const row = db.get<{episode_id: string}>("SELECT episode_id FROM shots WHERE id=?", shotId);
  if (!row || !media.mediaPath || !/^[a-f0-9]{64}$/i.test(media.mediaSha256))
    throw new Error("缺少有效的尾帧归属或摘要。");
  db.run(`INSERT INTO end_frame_candidates(shot_id,episode_id,media_path,sha,created_at) VALUES(?,?,?,?,?)
    ON CONFLICT(shot_id,sha) DO UPDATE SET media_path=excluded.media_path`,
    shotId, row.episode_id, media.mediaPath, media.mediaSha256, new Date().toISOString());
}

export function endFrameCandidates(db: SqliteDriver): NonNullable<ProjectWorkspace["endFrameCandidates"]> {
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='end_frame_candidates'")) return [];
  return db.all<{shotId:string;episodeId:string;mediaPath:string;mediaSha256:string}>(
    `SELECT c.shot_id AS shotId, c.episode_id AS episodeId, c.media_path AS mediaPath, c.sha AS mediaSha256
     FROM end_frame_candidates c JOIN shots s ON s.id=c.shot_id AND s.episode_id=c.episode_id
     ORDER BY c.created_at DESC, c.rowid DESC`);
}
