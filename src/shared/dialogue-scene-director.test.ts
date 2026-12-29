import { describe, expect, it } from "vitest";
import { evaluateTwoPersonDialogueScene } from "./dialogue-scene-director";
import { ShotSchema, type ProjectWorkspace, type Shot } from "./types/domain";

function shot(overrides: Partial<Shot> & { id: string; orderIndex: number }) {
  return ShotSchema.parse({
    sceneId: "sc_bookshop",
    episodeId: "ep_1",
    title: `镜 ${overrides.orderIndex + 1}`,
    scale: "近景",
    cameraMove: "固定",
    durationSec: 4,
    trimInSec: 0,
    trimOutSec: 4,
    visualPrompt: "书店内对白",
    characterAssetIds: [],
    selectedImageTakeId: null,
    selectedVideoTakeId: null,
    selectedSpeechTakeId: null,
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  });
}

describe("v3.2 P0-3: Two-person dialogue director checks", () => {
  it("detects dual-onscreen ambiguous speaker, shot/reverse-shot eyeline mismatch, unbroken speaker streak, and J-Cut rhythm opportunity", () => {
    const ws = {
      project: { id: "p1", name: "晚照书店", aspectRatio: "16:9", stylePreset: "电影", updatedAt: "2026-01-01T00:00:00Z" },
      dirPath: "/tmp/p1",
      episodes: [{ id: "ep_1", projectId: "p1", orderIndex: 0, title: "第1集", scriptText: "", sourceAnchors: [], updatedAt: "2026-01-01T00:00:00Z" }],
      scenes: [{ id: "sc_bookshop", episodeId: "ep_1", orderIndex: 0, title: "晚照书店", locationAssetId: null, summary: "", paragraphStart: 0, paragraphEnd: 0 }],
      assets: [],
      takes: [],
      audioTracks: [],
      shots: [
        // 1. Both on screen with dialogue but no speakerAssetId -> dual lip-flap warning
        shot({
          id: "s1",
          orderIndex: 0,
          characterAssetIds: ["char_a", "char_b"],
          speaker: "林晚",
          speakerAssetId: null,
          dialogue: "这封信你是从哪本书里找出来的？",
          continuityPlan: { continuityIn: { characters: [{ characterName: "林晚", position: "画左", facing: "向右" }] } },
        }),
        // 2. Speaker switches to 沈叔, ALSO facing right -> eyeline mismatch + J-Cut opportunity!
        shot({
          id: "s2",
          orderIndex: 1,
          characterAssetIds: ["char_b"],
          speaker: "沈叔",
          speakerAssetId: "char_b",
          dialogue: "三年前你父亲寄存在这里的。",
          continuityPlan: { continuityIn: { characters: [{ characterName: "沈叔", position: "画右", facing: "向右" }] } },
        }),
        // 3 & 4. 沈叔 continues speaking for 3 consecutive shots (12s total) without listener reaction cutaway
        shot({
          id: "s3",
          orderIndex: 2,
          characterAssetIds: ["char_b"],
          speaker: "沈叔",
          speakerAssetId: "char_b",
          dialogue: "他说如果雨夜有人来取，就把信交出去。",
          durationSec: 4,
          trimOutSec: 4,
        }),
        shot({
          id: "s4",
          orderIndex: 3,
          characterAssetIds: ["char_b"],
          speaker: "沈叔",
          speakerAssetId: "char_b",
          dialogue: "但我等了三年，你今天才出现。",
          durationSec: 4,
          trimOutSec: 4,
        }),
      ],
    } as unknown as ProjectWorkspace;

    const issues = evaluateTwoPersonDialogueScene(ws, "ep_1");
    expect(issues.some((i) => i.shotId === "s1" && i.kind === "dual_onscreen_ambiguous_speaker")).toBe(true);
    expect(issues.some((i) => i.shotId === "s2" && i.kind === "eyeline_mismatch")).toBe(true);
    expect(issues.some((i) => i.shotId === "s2" && i.kind === "jcut_rhythm_opportunity" && i.recommendedJcutSec === -0.35)).toBe(true);
    expect(issues.some((i) => i.shotId === "s4" && i.kind === "missing_reaction_cutaway")).toBe(true);
  });
});
