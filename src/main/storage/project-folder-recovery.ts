import { constants, existsSync, lstatSync, realpathSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { exportProjectArchive } from "./project-archive";
import { projectFileIdentity } from "./project-file-identity";
import type { ProjectStore } from "./project-store";
import { acquireProjectWriteLock } from "./project-write-lock";
import { hasUnknownProjectMigrations } from "./schema-compatibility";
import { openSqlite } from "./sqlite-driver";

function inside(root: string, child: string) {
  const rel = path.relative(root, child);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

// Unknown schemas stay inert outside the active workspace. Never re-key or upgrade
// them here. Copy the full local directory, including WAL, without following links.
async function copyColdDirectory(dir: string, target: string) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const source = path.join(dir, entry.name);
    const dest = path.join(target, entry.name);
    const stat = lstatSync(source);
    if (stat.isDirectory()) {
      await mkdir(dest);
      await copyColdDirectory(source, dest);
    } else if (stat.isFile() && stat.nlink === 1) {
      await copyFile(source, dest, constants.COPYFILE_EXCL);
    } else throw new Error("作品中含链接或特殊文件，已停止复制。");
  }
}

export async function recoverFolder(
  projects: ProjectStore,
  chosen: string,
  chooseDestination: () => Promise<string | undefined>,
  importCopy: (zip: string) => ReturnType<ProjectStore["importArchiveFromPath"]>,
) {
  const root = realpathSync(projects.getWorkspaceRoot());
  const dir = realpathSync(chosen);
  if (path.relative(root, path.dirname(dir)) !== "" || lstatSync(chosen).isSymbolicLink() ||
      /^\.aivora-(?:locks$|zip-|unzip-)/i.test(path.basename(dir))) {
    throw new Error("请直接选择当前作品库下的单个作品目录，不可选择链接或系统目录。");
  }
  const identity = projectFileIdentity(dir);
  const managed = projects.ownsReadOnlyFolder(dir);
  const release = managed ? undefined : acquireProjectWriteLock(dir);
  try {
    if (projectFileIdentity(dir) !== identity) throw new Error("目录已更换，请重新选择。");
    const db = openSqlite(path.join(dir, "project.db"), { readOnly: true });
    try {
      if (!db.integrityCheck() || !db.get("SELECT 1 FROM projects LIMIT 1")) throw new Error("目录缺少有效作品，原件未改动。");
      if (hasUnknownProjectMigrations(db)) {
        const selected = await chooseDestination();
        if (!selected) return { ok: false, canceled: true, message: "已取消只读复制。" };
        const parent = realpathSync(selected);
        if (inside(root, parent) || projectFileIdentity(dir) !== identity || (managed && !projects.ownsReadOnlyFolder(dir)))
          throw new Error("请选择作品库外的安全目录，并保持原件不变。");
        const target = await mkdtemp(path.join(parent, "AIVORA-只读留存-"));
        try {
          await copyColdDirectory(dir, target);
          const probe = openSqlite(path.join(target, "project.db"), { readOnly: true });
          try {
            if (!probe.integrityCheck() || projectFileIdentity(dir) !== identity) throw new Error("复制一致性检查失败。");
          } finally { probe.close(); }
          return { ok: true, message: `已保留完整原始目录至 ${target}，未在本机激活。请用兼容版本恢复，勿与原件同时使用。` };
        } catch (error) {
          await rm(target, { recursive: true, force: true });
          throw error;
        }
      }
      const stage = await mkdtemp(path.join(root, ".stage-backup-folder-"));
      try {
        const zip = path.join(stage, "recovery.zip");
        // A damaged local source still requires explicit, itemized rescue confirmation on import.
        await exportProjectArchive(root, dir, db, zip, { allowDamaged: true });
        if (!existsSync(zip) || projectFileIdentity(dir) !== identity) throw new Error("复制期间原件已变更，请重新选择。");
        const project = await importCopy(zip);
        return { ok: true, project, message: `已恢复独立作品「${project.project.name}」。请核对素材、外发权限与模板。` };
      } finally { await rm(stage, { recursive: true, force: true }); }
    } finally { db.close(); }
  } finally { release?.(); }
}
