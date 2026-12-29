import { expect, it } from "vitest";
import { supportsProviderModel } from "./provider-auto-route";

it("offers Comfy lip-sync workflows without advertising image/video models as lip-sync", () => {
  expect(supportsProviderModel("lipsync", "comfy-worker", "latentsync-1.6")).toBe(true);
  expect(supportsProviderModel("lipsync", "comfy-worker", "wan2.2-i2v-5b")).toBe(false);
  expect(supportsProviderModel("lipsync", "lipsync-worker", "latentsync-1.6")).toBe(true);
});
