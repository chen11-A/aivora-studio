import { expect, it } from "vitest";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { computeEpisodeDependencySha256 } from "./proposal-snapshot";

it.each(["visualPrompt", "scale", "cameraMove", "durationSec"])("镜头 %s 改动使旧提案失效", (field) => {
  const shot = { id: "s", episodeId: "e", orderIndex: 0, characterAssetIds: [], visualPrompt: "原", scale: "近景", cameraMove: "固定", durationSec: 3 };
  const workspace = { project: { id: "p" }, assets: [], scenes: [], shots: [shot] } as unknown as ProjectWorkspace;
  const before = computeEpisodeDependencySha256(workspace, "e");
  const changed = { ...workspace, shots: [{ ...shot, [field]: field === "durationSec" ? 4 : "改" }] } as unknown as ProjectWorkspace;
  expect(computeEpisodeDependencySha256(changed, "e")).not.toBe(before);
});
