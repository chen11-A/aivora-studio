import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

type Binding = { projectId: string; episodeId: string; prevShotId: string; nextShotId: string; real: string; dev: number; ino: number };
const bindings = new Map<string, Binding>();

export function bindSessionSeamDrop(dir: string, owner: Omit<Binding, "real" | "dev" | "ino">): void {
  const resolved = path.resolve(dir);
  const stat = lstatSync(resolved);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("接缝回流目录无效");
  bindings.set(resolved, { ...owner, real: realpathSync(resolved), dev: stat.dev, ino: stat.ino });
}

export function isSessionSeamDrop(dir: string, owner: Omit<Binding, "real" | "dev" | "ino">): boolean {
  const resolved = path.resolve(dir);
  const binding = bindings.get(resolved);
  if (!binding || binding.projectId !== owner.projectId || binding.episodeId !== owner.episodeId ||
      binding.prevShotId !== owner.prevShotId || binding.nextShotId !== owner.nextShotId) return false;
  try {
    const stat = lstatSync(resolved);
    return stat.isDirectory() && !stat.isSymbolicLink() && stat.dev === binding.dev && stat.ino === binding.ino && realpathSync(resolved) === binding.real;
  } catch { return false; }
}
