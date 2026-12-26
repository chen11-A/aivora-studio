import { expect, it } from "vitest";
import { returnedRanges } from "./director-sample";
import type { Shot } from "./types/domain";
import type { SampleCoverage } from "./types/creative-decision";

const shots = ["a", "b", "c"].map((id, orderIndex) => ({ id, orderIndex } as Shot));
const status = (revision: number, group: string, accepted = false): SampleCoverage =>
  ({ revision, shotIds: group.split(""), risks: [], status: accepted ? "accepted" : "returned", summary: "", basis: "" });

it("只有原镜组的最新决定可解除退回，单镜重叠或扩大范围均不覆盖", () => {
  const records = [status(1, "ab"), status(2, "a"), status(3, "abc", true), status(4, "b", true)];
  expect(returnedRanges(shots, records).map(r => r.label)).toEqual(["1", "1 → 2"]);
  expect(returnedRanges(shots, [...records, status(5, "ab", true)]).map(r => r.label)).toEqual(["1"]);
  expect(returnedRanges(shots, [status(6, "ac")])[0]?.contiguous).toBe(false);
});
