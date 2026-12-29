import { describe, expect, it } from "vitest";
import { compileAnimatic, estimateBeatSeconds, proposeDirector } from ".";
import { validateFilmOutline, type DirectorProposal, type FilmBeat, type FilmOutline } from "../film";
import { frameToTick } from "../timeline";

const frameRate = { num: 30000, den: 1001 };
const options = { id: "proposal-1", frameRate };
const text = [
  "林把钥匙放桌上。", "你来啦。", "钥匙在这里。", "谢谢。", "林走向门口。", "门外安静。",
];
const entities: FilmOutline["entities"] = [
  { id: "lin", kind: "character", name: "林" },
  { id: "xu", kind: "character", name: "徐" },
  { id: "key", kind: "prop", name: "钥匙" },
  { id: "inside", kind: "location", name: "室内" },
  { id: "outside", kind: "location", name: "室外" },
];
const beat = (index: number, extra: Partial<FilmBeat> = {}): FilmBeat => ({
  id: `b${index}`, sceneId: index < 5 ? "scene1" : "scene2", kind: "action", text: text[index]!,
  sourceStart: text.slice(0, index).join("").length,
  sourceEnd: text.slice(0, index + 1).join("").length,
  ...extra,
});
const outline: FilmOutline = {
  id: "outline-1", scriptRevision: "revision-1", entities,
  scenes: [
    { id: "scene1", episodeId: "episode1", title: "室内", locationId: "inside" },
    { id: "scene2", episodeId: "episode1", title: "室外", locationId: "outside" },
  ],
  beats: [
    beat(0, { characterIds: ["lin"], props: ["key"], stateAfter: { key: "桌上" } }),
    beat(1, { kind: "dialogue", speakerId: "lin" }),
    beat(2, { kind: "dialogue", speakerId: "lin" }),
    beat(3, { kind: "dialogue", speakerId: "xu" }),
    beat(4, { characterIds: ["lin"], stateBefore: { key: "桌上" } }),
    beat(5),
  ],
};

describe("local director draft and animatic", () => {
  it("keeps every beat, source order, dialogue identity and location without inventing events", () => {
    expect(() => validateFilmOutline(outline, text.join(""))).not.toThrow();
    const proposal = proposeDirector(outline, options);
    expect(proposal).toEqual(proposeDirector(outline, options));
    expect(proposal.shots.flatMap((shot) => shot.beatIds)).toEqual(outline.beats.map((b) => b.id));
    expect(proposal.shots.flatMap((shot) => shot.lines)).toEqual([
      { beatId: "b1", speakerId: "lin", text: text[1] },
      { beatId: "b2", speakerId: "lin", text: text[2] },
      { beatId: "b3", speakerId: "xu", text: text[3] },
    ]);
    expect(proposal.shots[0]?.referenceEntityIds).toEqual(expect.arrayContaining(["lin", "key", "inside"]));
    expect(proposal.shots[1]?.beatIds).toEqual(["b1", "b2"]);
    expect(proposal.shots.at(-1)?.referenceEntityIds).toEqual(["outside"]);
  });

  it("uses exclusive exact frame ranges and identifies planned, never recorded, lines", () => {
    const proposal = proposeDirector(outline, options);
    const plan = compileAnimatic(outline, proposal, frameRate);
    expect(plan.evidence).toBe("planned");
    expect(plan.totalTicks).toBe(frameToTick(plan.totalFrames, frameRate));
    expect(plan.cues.map((cue) => cue.beatId)).toEqual(outline.beats.map((b) => b.id));
    expect(plan.cues.every((cue) => cue.evidence === "planned")).toBe(true);
    expect(plan.cues.at(-1)?.sourceEnd).toBe(text.join("").length);
    expect(plan.cues.filter((cue) => cue.kind === "dialogue").map((cue) => cue.speakerId)).toEqual(["lin", "lin", "xu"]);
    expect(plan.shots[0]?.startFrame).toBe(0);
    for (let i = 1; i < plan.shots.length; i++) {
      expect(plan.shots[i]?.startFrame).toBe(plan.shots[i - 1]?.endFrame);
    }
    expect(plan.shots.at(-1)?.endTick).toBe(plan.totalTicks);
    expect(plan.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "unknown-action-actor", beatId: "b5" })]));
  });

  it("rejects altered order, missing dialogue and swapped speakers", () => {
    const p = proposeDirector(outline, options);
    const swapped = structuredClone(p);
    [swapped.shots[0], swapped.shots[1]] = [swapped.shots[1]!, swapped.shots[0]!];
    expect(() => compileAnimatic(outline, swapped, frameRate)).toThrow();
    const missing = structuredClone(p);
    missing.shots[1]!.lines.pop();
    expect(() => compileAnimatic(outline, missing, frameRate)).toThrow();
    const wrongSpeaker = structuredClone(p);
    wrongSpeaker.shots[1]!.lines[0]!.speakerId = "xu";
    expect(() => compileAnimatic(outline, wrongSpeaker, frameRate)).toThrow();
    const changedText = structuredClone(p);
    changedText.shots[1]!.lines[0]!.text = "你好。";
    expect(() => compileAnimatic(outline, changedText, frameRate)).toThrow();
  });

  it("rejects an outline missing the end of the archived script", () => {
    const truncated = { ...outline, beats: outline.beats.slice(0, -1) };
    expect(() => validateFilmOutline(truncated, text.join(""))).toThrow(/末尾/);
  });

  it("rejects stale script revision and outline", () => {
    const p = proposeDirector(outline, options);
    expect(() => compileAnimatic({ ...outline, scriptRevision: "rev-2" }, p, frameRate)).toThrow();
    expect(() => compileAnimatic({ ...outline, id: "outline-2" }, p, frameRate)).toThrow();
  });

  it("does not allow unknown referenced actors to enter a plan", () => {
    const bad = structuredClone(outline);
    bad.beats[1]!.speakerId = "unknown";
    expect(() => validateFilmOutline(bad, text.join(""))).toThrow();
    expect(() => proposeDirector(bad, options)).toThrow();
  });

  it("does not silently shorten a long atomic beat or alter the story to fit a target", () => {
    const opts = { ...options, maximumShotSeconds: 3, targetSeconds: 1, beatDurationSeconds: { b1: 12 } };
    const p = proposeDirector(outline, opts);
    const plan = compileAnimatic(outline, p, frameRate, opts);
    expect(p.shots.find((s) => s.beatIds.includes("b1"))!.beatIds).toEqual(["b1"]);
    expect(plan.issues.map((x) => x.code)).toEqual(expect.arrayContaining(["long-shot", "target-duration"]));
    expect(plan.cues.find((c) => c.beatId === "b1")!.endTick - plan.cues.find((c) => c.beatId === "b1")!.startTick).toBeGreaterThanOrEqual(12 * 240000);
  });

  it("supports manual duration correction but rejects impossible or non-frame-aligned timing", () => {
    const proposal = proposeDirector(outline, options);
    const modified: DirectorProposal = structuredClone(proposal);
    const extra = frameToTick(30, frameRate);
    modified.shots[0]!.durationTick += extra;
    expect(compileAnimatic(outline, modified, frameRate).totalTicks).toBe(compileAnimatic(outline, proposal, frameRate).totalTicks + extra);
    modified.shots[0]!.durationTick = frameToTick(1, frameRate);
    expect(() => compileAnimatic(outline, modified, frameRate)).toThrow(/时长不足/);
    modified.shots[0]!.durationTick += 1;
    expect(() => compileAnimatic(outline, modified, frameRate)).toThrow(/整帧/);
  });

  it("uses explicit continuity state rather than guessing that plot descriptions agree", () => {
    const bad = structuredClone(outline);
    bad.beats[4]!.stateBefore = { key: "口袋里" };
    expect(() => validateFilmOutline(bad, text.join(""))).toThrow();
  });

  it("estimates multilingual dialogue and rejects invalid timing override", () => {
    expect(estimateBeatSeconds(beat(1, { kind: "dialogue", text: "请把钥匙交给我。请快一点。" }))).toBeGreaterThan(2);
    expect(estimateBeatSeconds(beat(1, { kind: "dialogue", text: "Please pass me the key, now." }))).toBeGreaterThan(2);
    expect(() => proposeDirector(outline, { ...options, beatDurationSeconds: { b2: 0 } })).toThrow();
  });
});
