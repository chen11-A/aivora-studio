import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import path from "node:path";

export type AssetCleanupCandidate = { path: string; kind: "asset" | "cache"; size: number; sha256: string; fileIdentity?: string };

/** Case-fold only on Windows; preserving too much is safer than moving a referenced file. */
export function cleanupPathKey(raw: string): string {
  const normalized = path.posix.normalize(raw.trim().replaceAll("\\", "/").replace(/^\/+/, ""));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function inspectFile(file: string, rel: string, kind: "asset" | "cache"): AssetCleanupCandidate | null {
  const before = lstatSync(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.ino === 0n || before.dev === 0n) return null;
  const hash = createHash("sha256");
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    const identity = (stat: typeof before) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.nlink}`;
    if (!opened.isFile() || identity(opened) !== identity(before)) return null;
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let n: number;
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, n));
    const after = fstatSync(fd, { bigint: true });
    const pathAfter = lstatSync(file, { bigint: true });
    if (identity(after) !== identity(before) || identity(pathAfter) !== identity(before) || !pathAfter.isFile()) return null;
    return { path: rel, kind, size: Number(before.size), sha256: hash.digest("hex"), fileIdentity: identity(before) };
  } finally { closeSync(fd); }
}

export function stageAssetCleanup(projectDir: string, referenced: ReadonlySet<string>, options?: {
  previewOnly?: boolean; approved?: AssetCleanupCandidate[];
}, referencedIdentities: ReadonlySet<string> = new Set()): { removedFiles: number; freedBytes: number; candidates: AssetCleanupCandidate[]; skipped: number } {
  const folders = [
    { rel: "assets", kind: "asset" as const },
    { rel: ".cache/segments", kind: "cache" as const },
    { rel: ".cache/seam-previews", kind: "cache" as const },
    { rel: ".cache/waveforms", kind: "cache" as const },
    { rel: "exports/.seam-previews", kind: "cache" as const },
  ];
  const candidates: AssetCleanupCandidate[] = [];
  for (const folder of folders) {
    const dir = path.join(projectDir, folder.rel);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (folder.kind === "cache" && entry.startsWith(".")) continue;
      const rel = `${folder.rel}/${entry}`;
      if (referenced.has(cleanupPathKey(rel))) continue;
      const file = path.join(dir, entry);
      try {
        const candidate = inspectFile(file, rel, folder.kind);
        if (candidate && !referencedIdentities.has(candidate.fileIdentity!.split(":").slice(0, 2).join(":"))) candidates.push(candidate);
      } catch { /* Files that cannot be inspected stay untouched. */ }
    }
  }
  candidates.sort((a, b) => a.path.localeCompare(b.path));
  if (options?.previewOnly) return { removedFiles: 0, freedBytes: 0, candidates, skipped: 0 };
  throw new Error("素材清理暂不可执行：当前无法原子验证文件身份并移动，已保留预览且未修改任何文件。");
}
