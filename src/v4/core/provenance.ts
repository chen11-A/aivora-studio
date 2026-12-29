import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ProjectAsset } from "./types";

const shaPattern = /^[a-f0-9]{64}$/u;
const packagePattern = /^(vfr\/[a-zA-Z0-9_-]{1,128})\/manifest\.json$/u;
const positiveSize = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

export function validateVfrProvenance(asset: ProjectAsset): void {
  const p = asset.provenance;
  if (p === undefined) return;
  const packageId = p && typeof p.manifestRelativePath === "string" ? packagePattern.exec(p.manifestRelativePath)?.[1] : undefined;
  if (!p || asset.kind !== "video" || p.kind !== "vfr-cfr" || asset.id !== asset.sha256 ||
      !packageId || p.originalRelativePath !== packageId + "/original.media" ||
      typeof p.originalSha256 !== "string" || !shaPattern.test(p.originalSha256) ||
      typeof p.manifestSha256 !== "string" || !shaPattern.test(p.manifestSha256)) {
    throw new Error("VFR 衍生素材原始来源或工程内清单路径无效。");
  }
}

/** Only an already shape-validated relative path; reject symlink/junction components and escape. */
function regularProjectFile(root: string, path: string): string {
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.includes("\\") || part.includes(":"))) {
    throw new Error("VFR 来源路径无效。");
  }
  let cursor = root;
  for (const [index, part] of parts.entries()) {
    cursor = join(cursor, part);
    const stat = lstatSync(cursor);
    if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) throw new Error("VFR 来源不是工程内普通文件或目录（禁止链接）。");
  }
  const actual = realpathSync(cursor);
  const rel = relative(root, actual);
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) throw new Error("VFR 来源路径超出工程目录。");
  return actual;
}

/** Bounded-memory streaming verification, never load large original/derivative video into RAM. */
export function fileDigest(path: string): { sha256: string; byteLength: number } {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let byteLength = 0;
  const fd = openSync(path, "r");
  try {
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (!read) break;
      hash.update(buffer.subarray(0, read));
      byteLength += read;
    }
  } finally { closeSync(fd); }
  return { sha256: hash.digest("hex"), byteLength };
}

/** Registration verifies the original, package derivative, manifest and CAS derivative against one another.
 * Ordinary playback does not call this. Explicit verifyAssets reuses it after reopen.
 */
export function verifyVfrProvenance(projectDir: string, asset: ProjectAsset): void {
  validateVfrProvenance(asset);
  const p = asset.provenance;
  if (!p) return;
  const root = realpathSync(projectDir);
  const manifestFile = regularProjectFile(root, p.manifestRelativePath);
  // The manifest includes a per-frame mapping. Bound its size before parsing; large video bytes
  // are always streamed. UI already limits a single normalized package to 100k output frames.
  if (lstatSync(manifestFile).size > 64 * 1024 * 1024) throw new Error("VFR 来源清单过大。");
  const raw = readFileSync(manifestFile);
  if (createHash("sha256").update(raw).digest("hex") !== p.manifestSha256) throw new Error("VFR 来源清单摘要不一致。");
  const manifest = JSON.parse(raw.toString("utf8")) as {
    version?: number; method?: string; original?: { relativePath?: string; sha256?: string; byteLength?: number };
    derivative?: { relativePath?: string; sha256?: string; byteLength?: number };
    outputVideoDurationTick?: number; mapping?: unknown[];
  };
  if (manifest?.version !== 1 || manifest.method !== "pts-hold-lossless-h264-float-pcm" ||
      manifest.original?.relativePath !== "original.media" || manifest.original.sha256 !== p.originalSha256 ||
      !positiveSize(manifest.original.byteLength) ||
      manifest.derivative?.relativePath !== "normalized.mov" || manifest.derivative.sha256 !== asset.sha256 ||
      manifest.derivative.byteLength !== asset.byteLength || manifest.outputVideoDurationTick !== asset.durationTick ||
      !Array.isArray(manifest.mapping) || !manifest.mapping.length) throw new Error("VFR 来源清单未绑定原始文件、衍生文件或时间映射。");
  const original = fileDigest(regularProjectFile(root, p.originalRelativePath));
  if (original.sha256 !== p.originalSha256 || original.byteLength !== manifest.original.byteLength) throw new Error("VFR 原始文件摘要或大小不一致。");
  const copyPath = p.manifestRelativePath.replace(/manifest\.json$/u, "normalized.mov");
  const normalized = fileDigest(regularProjectFile(root, copyPath));
  const registered = fileDigest(regularProjectFile(root, asset.relativePath));
  if ([normalized, registered].some((entry) => entry.sha256 !== asset.sha256 || entry.byteLength !== asset.byteLength)) {
    throw new Error("VFR 衍生文件与已登记素材摘要或大小不一致。");
  }
}
