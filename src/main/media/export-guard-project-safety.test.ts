import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("preserves a project with a temporary-looking name during isolated stale cleanup", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-cleanup-safety-"));
  try {
    const project = path.join(root, ".aivora-export-user-project");
    const orphan = path.join(root, ".aivora-export-orphan");
    mkdirSync(project);
    mkdirSync(orphan);
    writeFileSync(path.join(project, "project.db"), "project fixture");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(project, old, old);
    utimesSync(orphan, old, old);
    const script = `const fs=require('node:fs'),ts=require('typescript'); require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText,f); const {ExportWriteGuard}=require('./src/main/media/export-guard.ts'); console.log(new ExportWriteGuard().cleanupStaleTempDirs())`;
    const result = spawnSync(process.execPath, ["-e", script], { cwd: process.cwd(), encoding: "utf8", env: { ...process.env, TEMP: root, TMP: root, TMPDIR: root }, timeout: 15000 });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("1");
    expect(existsSync(path.join(project, "project.db"))).toBe(true);
    expect(existsSync(orphan)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
