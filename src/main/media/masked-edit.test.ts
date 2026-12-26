import { expect, it, vi } from "vitest";
import { compositeMask, maskedEditSize } from "./masked-edit";
import { runMaskedImageInpaintRequest } from "../providers/dialogue-media-adapters";

vi.mock("electron", () => ({ nativeImage: {}, dialog: {} }));

it("only takes edited pixels from the returned image", () => {
  const source = Buffer.from([1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255]);
  const mask = Buffer.alloc(12, 255);
  mask[7] = 0;
  expect(compositeMask(source, mask, Buffer.alloc(12, 88)).out)
    .toEqual(Buffer.from([1, 2, 3, 255, 88, 88, 88, 88, 7, 8, 9, 255]));
  expect(() => compositeMask(source, Buffer.alloc(12, 255))).toThrow();
  expect(() => compositeMask(source, Buffer.alloc(12))).toThrow();
  expect(() => compositeMask(source, Buffer.alloc(8))).toThrow();
  mask[7] = 128;
  expect(() => compositeMask(source, mask)).toThrow();
});

it.each(["https://api.openai.com/v1", "https://mock.invalid/v1"])("distinguishes API fields on %s", async baseUrl => {
  const send = vi.fn<typeof fetch>(async () => Response.json({ data: [{ b64_json: "YQ==" }] }));
  await runMaskedImageInpaintRequest({ baseUrl, apiKey: "fixture", modelId: "gpt-image-2.5-flare",
    editSize: "720x1280", imageBytes: Buffer.alloc(10), maskBytes: Buffer.alloc(10), prompt: "local fixture" }, send);
  const form = send.mock.calls[0]![1]!.body as FormData;
  const official = baseUrl === "https://api.openai.com/v1";
  expect(form.get("size")).toBe(official ? "720x1280" : null);
  expect(form.get("response_format")).toBe(official ? null : "b64_json");
  expect(form.get("output_format")).toBe(official ? "png" : null);
  expect(form.get("quality")).toBe(official ? "low" : null);
  expect(send).toHaveBeenCalledTimes(1);
});
it("never stretches portrait edits or bills an unsupported shape", () => {
  expect(maskedEditSize(360, 640, true)).toBe("720x1280");
  expect(maskedEditSize(1920, 1080, true)).toBe("1280x720");
  expect(maskedEditSize(640, 360, false)).toBeNull();
  expect(maskedEditSize(241, 1523, true)).toBeNull();
  expect(maskedEditSize(1024, 1536, false)).toBe("1024x1536");
});
