import { randomUUID } from "node:crypto";
import type { ExternalDownloadEvent } from "../../shared/types/external-pack";
import { openSqlite, type SqliteDriver } from "./sqlite-driver";

export type PendingReturn = { id: string; event: ExternalDownloadEvent; projectId: string | null };
type RecordRow = { id: string; event_json: string; project_id: string };
function decode(row: RecordRow): PendingReturn {
  return { id: row.id, event: JSON.parse(row.event_json), projectId: row.project_id || null };
}

/** Separate app-local DB. Never modifies the format of a creator's project. */
export class ExternalInboxQueue {
  readonly db: SqliteDriver;
  constructor(file = ":memory:") {
    this.db = openSqlite(file);
    this.db.exec(`CREATE TABLE IF NOT EXISTS pending (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, sha TEXT NOT NULL,
      source TEXT NOT NULL, event_json TEXT NOT NULL,
      UNIQUE(project_id, sha), UNIQUE(project_id, source)
    )`);
  }

  enqueue(event: ExternalDownloadEvent, projectId: string | null): string {
    const project = projectId ?? "";
    return this.db.transaction(() => {
      // Replacing a download invalidates the old item ID and any in-flight confirmation.
      this.db.run("DELETE FROM pending WHERE project_id=? AND source=? AND sha<>?", project, event.filePath, event.sha256);
      const prior = this.db.get<RecordRow>("SELECT * FROM pending WHERE project_id=? AND sha=?", project, event.sha256);
      if (prior) return prior.id;
      const id = `inb_${randomUUID()}`;
      this.db.run("INSERT INTO pending VALUES (?,?,?,?,?)", id, project, event.sha256, event.filePath, JSON.stringify(event));
      return id;
    });
  }

  list(projectId: string): PendingReturn[] {
    return this.db.all<RecordRow>("SELECT * FROM pending WHERE project_id IN ('',?) ORDER BY rowid DESC", projectId).map(decode);
  }

  get(id: string): PendingReturn | undefined {
    const row = this.db.get<RecordRow>("SELECT * FROM pending WHERE id=?", id);
    return row && decode(row);
  }

  dismiss(id: string): boolean {
    return this.db.run("DELETE FROM pending WHERE id=?", id).changes === 1;
  }

  /** SQLite serializes competing windows. A throw rolls back dismissal, including on process loss. */
  consume<T>(pending: PendingReturn, write: () => T): T {
    return this.db.transaction(() => {
      const deleted = this.db.run("DELETE FROM pending WHERE id=? AND project_id=? AND sha=?",
        pending.id, pending.projectId ?? "", pending.event.sha256);
      if (deleted.changes !== 1) throw new Error("该收件条目已处理或已变化，请刷新。");
      return write();
    });
  }
}
