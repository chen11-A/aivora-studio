import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { V33_SAFETY_IPC_CHANNELS, type V33CleanupCandidate } from "../../shared/types/v33-safety-ipc";
import { OAuthManager } from "../auth/auth-manager";
import { withTrackedActivity } from "../ipc/activity-tracker";
import { registerV33SafetyIpcHandlers } from "../ipc/register-v33-safety-ipc";
import { trackPaidGeneration } from "../jobs/in-flight-generation";
import { GenerationJobQueue } from "../jobs/job-queue";
import { DirectorService } from "../skills/director-service";
import {
  listQuarantineJournal,
  previewPurgeQuarantinedAssets,
  purgeExpiredQuarantinedAssets,
  restoreQuarantineJournalEntries,
} from "./asset-quarantine-journal";
import { GlobalConfigStore } from "./global-store";
import { cleanUnreferencedAssetsInProject } from "./project-maintenance";
import { ProjectStore } from "./project-store";

const handlers = vi.hoisted(() => new Map<string, (event: object, ...args: unknown[]) => unknown>());
vi.mock("electron", () => ({
  app: { once: vi.fn(), on: vi.fn(), getPath: vi.fn(() => tmpdir()) },
  ipcMain: {
    handle: (name: string, fn: (event: object, ...args: unknown[]) => unknown) => handlers.set(name, fn),
    removeHandler: (name: string) => handlers.delete(name),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { showItemInFolder: vi.fn(), openExternal: vi.fn() },
}));

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

function makeRoot(prefix = "aivora-r05-v33-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Bytes(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

afterEach(() => {
  handlers.clear();
  while (cleanups.length > 0) cleanups.pop()!();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("R05 v3.3 move-first cleanup, post-move verification, rollback, journal restore & double-confirmed purge", () => {
  it("records full file identity on preview, quarantines via move-first, persists journal, and restores cleanly with SHA-256 verification", () => {
    const root = makeRoot();
    const store = new ProjectStore(root);
    cleanups.push(() => store.closeAll());

    const ws = store.createProject({ name: "R05 正常清理恢复", aspectRatio: "16:9" });
    const orphanAbs = path.join(ws.dirPath, "assets", "orphan_clip.png");
    const cacheAbs = path.join(ws.dirPath, ".cache", "waveforms", "stale_wf.json");
    mkdirSync(path.dirname(cacheAbs), { recursive: true });
    writeFileSync(orphanAbs, "orphan-image-payload");
    writeFileSync(cacheAbs, '{"peaks":[0.1,0.5]}');

    const preview = store.withProjectDb(ws.project.id, (db, dir) =>
      cleanUnreferencedAssetsInProject(dir, db, { previewOnly: true }),
    );
    const orphanCand = preview.candidates.find((c) => c.relPath === "assets/orphan_clip.png")!;
    expect(orphanCand).toBeDefined();
    expect(orphanCand.size).toBe(Buffer.byteLength("orphan-image-payload"));
    expect(orphanCand.sha256).toBe(sha256Bytes("orphan-image-payload"));
    expect(orphanCand.mtimeMs).toBeGreaterThan(0);
    expect(orphanCand.dev).toBeTruthy();
    expect(orphanCand.ino).toBeTruthy();
    expect(orphanCand.nlink).toBe(1);
    expect(orphanCand.fileIdentity).toBeTruthy();

    const execRes = store.withProjectDb(ws.project.id, (db, dir) =>
      cleanUnreferencedAssetsInProject(dir, db, { approved: preview.candidates }),
    );
    expect(execRes.removedFiles).toBe(2);
    expect(execRes.skipped).toBe(0);
    expect(execRes.rolledBack).toBe(0);
    expect(execRes.manualReview).toBe(0);
    expect(execRes.freedBytes).toBe(Buffer.byteLength('{"peaks":[0.1,0.5]}'));
    expect(existsSync(orphanAbs)).toBe(false);
    expect(existsSync(cacheAbs)).toBe(false);

    const journal = store.withProjectDb(ws.project.id, (db, dir) => listQuarantineJournal(dir, db));
    expect(journal).toHaveLength(1);
    expect(journal[0]!.originalRelPath).toBe("assets/orphan_clip.png");
    expect(journal[0]!.status).toBe("quarantined");
    expect(journal[0]!.integrityOk).toBe(true);
    expect(journal[0]!.sha256).toBe(sha256Bytes("orphan-image-payload"));

    // Restore back to empty original path
    const restored = store.withProjectDb(ws.project.id, (db, dir) =>
      restoreQuarantineJournalEntries(dir, db, [
        { id: journal[0]!.id, batch: journal[0]!.batchId, name: journal[0]!.name, sha256: journal[0]!.sha256 },
      ]),
    );
    expect(restored.ok).toBe(true);
    expect(restored.restored).toBe(1);
    expect(restored.renamed).toBe(0);
    expect(existsSync(orphanAbs)).toBe(true);
    expect(readFileSync(orphanAbs, "utf8")).toBe("orphan-image-payload");

    const history = store.withProjectDb(ws.project.id, (db, dir) =>
      listQuarantineJournal(dir, db, { includeHistory: true }),
    );
    expect(history[0]!.status).toBe("restored");
    expect(history[0]!.restoredRelPath).toBe("assets/orphan_clip.png");
  });

  it("rolls back automatically when a candidate becomes referenced AFTER move or has its content/inode/hardlink changed post-move", () => {
    const root = makeRoot();
    const store = new ProjectStore(root);
    cleanups.push(() => store.closeAll());

    const ws = store.createProject({ name: "R05 移后复核回滚", aspectRatio: "16:9" });
    const newlyRefAbs = path.join(ws.dirPath, "assets", "race_ref.wav");
    const tamperedAbs = path.join(ws.dirPath, "assets", "race_tamper.wav");
    const hardlinkRaceAbs = path.join(ws.dirPath, "assets", "race_hardlink.wav");
    writeFileSync(newlyRefAbs, "audio-1");
    writeFileSync(tamperedAbs, "audio-2");
    writeFileSync(hardlinkRaceAbs, "audio-3");

    const preview = store.withProjectDb(ws.project.id, (db, dir) =>
      cleanUnreferencedAssetsInProject(dir, db, { previewOnly: true }),
    );
    const targets = preview.candidates.filter((c) => c.path.startsWith("assets/race_"));
    expect(targets).toHaveLength(3);

    const externalHardlink = path.join(root, "post-move-alias.wav");
    const res = store.withProjectDb(ws.project.id, (db, dir) =>
      cleanUnreferencedAssetsInProject(dir, db, {
        approved: targets,
        onAfterMoveBeforeVerify: ({ destAbs, target }) => {
          if (target.path.endsWith("race_ref.wav")) {
            // Simulate a concurrent reference committed right after move!
            db.run(
              `INSERT INTO assets (id, project_id, kind, name, media_path, updated_at) VALUES (?, ?, 'character', 'race', ?, ?)`,
              "race-ref-asset",
              ws.project.id,
              "assets/race_ref.wav",
              new Date().toISOString(),
            );
          } else if (target.path.endsWith("race_tamper.wav")) {
            // Simulate file bytes/identity mismatch discovered in quarantine!
            writeFileSync(destAbs, "DIFFERENT-BYTES");
          } else if (target.path.endsWith("race_hardlink.wav")) {
            // Simulate hardlink created before/during move (nlink becomes 2)!
            linkSync(destAbs, externalHardlink);
          }
        },
      }),
    );

    expect(res.removedFiles).toBe(0);
    expect(res.rolledBack).toBe(3);
    expect(res.manualReview).toBe(0);
    expect(res.skipped).toBe(3);
    expect(existsSync(newlyRefAbs)).toBe(true);
    expect(readFileSync(newlyRefAbs, "utf8")).toBe("audio-1");
    expect(existsSync(tamperedAbs)).toBe(true);
    expect(readFileSync(tamperedAbs, "utf8")).toBe("DIFFERENT-BYTES");
    expect(existsSync(hardlinkRaceAbs)).toBe(true);
    expect(readFileSync(hardlinkRaceAbs, "utf8")).toBe("audio-3");
    unlinkSync(externalHardlink);

    const history = store.withProjectDb(ws.project.id, (db, dir) =>
      listQuarantineJournal(dir, db, { includeHistory: true }),
    );
    expect(history.filter((h) => h.status === "rolled_back")).toHaveLength(3);
  });

  it("never overwrites a new file at original path during rollback and marks moved file as manual_review", () => {
    const root = makeRoot();
    const store = new ProjectStore(root);
    cleanups.push(() => store.closeAll());

    const ws = store.createProject({ name: "R05 回滚不覆盖", aspectRatio: "16:9" });
    const targetAbs = path.join(ws.dirPath, "assets", "occupied.png");
    writeFileSync(targetAbs, "original-bytes");

    const preview = store.withProjectDb(ws.project.id, (db, dir) =>
      cleanUnreferencedAssetsInProject(dir, db, { previewOnly: true }),
    );
    const chosen = preview.candidates.filter((c) => c.path === "assets/occupied.png");
    expect(chosen).toHaveLength(1);

    const res = store.withProjectDb(ws.project.id, (db, dir) =>
      cleanUnreferencedAssetsInProject(dir, db, {
        approved: chosen,
        onAfterMoveBeforeVerify: ({ srcAbs }) => {
          // Reference appears AND a brand-new file occupies original srcAbs before rollback!
          writeFileSync(srcAbs, "brand-new-replacement");
          db.run(
            `INSERT INTO assets (id, project_id, kind, name, media_path, updated_at) VALUES (?, ?, 'prop', 'new', ?, ?)`,
            "occupied-ref",
            ws.project.id,
            "assets/occupied.png",
            new Date().toISOString(),
          );
        },
      }),
    );

    expect(res.removedFiles).toBe(0);
    expect(res.manualReview).toBe(1);
    expect(res.rolledBack).toBe(0);
    // Brand-new file at original path MUST remain completely untouched!
    expect(readFileSync(targetAbs, "utf8")).toBe("brand-new-replacement");

    const journal = store.withProjectDb(ws.project.id, (db, dir) => listQuarantineJournal(dir, db));
    expect(journal).toHaveLength(1);
    expect(journal[0]!.status).toBe("manual_review");
    expect(journal[0]!.reason).toContain("需人工处理");
    expect(journal[0]!.purgeEligible).toBe(false);
    // Original moved file is preserved intact in quarantine!
    expect(readFileSync(path.join(ws.dirPath, journal[0]!.quarantineRelPath), "utf8")).toBe("original-bytes");
  });

  it("protects hardlinks, symlinks, Windows case-insensitive refs, case renames, skill dir refs, archived takes, and inode replacements", () => {
    const root = makeRoot();
    const store = new ProjectStore(root);
    cleanups.push(() => store.closeAll());

    const ws = store.createProject({ name: "R05 边界保护", aspectRatio: "16:9" });
    const assetsDir = path.join(ws.dirPath, "assets");
    const voiceAbs = path.join(assetsDir, "片段Ä.wav");
    const hardlinkAbs = path.join(assetsDir, "hardlinked.wav");
    const archivedAbs = path.join(assetsDir, "archived_take.mp4");
    const skillRefAbs = path.join(assetsDir, "skill_ref.png");
    const replacedAbs = path.join(assetsDir, "inode_swapped.wav");
    const caseRenameAbs = path.join(assetsDir, "case_only.wav");
    const symlinkTargetAbs = path.join(assetsDir, "symlink_target.wav");
    const symlinkAliasAbs = path.join(assetsDir, "symlink_alias.wav");

    writeFileSync(voiceAbs, "voice-data");
    const outsideHardlinkSrc = path.join(root, "outside-hardlink.wav");
    writeFileSync(outsideHardlinkSrc, "hardlink-data");
    linkSync(outsideHardlinkSrc, hardlinkAbs);
    writeFileSync(archivedAbs, "archived-video");
    writeFileSync(skillRefAbs, "skill-ref-image");
    writeFileSync(replacedAbs, "same-bytes");
    writeFileSync(caseRenameAbs, "case-bytes");
    writeFileSync(symlinkTargetAbs, "symlink-target-data");

    const skillsDir = path.join(ws.dirPath, ".aivora", "skills");
    mkdirSync(skillsDir, { recursive: true });
    writeFileSync(path.join(skillsDir, "custom.md"), "参考图：assets/skill_ref.png\n");

    let symlinkCreated = false;
    try {
      symlinkSync(symlinkTargetAbs, symlinkAliasAbs, "file");
      symlinkCreated = true;
    } catch {
      /* Windows without symlink privilege */
    }

    store.withProjectDb(ws.project.id, (db) => {
      const refPath = process.platform === "win32" ? "ASSETS\\片段ä.WAV" : "assets/片段Ä.wav";
      db.run(
        `INSERT INTO assets (id, project_id, kind, name, media_path, updated_at) VALUES (?, ?, 'character', 'case', ?, ?)`,
        "case-ref",
        ws.project.id,
        refPath,
        new Date().toISOString(),
      );
      db.run(
        `INSERT INTO archived_takes (id, project_id, episode_id, original_shot_id, original_shot_title, take_id, kind, version_number, media_path, archived_at)
         VALUES ('arc_1', ?, ?, ?, '旧镜', 'tk_old', 'video', 1, 'assets/archived_take.mp4', ?)`,
        ws.project.id,
        ws.episodes[0]!.id,
        ws.shots[0]!.id,
        new Date().toISOString(),
      );
      if (symlinkCreated) {
        db.run(
          `INSERT INTO assets (id, project_id, kind, name, media_path, updated_at) VALUES ('sym-ref', ?, 'prop', 'sym', 'assets/symlink_alias.wav', ?)`,
          ws.project.id,
          new Date().toISOString(),
        );
      }
    });

    const preview = store.withProjectDb(ws.project.id, (db, dir) =>
      cleanUnreferencedAssetsInProject(dir, db, { previewOnly: true }),
    );
    const paths = preview.candidates.map((c) => c.path);
    expect(paths).not.toContain("assets/片段Ä.wav");
    expect(paths).not.toContain("assets/hardlinked.wav");
    expect(paths).not.toContain("assets/archived_take.mp4");
    expect(paths).not.toContain("assets/skill_ref.png");
    if (symlinkCreated) {
      expect(paths).not.toContain("assets/symlink_alias.wav");
      expect(paths).not.toContain("assets/symlink_target.wav");
    }
    expect(paths).toContain("assets/inode_swapped.wav");
    expect(paths).toContain("assets/case_only.wav");

    // Replace inode_swapped.wav with a brand-new inode carrying identical bytes!
    const replacement = path.join(root, "new-inode.wav");
    writeFileSync(replacement, "same-bytes");
    renameSync(replacedAbs, path.join(root, "moved-old.wav"));
    renameSync(replacement, replacedAbs);

    // Case-only rename on Windows
    if (process.platform === "win32") {
      renameSync(caseRenameAbs, path.join(assetsDir, "temp_case.wav"));
      renameSync(path.join(assetsDir, "temp_case.wav"), path.join(assetsDir, "CASE_ONLY.WAV"));
    }

    const chosen = preview.candidates.filter(
      (c) => c.path === "assets/inode_swapped.wav" || c.path === "assets/case_only.wav",
    );
    const res = store.withProjectDb(ws.project.id, (db, dir) =>
      cleanUnreferencedAssetsInProject(dir, db, { approved: chosen }),
    );
    expect(existsSync(replacedAbs)).toBe(true);
    if (process.platform === "win32") {
      expect(res.removedFiles).toBe(0);
      expect(res.skipped).toBe(2);
      expect(existsSync(path.join(assetsDir, "CASE_ONLY.WAV"))).toBe(true);
    } else {
      expect(res.skipped).toBeGreaterThanOrEqual(1);
    }
  });

  it("restores as `name (restored N).ext` when target exists, and enforces retention + double confirmation for permanent purge", () => {
    const root = makeRoot();
    const store = new ProjectStore(root);
    cleanups.push(() => store.closeAll());

    const ws = store.createProject({ name: "R05 改名恢复与过期删除", aspectRatio: "16:9" });
    const orphanA = path.join(ws.dirPath, "assets", "hero.png");
    const orphanB = path.join(ws.dirPath, "assets", "expired.png");
    const orphanC = path.join(ws.dirPath, "assets", "fresh.png");
    writeFileSync(orphanA, "hero-v1");
    writeFileSync(orphanB, "expired-bytes");
    writeFileSync(orphanC, "fresh-bytes");

    const preview = store.withProjectDb(ws.project.id, (db, dir) =>
      cleanUnreferencedAssetsInProject(dir, db, { previewOnly: true }),
    );
    store.withProjectDb(ws.project.id, (db, dir) =>
      cleanUnreferencedAssetsInProject(dir, db, { approved: preview.candidates }),
    );

    const journal = store.withProjectDb(ws.project.id, (db, dir) => listQuarantineJournal(dir, db));
    const entryA = journal.find((j) => j.name === "hero.png")!;
    const entryB = journal.find((j) => j.name === "expired.png")!;
    const entryC = journal.find((j) => j.name === "fresh.png")!;

    // Create a new file at assets/hero.png AND assets/hero (restored 1).png to test N=2 allocation!
    writeFileSync(orphanA, "new-hero-v2");
    writeFileSync(path.join(ws.dirPath, "assets", "hero (restored 1).png"), "already-restored-1");

    const restoreRes = store.withProjectDb(ws.project.id, (db, dir) =>
      restoreQuarantineJournalEntries(dir, db, [
        { id: entryA.id, batch: entryA.batchId, name: entryA.name, sha256: entryA.sha256 },
      ]),
    );
    expect(restoreRes.ok).toBe(true);
    expect(restoreRes.restored).toBe(1);
    expect(restoreRes.renamed).toBe(1);
    expect(restoreRes.results[0]!.restoredRelPath).toBe("assets/hero (restored 2).png");
    expect(readFileSync(orphanA, "utf8")).toBe("new-hero-v2");
    expect(readFileSync(path.join(ws.dirPath, "assets", "hero (restored 1).png"), "utf8")).toBe("already-restored-1");
    expect(readFileSync(path.join(ws.dirPath, "assets", "hero (restored 2).png"), "utf8")).toBe("hero-v1");

    // Backdate entryB by 10 days; keep entryC fresh (0 days).
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    store.withProjectDb(ws.project.id, (db) => {
      db.run(`UPDATE asset_quarantine_journal SET created_at = ? WHERE id = ?`, tenDaysAgo, entryB.id);
    });

    const purgePreview = store.withProjectDb(ws.project.id, (db, dir) =>
      previewPurgeQuarantinedAssets(dir, db, { retentionDays: 7 }),
    );
    expect(purgePreview.eligible.map((e) => e.id)).toEqual([entryB.id]);
    expect(purgePreview.blocked.some((b) => b.id === entryC.id && b.reason.includes("保留期"))).toBe(true);
    expect(purgePreview.confirmationToken).toBeTruthy();

    // Missing double confirmation or wrong token MUST fail
    expect(() =>
      store.withProjectDb(ws.project.id, (db, dir) =>
        purgeExpiredQuarantinedAssets(dir, db, {
          entryIds: [entryB.id],
          confirmationToken: purgePreview.confirmationToken,
          confirmPermanentDelete: false,
          retentionDays: 7,
        }),
      ),
    ).toThrow(/二次确认/);

    expect(() =>
      store.withProjectDb(ws.project.id, (db, dir) =>
        purgeExpiredQuarantinedAssets(dir, db, {
          entryIds: [entryB.id],
          confirmationToken: "wrong-token",
          confirmPermanentDelete: true,
          retentionDays: 7,
        }),
      ),
    ).toThrow(/重新预览/);

    // Valid double confirmation purges ONLY expired entryB; fresh entryC stays intact
    const purged = store.withProjectDb(ws.project.id, (db, dir) =>
      purgeExpiredQuarantinedAssets(dir, db, {
        entryIds: [entryB.id, entryC.id],
        confirmationToken: purgePreview.confirmationToken,
        confirmPermanentDelete: true,
        retentionDays: 7,
      }),
    );
    expect(purged.ok).toBe(true);
    expect(purged.purged).toBe(1);
    expect(purged.skipped).toBe(1);
    expect(purged.freedBytes).toBe(Buffer.byteLength("expired-bytes"));
    expect(existsSync(path.join(ws.dirPath, entryB.quarantineRelPath))).toBe(false);
    expect(existsSync(path.join(ws.dirPath, entryC.quarantineRelPath))).toBe(true);
  });

  it("blocks v3.3 safety cleanup/restore/purge IPC handlers while concurrent activity-tracker or generation jobs are active", async () => {
    const root = makeRoot();
    const projects = new ProjectStore(path.join(root, "ws"));
    const globalConfig = new GlobalConfigStore(path.join(root, "cfg"), {
      isAvailable: () => true,
      encryptToBase64: (p: string) => Buffer.from(p).toString("base64"),
      decryptFromBase64: (e: string) => Buffer.from(e, "base64").toString(),
    });
    const oauth = new OAuthManager(globalConfig, async () => undefined);
    const jobQueue = new GenerationJobQueue(projects, globalConfig, oauth);
    const director = new DirectorService(projects, globalConfig, oauth);
    cleanups.push(() => {
      projects.closeAll();
      globalConfig.close();
    });

    const fakeEvent = {};
    registerV33SafetyIpcHandlers({
      projects,
      globalConfig,
      jobQueue,
      director,
      getWindow: () => null,
      allowedRevealPaths: new Set(),
      assertAuthorized: () => undefined,
    });

    const ws = projects.createProject({ name: "并发阻断测试", aspectRatio: "16:9" });
    writeFileSync(path.join(ws.dirPath, "assets", "orphan.png"), "bytes");

    // 1. Concurrent activity-tracker task blocks preview & execute & restore & purge
    let finishActivity!: () => void;
    const bgTask = withTrackedActivity(() => new Promise<void>((r) => { finishActivity = r; }));
    try {
      const blockedPreview = (await handlers.get(V33_SAFETY_IPC_CHANNELS.PREVIEW_CLEANUP)!(
        fakeEvent,
        ws.project.id,
      )) as { ok: boolean; message: string };
      expect(blockedPreview.ok).toBe(false);
      expect(blockedPreview.message).toContain("任务运行");

      const blockedExec = (await handlers.get(V33_SAFETY_IPC_CHANNELS.EXECUTE_CLEANUP)!(
        fakeEvent,
        ws.project.id,
        [] as V33CleanupCandidate[],
      )) as { ok: boolean; message: string };
      expect(blockedExec.ok).toBe(false);
    } finally {
      finishActivity();
      await bgTask;
    }

    // 2. Active paid generation job blocks preview & execute
    const releaseGen = trackPaidGeneration(ws.project.id, "led-concurrent");
    try {
      const blockedByGen = (await handlers.get(V33_SAFETY_IPC_CHANNELS.PREVIEW_CLEANUP)!(
        fakeEvent,
        ws.project.id,
      )) as { ok: boolean; message: string };
      expect(blockedByGen.ok).toBe(false);
      expect(blockedByGen.message).toContain("任务运行");
    } finally {
      releaseGen();
    }

    // 3. Once idle, preview + execute succeed end-to-end via v3.3 IPC
    const okPreview = (await handlers.get(V33_SAFETY_IPC_CHANNELS.PREVIEW_CLEANUP)!(
      fakeEvent,
      ws.project.id,
    )) as { ok: boolean; candidates: V33CleanupCandidate[] };
    expect(okPreview.ok).toBe(true);
    expect(okPreview.candidates.some((c) => c.relPath === "assets/orphan.png")).toBe(true);

    const okExec = (await handlers.get(V33_SAFETY_IPC_CHANNELS.EXECUTE_CLEANUP)!(
      fakeEvent,
      ws.project.id,
      okPreview.candidates,
    )) as { ok: boolean; removedFiles: number };
    expect(okExec.ok).toBe(true);
    expect(okExec.removedFiles).toBe(1);
  });
});
