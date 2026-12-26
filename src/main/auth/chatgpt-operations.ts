import { randomUUID } from "node:crypto";
import type { SqliteDriver } from "../storage/sqlite-driver";

export class RefreshInProgress extends Error {}
type Lane = "login" | "catalog" | "refresh";
type Lease = { lane: Lane; owner: string; generation: string; expires: number };

// Stored in global.db, shared by desktop processes. Only random IDs and deadlines, no credentials.
// The transaction encloses compare-and-write only. Network waits never hold a SQLite writer.
export class ChatGptOperations {
  constructor(private readonly db: SqliteDriver) {
    db.exec(`CREATE TABLE IF NOT EXISTS chatgpt_operations (
      lane TEXT PRIMARY KEY, owner TEXT NOT NULL, generation TEXT NOT NULL, expires INTEGER NOT NULL
    )`);
  }

  private generation(): string {
    return this.db.get<{ generation: string }>(
      "SELECT generation FROM connection_identity WHERE scope=?", "oauth:chatgpt-web",
    )?.generation ?? "";
  }

  begin(lane: Lane): Lease {
    return this.db.transaction(() => {
      const generation = this.generation();
      const owner = randomUUID();
      const now = Date.now();
      if (lane === "refresh" && this.db.get(
        "SELECT 1 FROM chatgpt_operations WHERE lane=? AND generation=? AND expires>?", lane, generation, now,
      )) throw new RefreshInProgress("另一个窗口正在刷新该账号，请稍后再试。本次没有重复刷新。");
      const expires = now + (lane === "login" ? 600000 : 120000);
      this.db.run("INSERT OR REPLACE INTO chatgpt_operations(lane,owner,generation,expires) VALUES(?,?,?,?)",
        lane, owner, generation, expires);
      return { lane, owner, generation, expires };
    });
  }

  guarded<T>(lease: Lease, work: () => T): T {
    return this.db.transaction(() => {
      if (lease.expires <= Date.now() || this.generation() !== lease.generation ||
          !this.db.get("SELECT 1 FROM chatgpt_operations WHERE lane=? AND owner=?", lease.lane, lease.owner))
        throw new Error("账号或授权操作已变化，旧结果未写入。请刷新后核对。");
      return work();
    });
  }

  end(lease: Lease) {
    this.db.run("DELETE FROM chatgpt_operations WHERE lane=? AND owner=?", lease.lane, lease.owner);
  }
}
