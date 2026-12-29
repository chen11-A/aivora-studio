import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { storyFactPromptRecord } from "../../shared/story-fact-prompt";

import { ProjectStore } from "./project-store";
import { appendStoryFact as appendEvent, listStoryFacts } from "./story-facts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("v3.2 P1-2 Multi-episode character emotion & relation memory", () => {
  it("persists character_emotion and character_relation facts across episodes, enforces validation, supports revision history, and flags stale sources", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-story-v32-"));
    tempDirs.push(root);
    const projects = new ProjectStore(root);
    try {
      const ws = projects.createProject({
        name: "美猴王·多集记忆",
        aspectRatio: "16:9",
        initialScript: "林晚对顾沉保持防备。林晚眼底带着克制的悲伤。",
      });
      const projectId = ws.project.id;
      const ep1Id = ws.episodes[0]!.id;
      const shot1Id = ws.shots[0]!.id;
      const lin = projects.createAsset({ projectId, kind: "character", name: "林晚" });
      const gu = projects.createAsset({ projectId, kind: "character", name: "顾沉" });

      function appendStoryFact(store: ProjectStore, fact: {
        projectId: string; branch: string; kind: "character_relation" | "character_emotion"; storyOrder: number;
        episodeId: string; shotId: string; evidence: string; subjectCharacterId: string | null;
        fromCharacterId: string | null; toCharacterId: string | null; factKey: string; stateLabel: string; supersedesId?: string;
      }) {
        return appendEvent(store, { projectId, branch: fact.branch, storyOrder: fact.storyOrder, supersedesId: fact.supersedesId,
          event: { kind: fact.kind, subject: fact.factKey, object: fact.stateLabel, holder: fact.subjectCharacterId ?? fact.toCharacterId ?? "",
            fromHolder: fact.fromCharacterId ?? "", sourceEpisodeId: fact.episodeId, sourceShotId: fact.shotId, evidence: fact.evidence } });
      }
      const common = {
        projectId,
        episodeId: ep1Id,
        shotId: shot1Id,
        branch: "主线",
        propId: null,
        fromHand: null,
        toHand: null,
        factValue: null,
      };

      // Reject relation with identical character
      expect(() =>
        appendStoryFact(projects, {
          ...common,
          kind: "character_relation",
          storyOrder: 1,
          evidence: "林晚对顾沉保持防备",
          subjectCharacterId: null,
          fromCharacterId: lin.id,
          toCharacterId: lin.id,
          factKey: "信任度",
          stateLabel: "防备",
        }),
      ).toThrow("两个不同角色");

      // Reject relation missing stateLabel
      expect(() =>
        appendStoryFact(projects, {
          ...common,
          kind: "character_relation",
          storyOrder: 1,
          evidence: "林晚对顾沉保持防备",
          subjectCharacterId: null,
          fromCharacterId: lin.id,
          toCharacterId: gu.id,
          factKey: "信任度",
          stateLabel: "",
        }),
      ).toThrow("关系维度与当前状态");

      // Append Ep1 emotion & relation
      const p1 = appendStoryFact(projects, {
        ...common,
        kind: "character_emotion",
        storyOrder: 1,
        evidence: "林晚眼底带着克制的悲伤",
        subjectCharacterId: lin.id,
        fromCharacterId: null,
        toCharacterId: null,
        factKey: "主情绪",
        stateLabel: "克制的悲伤",
      });
      expect(p1.emotions).toHaveLength(1);
      expect(p1.emotions?.[0]).toMatchObject({
        subjectCharacterId: lin.id,
        emotionKey: "主情绪",
        stateLabel: "克制的悲伤",
        stale: false,
      });

      const p2 = appendStoryFact(projects, {
        ...common,
        kind: "character_relation",
        storyOrder: 2,
        evidence: "林晚对顾沉保持防备",
        subjectCharacterId: null,
        fromCharacterId: lin.id,
        toCharacterId: gu.id,
        factKey: "信任度",
        stateLabel: "防备",
      });
      expect(p2.relations).toHaveLength(1);
      expect(p2.relations?.[0]).toMatchObject({
        fromCharacterId: lin.id,
        toCharacterId: gu.id,
        relationKey: "信任度",
        stateLabel: "防备",
      });

      // Supersede Ep1 emotion at same storyOrder
      const revised = appendStoryFact(projects, {
        ...common,
        kind: "character_emotion",
        storyOrder: 1,
        evidence: "林晚眼底带着克制的悲伤",
        subjectCharacterId: lin.id,
        fromCharacterId: null,
        toCharacterId: null,
        factKey: "主情绪",
        stateLabel: "压抑悲伤但保持镇定",
        supersedesId: p1.events[0]!.id,
      });
      expect(revised.history).toHaveLength(1);
      expect(revised.emotions?.[0]?.stateLabel).toBe("压抑悲伤但保持镇定");

      // Advance to Ep2 where relationship softens
      const ep2 = projects.createEpisode(projectId);
      const ep2Scene = projects.openProject(projectId).scenes.find((s) => s.episodeId === ep2.id)!;
      const ep2Shot = projects.createShot({ projectId, episodeId: ep2.id, sceneId: ep2Scene.id });
      projects.updateEpisode({ projectId, episodeId: ep2.id, scriptText: "林晚终于向顾沉敞开心扉，决定并肩调查。" });

      const p3 = appendStoryFact(projects, {
        ...common,
        episodeId: ep2.id,
        shotId: ep2Shot.id,
        kind: "character_relation",
        storyOrder: 3,
        evidence: "林晚终于向顾沉敞开心扉",
        subjectCharacterId: null,
        fromCharacterId: lin.id,
        toCharacterId: gu.id,
        factKey: "信任度",
        stateLabel: "初步信任·并肩同行",
      });
      expect(p3.relations).toHaveLength(1);
      expect(p3.relations?.[0]?.stateLabel).toBe("初步信任·并肩同行");

      // Prompt projection includes stateLabel cleanly
      const promptRec = storyFactPromptRecord(p3.events[p3.events.length - 1]!, [lin, gu]);
      expect(promptRec).toMatchObject({
        kind: "character_relation",
        from: "林晚",
        to: "顾沉",
        fact: "信任度",
        stateLabel: "初步信任·并肩同行",
      });

      // Modifying Ep1 script marks Ep1 emotion stale while Ep2 relation remains fresh
      projects.updateEpisode({ projectId, episodeId: ep1Id, scriptText: "第一集剧本已重写。" });
      const afterEdit = listStoryFacts(projects, projectId, "主线");
      expect(afterEdit.emotions?.[0]?.stale).toBe(true);
      expect(afterEdit.relations?.[0]?.stale).toBe(false);
      expect(afterEdit.warnings.some((w) => w.includes("来源已变化"))).toBe(true);
    } finally {
      projects.closeAll();
    }
  });
});
