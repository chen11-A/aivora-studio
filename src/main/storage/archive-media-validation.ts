import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import type { SqliteDriver } from "./sqlite-driver";

export type ArchiveMediaIssue = { path: string; kind: "missing" | "mismatch" | "unverified" | "unreadable" };

/** Inspect persisted assets/ references, including nested JSON and legacy rows without hashes. */
export function inspectArchiveMedia(db: SqliteDriver, projectDir: string,
  proof?: { actual?: Map<string, string | null>; expected?: Map<string, string> }): ArchiveMediaIssue[] {
  const root = realpathSync(projectDir);
  const assetsRoot = path.resolve(root, "assets");
  const refs = new Map<string, { hashes: Set<string>; unknown: boolean }>();
  const metadataIssues: ArchiveMediaIssue[] = [];
  const add = (value: string, hash?: unknown) => {
    const rel = value.trim().replaceAll("\\", "/");
    if (!rel.startsWith("assets/")) return;
    const ref = refs.get(rel) ?? { hashes: new Set<string>(), unknown: false };
    if (typeof hash === "string" && /^[a-f0-9]{64}$/i.test(hash)) ref.hashes.add(hash.toLowerCase());
    else ref.unknown = true;
    refs.set(rel, ref);
  };
  const collect = (value: unknown): void => {
    if (typeof value === "string") add(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object") {
      const object = value as Record<string, unknown>;
      if (typeof object.mediaPath === "string") add(object.mediaPath, object.mediaSha256);
      for (const [key, item] of Object.entries(object)) {
        if (key === "mediaPath") continue;
        if ((key.endsWith("_json") || key.endsWith("Json")) && typeof item === "string" && item.trim()) {
          try { collect(JSON.parse(item)); } catch { metadataIssues.push({ path: `db:nested.${key}`, kind: "unreadable" }); }
        } else collect(item);
      }
    }
  };
  const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
  for (const { name } of tables) {
    const quoted = `"${name.replaceAll('"', '""')}"`;
    for (const row of db.all<Record<string, unknown>>(`SELECT * FROM ${quoted}`)) {
      if (typeof row.media_path === "string") add(row.media_path, row.media_sha256);
      for (const [column, value] of Object.entries(row)) {
        if (typeof value !== "string") continue;
        if (column === "media_path") continue;
        if (column.endsWith("_json") && value.trim()) {
          try { collect(JSON.parse(value)); } catch { metadataIssues.push({ path: `db:${name}.${column}`, kind: "unreadable" }); }
        } else collect(value);
      }
    }
  }
  const issues: ArchiveMediaIssue[] = metadataIssues;
  for (const [rel, ref] of refs) {
    proof?.actual?.set(rel, null);
    if (ref.hashes.size === 1) proof?.expected?.set(rel, [...ref.hashes][0]!);
    let fd: number;
    try {
      const file = path.resolve(root, rel);
      if (!file.startsWith(`${assetsRoot}${path.sep}`)) throw new Error("outside");
      const actual = realpathSync(file);
      if (!actual.startsWith(`${assetsRoot}${path.sep}`)) throw new Error("outside");
      fd = openSync(actual, "r");
    } catch { issues.push({ path: rel, kind: "missing" }); continue; }
    if (!ref.hashes.size && !proof?.actual) { closeSync(fd); issues.push({ path: rel, kind: "unverified" }); continue; }
    const hash = createHash("sha256");
    try {
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      let n: number;
      while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, n));
    } finally { closeSync(fd); }
    const actualHash = hash.digest("hex");
    proof?.actual?.set(rel, actualHash);
    if ([...ref.hashes].some((expected) => expected !== actualHash)) issues.push({ path: rel, kind: "mismatch" });
    else if (ref.unknown) issues.push({ path: rel, kind: "unverified" });
  }
  return issues.sort((a, b) => a.path.localeCompare(b.path) || a.kind.localeCompare(b.kind));
}
