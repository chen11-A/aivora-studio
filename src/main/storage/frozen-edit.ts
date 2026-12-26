import { dirname } from "node:path";
import { isEpisodeFrozen } from "../../shared/rework-impact";
import { readWorkspaceFromDb } from "./project-reader";
import type { SqliteDriver } from "./sqlite-driver";

// Call inside the writer transaction before the first edit. Old projects without
// signoffs or formal deliveries do not need an additional workspace read.
export function guardEpisodeEdit(db: SqliteDriver, projectId: string, episodeId: string) {
  const tables = db.all<{name:string}>("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('episode_review_signoffs','export_delivery_records')");
  const signed = tables.some(t => t.name === "episode_review_signoffs") &&
    db.get("SELECT 1 FROM episode_review_signoffs WHERE episode_id=?", episodeId);
  const formal = tables.some(t => t.name === "export_delivery_records") &&
    db.get("SELECT 1 FROM export_delivery_records WHERE episode_id=? AND export_mode='formal' AND status IN ('published','publishing') LIMIT 1", episodeId);
  if (!signed && !formal) return;
  const ws = readWorkspaceFromDb(db, projectId, dirname(db.path));
  if (isEpisodeFrozen(ws, episodeId) || ws.deliveryRecords?.some(r =>
    r.episodeId === episodeId && r.exportMode === "formal" && r.status === "publishing"))
    throw new Error("本集正在正式交付或当前版已冻结。请保留原版，在独立副本中返修。");
}

export function guardShotEdit(db: SqliteDriver, projectId: string, shotId: string) {
  const row = db.get<{episode_id:string}>(
    "SELECT s.episode_id FROM shots s JOIN episodes e ON s.episode_id=e.id WHERE s.id=? AND e.project_id=?", shotId, projectId);
  if (!row) throw new Error("目标镜头不存在或不属于当前作品。");
  guardEpisodeEdit(db, projectId, row.episode_id);
}
