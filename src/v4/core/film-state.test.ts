import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { currentAssetCandidates, currentDirectorProposal, type FilmOutline, type DirectorProposal } from "../film";
import { createProject, openProject, type ProjectAsset, type ProjectCommand, type ProjectRepository } from "./index";

const source = "阿宁拿起钥匙。\n阿宁：我们走。\n小路：等等！";
const timeline = { clips: [] as unknown[] };

describe("Phase 1 film through real SQLite command entry", () => {
  let dir: string;
  let repo: ProjectRepository<typeof timeline>;
  let serial: number;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aivora-film-"));
    repo = createProject(dir, { title: "站台", scriptText: source, episodes: [{ id: "e", title: "第一集" }], timeline });
    serial = 0;
  });
  afterEach(() => { repo.close(); rmSync(dir, { recursive: true, force: true }); });
  function run(command: ProjectCommand<typeof timeline>) {
    return repo.execute({ expectedRevision: repo.snapshot().revision, operationId: String(++serial), command });
  }
  function reopen() { repo.close(); repo = openProject(dir); }
  function outline(): FilmOutline {
    const lines = source.split("\n");
    return {
      id: "outline-1", scriptRevision: repo.snapshot().film.scriptRevision,
      entities: [
        { id: "a", kind: "character", name: "阿宁" }, { id: "b", kind: "character", name: "小路" },
        { id: "key", kind: "prop", name: "钥匙" }, { id: "station", kind: "location", name: "车站" },
      ],
      scenes: [{ id: "s", episodeId: "e", title: "站台", locationId: "station" }],
      beats: [
        { id: "one", sceneId: "s", kind: "action", text: "阿宁拿起钥匙", sourceStart: 0, sourceEnd: lines[0]!.length,
          characterIds: ["a"], props: ["key"], stateAfter: { key: "手中" } },
        { id: "two", sceneId: "s", kind: "dialogue", text: "我们走。", speakerId: "a",
          sourceStart: lines[0]!.length + 1, sourceEnd: lines[0]!.length + 1 + lines[1]!.length, stateBefore: { key: "手中" } },
        { id: "three", sceneId: "s", kind: "dialogue", text: "等等！", speakerId: "b",
          sourceStart: source.lastIndexOf("\n") + 1, sourceEnd: source.length },
      ],
    };
  }
  function proposal(base: FilmOutline): DirectorProposal {
    return {
      id: "p1", scriptRevision: base.scriptRevision, outlineId: base.id,
      shots: [
        { id: "shot-1", sceneId: "s", title: "拿钥匙", beatIds: ["one", "two"],
          lines: [{ beatId: "two", speakerId: "a", text: "我们走。" }],
          durationTick: 480_000, referenceEntityIds: ["a", "key", "station"] },
        { id: "shot-2", sceneId: "s", title: "回应", beatIds: ["three"],
          lines: [{ beatId: "three", speakerId: "b", text: "等等！" }],
          durationTick: 240_000, referenceEntityIds: ["b", "station"] },
      ],
    };
  }
  function seed() {
    const base = outline(); run({ type: "setFilmOutline", outline: base });
    const plan = proposal(base); run({ type: "addDirectorProposal", proposal: plan });
    return { base, plan };
  }
  function imageAsset(name: string, value: string): ProjectAsset {
    const bytes = Buffer.from(value);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const asset: ProjectAsset = { id: sha256, kind: "image", name, sha256, relativePath: `media/${sha256}.png`, byteLength: bytes.length };
    mkdirSync(join(dir, "media"), { recursive: true });
    // Storage bytes only; image decode is not claimed by this unit.
    writeFileSync(join(dir, asset.relativePath), bytes);
    run({ type: "addAsset", asset });
    return asset;
  }

  it("retains exact source/hash including final punctuation, creates scene and adopts in one command, reopens/undoes/redoes", () => {
    const { base, plan } = seed();
    expect(repo.snapshot().film.adoptedProposalId).toBeUndefined();
    expect(repo.snapshot().shots).toEqual([]);
    const adopted = run({ type: "adoptDirectorProposal", proposalId: plan.id });
    expect(adopted.scenes).toEqual(base.scenes);
    expect(adopted.shots.map((s) => s.id)).toEqual(["shot-1", "shot-2"]);
    expect(currentDirectorProposal(adopted.film)).toEqual(plan);
    expect(adopted.film.scriptSources[0]).toMatchObject({ text: source, sha256: createHash("sha256").update(source).digest("hex") });
    reopen(); expect(repo.snapshot()).toEqual(adopted);
    const undone = repo.undo(adopted.revision, "undo-adopt");
    expect(currentDirectorProposal(undone.film)).toBeUndefined();
    expect(undone.shots).toEqual([]);
    reopen(); expect(currentDirectorProposal(repo.redo(undone.revision, "redo-adopt").film)).toEqual(plan);
  });

  it("rejects wrong speaker, reversed/missing beats, missing references and no planned spoken line", () => {
    const base = outline(); run({ type: "setFilmOutline", outline: base });
    const bad = proposal(base); bad.shots[0]!.lines[0]!.speakerId = "b";
    expect(() => run({ type: "addDirectorProposal", proposal: bad })).toThrow("说话人错配");
    const reversed = proposal(base); reversed.shots.reverse();
    expect(() => run({ type: "addDirectorProposal", proposal: reversed })).toThrow("逆序");
    const missing = proposal(base); missing.shots.pop();
    expect(() => run({ type: "addDirectorProposal", proposal: missing })).toThrow("没有覆盖");
    const noDialogue = proposal(base); noDialogue.shots[0]!.lines = [];
    expect(() => run({ type: "addDirectorProposal", proposal: noDialogue })).toThrow("台词漏拍");
    const wrongReference = proposal(base); wrongReference.shots[0]!.referenceEntityIds = ["station"];
    expect(() => run({ type: "addDirectorProposal", proposal: wrongReference })).toThrow("缺少角色");
    expect(repo.snapshot().revision).toBe(1);
    expect(repo.snapshot().film.proposals).toEqual([]);
  });

  it("rejects omitted source tail, wrong dialogue text, disordered source, discontinuous known prop state", () => {
    const truncated = outline(); truncated.beats.pop();
    expect(() => run({ type: "setFilmOutline", outline: truncated })).toThrow("遗漏原文末尾");
    const changed = outline(); changed.beats[1]!.text = "别走。";
    expect(() => run({ type: "setFilmOutline", outline: changed })).toThrow("不在对应原文");
    const reversed = outline(); reversed.beats.reverse();
    expect(() => run({ type: "setFilmOutline", outline: reversed })).toThrow();
    const continuity = outline(); continuity.beats[1]!.stateBefore = { key: "口袋" };
    expect(() => run({ type: "setFilmOutline", outline: continuity })).toThrow("不连续");
    expect(repo.snapshot().scenes).toEqual([]);
    expect(repo.snapshot().revision).toBe(0);
  });

  it("old returned plans cannot overwrite new text, even edit back to identical bytes; undo reopens exact source", () => {
    const { plan } = seed(); run({ type: "adoptDirectorProposal", proposalId: plan.id });
    const prior = repo.snapshot();
    const edited = run({ type: "editScript", scriptText: source + "\n回头。" });
    expect(edited.film.scriptRevision).not.toBe(prior.film.scriptRevision);
    expect(edited.film.adoptedProposalId).toBe(plan.id);
    expect(currentDirectorProposal(edited.film)).toBeUndefined();
    expect(() => run({ type: "addDirectorProposal", proposal: { ...plan, id: "late" } })).toThrow("已失效");
    expect(() => run({ type: "adoptDirectorProposal", proposalId: plan.id })).toThrow("已失效");
    reopen();
    const undone = repo.undo(edited.revision, "undo-source");
    expect(undone.film.scriptRevision).toBe(prior.film.scriptRevision);
    expect(currentDirectorProposal(undone.film)).toEqual(plan);
    const redone = repo.redo(undone.revision, "redo-source");
    expect(redone.film.scriptRevision).toBe(edited.film.scriptRevision);
    const sameBytes = run({ type: "editScript", scriptText: source });
    expect(sameBytes.film.scriptRevision).not.toBe(prior.film.scriptRevision);
    expect(currentDirectorProposal(sameBytes.film)).toBeUndefined();
    expect(sameBytes.shots).toEqual(prior.shots);
    expect(sameBytes.timeline).toEqual(prior.timeline);
  });

  it("new proposal does not replace adoption; new outline retains old proposals and old shot IDs", () => {
    const { base, plan } = seed(); run({ type: "adoptDirectorProposal", proposalId: plan.id });
    const proposal2 = { ...plan, id: "p2", shots: plan.shots.map((shot) => ({ ...shot, id: shot.id + "new" })) };
    run({ type: "addDirectorProposal", proposal: proposal2 });
    expect(currentDirectorProposal(repo.snapshot().film)).toEqual(plan);
    expect(() => run({ type: "addDirectorProposal", proposal: { ...proposal2, shots: plan.shots } })).toThrow("不可变");
    run({ type: "adoptDirectorProposal", proposalId: "p2" });
    expect(repo.snapshot().shots.map((s) => s.id)).toEqual(["shot-1", "shot-2", "shot-1new", "shot-2new"]);
    run({ type: "setFilmOutline", outline: { ...base, id: "outline-2" } });
    expect(currentDirectorProposal(repo.snapshot().film)).toBeUndefined();
    expect(() => run({ type: "adoptDirectorProposal", proposalId: "p1" })).toThrow("基准修订");
    expect(repo.snapshot().film.proposals).toHaveLength(2);
  });

  it("same-name different immutable bytes enter separate inbox records and never auto-overwrite selection", () => {
    const { base } = seed();
    const a = imageAsset("定妆照.png", "first");
    const b = imageAsset("定妆照.png", "second");
    const candidate = { id: "c1", entityId: "a", assetId: a.id, role: "face", scriptRevision: base.scriptRevision, outlineId: base.id };
    run({ type: "addAssetCandidate", candidate });
    expect(repo.snapshot().film.adoptions).toEqual([]);
    run({ type: "adoptAssetCandidate", candidateId: "c1" });
    run({ type: "addAssetCandidate", candidate: { ...candidate, id: "c2", assetId: b.id } });
    expect(repo.snapshot().film.adoptions[0]?.candidateId).toBe("c1");
    expect(currentAssetCandidates(repo.snapshot().film)).toEqual([candidate]);
    expect(() => run({ type: "addAssetCandidate", candidate: { ...candidate, assetId: b.id } })).toThrow("不可变");
    run({ type: "adoptAssetCandidate", candidateId: "c2" });
    const state = repo.snapshot(); reopen();
    expect(repo.snapshot()).toEqual(state);
    expect(repo.undo(state.revision, "undo-face").film.adoptions[0]?.candidateId).toBe("c1");
    expect(readFileSync(repo.resolveAssetPath(a.id), "utf8")).toBe("first");
    expect(readFileSync(repo.resolveAssetPath(b.id), "utf8")).toBe("second");
    run({ type: "editScript", scriptText: source + "!" });
    run({ type: "addAssetCandidate", candidate: { ...candidate, id: "late-candidate" } });
    expect(() => run({ type: "adoptAssetCandidate", candidateId: "late-candidate" })).toThrow("已失效");
    expect(repo.snapshot().film.adoptions[0]?.candidateId).toBe("c1");
    expect(currentAssetCandidates(repo.snapshot().film)).toEqual([]);
    expect(repo.snapshot().film.candidates).toHaveLength(3);
  });
});
