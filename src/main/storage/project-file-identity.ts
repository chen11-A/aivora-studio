import { realpathSync, lstatSync } from "node:fs";
import path from "node:path";

export function projectFileIdentity(dir: string): string {
  const file = path.join(dir, "project.db");
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error("作品数据库必须是独立文件，不能使用链接。请从备份恢复副本。");
  return `${realpathSync(file)}:${stat.dev}:${stat.ino}`;
}
