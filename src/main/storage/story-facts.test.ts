import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "./project-store";
import { appendStoryFact, listStoryFacts } from "./story-facts";
import type { StoryFactInput } from "../../shared/types/story-facts";

it("persists typed, sourced, branch-specific cross-episode custody and separate beliefs", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "story-facts-"));
  const projects = new ProjectStore(root);
  try {
    const ws = projects.createProject({ name: "事实", aspectRatio: "16:9", initialScript: "甲拿着玉佩。甲把玉佩交给乙。乙私下得知父亲在世。" });
    const id = ws.project.id, episodeId = ws.episodes[0]!.id, shotId = ws.shots[0]!.id;
    const prop = projects.createAsset({ projectId: id, kind: "prop", name: "玉佩" });
    const a = projects.createAsset({ projectId: id, kind: "character", name: "甲" });
    const b = projects.createAsset({ projectId: id, kind: "character", name: "乙" });
    const base: StoryFactInput = { projectId: id, episodeId, shotId, branch: "现实", storyOrder: 1, evidence: "甲拿着玉佩", kind: "observe_prop", propId: prop.id, fromCharacterId: null, toCharacterId: a.id, fromHand: null, toHand: "right", subjectCharacterId: null, factKey: "", factValue: null };
    const first = appendStoryFact(projects, base);
    expect(first.props[0]).toMatchObject({ holderId: a.id, hand: "right", status: "known" });
    const corrected = appendStoryFact(projects, { ...base, supersedesId: first.events[0]!.id });
    expect(corrected.history[0]).toMatchObject({ id: first.events[0]!.id, supersededBy: corrected.events[0]!.id });
    expect(() => appendStoryFact(projects, { ...base, supersedesId: first.events[0]!.id })).toThrow("原事件已变化");
    expect(() => appendStoryFact(projects, { ...base, storyOrder: 2, kind: "transfer_prop", evidence: "甲把玉佩交给乙", fromCharacterId: a.id, fromHand: "left", toCharacterId: b.id, toHand: "left" })).toThrow("冲突");
    expect(() => appendStoryFact(projects, { ...base, storyOrder: 2, kind: "transfer_prop", evidence: "甲把玉佩交给乙", fromCharacterId: b.id, fromHand: "right", toCharacterId: a.id, toHand: "left" })).toThrow("冲突");
    appendStoryFact(projects, { ...base, storyOrder: 2, kind: "transfer_prop", evidence: "甲把玉佩交给乙", fromCharacterId: a.id, fromHand: "right", toCharacterId: b.id, toHand: "left" });
    const second = projects.createEpisode(id);
    const secondScene = projects.openProject(id).scenes.find((scene) => scene.episodeId === second.id)!;
    const otherShot = projects.createShot({ projectId: id, episodeId: second.id, sceneId: secondScene.id });
    projects.updateEpisode({ projectId: id, episodeId: second.id, scriptText: "乙换到右手。玉佩不明。乙拿着玉佩。乙归还玉佩给甲。" });
    const next = { ...base, episodeId: second.id, shotId: otherShot.id };
    expect(appendStoryFact(projects, { ...next, storyOrder: 3, kind: "transfer_prop", evidence: "乙换到右手", fromCharacterId: b.id, fromHand: "left", toCharacterId: b.id, toHand: "right" }).props[0]).toMatchObject({ holderId: b.id, hand: "right" });
    expect(appendStoryFact(projects, { ...next, storyOrder: 4, kind: "unknown_prop", evidence: "玉佩不明", toCharacterId: null, toHand: null }).props[0]?.status).toBe("unknown");
    expect(appendStoryFact(projects, { ...next, storyOrder: 5, kind: "observe_prop", evidence: "乙拿着玉佩", toCharacterId: b.id, toHand: "right" }).props[0]).toMatchObject({ holderId: b.id, hand: "right" });
    expect(appendStoryFact(projects, { ...next, storyOrder: 6, kind: "transfer_prop", evidence: "乙归还玉佩给甲", fromCharacterId: b.id, fromHand: "right", toCharacterId: a.id, toHand: "left" }).props[0]).toMatchObject({ holderId: a.id, hand: "left" });
    appendStoryFact(projects, { ...base, storyOrder: 7, kind: "world_fact", propId: null, toCharacterId: null, toHand: null, factKey: "父亲在世", factValue: "true", evidence: "乙私下得知父亲在世" });
    appendStoryFact(projects, { ...base, storyOrder: 8, kind: "character_belief", propId: null, toCharacterId: null, toHand: null, subjectCharacterId: a.id, factKey: "父亲在世", factValue: "false", evidence: "乙私下得知父亲在世" });
    const result = listStoryFacts(projects, id, "现实");
    expect(result.beliefs).toEqual(expect.arrayContaining([expect.objectContaining({ subjectCharacterId: null, value: "true" }), expect.objectContaining({ subjectCharacterId: a.id, value: "false" })]));
    expect(listStoryFacts(projects, id, "梦境").events).toHaveLength(0);
    expect(() => appendStoryFact(projects, { ...base, storyOrder: 9, propId: a.id })).toThrow("道具素材");
    expect(() => appendStoryFact(projects, { ...base, storyOrder: 9, evidence: "不属于来源的原文" })).toThrow("出处");
    appendStoryFact(projects, { ...base, branch: "梦境", storyOrder: 1, kind: "unknown_prop", toCharacterId: null, toHand: null });
    expect(listStoryFacts(projects, id, "梦境").props[0]?.status).toBe("unknown");
    const archive = path.join(root, "facts.zip");
    await projects.exportArchiveToPath(id, archive);
    const copy = await projects.importArchiveFromPath(archive);
    const copied = listStoryFacts(projects, copy.project.id, "现实");
    expect(copied.events).toHaveLength(8);
    expect(copied.history).toHaveLength(1);
    expect(copied.events.every((event) => event.projectId === copy.project.id && !event.stale)).toBe(true);
    expect(copied.props[0]).toMatchObject({ holderId: a.id, hand: "left", status: "known" });
    projects.closeAll();
    const reopened = new ProjectStore(root);
    try {
      expect(listStoryFacts(reopened, id, "现实").events).toHaveLength(8);
      reopened.updateEpisode({ projectId: id, episodeId, scriptText: "剧本已修改。" });
      const stale = listStoryFacts(reopened, id, "现实");
      expect(stale.events[0]?.stale).toBe(true);
      expect(stale.warnings.some((warning) => warning.includes("来源已变化"))).toBe(true);
      // A later explicit unknown followed by a new observation may re-establish a known state.
      expect(stale.props[0]).toMatchObject({ status: "known", holderId: a.id, hand: "left" });
      expect(stale.beliefs.every((fact) => fact.value === "unknown")).toBe(true);
    } finally { reopened.closeAll(); }
  } finally { projects.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
