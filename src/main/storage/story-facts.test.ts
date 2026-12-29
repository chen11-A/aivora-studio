import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAuthorizedStoryContext } from "../skills/authorized-story-context";
import { ProjectStore } from "./project-store";
import {
  appendStoryFact,
  listStoryFactBranches,
  listStoryFacts,
} from "./story-facts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function createTempStore() {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-v33-story-facts-"));
  const store = new ProjectStore(path.join(root, "ws"));
  cleanups.push(() => {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  });
  return store;
}

describe("R53 cross-episode story facts, projection, provenance & revision history", () => {
  it("projects possession -> handover -> return, keeps lies from granting knowledge, and ensures flashbacks never alter current possession", () => {
    const store = createTempStore();
    const ws = store.createProject({ name: "跨集事实推演", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const ep1 = ws.episodes[0]!;
    const scene1 = ws.scenes[0]!;
    const shot1 = ws.shots[0]!;
    const ep2 = store.createEpisode(projectId, "第 2 集");
    const ep3 = store.createEpisode(projectId, "第 3 集");

    store.updateEpisode({
      projectId,
      episodeId: ep1.id,
      scriptText: "林晚在雨夜书房收好密信，随后把密信转交给沈默。",
    });
    store.updateEpisode({
      projectId,
      episodeId: ep2.id,
      scriptText: "管家对周明撒谎说密信已经烧毁；闪回十年前老管事拿着密信。",
    });
    store.updateEpisode({
      projectId,
      episodeId: ep3.id,
      scriptText: "沈默将密信归还林晚，并告知林晚真相：凶手是管家。",
    });

    const lin = store.createAsset({ projectId, kind: "character", name: "林晚" });
    const shen = store.createAsset({ projectId, kind: "character", name: "沈默" });
    const zhou = store.createAsset({ projectId, kind: "character", name: "周明" });
    const letter = store.createAsset({ projectId, kind: "prop", name: "密信" });

    // Order 10 (Ep1): possession by 林晚
    appendStoryFact(store, {
      projectId,
      branch: "主线",
      storyOrder: 10,
      event: {
        kind: "possession",
        object: letter.id,
        holder: lin.id,
        hand: "right",
        sourceEpisodeId: ep1.id,
        sourceSceneId: scene1.id,
        sourceShotId: shot1.id,
        evidence: "林晚在雨夜书房收好密信",
      },
    });

    // Order 20 (Ep1): handover 林晚 -> 沈默
    appendStoryFact(store, {
      projectId,
      branch: "主线",
      storyOrder: 20,
      event: {
        kind: "handover",
        object: letter.id,
        fromHolder: lin.id,
        holder: shen.id,
        hand: "left",
        sourceEpisodeId: ep1.id,
        sourceSceneId: scene1.id,
        sourceShotId: shot1.id,
        evidence: "把密信转交给沈默",
      },
    });

    // Order 30 (Ep2): lie to 周明 about "凶手是管家" — MUST NOT make knowsTruth true
    appendStoryFact(store, {
      projectId,
      branch: "主线",
      storyOrder: 30,
      event: {
        kind: "lie",
        subject: "凶手是管家",
        fromHolder: "管家",
        knowers: [zhou.id],
        sourceEpisodeId: ep2.id,
        evidence: "管家对周明撒谎说密信已经烧毁",
      },
    });

    // Order 40 (Ep2): flashback showing 老管事 holding 密信 — MUST NOT change current holder (still 沈默!)
    appendStoryFact(store, {
      projectId,
      branch: "主线",
      storyOrder: 40,
      event: {
        kind: "flashback",
        object: letter.id,
        holder: "老管事",
        subject: "十年前旧案",
        sourceEpisodeId: ep2.id,
        evidence: "闪回十年前老管事拿着密信",
      },
    });

    // Check projection at timepoint beforeOrder = 45 (after flashback, before Ep3 return)
    const mid = listStoryFacts(store, projectId, "主线", { beforeOrder: 45 });
    const midProp = mid.props.find((p) => p.object === letter.id)!;
    expect(midProp.status).toBe("known");
    expect(midProp.holder).toBe(shen.id); // Flashback did NOT overwrite 沈默!
    expect(midProp.returned).toBe(false);
    expect(midProp.provenance.sourceEpisodeId).toBe(ep1.id);
    expect(midProp.trail).toHaveLength(2);
    expect(mid.flashbacks).toHaveLength(1);
    expect(mid.flashbacks[0]!.holder).toBe("老管事");

    const zhouKnowledge = mid.knowledge.find(
      (k) => k.character === zhou.id && k.subject === "凶手是管家",
    )!;
    expect(zhouKnowledge.knowsTruth).toBe(false); // Lie NEVER grants truth knowledge!
    expect(zhouKnowledge.status).toBe("deceived");
    expect(zhouKnowledge.provenance.sourceEpisodeId).toBe(ep2.id);

    // Order 50 (Ep3): return 沈默 -> 林晚
    appendStoryFact(store, {
      projectId,
      branch: "主线",
      storyOrder: 50,
      event: {
        kind: "return",
        object: letter.id,
        fromHolder: shen.id,
        holder: lin.id,
        hand: "right",
        sourceEpisodeId: ep3.id,
        evidence: "沈默将密信归还林晚",
      },
    });

    // Order 60 (Ep3): truthful knowledge to 林晚
    appendStoryFact(store, {
      projectId,
      branch: "主线",
      storyOrder: 60,
      event: {
        kind: "knowledge",
        subject: "凶手是管家",
        knowers: [lin.id],
        sourceEpisodeId: ep3.id,
        evidence: "告知林晚真相：凶手是管家",
      },
    });

    const finalProj = listStoryFacts(store, projectId, "主线");
    const finalProp = finalProj.props.find((p) => p.object === letter.id)!;
    expect(finalProp.holder).toBe(lin.id);
    expect(finalProp.returned).toBe(true);
    expect(finalProp.provenance.sourceEpisodeId).toBe(ep3.id);
    expect(finalProp.trail.map((t) => t.kind)).toEqual(["possession", "handover", "return"]);

    const linKnowledge = finalProj.knowledge.find(
      (k) => k.character === lin.id && k.subject === "凶手是管家",
    )!;
    expect(linKnowledge.knowsTruth).toBe(true);
    expect(linKnowledge.status).toBe("knows");
    expect(linKnowledge.provenance.evidence).toContain("凶手是管家");

    // Branch isolation: separate branch can reuse storyOrder = 10 cleanly
    appendStoryFact(store, {
      projectId,
      branch: "平行线",
      storyOrder: 10,
      event: {
        kind: "possession",
        object: letter.id,
        holder: zhou.id,
        sourceEpisodeId: ep1.id,
        evidence: "平行线由周明持有",
      },
    });
    expect(listStoryFactBranches(store, projectId)).toEqual(["主线", "平行线"]);
    expect(listStoryFacts(store, projectId, "平行线").props[0]!.holder).toBe(zhou.id);
    expect(listStoryFacts(store, projectId, "主线").props[0]!.holder).toBe(lin.id);
  });

  it("enforces active unique order, supports revision history, resists non-narrative take/updatedAt churn, and formats authorized context", () => {
    const store = createTempStore();
    const ws = store.createProject({ name: "修订与防误失效", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const ep1 = ws.episodes[0]!;
    const shot1 = ws.shots[0]!;
    store.updateEpisode({
      projectId,
      episodeId: ep1.id,
      scriptText: "第一版线索：密信在书桌暗格。",
    });

    const p1 = appendStoryFact(store, {
      projectId,
      branch: "主线",
      storyOrder: 5,
      event: {
        kind: "knowledge",
        subject: "暗格位置",
        knowers: ["林晚"],
        sourceEpisodeId: ep1.id,
        sourceShotId: shot1.id,
        evidence: "密信在书桌暗格",
      },
    });
    const ev1 = p1.allActiveEvents[0]!;
    expect(ev1.stale).toBe(false);

    // Duplicate active story_order on same branch is rejected
    expect(() =>
      appendStoryFact(store, {
        projectId,
        branch: "主线",
        storyOrder: 5,
        event: {
          kind: "knowledge",
          subject: "重复序号",
          knowers: ["林晚"],
          sourceEpisodeId: ep1.id,
          evidence: "重复",
        },
      }),
    ).toThrow(/已有活跃事件/);

    // Routine non-narrative updates (adding/selecting a take or changing trimInSec) MUST NOT mark fact stale!
    store.addSyntheticTake({ projectId, shotId: shot1.id, kind: "image", label: "新候选" });
    store.updateShot({ projectId, shotId: shot1.id, trimInSec: 0.2, trimOutSec: 2.5 });
    const afterTake = listStoryFacts(store, projectId, "主线");
    expect(afterTake.allActiveEvents[0]!.stale).toBe(false);

    // Revision via supersedesId preserves history and satisfies partial unique index
    const revised = appendStoryFact(store, {
      projectId,
      branch: "主线",
      storyOrder: 5,
      supersedesId: ev1.id,
      event: {
        kind: "knowledge",
        subject: "暗格位置",
        knowers: ["林晚", "沈默"],
        sourceEpisodeId: ep1.id,
        sourceShotId: shot1.id,
        evidence: "修订：林晚与沈默同时发现暗格",
      },
    });
    expect(revised.allActiveEvents).toHaveLength(1);
    expect(revised.history).toHaveLength(1);
    expect(revised.history[0]!.id).toBe(ev1.id);
    expect(revised.history[0]!.supersededBy).toBe(revised.allActiveEvents[0]!.id);

    // Authorized opt-in context succeeds for fresh event
    const activeRev = revised.allActiveEvents[0]!;
    const ctx = resolveAuthorizedStoryContext(store, projectId, {
      branch: "主线",
      events: [{ id: activeRev.id, sourceDigest: activeRev.sourceDigest }],
    });
    expect(ctx).toContain("暗格位置");
    expect(ctx).toContain("沈默");
    expect(() => resolveAuthorizedStoryContext(store, projectId, {
      branch: "主线",
      beforeOrder: activeRev.storyOrder,
      events: [{ id: activeRev.id, sourceDigest: activeRev.sourceDigest }],
    })).toThrow(/已变化/);

    // Changing actual narrative scriptText marks fact stale and prevents stale disclosure
    store.updateEpisode({
      projectId,
      episodeId: ep1.id,
      scriptText: "剧本已重写：书桌里没有暗格。",
    });
    const afterScriptEdit = listStoryFacts(store, projectId, "主线");
    expect(afterScriptEdit.allActiveEvents[0]!.stale).toBe(true);
    expect(() =>
      resolveAuthorizedStoryContext(store, projectId, {
        branch: "主线",
        events: [{ id: activeRev.id, sourceDigest: activeRev.sourceDigest }],
      }),
    ).toThrow(/已变化/);
  });
});
