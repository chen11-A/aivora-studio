import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { undoDirectorApplyInDb } from "../skills/director-undo-service";
import { directorUndoStateDigest } from "../skills/director-undo-guard";
import { resolveActiveSkillPromptBlock } from "../skills/active-skills";
import { saveDirectorUndoSnapshot } from "./project-maintenance";
import { snapshotShotLinkedRows } from "./shot-linked-snapshot";
import { ProjectStore } from "./project-store";
import { authorizeAndReserveBudget, markBudgetEntryDispatched, settleBudgetEntry } from "../jobs/budget-ledger";
import { confirmUnknownTextLedgerReview, listUnknownTextLedgerReviews } from "../jobs/budget-manual-review";

it("restores a same-library copy with usable undo and custom skill files, and rejects altered media", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-archive-recovery-"));
  const store = new ProjectStore(path.join(root, "workspace"));
  const empty = new ProjectStore(path.join(root, "empty"));
  try {
    const ws = store.createProject({ name: "archive", aspectRatio: "16:9", stylePreset: "" });
    const id = ws.project.id;
    store.withProjectDb(id, (db) => db.run(`INSERT INTO budget_ledger
      (id, project_id, kind, status, approval_id, dispatch_id, input_sha256, created_at, updated_at)
      VALUES ('ledger', ?, 'image', 'reserved', 'approval', 'dispatch', 'hash', ?, ?)`, id, new Date().toISOString(), new Date().toISOString()));
    store.withProjectDb(id, (db) => db.run(`INSERT INTO director_proposal_baselines
      (proposal_id, project_id, episode_id, proposal_digest, snapshot_json, created_at)
      VALUES ('old-proposal', ?, ?, 'old-digest', ?, ?)`, id, ws.episodes[0]!.id, JSON.stringify(ws), new Date().toISOString()));
    const paid = store.withProjectDb(id, (db) => { const item = authorizeAndReserveBudget(db, { projectId: id, kind: "text", quotedCents: 1, inputSha256: "reviewed", providerLabel: "stub", modelId: "text" }); markBudgetEntryDispatched(db, item.id); settleBudgetEntry(db, item.id, "unknown"); return item; });
    const review = listUnknownTextLedgerReviews(store, id).find((item) => item.ledgerId === paid.id)!;
    confirmUnknownTextLedgerReview(store, { projectId: id, ledgerId: paid.id, snapshot: review.snapshot, declaredCents: 0, evidenceNote: "测试桩无费用", providerReviewed: true, amountDeclared: true, understandsRetryRisk: true });
    store.withProjectDb(id, (db) => saveDirectorUndoSnapshot(db, "fixture-token", {
      projectId: id,
      episodeId: ws.episodes[0]!.id,
      createdAssetIds: [],
      scenes: ws.scenes,
      shots: ws.shots,
      takes: ws.takes,
      shotLinkedRows: snapshotShotLinkedRows(db, ws.episodes[0]!.id),
      postApplyDigest: directorUndoStateDigest(db, ws.episodes[0]!.id, []),
    }));
    const skillDir = path.join(ws.dirPath, ".aivora", "skills");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(path.join(skillDir, "custom.md"), "---\nname: Custom skill\nversion: 1.0\nstage: storyboard\ndependencies: dep\n---\nBody\n");
    writeFileSync(path.join(skillDir, "dep.md"), "---\nname: Dependency\nversion: 1.0\nstage: cast\n---\nBody\n");
    writeFileSync(path.join(ws.dirPath, ".aivora", "active-skills.json"), JSON.stringify({ screenplaySkillId: "screenplay-default", storyboardSkillId: "custom" }));
    writeFileSync(path.join(ws.dirPath, ".aivora", "secret.txt"), "must not be exported");
    const archive = path.join(root, "backup.zip");
    await store.exportArchiveToPath(id, archive);
    const copy = await store.importArchiveFromPath(archive);
    expect(copy.project.id).not.toBe(id);
    store.withProjectDb(copy.project.id, (db) => expect(db.get("SELECT status, dispatched_to_network FROM budget_ledger WHERE id = 'ledger'"))
      .toMatchObject({ status: "unknown_hold", dispatched_to_network: 1 }));
    store.withProjectDb(copy.project.id, (db) => expect(db.get("SELECT project_id, proposal_digest FROM director_proposal_baselines WHERE proposal_id = 'old-proposal'"))
      .toMatchObject({ project_id: id, proposal_digest: "old-digest" }));
    store.withProjectDb(copy.project.id, (db) => {
      expect(db.get("SELECT project_id, ledger_id, declared_cents FROM budget_manual_reviews WHERE ledger_id = ?", paid.id)).toMatchObject({ project_id: id, ledger_id: paid.id, declared_cents: 0 });
      expect(db.get("SELECT id FROM budget_manual_reviews WHERE project_id = ? AND ledger_id = ?", copy.project.id, paid.id)).toBeUndefined();
      expect(() => db.exec("DELETE FROM budget_manual_reviews")).toThrow(/immutable/);
    });
    expect(undoDirectorApplyInDb(store, { projectId: copy.project.id, undoToken: "fixture-token" }).ok).toBe(true);
    expect(readFileSync(path.join(copy.dirPath, ".aivora", "skills", "custom.md"), "utf8")).toContain("Custom skill");
    expect(existsSync(path.join(copy.dirPath, ".aivora", "active-skills.json"))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(copy.dirPath, ".aivora", "skill-manifest.json"), "utf8")).skills).toEqual(expect.arrayContaining([expect.objectContaining({ id: "custom", version: "1.0", dependencies: ["dep"] })]));
    expect(existsSync(path.join(copy.dirPath, ".aivora", "secret.txt"))).toBe(false);
    const fresh = await empty.importArchiveFromPath(archive);
    expect(fresh.project.id).not.toBe(id);
    empty.withProjectDb(fresh.project.id, (db) => expect(db.get("SELECT project_id FROM director_proposal_baselines WHERE proposal_id = 'old-proposal'"))
      .toMatchObject({ project_id: id }));
    expect(undoDirectorApplyInDb(empty, { projectId: fresh.project.id, undoToken: "fixture-token" }).ok).toBe(true);
    expect(readFileSync(path.join(fresh.dirPath, ".aivora", "active-skills.json"), "utf8")).toContain('"custom"');
    expect(resolveActiveSkillPromptBlock(fresh.dirPath, "storyboard")).toMatchObject({ id: "custom", name: "Custom skill" });
    writeFileSync(path.join(skillDir, "custom.md"), "invalid template");
    const invalid = path.join(root, "invalid-skill.zip");
    await store.exportArchiveToPath(id, invalid);
    await expect(empty.importArchiveFromPath(invalid)).rejects.toThrow("技能模板 custom.md 无效");
    appendFileSync(path.join(ws.dirPath, ws.takes[0]!.mediaPath), "tampered");
    await expect(store.exportArchiveToPath(id, path.join(root, "bad.zip"))).rejects.toThrow("[DAMAGED_CONFIRM]");
  } finally { store.closeAll(); empty.closeAll(); rmSync(root, { recursive: true, force: true }); }
}, 30000);

it("distinguishes unhashed media from missing media and requires explicit rescue import", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-archive-missing-"));
  const store = new ProjectStore(path.join(root, "workspace"));
  const destination = new ProjectStore(path.join(root, "destination"));
  try {
    const ws = store.createProject({ name: "missing", aspectRatio: "16:9", stylePreset: "" });
    const mediaPath = ws.takes[0]!.mediaPath;
    const mixed = await store.exportArchiveToPath(ws.project.id, path.join(root, "mixed.zip"));
    expect(mixed.issues).toContainEqual({ path: mediaPath, kind: "unverified" });
    const originalBytes = readFileSync(path.join(ws.dirPath, mediaPath));
    rmSync(path.join(ws.dirPath, mediaPath));
    await expect(store.exportArchiveToPath(ws.project.id, path.join(root, "missing-hashed.zip"))).rejects.toThrow("[DAMAGED_CONFIRM]");
    writeFileSync(path.join(ws.dirPath, mediaPath), originalBytes);
    store.withProjectDb(ws.project.id, (db) => db.run("UPDATE takes SET media_sha256 = NULL WHERE id = ?", ws.takes[0]!.id));
    const normal = await store.exportArchiveToPath(ws.project.id, path.join(root, "unverified.zip"));
    expect(normal.issues).toContainEqual({ path: mediaPath, kind: "unverified" });
    expect(normal.rescue).toBe(false);
    rmSync(path.join(ws.dirPath, mediaPath));
    const rescueFile = path.join(root, "rescue.zip");
    let damage = "";
    try { await store.exportArchiveToPath(ws.project.id, rescueFile); }
    catch (error) { damage = (error as Error).message.replace("[DAMAGED_CONFIRM]", ""); }
    expect(JSON.parse(damage)).toContainEqual({ path: mediaPath, kind: "missing" });
    const report = await store.exportArchiveToPath(ws.project.id, rescueFile, { allowDamaged: true, expectedDamage: damage });
    expect(report.rescue).toBe(true);
    await expect(destination.importArchiveFromPath(rescueFile)).rejects.toThrow("[RESCUE_CONFIRM]");
    const restored = await destination.importArchiveFromPath(rescueFile, { allowDamaged: true, expectedDamage: damage });
    expect(restored.archiveRescue).toBe(true);
    expect(restored.archiveRecoveryWarnings).toContain(`${mediaPath}（文件缺失）`);
    expect(existsSync(path.join(restored.dirPath, mediaPath))).toBe(false);
    destination.closeAll();
    expect(destination.openProject(restored.project.id).archiveRecoveryWarnings).toContain(`${mediaPath}（文件缺失）`);
  } finally { store.closeAll(); destination.closeAll(); rmSync(root, { recursive: true, force: true }); }
}, 30000);
