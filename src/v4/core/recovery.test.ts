import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, renameSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { createProject, openProject, type ProjectAsset, type ProjectCommand, type ProjectRepository } from "./index";
import type { ShotTake, ShotJobRequest } from "../production";

describe("durable job-owned media survives user import history and project relocation", () => {
  let root: string, dir: string, repo: ProjectRepository<null>, serial: number;
  const text = "甲回头。";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "aivora-recovery-")); dir = join(root, "工程");
    repo = createProject(dir, { title: "恢复", scriptText: text, episodes: [{ id: "e", title: "一" }], timeline: null });
    serial = 0;
  });
  afterEach(() => { repo.close(); rmSync(root, { force: true, recursive: true }); });
  const run = (command: ProjectCommand<null>) => repo.execute({
    operationId: `op-${++serial}`, expectedRevision: repo.snapshot().revision, command,
  });
  function asset(name: string): ProjectAsset {
    const bytes = Buffer.from(name);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const media: ProjectAsset = { id: sha256, sha256, name, kind: "video", durationTick: 240_000,
      byteLength: bytes.length, relativePath: `media/${sha256}.media` };
    mkdirSync(join(dir, "media"), { recursive: true });
    writeFileSync(join(dir, media.relativePath), bytes);
    return media;
  }
  function film() {
    const scriptRevision = repo.snapshot().film.scriptRevision;
    run({ type: "setFilmOutline", outline: { id: "o", scriptRevision, scenes: [{ id: "s", episodeId: "e", title: "一" }],
      entities: [{ id: "a", kind: "character", name: "甲" }],
      beats: [{ id: "b", sceneId: "s", kind: "action", text, sourceStart: 0, sourceEnd: text.length, characterIds: ["a"] }] } });
    run({ type: "addDirectorProposal", proposal: { id: "p", scriptRevision, outlineId: "o", shots: [
      { id: "shot", sceneId: "s", title: "回头", beatIds: ["b"], lines: [], durationTick: 240_000, referenceEntityIds: ["a"] }] } });
    run({ type: "adoptDirectorProposal", proposalId: "p" });
    return { scriptRevision, outlineId: "o", proposalId: "p", shotId: "shot", referenceCandidateIds: [] as string[] };
  }
  function complete(basis: ReturnType<typeof film>, media: ProjectAsset, assetInResult = false) {
    const job: ShotJobRequest = { id: "job", ...basis };
    const take: ShotTake = { id: "take", ...basis, assetId: media.id, sourceInTick: 0, sourceOutTick: 240_000 };
    run({ type: "queueShotJobs", jobs: [job] });
    run({ type: "markShotJobRunning", jobId: job.id, providerReceiptId: "fixture-receipt" });
    return run({ type: "finishShotJob", jobId: job.id, outcome: "succeeded", take,
      ...(assetInResult ? { asset: media } : {}) });
  }

  it("undoing earlier manual import preserves the successfully returned job candidate, including after move/reopen and redo", async () => {
    const basis = film();
    const media = asset("immutable returned bytes");
    run({ type: "addAsset", asset: media });
    const completed = complete(basis, media);
    const undone = repo.undo(completed.revision, "undo-import");
    expect(undone.production.jobs).toEqual(completed.production.jobs);
    expect(undone.production.takes).toEqual(completed.production.takes);
    expect(undone.assets).toEqual([media]);
    expect(readFileSync(repo.resolveAssetPath(media.id), "utf8")).toBe("immutable returned bytes");
    // A closed project can move as one complete directory; no old filesystem path remains.
    repo.close(); const moved = join(root, "迁移后"); renameSync(dir, moved);
    expect(existsSync(dir)).toBe(false); dir = moved;
    repo = openProject(dir);
    expect(await repo.verifyAssets()).toEqual([]);
    const reopened = repo.snapshot();
    expect(reopened).toEqual(undone);
    const redone = repo.redo(reopened.revision, "redo-import");
    expect(redone.assets).toEqual([media]);
    expect(redone.production.jobs).toEqual(completed.production.jobs);
    expect(redone.canRedo).toBe(false);
    expect(run({ type: "adoptShotTake", takeId: "take" }).production.takeSelections[0]?.takeId).toBe("take");
  });

  it("late durable result may register a previously undone import, then redo consumes that manual history step without replacing bytes", () => {
    const basis = film();
    const media = asset("late bytes");
    const added = run({ type: "addAsset", asset: media });
    const removed = repo.undo(added.revision, "undo-before-result");
    expect(removed.assets).toEqual([]);
    const completed = complete(basis, media, true);
    expect(completed.canRedo).toBe(true);
    const redone = repo.redo(completed.revision, "redo-after-result");
    expect(redone.assets).toEqual([media]);
    expect(redone.production.jobs).toEqual(completed.production.jobs);
    expect(redone.canRedo).toBe(false);
  });

  it("undo of mixed batch preserves only later durable owner and redo restores ordinary members", () => {
    const basis = film();
    const owned = asset("job-owned"), manual = asset("other-manual");
    run({ type: "addAssets", assets: [owned, manual] });
    const completed = complete(basis, owned);
    const undone = repo.undo(completed.revision, "undo-mixed-batch");
    expect(undone.assets).toEqual([owned]);
    expect(undone.production.jobs).toEqual(completed.production.jobs);
    const redone = repo.redo(undone.revision, "redo-mixed-batch");
    expect(redone.assets).toEqual([owned, manual]);
    expect(redone.production.takes).toEqual(completed.production.takes);
  });

  it("pure manual import undo remains ordinary and does not delete original managed bytes", () => {
    const media = asset("manual only");
    const saved = run({ type: "addAsset", asset: media });
    const undone = repo.undo(saved.revision, "undo-manual");
    expect(undone.assets).toEqual([]);
    expect(existsSync(join(dir, media.relativePath))).toBe(true);
    expect(repo.redo(undone.revision, "redo-manual").assets).toEqual([media]);
  });
});
