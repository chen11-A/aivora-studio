import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createVerifiedRollingBackup, listVerifiedBackups, type BackupEntry } from "./backup-manager";
import { openSqlite, type SqliteDriver } from "./sqlite-driver";

export function getOrCreateMigrationBaseline(projectDir: string, db: SqliteDriver): BackupEntry {
  const marker = path.join(projectDir, ".backups", ".pending-migration-baseline");
  if (existsSync(marker)) {
    const name = readFileSync(marker, "utf8").trim();
    const baseline = listVerifiedBackups(projectDir).find((entry) => entry.fileName === name);
    if (!baseline) throw new Error("升级前基线快照丢失，已停止升级以保护作品");
    const verify = openSqlite(baseline.filePath, { readOnly: true });
    try {
      if (!verify.integrityCheck()) throw new Error("升级前基线快照损坏，已停止升级以保护作品");
    } finally { verify.close(); }
    return baseline;
  }
  const baseline = createVerifiedRollingBackup(projectDir, db, { keepCount: 3, label: "pre-v2-migrate" });
  writeFileSync(marker, baseline.fileName, { flag: "wx" });
  return baseline;
}

export function completePreMigrationBackup(projectDir?: string): void {
  if (projectDir) rmSync(path.join(projectDir, ".backups", ".pending-migration-baseline"), { force: true });
}
