import { expect, it } from "vitest";
import type { PropOwnership } from "../../shared/types/continuity";
import { ProjectWorkspaceSchema } from "../../shared/types/domain";
import { compileShotContinuityDirectivesSection } from "./cinematic-prompt-builder";

const shelf: PropOwnership = { propName: "旧书", holder: "书架", hand: "none" };
const book: PropOwnership = { propName: "旧书", holder: "林晚", holderAssetId: "lin", hand: "both" };
const key: PropOwnership = { propName: "钥匙", holder: "林晚", holderAssetId: "lin", hand: "right" };

function fixture(incoming: PropOwnership[], outgoing: PropOwnership[]) {
  const workspace = ProjectWorkspaceSchema.parse({
    project: { id: "p", name: "书店", createdAt: "", updatedAt: "" },
    dirPath: "", episodes: [], scenes: [], jobs: [], takes: [],
    assets: [{ id: "lin", name: "林晚", kind: "character", projectId: "p", updatedAt: "" }],
    shots: [{ id: "s", sceneId: "sc", episodeId: "ep", title: "入店", orderIndex: 0, updatedAt: "",
      visualPrompt: "林晚从入口走进书店，前方书架逐渐清晰。", scale: "全景", characterAssetIds: ["lin"],
      continuityPlan: { continuityIn: { propHolders: incoming }, continuityOut: { propHolders: outgoing } } }],
  });
  const shot = workspace.shots[0]!;
  const block = (target: "first_frame" | "end_frame" | "video") =>
    compileShotContinuityDirectivesSection({ workspace, shot, target }).block;
  return { workspace, shot, block };
}

it("locates the unheld book at the shelf and keeps the other prop in the actor's right hand", () => {
  const { block } = fixture([shelf, key], [shelf, key]);
  const start = block("first_frame");
  expect(start).toContain("开场道具状态：旧书：位于书架上，此刻林晚未手持旧书");
  expect(start).toContain("钥匙：林晚持有（右手）");
  for (const target of ["first_frame", "end_frame", "video"] as const) {
    expect(block(target)).toContain("位于书架上");
    expect(block(target)).not.toMatch(/书架持有|书架手上|空手|双手空/);
  }
});

it("does not extend the opening placement to the held closing frame or invent hands on a return surface", () => {
  const { block } = fixture([shelf], [book]);
  expect(block("first_frame")).not.toContain("双手");
  expect(block("end_frame")).toContain("旧书：林晚持有（双手）");
  expect(block("end_frame")).not.toMatch(/书架|未手持/);
  expect(block("video")).toContain("收镜由林晚·双手持有");
  const back = fixture([book], [{ ...shelf, holder: "柜台" }]);
  back.shot.continuityPlan!.allowedChanges = [{ kind: "prop_transfer", propName: "旧书",
    fromHolder: "林晚", fromHand: "both", toHolder: "柜台", toHand: "none", summary: "把书放下。" }];
  expect(back.block("first_frame")).not.toContain("未手持");
  expect(back.block("video")).toContain("收镜位于柜台上");
  expect(back.block("video")).not.toMatch(/柜台手上|柜台持有/);
});

it("does not infer placement from none alone, missing evidence, a character or an ambiguous prop", () => {
  for (const p of [{ ...shelf, holder: "unknown" }, { ...shelf, holder: "陈舟" },
      { ...shelf, hand: "unknown" as const }, { ...shelf, holderAssetId: "lin" }]) {
    expect(fixture([p], []).block("first_frame")).not.toMatch(/未手持|位于/);
  }
  const clash = fixture([shelf], []);
  clash.workspace.assets[0]!.name = "书架";
  expect(clash.block("first_frame")).not.toContain("位于");
  expect(fixture([shelf, book], []).block("first_frame")).not.toContain("未手持");
  const missing = fixture([], [book]);
  delete missing.shot.continuityPlan!.continuityIn;
  expect(missing.block("first_frame")).not.toContain("旧书");
});

it("preserves normal handoff wording for two human holders", () => {
  const { block } = fixture([key], [{ ...key, holder: "沈叔", holderAssetId: "shen" }]);
  expect(block("video")).toContain("钥匙开场由林晚持有，收镜交到沈叔手上");
  expect(block("end_frame")).toContain("钥匙：沈叔持有（右手）");
});
