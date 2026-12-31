import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";

export function instanceKey(directory: string): string {
  const path = join(realpathSync(directory), "project.v4.sqlite");
  const s = lstatSync(path, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n || !s.ino) throw Error("无法唯一识别工程数据库，已阻止写入。");
  return createHash("sha256").update(JSON.stringify([path, String(s.dev), String(s.ino),
    process.platform === "win32" ? String(s.birthtimeNs) : ""])).digest("hex");
}
