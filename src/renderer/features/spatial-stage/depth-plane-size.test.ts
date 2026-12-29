import { expect, it } from "vitest";
import { adaptCameraPoseForAspectRatio, fovDegToEquivFocalMm } from "@shared/spatial-lens";
import { resolveDepthPlaneSize } from "./spatial-world-loaders";

it("preserves both landscape and portrait image aspect ratios within the same stage bounds", () => {
  const landscape = resolveDepthPlaneSize(1920, 1080);
  const portrait = resolveDepthPlaneSize(1080, 1920);
  expect(landscape.width / landscape.height).toBeCloseTo(16 / 9, 6);
  expect(portrait.width / portrait.height).toBeCloseTo(9 / 16, 6);
  expect(portrait.width).toBeLessThan(landscape.width);
  expect(portrait.height).toBeLessThanOrEqual(8.5);
});

it("adapts horizontal and vertical aspect ratios on the exact same camera pose while preserving equivalent 35mm focal length", () => {
  const pose16x9 = {
    position: [1.8, 1.65, 5.2] as [number, number, number],
    target: [0, 1.25, 0] as [number, number, number],
    fovDeg: 38,
  };
  const adapted9x16 = adaptCameraPoseForAspectRatio(pose16x9, "16:9", "9:16");
  expect(adapted9x16.position).toEqual(pose16x9.position);
  expect(adapted9x16.target).toEqual(pose16x9.target);
  expect(fovDegToEquivFocalMm(adapted9x16.fovDeg, "9:16")).toBeCloseTo(
    fovDegToEquivFocalMm(pose16x9.fovDeg, "16:9"),
    1,
  );
  // Round-trip back to 16:9 recovers the original pose
  const roundTripped = adaptCameraPoseForAspectRatio(adapted9x16, "9:16", "16:9");
  expect(roundTripped.position).toEqual(pose16x9.position);
  expect(roundTripped.target).toEqual(pose16x9.target);
  expect(roundTripped.fovDeg).toBeCloseTo(pose16x9.fovDeg, 0);
});
