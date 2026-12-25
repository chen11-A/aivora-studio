import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** A separate SQLite transaction uses OS file locks and is released on process death. */
function stableLockDir(): string {
  const home = userInfo().homedir;
  if (!path.isAbsolute(home)) throw new Error("无法确定当前系统账户的稳定锁目录，已阻止打开作品");
  return path.join(home, ".aivora", "project-write-locks");
}

export function projectLockFile(projectDir: string, lockDir = stableLockDir(), targetRelativePath = "project.db"): string {
  const file = realpathSync(path.join(projectDir, targetRelativePath));
  const stat = statSync(file, { bigint: true });
  const identity = stat.ino === 0n ? `path:${process.platform === "win32" ? file.toLowerCase() : file}` : `file:${stat.dev}:${stat.ino}`;
  mkdirSync(lockDir, { recursive: true });
  return path.join(lockDir, `${createHash("sha256").update(identity).digest("hex")}.db`);
}

export function acquireProjectWriteLock(projectDir: string, lockDir?: string, targetRelativePath = "project.db"): () => void {
  const paths = [projectLockFile(projectDir, lockDir, targetRelativePath)];
  // Also honor locks held by older releases using this process's TEMP directory.
  if (!lockDir) paths.push(projectLockFile(projectDir, path.join(tmpdir(), "aivora-project-write-locks"), targetRelativePath));
  const locks: DatabaseSync[] = [];
  try {
    for (const lockFile of new Set(paths)) {
      const db = new DatabaseSync(lockFile);
      locks.push(db);
      db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
    }
  } catch (error) {
    for (const db of locks.reverse()) { try { db.close(); } catch { /* keep original failure */ } }
    throw new Error("该作品正在由另一个进程使用，无法写入或恢复任务", { cause: error });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    let failure: unknown;
    for (const db of locks.reverse()) {
      try { db.exec("ROLLBACK"); } catch (error) { failure ??= error; }
      try { db.close(); } catch (error) { failure ??= error; }
    }
    if (failure) throw failure;
  };
}
