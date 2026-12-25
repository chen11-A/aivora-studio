import { expect, it, vi } from "vitest";
import { GEMINI_OFFICIAL_BASE_URL, GEMINI_OMNI_VIDEO_MODEL } from "../../shared/types/provider";
import type { GlobalConfigStore } from "../storage/global-store";
import { createGoogleLabelCheck } from "./google-label-check";

it("only checks a four-character display label locally and limits attempts without disclosing credentials", () => {
  const read = vi.fn(() => ({ view: { purpose: "video-only", protocol: "gemini-official",
    baseUrl: GEMINI_OFFICIAL_BASE_URL, models: [GEMINI_OMNI_VIDEO_MODEL] }, apiKey: "offline-fixture-r42_" }));
  const check = createGoogleLabelCheck({ getProviderCredentials: read } as unknown as GlobalConfigStore);
  expect(check("fixture", "invalid").ok).toBe(false);
  expect(read).not.toHaveBeenCalled();
  const result = check("fixture", "r42_");
  expect(result.ok).toBe(true);
  expect(JSON.stringify(result)).not.toContain("r42_");
  expect(check("fixture", "abcd").ok).toBe(false);
  read.mockImplementationOnce(() => { throw Error("offline-fixture-r42_"); });
  expect(check("fixture", "r42_").message).not.toContain("r42_");
  expect(check("fixture", "r42_").ok).toBe(false);
  expect(read).toHaveBeenCalledTimes(3);
});
