import { expect, it } from "vitest";
import type { Shot } from "./types/domain";
import type { DirectorProposedShot } from "./types/jobs";
import { directorShotDifferences } from "./director-shot-diff";

it("按字段区分独立编辑、相同结果与真正冲突", () => {
  const base = { visualPrompt: "旧", scale: "近景", durationSec: 3 } as Shot;
  const current: Shot = { ...base, visualPrompt: "作者", scale: "中景" };
  const proposed = { visualPrompt: "提案", scale: "中景", durationSec: 4 } as DirectorProposedShot;
  const differences = directorShotDifferences(base, current, proposed);
  expect(differences.find((d) => d.field === "visualPrompt")).toMatchObject({
    baseline: "旧",
    current: "作者",
    proposed: "提案",
    conflict: true,
  });
  expect(differences.find((d) => d.field === "scale")?.conflict).toBe(false);
  expect(differences.find((d) => d.field === "durationSec")?.conflict).toBe(false);
});
