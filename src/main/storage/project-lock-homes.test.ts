import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { acquireProjectWriteLock } from "./project-write-lock";

it.each(["project.db", "."])("serializes shared %s with distinct OS home and temporary roots", target => {
  const base = mkdtempSync(path.join(tmpdir(), "two-homes-"));
  const root = path.join(base, "project");
  mkdirSync(root);
  try {
    writeFileSync(path.join(root, "project.db"), "fixture");
    const second = path.join(root, "second");
    mkdirSync(second);
    const child = path.resolve("src/main/storage/__fixtures__/project-lock-child.mjs");
    const probe = () => {
      const code = [
        "const os = require('node:os'), original = os.userInfo;",
        "os.userInfo = () => ({...original(), homedir: process.env.TMP});",
        "require('node:module').syncBuiltinESMExports();",
        "import(require('node:url').pathToFileURL(process.argv[1]).href);",
      ].join("\n");
      const result = spawnSync(process.execPath, ["-e", code, child, root, "try", target], {
        windowsHide: true, encoding: "utf8", timeout: 20000,
        env: { ...process.env, TEMP: second, TMPDIR: second, TMP: second },
      });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    const release = acquireProjectWriteLock(root, undefined, target);
    try {
      expect(probe()).toMatch(/^BLOCKED:/);
    } finally { release(); }
    expect(probe()).toBe("OPEN");
    const sidecar = path.join(base, readdirSync(base).find(n => n.startsWith(".aivora-writer-"))!);
    writeFileSync(sidecar, "not a lock");
    expect(() => acquireProjectWriteLock(root, undefined, target)).toThrow("共享写锁文件异常");
    expect(readFileSync(sidecar, "utf8")).toBe("not a lock");
  } finally { rmSync(base, { force: true, recursive: true }); }
});

it("allows deletion while holding the project write lock and reuse of the same folder", async () => {
  const { ProjectStore } = await import("./project-store");
  const root = mkdtempSync(path.join(tmpdir(), "delete-locked-"));
  const store = new ProjectStore(root);
  try {
    const first = store.createProject({ name: "临时作品", aspectRatio: "9:16" });
    store.deleteProject(first.project.id);
    const second = store.createProject({ name: "临时作品", aspectRatio: "9:16" });
    expect(second.dirPath).toBe(first.dirPath);
    expect(second.project.id).not.toBe(first.project.id);
  } finally {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
