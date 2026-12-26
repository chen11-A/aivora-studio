import { describe, expect, it } from "vitest";
import { applyMotionOnlyDistillation, applyMultiRefSlotHeader } from "./plan-prompt-shared";
import { buildPreprodChecks } from "./preprod-check-summary";
import { evaluateFirstLastFeasibility } from "../../shared/first-last-feasibility";
import { compileFirstLastBridgePrompt } from "../../shared/prompt-distiller";
import { ShotSchema, type ProjectWorkspace, type Shot } from "../../shared/types/domain";

function makeWs(shotOverrides: Partial<Shot>): ProjectWorkspace {
  const shot = ShotSchema.parse({
    id: "sh_1",
    sceneId: "sc_1",
    episodeId: "ep_1",
    orderIndex: 0,
    title: "镜 01",
    scale: "中景",
    cameraMove: "固定",
    durationSec: 4,
    trimInSec: 0,
    trimOutSec: 4,
    visualPrompt: "林晚转身拿起钥匙走近门口",
    characterAssetIds: [],
    selectedImageTakeId: null,
    selectedVideoTakeId: null,
    selectedSpeechTakeId: null,
    updatedAt: "2026-01-01T00:00:00Z",
    ...shotOverrides,
  });
  return {
    project: { id: "p1", name: "测试", aspectRatio: "16:9", stylePreset: "电影", updatedAt: "2026-01-01T00:00:00Z" },
    dirPath: "/tmp/p1",
    episodes: [{ id: "ep_1", projectId: "p1", orderIndex: 0, title: "第1集", scriptText: "", sourceAnchors: [], updatedAt: "2026-01-01T00:00:00Z" }],
    scenes: [{ id: "sc_1", episodeId: "ep_1", orderIndex: 0, title: "码头", locationAssetId: null, summary: "", paragraphStart: 0, paragraphEnd: 0 }],
    assets: [],
    shots: [shot],
    takes: [],
    audioTracks: [],
  } as unknown as ProjectWorkspace;
}

describe("v3.2 P0-2: First-last feasibility anti-crossfade check & mode-specific prompt compilation", () => {
  it("flags high crossfade risk when first_last spans different spatial zones in short duration", () => {
    const ws = makeWs({
      videoGenMode: "first_last",
      endFrameMediaPath: "assets/end.png",
      durationSec: 4,
      cameraMove: "跟拍",
      continuityPlan: {
        continuityIn: { locationZoneLabel: "雨棚下", characters: [{ characterName: "林晚", position: "左" }] },
        continuityOut: { locationZoneLabel: "露天码头", characters: [{ characterName: "林晚", position: "右" }, { characterName: "沈叔", position: "左" }] },
      },
    });
    const report = evaluateFirstLastFeasibility(ws, ws.shots[0]!);
    expect(report.applicable).toBe(true);
    expect(report.risk).toBe("high");
    expect(report.recommendations).toContain("split_two_shots");
    expect(report.summary).toContain("淡化风险");

    const checks = buildPreprodChecks({
      kind: "video",
      isPortrait: false,
      scriptStale: false,
      injectedRefs: [],
      missingRequiredRefs: [],
      continuityDirectives: [],
      preprod: { blockingReason: null, continuityPromptSuffix: "", suppressLipSync: false, inheritTailFromShotId: null },
      hasVisualSpec: false,
      storyFactBound: false,
      firstLastFeasibility: report,
      modelId: "doubao-seedance-2-6-pro",
      modelPolicyNotice: null,
      blockingReason: null,
    });
    expect(checks.find((c) => c.id === "first_last_feasibility")).toMatchObject({
      status: "warning",
      repairStage: "storyboard",
    });
  });

  it("compiles dedicated first_last bridge prompts and Kling v3/v4 4-slot reference headers", () => {
    const bridge = compileFirstLastBridgePrompt({
      visualPrompt: "长发瓜子脸的林晚慢慢拉开抽屉取出铜钥匙",
      openingState: "手搭在抽屉把手上",
      endingState: "铜钥匙握在右手指尖",
      cameraMove: "固定",
      durationSec: 5,
    });
    expect(bridge).toContain("[首尾帧物理桥接]");
    expect(bridge).toContain("禁止画面交叉淡化");
    expect(bridge).toContain("手搭在抽屉把手上");

    const ws = makeWs({
      videoGenMode: "first_last",
      endFrameMediaPath: "assets/end.png",
      visualPrompt: "林晚将信纸缓缓从书中抽出",
    });
    const shaped = applyMotionOnlyDistillation(
      "镜头描述：林晚将信纸缓缓从书中抽出",
      ws.shots[0]!,
      "video",
      true, false, false,
      "first_last",
      true,
    );
    expect(shaped).toContain("[首尾帧物理桥接]");

    const headered = applyMultiRefSlotHeader({
      prompt: "双人对峙镜头",
      kind: "video",
      protocol: "kling-video",
      modelId: "kling-v4-master",
      videoGenMode: "multimodal_ref",
      orderedReferenceItems: [
        { role: "character", label: "林晚", mediaPath: "assets/c1.png", mediaSha256: "a", mime: "image/png", assetId: "c1" },
        { role: "character", label: "沈叔", mediaPath: "assets/c2.png", mediaSha256: "b", mime: "image/png", assetId: "c2" },
      ],
    });
    expect(headered).toContain("参考图1");
    expect(headered).toContain("参考图2");
  });
});
