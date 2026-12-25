import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readSync, readdirSync } from "node:fs";
import path from "node:path";

/** Restore without replacing any file that has appeared since isolation. */
export type QuarantinedAsset = { batch: string; name: string; sha256: string; conflicts: boolean };

function fileHash(file: string): string {
  const hash = createHash("sha256");
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let n: number;
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, n));
  } finally { closeSync(fd); }
  return hash.digest("hex");
}

export function listQuarantinedAssets(projectDir: string): QuarantinedAsset[] {
  const root = path.join(projectDir, ".asset-quarantine");
  const assets = path.join(projectDir, "assets");
  if (!existsSync(root) || !existsSync(assets)) return [];
  const result: QuarantinedAsset[] = [];
  for (const batch of readdirSync(root, { withFileTypes: true })) {
    if (!batch.isDirectory()) continue;
    for (const entry of readdirSync(path.join(root, batch.name), { withFileTypes: true })) {
      if (entry.isFile()) result.push({ batch: batch.name, name: entry.name, sha256: fileHash(path.join(root, batch.name, entry.name)), conflicts: existsSync(path.join(assets, entry.name)) });
    }
  }
  return result;
}

export function restoreQuarantinedAssets(_projectDir: string, _selected: { batch: string; name: string; sha256: string }[]): { restored: number; skipped: number } {
  throw new Error("隔离素材恢复暂不可执行：当前无法原子核对来源身份，已保留预览且未修改任何文件。");
}
