import { expect, it, vi } from "vitest";
import { compositeMask } from "./masked-edit";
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
    imageBytes: Buffer.alloc(10), maskBytes: Buffer.alloc(10), prompt: "local fixture" }, send);
  const form = send.mock.calls[0]![1]!.body as FormData;
  const official = baseUrl === "https://api.openai.com/v1";
  expect(form.get("response_format")).toBe(official ? null : "b64_json");
  expect(form.get("output_format")).toBe(official ? "png" : null);
  expect(form.get("quality")).toBe(official ? "low" : null);
  expect(send).toHaveBeenCalledTimes(1);
});
