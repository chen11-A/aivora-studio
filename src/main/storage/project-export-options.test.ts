import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  getProjectExportOptions,
  readProjectExportOptions,
  saveProjectExportOptions,
} from "./project-export-options";
import { ProjectStore } from "./project-store";

it("persists and backs up project export options and rejects stale revisions", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-export-options-"));
  const store = new ProjectStore(path.join(root, "workspace"));
  try {
    const ws = store.createProject({ name: "options", aspectRatio: "16:9" });
    const id = ws.project.id;
    const initial = getProjectExportOptions(store, id);
    expect(initial).toMatchObject({
      revision: 0,
      options: {
        aigcLabeling: false,
        aigcLabelText: "AI生成",
        autoRoomTone: false,
        encoderPreference: "auto",
      },
    });
    const options = {
      aigcLabeling: true,
      aigcLabelText: "AI生成 · 样片",
      autoRoomTone: true,
      encoderPreference: "cpu_only" as const,
    };
    const saved = saveProjectExportOptions(store, id, options, initial.revision);
    expect(saved.revision).toBe(1);
    expect(() => saveProjectExportOptions(store, id, options, initial.revision)).toThrow("已改变");
    store.closeAll();
    expect(readProjectExportOptions(store, id)).toMatchObject({
      options,
      revision: 1,
      contentSha256: saved.contentSha256,
    });
    const archive = path.join(root, "options.zip");
    await store.exportArchiveToPath(id, archive);
    const copy = await store.importArchiveFromPath(archive);
    expect(readProjectExportOptions(store, copy.project.id)).toMatchObject({
      options,
      revision: 1,
      contentSha256: saved.contentSha256,
    });
  } finally {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
