import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "./project-store";

it("rejects a missing scene before migration and preserves the damaged database byte-for-byte", () => {
  const root = mkdtempSync(path.join(tmpdir(), "orphan-protect-"));
  const store = new ProjectStore(root); let reopened: ProjectStore | undefined;
  try {
    const ws = store.createProject({ name: "orphan", aspectRatio: "16:9" });
    store.withProjectDb(ws.project.id, (db) => { db.exec("PRAGMA foreign_keys = OFF"); db.run("UPDATE shots SET scene_id = 'missing' WHERE id = ?", ws.shots[0]!.id); db.exec("PRAGMA foreign_keys = ON"); });
    store.closeAll();
    const file = path.join(ws.dirPath, "project.db");
    const digest = () => createHash("sha256").update(readFileSync(file)).digest("hex");
    const before = digest();
    reopened = new ProjectStore(root);
    expect(() => reopened!.openProject(ws.project.id)).toThrow(/缺失的场次或分集/);
    reopened.closeAll();
    expect(digest()).toBe(before);
  } finally { reopened?.closeAll(); store.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
