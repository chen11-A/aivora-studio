import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "./json";
import { instanceKey } from "./instance";
import type { ProjectContent, ProjectSnapshot } from "./types";
export const PROJECT_DB_FILENAME = "project.v4.sqlite";
export const SCHEMA_VERSION = 1 as const;
export const APPLICATION_ID = 0x41493430; // "AI40", separate from old project files.

export interface StateRow { revision: number; cursor: number; content: string; has_redo: number; }
export interface HistoryRow { forward_json: string; inverse_json: string; }

export function configureDatabase(database: DatabaseSync): void {
  database.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
}

export const bundleTransactions = new WeakSet<DatabaseSync>();
export function transaction<T>(database: DatabaseSync, body: () => T): T {
  // No async callbacks or remote/file-hash work inside this single SQLite transaction.
  if (bundleTransactions.has(database)) return body();
  database.exec("BEGIN IMMEDIATE;");
  try {
    const result = body();
    database.exec("COMMIT;");
    return result;
  } catch (error) {
    try { database.exec("ROLLBACK;"); } catch { /* keep original failure */ }
    throw error;
  }
}

export function assertRevision(revision: number): void {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("基准修订号无效。");
}

export class ProjectConflictError extends Error {
  constructor(readonly expectedRevision: number, readonly actualRevision: number) {
    super(`工程版本已变化（请求 ${expectedRevision}，当前 ${actualRevision}），请刷新后再操作。`);
    this.name = "ProjectConflictError";
  }
}

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function readState(database: DatabaseSync): StateRow {
  const row = database.prepare("SELECT revision,cursor,content,EXISTS(SELECT 1 FROM history WHERE position > state.cursor) AS has_redo FROM state WHERE singleton = 1").get() as unknown as StateRow | undefined;
  if (!row || !Number.isSafeInteger(row.revision) || !Number.isSafeInteger(row.cursor) || row.revision < 0 || row.cursor < 0 || typeof row.content !== "string") {
    throw new Error("工程状态不存在或已损坏。");
  }
  return row;
}

export function snapshotFrom<T>(row: StateRow): ProjectSnapshot<T> {
  const content = JSON.parse(row.content) as ProjectContent<T>;
  content.production.episodeOverlays ??= [];
  return { ...content, schemaVersion: SCHEMA_VERSION, revision: row.revision, canUndo: row.cursor > 0, canRedo: row.has_redo === 1 };
}

export function inspectProjectIdentity(directory:string) {
  const instance = instanceKey(directory);
  const db = new DatabaseSync(join(realpathSync(directory),PROJECT_DB_FILENAME),{readOnly:true});
  try {
    if (db.prepare("PRAGMA application_id").get()?.application_id !== APPLICATION_ID ||
        db.prepare("PRAGMA user_version").get()?.user_version !== SCHEMA_VERSION)
      throw Error("不是受支持的 v4 工程，不执行旧版本迁移。");
    const snapshot = snapshotFrom<unknown>(readState(db));
    if (instanceKey(directory)!==instance) throw Error("读取时工程被替换。");
    return {instance,projectId:snapshot.project.id,revision:snapshot.revision};
  } finally { db.close(); }
}


