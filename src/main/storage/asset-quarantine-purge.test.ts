import { afterEach, describe, expect, it, vi } from "vitest";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanUnreferencedAssetsInProject } from "./project-maintenance";
import { ProjectStore } from "./project-store";
import {
  listQuarantineJournal, previewPurgeQuarantinedAssets, purgeExpiredQuarantinedAssets,
} from "./asset-quarantine-journal";

const race = vi.hoisted(() => ({
  before: null as null | ((source: string) => void),
  after: null as null | ((source: string, staged: string) => void),
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    renameSync(source: string, dest: string) {
      const staging = String(dest).includes("purge-pending-");
      if (staging) race.before?.(source);
      fs.renameSync(source, dest);
      if (staging) race.after?.(source, dest);
    },
  };
});

const dispose: Array<() => void> = [];
afterEach(() => {
  race.before = race.after = null;
  while (dispose.length) dispose.pop()!();
});

function fixture(legacy = false) {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-r05-purge-"));
  const store = new ProjectStore(root);
  dispose.push(() => { store.closeAll(); rmSync(root, { recursive: true, force: true }); });
  const ws = store.createProject({ name: "purge", aspectRatio: "16:9" });
  const dir = ws.dirPath;
  const projectId = ws.project.id;
  const nowMs = Date.now() + 10 * 86_400_000;
  if (legacy) {
    const oldDir = path.join(dir, ".asset-quarantine", "legacy-batch");
    mkdirSync(oldDir, { recursive: true });
    writeFileSync(path.join(oldDir, "orphan.png"), "same bytes");
  } else {
    writeFileSync(path.join(dir, "assets", "orphan.png"), "same bytes");
    store.withProjectDb(projectId, (db) => {
      const approved = cleanUnreferencedAssetsInProject(dir, db, { previewOnly: true })
        .candidates.filter((c) => c.path === "assets/orphan.png");
      cleanUnreferencedAssetsInProject(dir, db, { approved });
    });
  }
  const preview = () => store.withProjectDb(projectId, (db) => previewPurgeQuarantinedAssets(dir, db, { nowMs }));
  const initial = preview();
  const entry = initial.eligible.find((i) => i.name === "orphan.png")!;
  const file = path.join(dir, entry.quarantineRelPath);
  const saved = path.join(root, "saved.png");
  const replace = (target: string) => {
    renameSync(target, saved);
    copyFileSync(saved, target);
    expect(statSync(target, { bigint: true }).ino).not.toBe(statSync(saved, { bigint: true }).ino);
  };
  const purge = () => store.withProjectDb(projectId, (db) => purgeExpiredQuarantinedAssets(dir, db, {
    nowMs, entryIds: [entry.id], confirmationToken: initial.confirmationToken, confirmPermanentDelete: true,
  }));
  return { file, saved, dir, projectId, store, preview, initial, replace, purge };
}

describe("R05 purge identity", () => {
  it.each([false, true])("rejects a stale token after same-byte replacement and reopen, legacy=%s", (legacy) => {
    const f = fixture(legacy);
    f.store.closeAll();
    f.replace(f.file);
    const updated = f.preview();
    expect(updated.confirmationToken).not.toBe(f.initial.confirmationToken);
    expect(updated.eligible).toHaveLength(legacy ? 1 : 0);
    expect(f.purge).toThrow(/重新预览/);
    expect(readFileSync(f.file, "utf8")).toBe("same bytes");
    expect(readFileSync(f.saved, "utf8")).toBe("same bytes");
  });

  it("purges the reviewed file only when its prior path is reoccupied after the move", () => {
    const f = fixture();
    race.after = (source) => writeFileSync(source, "new arrival");
    expect(f.purge()).toMatchObject({ purged: 1, skipped: 0 });
    expect(readFileSync(f.file, "utf8")).toBe("new arrival");
  });

  it.each(["before", "after"])("keeps a replacement %s the private move for manual review", (timing) => {
    const f = fixture();
    if (timing === "before") race.before = f.replace;
    else race.after = (_source, staged) => f.replace(staged);
    expect(f.purge()).toMatchObject({ purged: 0, skipped: 1, freedBytes: 0 });
    expect(existsSync(f.saved)).toBe(true);
    f.store.closeAll();
    const list = f.store.withProjectDb(f.projectId, (db) => listQuarantineJournal(f.dir, db));
    const pending = list.find((item) => item.batchId.startsWith("purge-pending-"));
    expect(pending).toMatchObject({ status: "manual_review", purgeEligible: false });
    expect(readFileSync(path.join(f.dir, pending!.quarantineRelPath), "utf8")).toBe("same bytes");
    expect(f.preview().eligible).toHaveLength(0);
  });
});
