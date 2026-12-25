import { expect, it } from "vitest";
import { resolveDepthPlaneSize } from "./spatial-world-loaders";

it("preserves both landscape and portrait image aspect ratios within the same stage bounds", () => {
  const landscape = resolveDepthPlaneSize(1920, 1080);
  const portrait = resolveDepthPlaneSize(1080, 1920);
  expect(landscape.width / landscape.height).toBeCloseTo(16 / 9, 6);
  expect(portrait.width / portrait.height).toBeCloseTo(9 / 16, 6);
  expect(portrait.width).toBeLessThan(landscape.width);
  expect(portrait.height).toBeLessThanOrEqual(8.5);
});
