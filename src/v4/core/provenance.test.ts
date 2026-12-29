import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProject, openProject, type ProjectAsset, type ProjectRepository, type ProjectCommand } from "./index";
import { digestJson, observationBasisDigest, type EvidenceBody, type ObservationBasis, type ObservationManifest, type ObservationResponse } from "../observations/contracts";
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

describe("immutable VFR provenance and independent observation persistence", () => {
  let project: string, root: string, serial: number;
  let repo: ProjectRepository<null>;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "aivora-vfr-provenance-"));
    project = join(root, "project");
    repo = createProject(project, { title: "fixture", scriptText: "甲拿钥匙。", episodes: [{ id: "e", title: "一" }], timeline: null });
    serial = 0;
  });
  afterEach(() => { repo.close(); rmSync(root, { recursive: true, force: true }); });
  function run(command: ProjectCommand<null>) {
    return repo.execute({ operationId: String(++serial), expectedRevision: repo.snapshot().revision, command });
  }
  function reopen() { repo.close(); repo = openProject(project); }
  function packageAsset(): ProjectAsset {
    // These are deterministic actual on-disk fixture bytes for hash/SQLite tests, NOT decoded video.
    const original = Buffer.from("original-vfr-data"), normalized = Buffer.from("normalized-cfr-data");
    const pkg = join(project, "vfr", "test-package");
    mkdirSync(pkg, { recursive: true }); mkdirSync(join(project, "media"), { recursive: true });
    const originalSha256 = sha(original), derivativeSha256 = sha(normalized);
    const manifest = JSON.stringify({ version: 1, method: "pts-hold-lossless-h264-float-pcm",
      original: { relativePath: "original.media", sha256: originalSha256, byteLength: original.length },
      derivative: { relativePath: "normalized.mov", sha256: derivativeSha256, byteLength: normalized.length },
      outputVideoDurationTick: 240_000, mapping: [{ outputFrame: 0, outputTick: 0, sourceFrame: 0, sourcePts: "0" }] });
    const path = `media/${derivativeSha256}.mov`;
    writeFileSync(join(pkg, "original.media"), original);
    writeFileSync(join(pkg, "normalized.mov"), normalized);
    writeFileSync(join(pkg, "manifest.json"), manifest);
    writeFileSync(join(project, path), normalized);
    return { id: derivativeSha256, sha256: derivativeSha256, name: "工作副本", kind: "video", relativePath: path,
      byteLength: normalized.length, durationTick: 240_000,
      provenance: { kind: "vfr-cfr", originalRelativePath: "vfr/test-package/original.media", originalSha256,
        manifestRelativePath: "vfr/test-package/manifest.json", manifestSha256: sha(manifest) } };
  }
  it("registers valid provenance, preserves canonical metadata on plain duplicate and survives Undo/redo/reopen without deleting original", async () => {
    const candidate = packageAsset();
    const state = run({ type: "addAsset", asset: candidate });
    expect(state.assets).toEqual([candidate]);
    const plain = { ...candidate }; delete plain.provenance;
    expect(run({ type: "addAsset", asset: { ...plain, name: "另一个导入名" } }).assets).toEqual([candidate]);
    reopen();
    expect(repo.snapshot().assets).toEqual([candidate]);
    expect(await repo.verifyAssets()).toEqual([]);
    const undone = repo.undo(repo.snapshot().revision, "undo-import");
    expect(undone.assets).toEqual([]);
    expect(readFileSync(join(project, candidate.provenance!.originalRelativePath), "utf8")).toBe("original-vfr-data");
    const redone = repo.redo(undone.revision, "redo-import");
    expect(redone.assets).toEqual([candidate]);
    expect(await repo.verifyAssets()).toEqual([]);
  });
  it("rejects altered original, manifest, package derivative and CAS derivative before registration; no committed state", () => {
    const fields = ["vfr/test-package/original.media", "vfr/test-package/manifest.json", "vfr/test-package/normalized.mov"];
    for (const path of fields) {
      const candidate = packageAsset();
      const bytes = readFileSync(join(project, path));
      writeFileSync(join(project, path), Buffer.alloc(bytes.length, 3));
      expect(() => run({ type: "addAsset", asset: candidate })).toThrow("VFR");
      expect(repo.snapshot().revision).toBe(0);
    }
    const candidate = packageAsset();
    writeFileSync(join(project, candidate.relativePath), Buffer.alloc(candidate.byteLength, 3));
    expect(() => run({ type: "addAsset", asset: candidate })).toThrow("VFR 衍生");
    expect(repo.snapshot().assets).toEqual([]);
  });
  it("rejects arbitrary paths and forged manifest derivative digest even with valid manifest hash", () => {
    const candidate = packageAsset();
    expect(() => run({ type: "addAsset", asset: { ...candidate,
      provenance: { ...candidate.provenance!, originalRelativePath: "../original.media" } } })).toThrow("路径");
    const file = join(project, candidate.provenance!.manifestRelativePath);
    const forged = JSON.parse(readFileSync(file, "utf8")); forged.derivative.sha256 = "0".repeat(64);
    const raw = JSON.stringify(forged); writeFileSync(file, raw);
    expect(() => run({ type: "addAsset", asset: { ...candidate, provenance: { ...candidate.provenance!, manifestSha256: sha(raw) } } })).toThrow("未绑定");
    expect(repo.snapshot().revision).toBe(0);
  });
  it.skipIf(process.platform === "win32")("rejects original/manifest symlink even if outside bytes match", () => {
    const candidate = packageAsset();
    const source = join(project, candidate.provenance!.originalRelativePath), outside = join(root, "outside");
    writeFileSync(outside, readFileSync(source)); rmSync(source); symlinkSync(outside, source);
    expect(() => run({ type: "addAsset", asset: candidate })).toThrow("禁止链接");
    expect(repo.snapshot().assets).toEqual([]);
    expect(readFileSync(outside, "utf8")).toBe("original-vfr-data");
  });
  it("reopen diagnoses altered provenance explicitly; existing record cannot silently acquire conflicting provenance", async () => {
    const candidate = packageAsset();
    const plain = { ...candidate }; delete plain.provenance;
    run({ type: "addAsset", asset: plain });
    expect(() => run({ type: "addAsset", asset: candidate })).toThrow("原始来源");
    const removed = repo.undo(repo.snapshot().revision, "undo-plain"); expect(removed.assets).toEqual([]);
    run({ type: "addAsset", asset: candidate }); reopen();
    const source = join(project, candidate.provenance!.originalRelativePath);
    writeFileSync(source, Buffer.alloc(readFileSync(source).length, 2));
    expect((await repo.verifyAssets())[0]).toMatchObject({ assetId: candidate.id, message: expect.stringContaining("VFR 原始") });
    expect(repo.snapshot().assets).toEqual([candidate]);
  });

  function evidence() {
    const asset = packageAsset(); run({ type: "addAsset", asset });
    const revision = repo.snapshot().film.scriptRevision;
    run({ type: "setFilmOutline", outline: { id: "o", scriptRevision: revision,
      scenes: [{ id: "s", episodeId: "e", title: "一" }],
      entities: [{ id: "a", kind: "character", name: "甲" }, { id: "key", kind: "prop", name: "钥匙" }],
      beats: [{ id: "b", sceneId: "s", kind: "action", text: "甲拿钥匙。", sourceStart: 0, sourceEnd: "甲拿钥匙。".length, characterIds: ["a"], props: ["key"] }] } });
    run({ type: "addDirectorProposal", proposal: { id: "p", scriptRevision: revision, outlineId: "o",
      shots: [{ id: "shot", sceneId: "s", title: "一", beatIds: ["b"], lines: [], durationTick: 240_000, referenceEntityIds: ["a", "key"] }] } });
    run({ type: "adoptDirectorProposal", proposalId: "p" });
    run({ type: "addShotTake", take: { id: "take", shotId: "shot", assetId: asset.id, scriptRevision: revision, outlineId: "o",
      proposalId: "p", referenceCandidateIds: [], sourceInTick: 0, sourceOutTick: 240_000 } });
    run({ type: "adoptShotTake", takeId: "take" });
    const snapshot = repo.snapshot();
    const basis: ObservationBasis = { projectId: snapshot.project.id, revision: snapshot.revision, purpose: "take-review",
      targets: [{ takeId: "take", shotId: "shot", assetId: asset.id, sha256: asset.sha256, byteLength: asset.byteLength,
        referenceDigest: digestJson([]), sourceInTick: 0, sourceOutTick: 240_000, role: "adopted" }] };
    // Metadata fixture only. Actual FFmpeg-generated evidence and file hashes are owned by observations worker.
    const body: EvidenceBody = { version: 1, basis, basisDigest: observationBasisDigest(basis),
      frames: [{ id: "frame-01", targetIndex: 0, frameIndex: 0, pts: "0", firstPts: "0", timeBase: "1/30", sourceTick: 0,
        tags: ["start"], fileName: "frame-01.png", sha256: "a".repeat(64), byteLength: 12 }],
      sheet: { fileName: "contact-sheet.jpg", sha256: "b".repeat(64), byteLength: 12, columns: 3, rows: 1, tileWidth: 320, tileHeight: 180 } };
    const manifest: ObservationManifest = { ...body, evidenceDigest: digestJson(body) };
    const response: ObservationResponse = { evidenceDigest: manifest.evidenceDigest, basisDigest: manifest.basisDigest,
      observer: { kind: "human", observerId: "local-reviewer" }, findings: [{ kind: "suggestion", text: "核对钥匙落点", frameIds: ["frame-01"] }] };
    return { basis, manifest, response, snapshot };
  }
  it("observation persists separately, does not bump project revision or mutate adoption; late response stays stale", () => {
    const { basis, manifest, response, snapshot } = evidence();
    const record = repo.saveObservation(manifest, response, basis);
    expect(record.status).toBe("current");
    expect(repo.snapshot()).toEqual(snapshot);
    expect(repo.saveObservation(manifest, response, basis)).toEqual(record);
    reopen();
    expect(repo.listObservations()).toEqual([{ manifest, record }]);
    expect(repo.snapshot().production.takeSelections).toEqual(snapshot.production.takeSelections);
    const changed = run({ type: "editScript", scriptText: "甲放下钥匙。" });
    expect(repo.listObservations()[0]?.record.status).toBe("stale");
    const late = repo.saveObservation(manifest, { ...response, findings: [{ kind: "fact", text: "后返回的旧依据", frameIds: ["frame-01"] }] },
      { ...basis, revision: changed.revision });
    expect(late.status).toBe("stale");
    expect(repo.snapshot()).toEqual(changed);
    expect(repo.undo(changed.revision, "undo-script").project.scriptText).toBe(snapshot.project.scriptText);
    expect(repo.listObservations()).toHaveLength(2);
  });
  it("rejects cross-project and mismatched evidence digest; false adopted role marked stale, never adopted", () => {
    const { basis, manifest, response, snapshot } = evidence();
    expect(() => repo.saveObservation(manifest, response, { ...basis, projectId: "other" })).toThrow("工程身份");
    expect(() => repo.saveObservation(manifest, { ...response, evidenceDigest: "0".repeat(64) }, basis)).toThrow("未绑定");
    const falseBasis: ObservationBasis = { ...basis, targets: [{ ...basis.targets[0]!, role: "alternate" }] };
    const alteredBody: EvidenceBody = { version: manifest.version, frames: manifest.frames, sheet: manifest.sheet,
      basis: falseBasis, basisDigest: observationBasisDigest(falseBasis) };
    const altered = { ...alteredBody, evidenceDigest: digestJson(alteredBody) };
    const record = repo.saveObservation(altered, { ...response, basisDigest: altered.basisDigest, evidenceDigest: altered.evidenceDigest }, falseBasis);
    expect(record.status).toBe("stale");
    expect(repo.snapshot()).toEqual(snapshot);
  });
});
