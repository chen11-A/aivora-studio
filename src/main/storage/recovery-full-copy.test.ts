import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { ProjectStore } from "./project-store";
import { openSqlite } from "./sqlite-driver";
import { createVerifiedRollingBackup } from "./backup-manager";
import { runV2SchemaMigrations } from "./schema-v2-migration";

it("R03 preserves the prior snapshot and schema on a partial write with no space, then retries safely", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-full-"));
  const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "升级", aspectRatio: "9:16" });
    store.withProjectDb(ws.project.id, (db, projectDir) => {
      const old = createVerifiedRollingBackup(projectDir, db, { label: "before", keepCount: 1 });
      const bytes = readFileSync(old.filePath);
      const migrate = () => runV2SchemaMigrations(db, { projectDir, migrations: [
        { version: "probe_full", description: "space", apply: tx => tx.exec("CREATE TABLE full_probe(id INT)") },
      ] });
      const fault = vi.spyOn(db, "vacuumInto").mockImplementationOnce(file => {
        writeFileSync(file, "partial");
        throw Object.assign(new Error("SQLITE_FULL"), { code: "SQLITE_FULL" });
      });
      try { expect(migrate).toThrow("SQLITE_FULL"); } finally { fault.mockRestore(); }
      expect(readFileSync(old.filePath).equals(bytes)).toBe(true);
      expect(readdirSync(path.dirname(old.filePath)).filter(f => f.startsWith(".staging-"))).toEqual([]);
      expect(db.get("SELECT name FROM sqlite_master WHERE name='full_probe'")).toBeUndefined();
      expect(db.integrityCheck()).toBe(true);
      expect(migrate().appliedVersions).toEqual(["probe_full"]);
      expect(migrate().appliedVersions).toEqual([]);
    });
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
});

it("R02 blocks writes to colliding copies and keeps independent libraries isolated on reopen", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-copies-"));
  const a = new ProjectStore(path.join(root, "a"));
  const b = new ProjectStore(path.join(root, "b"));
  try {
    const ws = a.createProject({ name: "同名", aspectRatio: "9:16" });
    const ids = { projectId: ws.project.id, shotId: ws.shots[0]!.id };
    a.closeAll();
    const copy = path.join(root, "b", "copy");
    const clone = (from: string, to: string) => {
      mkdirSync(path.join(to, "assets"), { recursive: true });
      mkdirSync(path.join(to, "exports"));
      copyFileSync(path.join(from, "project.db"), path.join(to, "project.db"));
      for (const name of readdirSync(path.join(from, "assets"))) {
        copyFileSync(path.join(from, "assets", name), path.join(to, "assets", name));
      }
    };
    clone(ws.dirPath, copy);
    b.updateShot({ ...ids, visualPrompt: "B" });
    a.updateShot({ ...ids, visualPrompt: "A" });
    b.closeAll();
    a.closeAll();
    const collision = path.join(root, "a", "collision");
    clone(copy, collision);
    expect(() => a.updateShot({ ...ids, visualPrompt: "wrong" })).toThrow();
    for (const [dir, expected] of [[ws.dirPath,"A"], [copy,"B"], [collision,"B"]] as const) {
      const db = openSqlite(path.join(dir, "project.db"), { readOnly: true });
      try { expect(db.get<{ visual_prompt: string }>("SELECT visual_prompt FROM shots WHERE id=?", ids.shotId)?.visual_prompt).toBe(expected); }
      finally { db.close(); }
    }
  } finally { a.closeAll(); b.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
