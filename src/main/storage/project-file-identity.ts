import { realpathSync, statSync } from "node:fs";
import path from "node:path";

export function projectFileIdentity(dir: string): string {
  const file = path.join(dir, "project.db");
  const stat = statSync(file, { bigint: true });
  return `${realpathSync(file)}:${stat.dev}:${stat.ino}`;
}
