import { describe, expect, it } from "vitest";
import { matchProposedShotsToExisting, type FlatProposedShot } from "./shot-matcher";
import { SceneSchema, ShotSchema, type Shot } from "./types/domain";
import type { DirectorProposedShot } from "./types/jobs";

const sourceSpan = (index: number) => ({ paragraphStart: index, paragraphEnd: index });
const original: DirectorProposedShot = {
  title: "雨夜窗边",
  scale: "中景",
  cameraMove: "固定",
  durationSec: 4,
  visualPrompt: "书店雨夜，林晚站在窗边。",
  dialogue: "等雨停了再走",
  speaker: "林晚",
  subtitle: "旧版手修字幕",
  sourceExcerpt: "",
  characters: ["林晚"],
};

const previous = (id: string, sceneId: string, span?: number): Shot => ShotSchema.parse({
  ...original,
  id,
  sceneId,
  episodeId: "episode",
  orderIndex: span ?? 0,
  updatedAt: "2026-12-20T00:00:00.000Z",
  sourceSpan: span === undefined ? undefined : sourceSpan(span),
  selectedVideoTakeId: `video-${id}`,
  selectedSpeechTakeId: `speech-${id}`,
});
const sceneScope = new Map([
  [0, SceneSchema.parse({ id: "scene-a", episodeId: "episode", orderIndex: 0, title: "书店内" })],
  [1, SceneSchema.parse({ id: "scene-b", episodeId: "episode", orderIndex: 1, title: "书店外" })],
]);

describe("legacy shot identity after a scene-aware rewrite", () => {
  it("does not let a stronger proposal or old take in another matched scene displace valid spans", () => {
    const a1 = previous("a1", "scene-a", 1);
    const a2 = previous("a2", "scene-a", 2);
    const b = previous("b", "scene-b");
    const proposed: FlatProposedShot[] = [
      { flatIndex: 0, sceneIndex: 0, shot: { ...original, dialogue: "我先把窗关上", sourceSpan: sourceSpan(1) } },
      { flatIndex: 1, sceneIndex: 0, shot: { ...original, dialogue: "我先把窗关上", sourceSpan: sourceSpan(2) } },
      { flatIndex: 2, sceneIndex: 1, shot: { ...original } },
    ];

    const matches = matchProposedShotsToExisting(proposed, [a1, a2, b], {
      matchedSceneByIndex: sceneScope,
    });
    expect([matches.get(0), matches.get(1), matches.get(2)]).toEqual([a1, a2, b]);
  });

  it("keeps same-scene content competition active when an inserted shot shifts both spans", () => {
    const a1 = previous("a1", "scene-a", 0);
    const a2 = previous("a2", "scene-a", 1);
    a2.title = "青瓷茶杯";
    a2.visualPrompt = "沈砚放下青瓷茶杯。";
    a2.dialogue = "坐下喝口茶";
    a2.speaker = "沈砚";
    const proposed: FlatProposedShot[] = [
      { flatIndex: 0, sceneIndex: 0, shot: { ...original, dialogue: "我先把窗关上", sourceSpan: sourceSpan(0) } },
      { flatIndex: 1, sceneIndex: 0, shot: { ...original, sourceSpan: sourceSpan(1) } },
      { flatIndex: 2, sceneIndex: 0, shot: { ...original, title: a2.title, visualPrompt: a2.visualPrompt, dialogue: a2.dialogue, speaker: a2.speaker, sourceSpan: sourceSpan(2) } },
    ];
    const matches = matchProposedShotsToExisting(proposed, [a1, a2], { matchedSceneByIndex: sceneScope });
    expect([matches.get(0), matches.get(1), matches.get(2)]).toEqual([undefined, a1, a2]);
  });
});
