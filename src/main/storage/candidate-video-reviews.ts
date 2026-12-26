import { dirname } from "node:path";
import { REVIEW_BLOCKED } from "../../shared/candidate-review-context";
import { CandidateVerdictSchema, type CandidateVideoReview } from "../../shared/types/candidate-video-review";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import type { SqliteDriver } from "./sqlite-driver";

// Keep revisions independent of take deletion/recreation during undo. Archive
// restore remaps project_id but leaves the reviewer’s original scope intact.
export function installCandidateVideoReviews(db: SqliteDriver) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS candidate_video_reviews (
      revision INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL, original_project_id TEXT NOT NULL,
      episode_id TEXT NOT NULL, shot_id TEXT NOT NULL, take_id TEXT NOT NULL,
      media_sha256 TEXT NOT NULL, failed INTEGER NOT NULL CHECK(failed IN (0,1)),
      verdict_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS candidate_video_reviews_by_media
      ON candidate_video_reviews(project_id,shot_id,media_sha256,take_id,revision);

    -- A reimport of the same rejected bytes on this shot starts blocked, but
    -- never inherits marks, notes or a pass from a different version.
    CREATE VIEW IF NOT EXISTS candidate_video_review_state AS
    SELECT e.project_id, s.episode_id, s.id AS shot_id, t.id AS take_id,
      t.media_sha256, r.revision,
      (r.failed OR r.original_project_id <> e.project_id) AS blocked,
      CASE WHEN r.take_id=t.id THEN r.verdict_json END AS verdict_json
    FROM takes t JOIN shots s ON s.id=t.shot_id JOIN episodes e ON e.id=s.episode_id
    JOIN candidate_video_reviews r ON r.revision=COALESCE(
      (SELECT MAX(v.revision) FROM candidate_video_reviews v
       WHERE v.project_id=e.project_id AND v.episode_id=s.episode_id AND v.shot_id=s.id
         AND v.media_sha256=lower(t.media_sha256) AND v.take_id=t.id),
      (SELECT MAX(v.revision) FROM candidate_video_reviews v
       WHERE v.project_id=e.project_id AND v.episode_id=s.episode_id AND v.shot_id=s.id
         AND v.media_sha256=lower(t.media_sha256) AND v.failed=1
         AND NOT EXISTS (SELECT 1 FROM candidate_video_reviews n
           WHERE n.project_id=v.project_id AND n.episode_id=v.episode_id AND n.shot_id=v.shot_id
             AND n.media_sha256=v.media_sha256 AND n.take_id=v.take_id AND n.revision>v.revision))
    ) WHERE t.kind='video';

    -- Test the incoming choice inside the write transaction, including raw
    -- UPDATEs from undo/redo and seam adoption. Never clear a current choice.
    CREATE TRIGGER IF NOT EXISTS review_guard_shot_video
    BEFORE UPDATE OF selected_video_take_id ON shots
    WHEN NEW.selected_video_take_id IS NOT NULL AND NEW.selected_video_take_id IS NOT OLD.selected_video_take_id
      AND EXISTS (SELECT 1 FROM candidate_video_review_state
        WHERE shot_id=NEW.id AND take_id=NEW.selected_video_take_id AND blocked=1)
    BEGIN SELECT RAISE(ABORT, '${REVIEW_BLOCKED}'); END;

    CREATE TRIGGER IF NOT EXISTS review_guard_selected_take
    BEFORE UPDATE OF is_selected ON takes
    WHEN NEW.kind='video' AND NEW.is_selected=1 AND OLD.is_selected=0
      AND EXISTS (SELECT 1 FROM shots WHERE id=NEW.shot_id AND selected_video_take_id IS NOT NEW.id)
      AND EXISTS (SELECT 1 FROM candidate_video_review_state WHERE take_id=NEW.id AND blocked=1)
    BEGIN SELECT RAISE(ABORT, '${REVIEW_BLOCKED}'); END;

    -- Some restore paths insert the shot (including selection) before its takes.
    CREATE TRIGGER IF NOT EXISTS review_guard_restored_take
    AFTER INSERT ON takes
    WHEN NEW.kind='video' AND (NEW.is_selected=1 OR
        EXISTS (SELECT 1 FROM shots WHERE id=NEW.shot_id AND selected_video_take_id=NEW.id))
      AND EXISTS (SELECT 1 FROM candidate_video_review_state WHERE take_id=NEW.id AND blocked=1)
    BEGIN SELECT RAISE(ABORT, '${REVIEW_BLOCKED}'); END;
  `);
}

type ReviewRow = {
  project_id: string; episode_id: string; shot_id: string; take_id: string;
  media_sha256: string; revision: number; blocked: number; verdict_json: string | null;
};

export function readCandidateVideoReviews(db: SqliteDriver, projectId: string, shotId?: string) {
  const reviews = new Map<string, CandidateVideoReview>();
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type='view' AND name='candidate_video_review_state'")) return reviews;
  const rows = db.all<ReviewRow>(
    "SELECT * FROM candidate_video_review_state WHERE project_id=?" + (shotId ? " AND shot_id=?" : ""),
    projectId, ...(shotId ? [shotId] : []),
  );
  for (const row of rows) {
    let verdict: CandidateVideoReview["verdict"];
    try { verdict = row.verdict_json ? CandidateVerdictSchema.parse(JSON.parse(row.verdict_json)) : undefined; }
    catch { /* A corrupt legacy payload cannot count as approval. */ }
    reviews.set(row.take_id, {
      projectId, episodeId: row.episode_id, shotId: row.shot_id, takeId: row.take_id,
      mediaSha256: row.media_sha256, revision: row.revision, blocked: Boolean(row.blocked) || !verdict, verdict,
    });
  }
  return reviews;
}

export function assertCandidateReviewAllowsSelection(db: SqliteDriver, shotId: string, takeId: string) {
  const row = db.get<{ blocked: number; media_sha256: string; media_path: string; verdict_json: string | null }>(
    `SELECT r.blocked,r.media_sha256,t.media_path,r.verdict_json FROM candidate_video_review_state r
     JOIN takes t ON t.id=r.take_id WHERE r.shot_id=? AND r.take_id=?`, shotId, takeId,
  );
  if (!row) return;
  if (row.blocked || !row.verdict_json) throw new Error(REVIEW_BLOCKED);
  try {
    const record = CandidateVerdictSchema.parse(JSON.parse(row.verdict_json));
    if (!record.marks.includes("fail") &&
        hashConfinedFile(dirname(db.path), row.media_path) === row.media_sha256.toLowerCase()) return;
  } catch { /* Keep filesystem paths out of IPC errors. */ }
  throw new Error("审片依据或视频内容已变化，请重新导入并复核原片。");
}
