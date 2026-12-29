import { spawn, spawnSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { acquireProjectWriteLock, projectLockFile } from "./project-write-lock";
import { DatabaseSync } from "node:sqlite";

describe("project write lock", () => {
  it("shares one lock across different TEMP and HOME values, hardlinks, crash and legacy same-TEMP processes", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-lock-env-"));
    const a = path.join(root, "a"), alias = path.join(root, "alias"), alternate = path.join(root, "alternate-temp");
    for (const dir of [a, alias, alternate]) mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(a, "project.db"), "fixture");
    linkSync(path.join(a, "project.db"), path.join(alias, "project.db"));
    const stable = projectLockFile(a);
    const legacy = projectLockFile(a, path.join(tmpdir(), "aivora-project-write-locks"));
    const childScript = path.join(process.cwd(), "src/main/storage/__fixtures__/project-lock-child.mjs");
    const env = { ...process.env, TEMP: alternate, TMP: alternate, TMPDIR: alternate, HOME: path.join(root, "fake-home"), USERPROFILE: path.join(root, "fake-home") };
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const release = acquireProjectWriteLock(a);
      try {
        const competing = spawnSync(process.execPath, [childScript, alias, "try"], { cwd: process.cwd(), env, encoding: "utf8", timeout: 30000 });
        expect(competing.status).toBe(0);
        expect(competing.stdout).toContain("BLOCKED:");
      } finally { release(); }
      child = spawn(process.execPath, [childScript, alias, "hold"], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] });
      await new Promise<void>((resolve, reject) => { child!.stdout!.once("data", (data) => String(data).includes("READY") ? resolve() : reject(new Error(String(data)))); child!.once("error", reject); child!.once("exit", (code) => reject(new Error(`child exited: ${code}`))); });
      expect(() => acquireProjectWriteLock(a)).toThrow("另一个进程");
      const exited = new Promise<void>((resolve) => child!.once("exit", () => resolve()));
      child.kill(); await exited;
      const afterCrash = acquireProjectWriteLock(a); afterCrash();
      const old = new DatabaseSync(legacy);
      try { old.exec("BEGIN EXCLUSIVE"); expect(() => acquireProjectWriteLock(alias)).toThrow("另一个进程"); }
      finally { old.exec("ROLLBACK"); old.close(); }
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
      rmSync(stable, { force: true, maxRetries: 20, retryDelay: 50 });
      rmSync(legacy, { force: true, maxRetries: 20, retryDelay: 50 });
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  });
  it("rejects a competing process and recovers after its abrupt exit", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-lock-"));
    const lockDir = path.join(root, "locks");
    const a = path.join(root, "workspace-a", "project");
    const alias = path.join(root, "workspace-b", "project");
    const other = path.join(root, "workspace-b", "other");
    for (const dir of [a, alias, other]) mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(a, "project.db"), "fixture");
    linkSync(path.join(a, "project.db"), path.join(alias, "project.db"));
    writeFileSync(path.join(other, "project.db"), "fixture");
    const file = projectLockFile(a, lockDir);
    expect(projectLockFile(alias, lockDir)).toBe(file);
    const code = "const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync(process.argv[1]); globalThis.__db=db; db.exec('BEGIN EXCLUSIVE'); console.log('READY'); setInterval(()=>{ if(!globalThis.__db) process.exit(1); },1000)";
    const child = spawn(process.execPath, ["-e", code, file], { stdio: ["ignore", "pipe", "pipe"] });
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.once("data", () => resolve());
        child.once("error", reject);
        child.once("exit", (code) => reject(new Error(`child exited before ready: ${code}`)));
      });
      expect(() => acquireProjectWriteLock(alias, lockDir)).toThrow();
      const releaseOther = acquireProjectWriteLock(other, lockDir);
      releaseOther();
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill();
      await exited;
      const release = acquireProjectWriteLock(alias, lockDir);
      release();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  });
});
