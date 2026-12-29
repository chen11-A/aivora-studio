import { expect, it } from "vitest";
import { neutralFrameDrift } from "./ink-comparison";

it("compares every decoded neutral frame, including the unlocked interior and held frames", () => {
  const source = ["a", "b", "c", "d", "e"];
  const timeline = [0, 1, 3, 3, 4];
  expect(neutralFrameDrift(source, ["a", "b", "d", "d", "e"], timeline)).toBe(-1);
  expect(neutralFrameDrift(source, source, timeline)).toBe(2);
  expect(neutralFrameDrift(source, ["a", "b", "d", "x", "e"], timeline)).toBe(3);
  expect(neutralFrameDrift(source, source, [0, 1, 8, 3, 4])).toBe(2);
  expect(() => neutralFrameDrift(source, source.slice(1), timeline)).toThrow(/帧数/);
});
