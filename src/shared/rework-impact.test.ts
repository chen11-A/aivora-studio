import { describe, expect, it } from "vitest";
import { computeEpisodeExportSnapshotDigest } from "./studio-truth";
import {
  analyzeAssetReworkImpact,
  analyzeShotReworkImpact,
  collectTransitiveDownstreamSeams,
} from "./rework-impact";
import { ShotSchema, type Asset, type Episode, type ProjectWorkspace, type Scene, type Shot } from "./types/domain";

function makeShot(overrides: Partial<Shot> & { id: string; episodeId: string; orderIndex: number }): Shot {
  return ShotSchema.parse({
    sceneId: "sc1",
    title: `镜头 ${overrides.id}`,
    visualPrompt: "雨夜街道",
    dialogue: "",
    speaker: "",
    scale: "中景",
    cameraMove: "固定",
    durationSec: 4,
    trimInSec: 0,
    trimOutSec: 4,
    characterAssetIds: [],
    selectedImageTakeId: null,
    selectedVideoTakeId: null,
    selectedSpeechTakeId: null,
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  });
}

function makeWorkspace(): ProjectWorkspace {
  const episodes: Episode[] = [
    {
      id: "ep1",
      projectId: "proj1",
      title: "第1集（制作中）",
      orderIndex: 0,
      scriptText: "剧本1",
      sourceAnchors: [],
      subtitleCues: [{ id: "sub1", startSec: 0, endSec: 2, text: "台词1" }],
      updatedAt: "2026-01-01T00:00:00Z",
    },
    {
      id: "ep2",
      projectId: "proj1",
      title: "第2集（已签核冻结）",
      orderIndex: 1,
      scriptText: "剧本2",
      sourceAnchors: [],
      updatedAt: "2026-01-01T00:00:00Z",
    },
  ];
  const scenes: Scene[] = [
    {
      id: "sc1",
      episodeId: "ep1",
      title: "场景1",
      orderIndex: 0,
      locationAssetId: null,
      summary: "",
      paragraphStart: 0,
      paragraphEnd: 0,
    },
    {
      id: "sc2",
      episodeId: "ep2",
      title: "场景2",
      orderIndex: 1,
      locationAssetId: null,
      summary: "",
      paragraphStart: 0,
      paragraphEnd: 0,
    },
  ];
  const assets: Asset[] = [
    {
      id: "char_linwan_a",
      projectId: "proj1",
      kind: "character",
      name: "林晚",
      description: "主角林晚",
      mediaPath: null,
      mediaSha256: null,
      candidatePaths: [],
      voiceId: null,
      lockedRef: true,
      variants: [
        { id: "v_coat", label: "雨衣版", description: "黑雨衣", mediaPath: null, mediaSha256: null, baseLookDerived: false },
      ],
      updatedAt: "2026-01-01T00:00:00Z",
    },
    {
      id: "char_linwan_clone",
      projectId: "proj1",
      kind: "character",
      name: "林晚",
      description: "同名不同ID的另一资产",
      mediaPath: null,
      mediaSha256: null,
      candidatePaths: [],
      voiceId: null,
      lockedRef: true,
      updatedAt: "2026-01-01T00:00:00Z",
    },
  ];

  const shots: Shot[] = [
    makeShot({ id: "s1", episodeId: "ep1", sceneId: "sc1", orderIndex: 0, seamTransitionType: "dissolve" }),
    makeShot({
      id: "s2",
      episodeId: "ep1",
      sceneId: "sc1",
      orderIndex: 1,
      characterAssetIds: ["char_linwan_a"],
      assetVariantMap: { char_linwan_a: "v_coat" },
      preservedNativeAudio: {
        mediaPath: "assets/v.mp4",
        mediaSha256: "a".repeat(64),
        trimInSec: 0,
        trimOutSec: 4,
        offsetSec: 0,
        playbackRate: 1,
        gainDb: 0,
        capturedDialogue: "",
      },
      audioJcutSec: -0.3,
    }),
    makeShot({
      id: "s3",
      episodeId: "ep1",
      sceneId: "sc1",
      orderIndex: 2,
      seamState: { upstreamSeam: { sourceShotId: "s2", sourceTakeId: null, status: "needs_review" } },
    }),
    makeShot({
      id: "s4",
      episodeId: "ep1",
      sceneId: "sc1",
      orderIndex: 3,
      seamState: { upstreamSeam: { sourceShotId: "s3", sourceTakeId: null, status: "needs_review" } },
    }),
    makeShot({
      id: "s5",
      episodeId: "ep1",
      sceneId: "sc1",
      orderIndex: 4,
      characterAssetIds: ["char_linwan_clone"],
      visualPrompt: "林晚站在屋檐下",
    }),
    makeShot({
      id: "s6",
      episodeId: "ep1",
      sceneId: "sc1",
      orderIndex: 5,
      visualPrompt: "空镜雨滴落入水洼",
    }),
    makeShot({
      id: "s_ep2_frozen",
      episodeId: "ep2",
      sceneId: "sc2",
      orderIndex: 0,
      characterAssetIds: ["char_linwan_a"],
      assetVariantMap: { char_linwan_a: "v_coat" },
      seamState: { upstreamSeam: { sourceShotId: "s4", sourceTakeId: null, status: "needs_review" } },
    }),
  ];

  const ws = {
    project: {
      id: "proj1",
      name: "返工影响测试",
      aspectRatio: "16:9",
      stylePreset: "写实电影",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    },
    dirPath: "/tmp/proj1",
    episodes,
    scenes,
    shots,
    assets,
    takes: [],
    audioTracks: [],
    signedOffEpisodeDigests: {},
  } as unknown as ProjectWorkspace;

  ws.signedOffEpisodeDigests = {
    ep2: computeEpisodeExportSnapshotDigest(ws, "ep2"),
  };
  return ws;
}

describe("Tickets B2 & T03: Surgical read-only rework impact analyzer", () => {
  it("traces transitive downstream seams with cycle safety and protects signed-off episodes", () => {
    const ws = makeWorkspace();
    // Inject a cycle s2 -> s3 -> s4 -> s2 to verify cycle guard never infinite-loops
    ws.shots[1]!.seamState = { upstreamSeam: { sourceShotId: "s4", sourceTakeId: null, status: "needs_review" } };
    const seamMap = collectTransitiveDownstreamSeams(ws, ["s2"]);
    expect([...seamMap.keys()]).toEqual(["s3", "s4", "s_ep2_frozen"]);

    const impact = analyzeShotReworkImpact(ws, "s2")!;
    expect(impact.direct.map((i) => i.shot.id)).toEqual(["s2", "s3", "s4"]);
    expect(impact.review.map((i) => i.shot.id)).toEqual(["s1"]);
    expect(impact.keepFrozen.map((i) => i.shot.id)).toEqual(["s_ep2_frozen"]);
    expect(impact.untouchedCount).toBe(2); // s5, s6
    expect(impact.episodeNotes.some((n) => n.includes("留原声换画"))).toBe(true);
    expect(impact.episodeNotes.some((n) => n.includes("SRT 字幕"))).toBe(true);
  });

  it("keeps signed-off frozen episodes in keepFrozen and isolates same-name-different-ID assets into unknown", () => {
    const ws = makeWorkspace();
    const impact = analyzeAssetReworkImpact(ws, "char_linwan_a", "v_coat")!;

    expect(impact.direct.map((i) => i.shot.id)).toEqual(["s2"]);
    expect(impact.review.map((i) => i.shot.id)).toEqual(["s3", "s4"]);
    expect(impact.keepFrozen.map((i) => i.shot.id)).toEqual(["s_ep2_frozen"]);
    expect(impact.unknown.map((i) => i.shot.id)).toEqual(["s5"]);
    expect(impact.unknown[0]!.reasons[0]).toContain("同名但不同 ID");
    expect(impact.untouchedCount).toBe(2); // s1, s6
  });
});

it("keeps frozen text-only matches read-only and traces legacy sheet seams", () => {
  const ws = makeWorkspace();
  ws.shots.push(makeShot({ id: "frozenMention", episodeId: "ep2", sceneId: "sc2", orderIndex: 1, visualPrompt: "林晚" }));
  ws.signedOffEpisodeDigests = { ep2: computeEpisodeExportSnapshotDigest(ws, "ep2") };
  const impact = analyzeAssetReworkImpact(ws, "char_linwan_a", "v_coat")!;
  expect(impact.keepFrozen.map(item => item.shot.id)).toContain("frozenMention");
  expect(impact.unknown.map(item => item.shot.id)).not.toContain("frozenMention");

  const legacy = ws.shots.find(s => s.id === "s3")!;
  legacy.performanceSheet = { ...legacy.seamState } as Shot["performanceSheet"];
  legacy.seamState = null;
  expect(collectTransitiveDownstreamSeams(ws, ["s2"]).get("s3")).toEqual(["s2"]);
});
