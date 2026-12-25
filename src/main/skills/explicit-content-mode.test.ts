import { expect, it } from "vitest";
import { buildOfflineDirectorProposal } from "./director-prompt";

it("respects explicit script or idea even when punctuation suggests the opposite", () => {
  const noPunctuation = "一个人来到海边";
  const script = buildOfflineDirectorProposal("正文", noPunctuation, { contentMode: "script" });
  const legacy = buildOfflineDirectorProposal("旧作品", noPunctuation, { contentMode: "legacy" });
  const idea = buildOfflineDirectorProposal("创意", "一个人来到海边。", { contentMode: "idea" });
  const briefIssue = (message: string) => message.includes("仅为一句创意");
  expect(script.reviewReport?.issues.some((issue) => briefIssue(issue.message))).toBe(false);
  expect(legacy.reviewReport?.issues.some((issue) => briefIssue(issue.message))).toBe(true);
  expect(idea.reviewReport?.issues.some((issue) => briefIssue(issue.message))).toBe(true);
});
