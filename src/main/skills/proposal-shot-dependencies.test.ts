import { expect, it } from "vitest";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { computeEpisodeDependencySha256 } from "./proposal-snapshot";

it.each([
  "title",
  "scale",
  "cameraMove",
  "durationSec",
  "visualPrompt",
  "dialogue",
  "speaker",
  "subtitle",
  "characterAssetIds",
] as const)("镜头 %s 改动使旧提案依赖摘要失效", (field) => {
  const shot = {
    id: "s",
    episodeId: "e",
    orderIndex: 0,
    title: "原镜",
    characterAssetIds: ["char_1"],
    visualPrompt: "原",
    scale: "近景",
    cameraMove: "固定",
    durationSec: 3,
    dialogue: "原对白",
    speaker: "林晚",
    subtitle: "原字幕",
  };
  const workspace = {
    project: { id: "p", aspectRatio: "16:9", stylePreset: "cinematic" },
    assets: [],
    scenes: [],
    shots: [shot],
  } as unknown as ProjectWorkspace;
  const before = computeEpisodeDependencySha256(workspace, "e");
  const patchedValue =
    field === "durationSec"
      ? 4
      : field === "characterAssetIds"
        ? ["char_1", "char_2"]
        : "改";
  const changed = {
    ...workspace,
    shots: [{ ...shot, [field]: patchedValue }],
  } as unknown as ProjectWorkspace;
  expect(computeEpisodeDependencySha256(changed, "e")).not.toBe(before);
});
