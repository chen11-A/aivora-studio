import { expect, it } from "vitest";
import { overlayTimelineBasis } from "../overlay/domain";
import { compileTimeline, type TimelineClip } from "../timeline";
import type { Snapshot } from "./contracts";
import { fineLead } from "./fine-lead";
import { finePairs } from "./fine-sources";

const frame = 8000, duration = 120 * frame;
const receipt = (n: number) => String(n).repeat(64);
const raw = "take:" + receipt(7);
const oldAsset = "asset:" + receipt(7);
const left: TimelineClip = { id: "left", shotId: "07", assetId: "clip-F", takeId: "F",
  sourceInTick: 0, sourceOutTick: duration, timelineStartTick: 0 };
const right: TimelineClip = { id: "right", shotId: "08", assetId: "asset:" + receipt(8), takeId: "take:" + receipt(8),
  sourceInTick: 0, sourceOutTick: duration, timelineStartTick: duration };

function fixture(clips: TimelineClip[] = [left, right]): Snapshot {
  const scene = { id: "home", title: "家", episodeId: "ep" };
  const shots = ["07", "08"].map(id => ({ id, title: id, sceneId: scene.id, durationTick: duration,
    beatIds: [id], lines: [], referenceEntityIds: [] }));
  const basis = { proposalId: "p", scriptRevision: "r", outlineId: "o", referenceCandidateIds: [] };
  const jobs = shots.map(({ id }) => ({ ...basis, id: "job-" + id, status: "succeeded" as const,
    providerReceiptId: receipt(+id), takeId: "take:" + receipt(+id), shotId: id }));
  const takes = jobs.map(job => ({ ...basis, id: job.takeId, assetId: "asset:" + job.providerReceiptId,
    shotId: job.shotId, sourceInTick: 0, sourceOutTick: duration }));
  takes.push({ ...takes[0]!, id: "F", assetId: "clip-F" });
  const assets = takes.map(({ assetId: id }, n) => {
    const sha256 = (n === 2 ? "f" : String(n + 7)).repeat(64);
    return { id, name: id, kind: "video" as const, durationTick: duration, sha256, byteLength: 10,
      relativePath: "media/" + sha256 + ".media" };
  });
  return {
    schemaVersion: 1, revision: 48, canUndo: true, canRedo: false,
    project: { id: "project", title: "互赠", scriptText: "递礼" }, episodes: [{ id: "ep", title: "一" }],
    scenes: [scene], shots, stage: { worlds: [], bindings: [] }, assets,
    timeline: { version: 1, width: 1920, height: 1080, frameRate: { num: 30, den: 1 },
      tracks: [{ id: "v", kind: "video", clips }] },
    production: { activeEpisodeId: "ep", episodeTimelines: [], episodeOverlays: [], subtitleDocuments: [], jobs, takes,
      takeSelections: [left, right].map(c => ({ shotId: c.shotId!, takeId: c.takeId, locked: false })) },
    film: { scriptRevision: "r", scriptSources: [], previousOutlines: [], variants: [], candidates: [], adoptions: [],
      outline: { id: "o", scriptRevision: "r", scenes: [scene], entities: [], beats: [] },
      adoptedProposalId: "p", proposals: [{ id: "p", scriptRevision: "r", outlineId: "o", shots }] },
  };
}
function inspect(s: Snapshot) { return fineLead(s, finePairs(s)[0]!); }
function fallback(s: Snapshot, reason: RegExp) {
  const r = inspect(s);
  expect(r.selected).toBe(false);
  expect(r.source).toEqual(finePairs(s)[0]!.previous.source);
  expect(r.source.takeId).toBe(raw);
  expect(r.note).toContain("回退");
  expect(r.note).toMatch(reason);
}

it("uses the full selected F placement for local playback without changing the original review pair", () => {
  const s = fixture(), pair = finePairs(s)[0]!, before = structuredClone(s);
  expect(fineLead(s, pair)).toMatchObject({ selected: true, source: { shotId: "07", takeId: "F",
    relativePath: "media/" + "f".repeat(64) + ".media", sha256: "f".repeat(64), sourceInTick: 0, sourceOutTick: duration } });
  expect(pair.previous.source?.takeId).toBe(raw);
  expect(s).toEqual(before);
  const fresh = fixture([left]);
  fresh.production.takeSelections.pop();
  expect(inspect(fresh).selected).toBe(true);
  fresh.production.takeSelections[0]!.takeId = undefined;
  fallback(fresh, /唯一采用/);
});
it("does not borrow a selected take from another shot, draft, reference set or stale candidate", () => {
  for (const change of [{ shotId: "08" }, { scriptRevision: "old" }, { proposalId: "other" }, { outlineId: "old" },
    { staleReason: "cancelled" }, { assetId: oldAsset }, { sourceInTick: frame }, { referenceCandidateIds: ["removed"] }]) {
    const s = fixture();
    Object.assign(s.production.takes[2]!, change);
    fallback(s, /候选|裁切/);
  }
  const s = fixture();
  s.production.takes.push({ ...s.production.takes[2]!, id: "expired", staleReason: "retired" });
  fallback(s, /否决/);
  s.production.takeSelections[0]!.takeId = raw;
  fallback(s, /采用记录/);
});
it("rejects untrusted file paths and never reuses an unavailable original as fallback", () => {
  const s = fixture();
  s.assets[2]!.relativePath = "../legacy.mp4";
  fallback(s, /工程路径/);
  const pair = finePairs(s)[0]!;
  s.production.jobs[0]!.status = "cancelled";
  expect(() => fineLead(s, pair)).toThrow(/重新读取/);
});
it("falls back on splits, trims, retiming, dissolves and reordered cuts", () => {
  fallback(fixture([{ ...left, sourceOutTick: duration / 2 },
    { ...left, id: "second", timelineStartTick: duration / 2, sourceInTick: duration / 2 }, right]), /分段/);
  fallback(fixture([{ ...left, sourceInTick: frame }, { ...right, timelineStartTick: duration - frame }]), /裁切/);
  const fast = fixture([{ ...left, retime: { kind: "speed", num: 2, den: 1 } }, { ...right, timelineStartTick: duration / 2 }]);
  fast.timeline = { ...fast.timeline, audioMode: "tracks" };
  fallback(fast, /变速/);
  fallback(fixture([left, { ...right, sourceInTick: 5 * frame,
    transitionIn: { kind: "dissolve", leftClipId: left.id, frames: 5 } }]), /转场/);
  fallback(fixture([{ ...right, timelineStartTick: 0 }, { ...left, timelineStartTick: duration }]), /直接相接/);
});
it("does not treat borrowed audio, muted playback or an audible overlay as native F", () => {
  fallback(fixture([{ ...left, lockedSource: { assetId: oldAsset, takeId: raw, sha256: receipt(7),
    pictureInTick: 0, sourceInTick: 0, sourceOutTick: duration, originalStartTick: 0, firstSample: 0 } }, right]), /保声/);
  const s = fixture();
  s.timeline = { ...s.timeline, audioMode: "tracks" };
  fallback(s, /静音/);
  const clips = [left, right].map(c => ({ ...c, audio: { participation: "native-mix" as const } }));
  const mix = (start: number) => {
    s.timeline = { ...s.timeline, audioMode: "mixed", tracks: [{ id: "v", kind: "video", clips },
      { id: "a", kind: "audio", clips: [{ id: "amb", audioRole: "ambience", assetId: "room", timelineStartTick: start,
        sourceInTick: 0, sourceOutTick: frame }] }] };
  };
  mix(duration);
  expect(inspect(s).selected).toBe(true);
  mix(duration - 5);
  fallback(s, /独立音轨/);
});
it("checks actual subtitle and overlay overlap on both sides of the exclusive seam", () => {
  const s = fixture();
  s.assets.push({ id: "logo", kind: "image", name: "logo", byteLength: 100, sha256: receipt(1), relativePath: "logo.png" });
  const overlay = (start: number) => {
    s.production.episodeOverlays = [{ episodeId: "ep", timelineBasis: overlayTimelineBasis(compileTimeline(s.timeline)),
      document: { version: 1, clips: [{ id: "logo", assetId: "logo", sha256: receipt(1), kind: "still",
        timelineStartTick: start, timelineEndTick: start + frame, width: 0.25, height: 0.25,
        sourceInTick: 0, sourceOutTick: 0, keyframes: [{ frameOffset: 0, x: 0, y: 0, opacity: 1 }] }] } }];
  };
  overlay(duration);
  expect(inspect(s).selected).toBe(true);
  overlay(duration - frame);
  fallback(s, /叠层/);
  overlay(duration);
  s.production.subtitleDocuments = [{ episodeId: "ep", document: { version: 1, language: "zh",
    lines: [{ id: "line", beatId: "07", shotId: "07", originClipId: "left", videoAssetId: "clip-F",
      sourceInTick: duration - frame, sourceOutTick: duration, sourceText: "发", variants: [
        { language: "zh", text: "发", revision: 0, manual: true }] }] } }];
  fallback(s, /字幕/);
});
