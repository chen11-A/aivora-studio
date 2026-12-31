import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProject, openProject, type ProjectAsset, type ProjectCommand, type ProjectRepository, requireAsset } from "./index";
import { compileTimeline, type TimelineDocument } from "../timeline";
import type { ShotTake, ShotJobRequest } from "../production";
import type { FilmOutline, DirectorProposal } from "../film";
import type { SubtitleDocument } from "../subtitles";
const text = "甲：走吧。\n乙：等等。";
const empty: TimelineDocument = { version: 1, frameRate: { num: 30, den: 1 }, width: 320, height: 180, tracks: [] };
const validateTimeline = (timeline: TimelineDocument, assets: readonly ProjectAsset[]) => {
  for (const span of [...compileTimeline(timeline).videoSpans, ...compileTimeline(timeline).audioSpans]) {
    const asset = requireAsset(assets, span.assetId);
    if (span.sourceOutTick > (asset.durationTick ?? 0)) throw new Error("素材源区间超出");
  }
};
function placed(assetId: string, shotId: string): TimelineDocument {
  return { ...empty, tracks: [{ id: "v", kind: "video", clips: [
    { id: `clip-${shotId}`, shotId, assetId, sourceInTick: 0, sourceOutTick: 480_000, timelineStartTick: 0 },
  ] }] };
}

describe("production through SQLite user command API", () => {
  let dir: string;
  let repo: ProjectRepository<TimelineDocument>;
  let serial: number;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aivora-production-"));
    repo = createProject(dir, { title: "双集", scriptText: text, episodes: [{ id: "e1", title: "第一集" }, { id: "e2", title: "第二集" }], timeline: empty }, validateTimeline);
    serial = 0;
  });
  afterEach(() => { repo.close(); rmSync(dir, { recursive: true, force: true }); });
  function run(command: ProjectCommand<TimelineDocument>) {
    return repo.execute({ operationId: `op-${++serial}`, expectedRevision: repo.snapshot().revision, command });
  }
  function reopen() { repo.close(); repo = openProject(dir, validateTimeline); }
  function asset(name: string, kind: "image" | "video" | "audio" = "video", register = true): ProjectAsset {
    const bytes = Buffer.from(name);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const record: ProjectAsset = { id: sha256, sha256, kind, name, byteLength: bytes.length,
      relativePath: `media/${sha256}.${kind === "image" ? "png" : kind === "audio" ? "wav" : "mp4"}`,
      durationTick: kind === "image" ? 0 : 960_000 };
    mkdirSync(join(dir, "media"), { recursive: true });
    writeFileSync(join(dir, record.relativePath), bytes);
    if (register) run({ type: "addAsset", asset: record });
    return record;
  }
  function seed() {
    const first = text.indexOf("\n");
    const outline: FilmOutline = {
      id: "outline", scriptRevision: repo.snapshot().film.scriptRevision,
      scenes: [{ id: "s1", episodeId: "e1", title: "一" }, { id: "s2", episodeId: "e2", title: "二" }],
      entities: [{ id: "a", kind: "character", name: "甲" }, { id: "b", kind: "character", name: "乙" }],
      beats: [{ id: "beat1", sceneId: "s1", kind: "dialogue", speakerId: "a", text: "走吧。", sourceStart: 0, sourceEnd: first },
        { id: "beat2", sceneId: "s2", kind: "dialogue", speakerId: "b", text: "等等。", sourceStart: first + 1, sourceEnd: text.length }],
    };
    const proposal: DirectorProposal = { id: "plan", scriptRevision: outline.scriptRevision, outlineId: outline.id,
      shots: [{ id: "shot1", sceneId: "s1", title: "一", beatIds: ["beat1"], lines: [{ beatId: "beat1", text: "走吧。", speakerId: "a" }], durationTick: 480_000, referenceEntityIds: ["a"] },
        { id: "shot2", sceneId: "s2", title: "二", beatIds: ["beat2"], lines: [{ beatId: "beat2", text: "等等。", speakerId: "b" }], durationTick: 480_000, referenceEntityIds: ["b"] }] };
    run({ type: "setFilmOutline", outline }); run({ type: "addDirectorProposal", proposal }); run({ type: "adoptDirectorProposal", proposalId: proposal.id });
    const basis = (shotId: string) => ({ shotId, scriptRevision: outline.scriptRevision, outlineId: outline.id, proposalId: proposal.id, referenceCandidateIds: [] as string[] });
    const take = (shotId: string, id: string, assetId: string): ShotTake => ({ ...basis(shotId), id, assetId, sourceInTick: 0, sourceOutTick: 480_000 });
    return { outline, basis, take };
  }
  it("isolated episode timelines, explicit selection, undo/redo/reopen; cross-episode edit rejected", () => {
    seed();
    const a = asset("a"), b = asset("b");
    run({ type: "replaceTimeline", timeline: placed(a.id, "shot1") });
    run({ type: "selectEpisode", episodeId: "e2", initialTimeline: empty });
    expect(repo.snapshot().timeline).toEqual(empty);
    expect(() => run({ type: "replaceTimeline", timeline: placed(a.id, "shot1") })).toThrow("其他分集");
    run({ type: "replaceTimeline", timeline: placed(b.id, "shot2") });
    const switched = run({ type: "selectEpisode", episodeId: "e1" });
    expect(switched.timeline).toEqual(placed(a.id, "shot1"));
    expect(switched.production.episodeTimelines).toEqual([{ episodeId: "e2", timeline: placed(b.id, "shot2") }]);
    reopen(); expect(repo.snapshot()).toEqual(switched);
    const undone = repo.undo(switched.revision, "undo-select");
    expect(undone.production.activeEpisodeId).toBe("e2");
    expect(undone.timeline).toEqual(placed(b.id, "shot2"));
    expect(repo.redo(undone.revision, "redo-select").timeline).toEqual(placed(a.id, "shot1"));
  });
  it("variants keep different role slots separate from master, undo variant adoption preserves master", () => {
    const { outline } = seed();
    const master = asset("master", "image"), winter = asset("winter", "image");
    const common = { entityId: "a", scriptRevision: outline.scriptRevision, outlineId: outline.id, role: "face" };
    run({ type: "addFilmVariant", variant: { id: "winter", ...common, name: "冬装" } });
    run({ type: "addAssetCandidate", candidate: { id: "master", ...common, assetId: master.id } });
    run({ type: "adoptAssetCandidate", candidateId: "master" });
    run({ type: "addAssetCandidate", candidate: { id: "winter", ...common, variantId: "winter", assetId: winter.id } });
    const state = run({ type: "adoptAssetCandidate", candidateId: "winter" });
    expect(state.film.adoptions.map((entry) => entry.candidateId)).toEqual(["master", "winter"]);
    reopen(); expect(repo.snapshot()).toEqual(state);
    expect(repo.undo(state.revision, "undo-winter").film.adoptions.map((entry) => entry.candidateId)).toEqual(["master"]);
    expect(() => run({ type: "addAssetCandidate", candidate: { id: "bad", ...common, entityId: "b", variantId: "winter", assetId: winter.id } })).toThrow("变体");
  });
  it("explicit take adoption atomically updates the intended timeline only; lock prevents replacement; undo restores previous selection and cut", () => {
    const { take } = seed();
    const a = asset("first"), b = asset("second");
    run({ type: "addShotTake", take: take("shot1", "a", a.id) });
    run({ type: "addShotTake", take: take("shot1", "b", b.id) });
    expect(repo.snapshot().timeline).toEqual(empty);
    expect(() => run({ type: "adoptShotTake", takeId: "a", timeline: placed(b.id, "shot1") })).toThrow("错配");
    const first = run({ type: "adoptShotTake", takeId: "a", timeline: placed(a.id, "shot1") });
    run({ type: "setShotLock", shotId: "shot1", locked: true });
    expect(() => run({ type: "adoptShotTake", takeId: "b", timeline: placed(b.id, "shot1") })).toThrow("已锁定");
    run({ type: "setShotLock", shotId: "shot1", locked: false });
    const second = run({ type: "adoptShotTake", takeId: "b", timeline: placed(b.id, "shot1") });
    reopen();
    const undo = repo.undo(second.revision, "undo-adoption");
    expect(undo.production.takeSelections).toEqual(first.production.takeSelections);
    expect(undo.timeline).toEqual(first.timeline);
    expect(undo.production.takes).toHaveLength(2);
  });
  it("durable jobs complete out of order by immutable ID, survive undo/reopen, stale candidate never overrides selection", () => {
    const { take, basis } = seed();
    const first = asset("first"); run({ type: "addShotTake", take: take("shot1", "manual", first.id) });
    run({ type: "adoptShotTake", takeId: "manual", timeline: placed(first.id, "shot1") });
    const j1: ShotJobRequest = { id: "j1", ...basis("shot1") }, j2: ShotJobRequest = { id: "j2", ...basis("shot2") };
    run({ type: "queueShotJobs", jobs: [j1, j2] });
    run({ type: "markShotJobRunning", jobId: "j1", providerReceiptId: "receipt1" });
    run({ type: "markShotJobRunning", jobId: "j2", providerReceiptId: "receipt2" });
    run({ type: "setShotLock", shotId: "shot1", locked: true });
    const editing = run({ type: "editScript", scriptText: text + "！" });
    const a = asset("late1", "video", false), b = asset("late2", "video", false);
    expect(() => run({ type: "finishShotJob", jobId: "j2", outcome: "succeeded", take: take("shot1", "wrong", a.id), asset: a })).toThrow("错配");
    const second = run({ type: "finishShotJob", jobId: "j2", outcome: "succeeded", take: take("shot2", "take2", b.id), asset: b });
    reopen(); expect(repo.snapshot()).toEqual(second);
    const completed = run({ type: "finishShotJob", jobId: "j1", outcome: "succeeded", take: take("shot1", "take1", a.id), asset: a });
    expect(completed.production.jobs.map((job) => [job.id, job.status, job.takeId])).toEqual([["j1", "succeeded", "take1"], ["j2", "succeeded", "take2"]]);
    expect(completed.production.takeSelections).toEqual(editing.production.takeSelections);
    expect(completed.timeline).toEqual(editing.timeline);
    expect(() => run({ type: "adoptShotTake", takeId: "take1" })).toThrow("基准修订");
    const undone = repo.undo(completed.revision, "undo-script-not-jobs");
    expect(undone.project.scriptText).toBe(text);
    expect(undone.production.jobs).toEqual(completed.production.jobs);
    expect(undone.production.takes).toEqual(completed.production.takes);
    expect(() => run({ type: "adoptShotTake", takeId: "take1" })).toThrow("已锁定");
    expect(() => run({ type: "finishShotJob", jobId: "j1", outcome: "failed", providerReceiptId: "other" })).toThrow("其他供应商");
  });
  it("unknown accepted status persists, no auto retry or duplicate receipt, provider result cannot rewrite terminal job", () => {
    const { basis, take } = seed(); const req = { id: "job", ...basis("shot1") };
    run({ type: "queueShotJobs", jobs: [req] });
    run({ type: "markShotJobRunning", jobId: "job", providerReceiptId: "opaque" });
    const unknown = run({ type: "finishShotJob", jobId: "job", outcome: "unknown", error: "回执未知" });
    reopen(); expect(repo.snapshot()).toEqual(unknown);
    expect(run({ type: "queueShotJobs", jobs: [req] }).revision).toBe(unknown.revision);
    expect(() => run({ type: "markShotJobRunning", jobId: "job" })).toThrow("重复进入");
    const a = asset("found", "video", false);
    const found = run({ type: "finishShotJob", jobId: "job", outcome: "succeeded", take: take("shot1", "found", a.id), asset: a });
    expect(found.production.jobs[0]?.status).toBe("succeeded");
    expect(() => run({ type: "finishShotJob", jobId: "job", outcome: "failed" })).toThrow("已结束");
    expect(run({ type: "finishShotJob", jobId: "job", outcome: "succeeded", take: take("shot1", "found", a.id), asset: a }).revision).toBe(found.revision);
  });
  it("episode subtitles persist, preserve immutable original anchor and manual variant revision; invalid cross-episode or media references reject", () => {
    seed(); const a = asset("video"), voice = asset("voice", "audio");
    const line = { id: "line", beatId: "beat1", shotId: "shot1", originClipId: "clip-shot1", videoAssetId: a.id,
      sourceInTick: 0, sourceOutTick: 240_000, sourceText: "走吧。",
      variants: [{ language: "en", text: "Let's go.", revision: 1, manual: true, voice: { assetId: voice.id, sourceInTick: 0, sourceOutTick: 240_000 } }] };
    const doc: SubtitleDocument = { version: 1, language: "zh", lines: [line] };
    const saved = run({ type: "setEpisodeSubtitles", episodeId: "e1", document: doc });
    reopen(); expect(repo.snapshot()).toEqual(saved);
    expect(() => run({ type: "setEpisodeSubtitles", episodeId: "e2", document: doc })).toThrow("分集镜头");
    expect(() => run({ type: "setEpisodeSubtitles", episodeId: "e1", document: { ...doc, lines: [{ ...line, sourceText: "改原文" }] } })).toThrow("原文");
    expect(() => run({ type: "setEpisodeSubtitles", episodeId: "e1", document: { ...doc, lines: [{ ...line,
      variants: [{ ...line.variants[0]!, text: "auto overwrite", revision: 2, manual: false }] }] } })).toThrow("人工编辑");
    const oldVoice=line.variants[0]!.voice;
    const changed={ ...line.variants[0]!, text: "Go now.", revision: 2 };
    const save=(variant:typeof changed | Omit<typeof changed,"voice">)=>run({type:"setEpisodeSubtitles",episodeId:"e1",
      document:{...doc,lines:[{...line,variants:[variant]}]}});
    expect(()=>save(changed)).toThrow("重新绑定"); // Previous revision's recording, not a verified new performance.
    expect(repo.snapshot().revision).toBe(saved.revision);
    const next=save({language:"en",text:changed.text,revision:2,manual:true});
    reopen();expect(repo.snapshot().production.subtitleDocuments[0]?.document.lines[0]?.variants[0]?.voice).toBeUndefined();
    expect(repo.snapshot().assets.some(item=>item.id===oldVoice.assetId)).toBe(true);
    save({...changed,revision:3,voice:oldVoice}); // Same audio is allowed after explicitly reviewing the new text.
    repo.undo(repo.snapshot().revision,"undo-rebind");expect(repo.snapshot().production.subtitleDocuments).toEqual(next.production.subtitleDocuments);
    expect(repo.undo(repo.snapshot().revision, "undo-translation").production.subtitleDocuments[0]?.document).toEqual(doc);
  });
});
