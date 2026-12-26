import { expect, it } from "vitest";
import { keepApprovedPrefix } from "./repair-prefix";

const beats = ["0-1.3s", "1.3-1.7s", "1.7-2.1s", "2.1-3.5s", "3.5-4s"]
  .map((timeRange, i) => ({ timeRange, action: "原动作" + i }));
const reply = beats.map((b, i) => b.timeRange + "｜新动作" + i);

it("preserves exact approved actions even when a reply rewrites them", () => {
  expect(keepApprovedPrefix(beats, reply)).toEqual([
    "0-1.3s｜原动作0", "1.3-1.7s｜原动作1", "1.7-2.1s｜原动作2", "2.1-3.5s｜新动作3", "3.5-4s｜新动作4",
  ]);
});

it("does not offer a shifted or truncated action sheet", () => {
  expect(keepApprovedPrefix(beats, reply.slice(1))).toBeNull();
  expect(keepApprovedPrefix(beats, reply.map(x => x.replace("2.1", "2.2")))).toBeNull();
  expect(keepApprovedPrefix(beats, [...reply.slice(0, 4), "空"])).toBeNull();
});

