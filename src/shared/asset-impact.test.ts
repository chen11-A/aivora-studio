import { expect, it } from "vitest";
import { analyzeVariantImpact } from "./asset-impact";
import type { Asset, ProjectWorkspace } from "./types/domain";

it("八镜列出四个明确引用并区分文字及接缝疑似，其他镜不冒称安全", () => {
  const asset = { id: "actor", name: "林晚", variants: [{ id: "coat", label: "雨衣" }] } as Asset;
  const shots = Array.from({ length: 8 }, (_, index) => ({
    id: `s${index + 1}`,
    episodeId: "e",
    sceneId: "scene",
    orderIndex: index,
    characterAssetIds: index === 3 ? ["actor"] : [],
    visualPrompt: index === 5 ? "林晚走过" : "空镜",
    dialogue: "",
    assetVariantMap: [1, 2, 4, 7].includes(index) ? { actor: "coat" } : {},
    seamState: index === 6 ? { upstreamSeam: { sourceShotId: "s5", status: "needs_review" } } : null,
  }));
  const impact = analyzeVariantImpact({ shots } as unknown as ProjectWorkspace, asset, "coat");
  expect(impact.explicit.map((item) => item.shot.id)).toEqual(["s2", "s3", "s5", "s8"]);
  expect(impact.possible.map((item) => item.shot.id)).toEqual(["s4", "s6", "s7"]);
  expect(impact.unclassified.map((shot) => shot.id)).toEqual(["s1"]);
});
