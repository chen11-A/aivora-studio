import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import type { AnalyzeSeamContinuationInput } from "../../shared/types/seam-continuation";
import type { ProjectStore } from "../storage/project-store";
import type { SqliteDriver } from "../storage/sqlite-driver";

type Owner = AnalyzeSeamContinuationInput & { candidateId?: string };
type Binding = Owner & { real: string; dev: bigint; ino: bigint; created: bigint };

// Database handles are renewed on close/reopen, even for the same project ID.
// A path persisted in a project or restored archive never authorizes a scan.
const bindings = new WeakMap<SqliteDriver, Map<string, Binding>>();

function identity(dir: string) {
  const stat = lstatSync(dir, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("接缝回流目录无效");
  return { dev: stat.dev, ino: stat.ino, created: stat.birthtimeNs, real: realpathSync.native(dir) };
}

export function bindSessionSeamDrop(dir: string, owner: Owner, projects: ProjectStore) {
  const resolved = path.resolve(dir);
  const { projectId, episodeId, prevShotId, nextShotId, candidateId } = owner;
  if (!candidateId) throw new Error("接缝候选不存在");
  projects.withProjectDb(projectId, db => {
    const entries = bindings.get(db) ?? new Map<string, Binding>();
    entries.set(resolved, { projectId, episodeId, prevShotId, nextShotId, candidateId, ...identity(resolved) });
    bindings.set(db, entries);
  });
}

export function isSessionSeamDrop(dir: string, owner: Owner, projects: ProjectStore) {
  if (!owner.candidateId || !path.isAbsolute(dir)) return false;
  const resolved = path.resolve(dir);
  try {
    return projects.withProjectDb(owner.projectId, db => {
      const entry = bindings.get(db)?.get(resolved);
      if (!entry || entry.projectId !== owner.projectId || entry.episodeId !== owner.episodeId ||
          entry.prevShotId !== owner.prevShotId || entry.nextShotId !== owner.nextShotId ||
          entry.candidateId !== owner.candidateId) return false;
      const current = identity(resolved);
      return current.dev === entry.dev && current.ino === entry.ino &&
        current.real === entry.real && current.created === entry.created;
    });
  } catch { return false; }
}
