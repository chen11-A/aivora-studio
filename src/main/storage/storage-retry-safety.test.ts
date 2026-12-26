import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "./project-store";

it.each(["open", "delete"])("never transfers a failed %s lock to another database with the same ID", operation => {
  const root = mkdtempSync(path.join(tmpdir(), "lock-retry-"));
  const workspace = path.join(root, "projects");
  const store = new ProjectStore(workspace);
  const peer = new ProjectStore(workspace);
  try {
    const ws = store.createProject({ name: "original", aspectRatio: "16:9" });
    const id = ws.project.id;
    store.closeAll();
    const backup = path.join(root, "backup");
    cpSync(ws.dirPath, backup, { recursive: true });
    store.withProjectDb(id, db => {
      if (operation === "open") {
        db.exec("PRAGMA foreign_keys = OFF");
        db.run("UPDATE shots SET scene_id = 'missing'");
      } else {
        db.run("INSERT INTO schema_migrations (version, description, applied_at) VALUES ('future_retry', 'future', ?)", new Date().toISOString());
      }
    });
    store.closeAll();
    if (operation === "open") expect(() => store.openProject(id)).toThrow(/场|scene|完整|修复/i);
    else expect(() => store.deleteProject(id)).toThrow(/未知/);
    renameSync(ws.dirPath, path.join(root, "damaged"));
    renameSync(backup, path.join(workspace, "restored"));
    peer.openProject(id);
    expect(() => store.withProjectDb(id, db => db.run("UPDATE projects SET name = 'unauthorized'"))).toThrow(/进程/);
    expect(peer.openProject(id).project.name).toBe("original");
    peer.closeAll();
    expect(store.openProject(id).project.name).toBe("original");
  } finally {
    store.closeAll();
    peer.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps filenames containing spaces in skill markdown and exported JSON", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cleanup-spaces-"));
  const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "refs", aspectRatio: "16:9" });
    const skills = path.join(ws.dirPath, ".aivora", "skills");
    mkdirSync(skills, { recursive: true });
    for (const file of ["skill ref.png", "second ref.png", "export ref.png", "orphan.png"]) writeFileSync(path.join(ws.dirPath, "assets", file), file);
    writeFileSync(path.join(skills, "my.md"), "参考图：[示例](assets/skill ref.png) [图](assets/second%20ref.png)\n");
    writeFileSync(path.join(ws.dirPath, "exports", "export.json"), JSON.stringify({ source: "assets/export ref.png" }));
    const preview = store.cleanUnreferencedAssets(ws.project.id, undefined, true);
    expect(preview.candidates.map(c => c.path)).toEqual(["assets/orphan.png"]);
  } finally {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
