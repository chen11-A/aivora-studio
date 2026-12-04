import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type SqlParam = SQLInputValue;

export interface SqliteDriver {
  readonly engine: "node:sqlite";
  readonly path: string;
  exec(sql: string): void;
  get<T extends Record<string, unknown>>(sql: string, ...params: SqlParam[]): T | undefined;
  all<T extends Record<string, unknown>>(sql: string, ...params: SqlParam[]): T[];
  run(sql: string, ...params: SqlParam[]): { changes: number | bigint };
  transaction<T>(fn: () => T): T;
  isInTransaction(): boolean;
  vacuumInto(destinationPath: string): void;
  integrityCheck(): boolean;
  close(): void;
}

export type OpenSqliteOptions = {
  busyTimeoutMs?: number;
  readOnly?: boolean;
};

/**
 * Thin SQLite abstraction over Electron's built-in `node:sqlite` (zero native ABI build risk).
 * Every database operation goes through this seam so swapping engines stays a 1-file change.
 */
export function openSqlite(dbPath: string, options: OpenSqliteOptions = {}): SqliteDriver {
  const readOnly = Boolean(options.readOnly);
  if (dbPath !== ":memory:" && !readOnly) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const busyTimeoutMs =
    typeof options.busyTimeoutMs === "number" && Number.isFinite(options.busyTimeoutMs)
      ? Math.max(0, Math.floor(options.busyTimeoutMs))
      : 5000;
  const db = readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
  db.exec("PRAGMA temp_store = MEMORY;");
  db.exec("PRAGMA cache_size = -16000;");
  if (!readOnly) {
    db.exec("PRAGMA foreign_keys = ON;");
    if (dbPath !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA synchronous = NORMAL;");
    }
  }

  const MAX_STMT_CACHE = 128;
  const stmtCache = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  const TX_CONTROL_SQL =
    /^\s*(?:BEGIN(?:\s+\w+)?|COMMIT|END|ROLLBACK(?:\s+TO(?:\s+SAVEPOINT)?\s+\w+)?|SAVEPOINT\s+\w+|RELEASE(?:\s+SAVEPOINT)?\s+\w+)\s*;?\s*$/i;

  const prepareCached = (sql: string) => {
    const hit = stmtCache.get(sql);
    if (hit) {
      stmtCache.delete(sql);
      stmtCache.set(sql, hit);
      return hit;
    }
    const stmt = db.prepare(sql);
    if (stmtCache.size >= MAX_STMT_CACHE) {
      const oldestKey = stmtCache.keys().next().value;
      if (oldestKey !== undefined) stmtCache.delete(oldestKey);
    }
    stmtCache.set(sql, stmt);
    return stmt;
  };

  let inTransaction = false;
  let savepointDepth = 0;

  return {
    engine: "node:sqlite",
    path: dbPath,
    exec(sql: string) {
      if (!TX_CONTROL_SQL.test(sql)) {
        stmtCache.clear();
      }
      db.exec(sql);
    },
    get<T extends Record<string, unknown>>(sql: string, ...params: SqlParam[]): T | undefined {
      const row = prepareCached(sql).get(...params);
      return row as T | undefined;
    },
    all<T extends Record<string, unknown>>(sql: string, ...params: SqlParam[]): T[] {
      const rows = prepareCached(sql).all(...params);
      return rows as T[];
    },
    run(sql: string, ...params: SqlParam[]) {
      const result = prepareCached(sql).run(...params);
      return { changes: result.changes };
    },
    isInTransaction(): boolean {
      return inTransaction;
    },
    transaction<T>(fn: () => T): T {
      if (inTransaction) {
        // DB1 / FIX-04: Nested transaction uses SAVEPOINT so an inner throw caught by the outer tx
        // rolls back cleanly without corrupting or leaving half-written state in the outer transaction.
        savepointDepth += 1;
        const sp = `sp_${savepointDepth}`;
        db.exec(`SAVEPOINT ${sp};`);
        let released = false;
        try {
          const res = fn();
          db.exec(`RELEASE SAVEPOINT ${sp};`);
          released = true;
          return res;
        } catch (error) {
          if (!released) {
            try {
              db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
              db.exec(`RELEASE SAVEPOINT ${sp};`);
            } catch {
              // Preserve primary error
            }
          }
          throw error;
        } finally {
          savepointDepth = Math.max(0, savepointDepth - 1);
        }
      }
      // DB1: Only enter transaction state AFTER BEGIN IMMEDIATE succeeds so a busy lock
      // never poisons subsequent transactions into executing bare writes without rollback.
      db.exec("BEGIN IMMEDIATE;");
      inTransaction = true;
      let committed = false;
      try {
        const result = fn();
        db.exec("COMMIT;");
        committed = true;
        return result;
      } catch (error) {
        if (!committed) {
          try {
            db.exec("ROLLBACK;");
          } catch {
            // Preserve the primary error; never let cleanup failure mask root cause.
          }
        }
        throw error;
      } finally {
        inTransaction = false;
        savepointDepth = 0;
      }
    },
    vacuumInto(destinationPath: string) {
      stmtCache.clear();
      mkdirSync(dirname(destinationPath), { recursive: true });
      const escaped = destinationPath.replaceAll("'", "''");
      db.exec(`VACUUM INTO '${escaped}';`);
    },
    integrityCheck(): boolean {
      const row = prepareCached("PRAGMA integrity_check;").get() as
        | { integrity_check?: string }
        | undefined;
      return row?.integrity_check === "ok";
    },
    close() {
      stmtCache.clear();
      db.close();
    },
  };
}
