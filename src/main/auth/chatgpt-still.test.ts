import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  completeChatGptResponsesStill, completeChatGptResponsesText, exchangeChatGptToken, fetchChatGptAccountCatalog,
} from "./chatgpt-oauth";

const frame = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rrsAAAAASUVORK5CYII=", "base64");
const digest = createHash("sha256").update(frame).digest("hex");
const review = { model: "review", text: "检查接缝", accessToken: "offline", frame,
  isApproved: (model: string, text: string, sha: string) => model === "review" && text === "检查接缝" && sha === digest };

const directoryFixture = () => fetchChatGptAccountCatalog("offline", async () => Response.json({ models: [
  { slug: "review", visibility: "list", input_modalities: ["text", "image"] },
  { slug: "legacy", visibility: "list" },
  { slug: "text", visibility: "list", input_modalities: ["text"] },
  { slug: "hidden", visibility: "hide", input_modalities: ["text", "image"] },
  { slug: "gpt-image-1", visibility: "list", input_modalities: ["image"] },
] }));

it("requires one approved local frame and returns text through the authenticated Responses transport", async () => {
  const directory = await directoryFixture();
  expect(directory.imageInputs).toEqual({ review: "declared", legacy: "unknown", text: "unsupported" });
  const result = await completeChatGptResponsesStill({ ...review, directory }, async (url, init) => {
    expect(String(url)).toBe("https://api.openai.com/v1/responses");
    expect(init?.redirect).toBe("error");
    expect(JSON.parse(String(init?.body))).toEqual({
      model: "review", store: false, stream: true, input: [{ role: "user", content: [
        { type: "input_text", text: "检查接缝" },
        { type: "input_image", image_url: "data:image/png;base64," + frame.toString("base64") },
      ] }],
    });
    return new Response('data: {"type":"response.completed","response":{"output":[{"content":[{"type":"output_text","text":"fixture"}]}]}}\n\n');
  });
  expect(result).toBe("fixture");
});

it("never sends a frame on unknown capabilities, changed inputs, absent approval or non-image media", async () => {
  const directory = await directoryFixture();
  let requests = 0;
  const reject: typeof fetch = async () => { requests++; throw new Error("unexpected"); };
  for (const model of ["legacy", "text", "hidden", "gpt-image-1", "missing"]) {
    await expect(completeChatGptResponsesStill({ ...review, directory, model, isApproved: () => true }, reject))
      .rejects.toMatchObject({ code: "IMAGE_INPUT_UNVERIFIED" });
  }
  for (const frame of [Buffer.from("https://example.test/image.png"), Buffer.from("0000ftypisom"), Buffer.from("<svg></svg>")]) {
    await expect(completeChatGptResponsesStill({ ...review, directory, frame, isApproved: () => true }, reject))
      .rejects.toMatchObject({ code: "INVALID_FRAME" });
  }
  for (const changed of [{ text: "已变化" }, { frame: Buffer.concat([frame, Buffer.of(1)]) }, { isApproved: () => false }]) {
    await expect(completeChatGptResponsesStill({ ...review, directory, ...changed }, reject))
      .rejects.toMatchObject({ code: "APPROVAL_REQUIRED" });
  }
  expect(requests).toBe(0);
});

it("keeps the existing text path text-only, even if the object carries a frame", async () => {
  await completeChatGptResponsesText(review, async (_url, init) => {
    expect(JSON.parse(String(init?.body)).input).toEqual([{ role: "user", content: review.text }]);
    return new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: {"type":"response.completed"}\n\n');
  });
});

it.each([
  [400, "subscription_sharing_unsupported_capability", "不支持"],
  [403, "subscription_sharing_user_not_eligible", "未开放"],
  [429, "subscription_sharing_usage_limit_exceeded", "额度受限"],
  [503, "subscription_sharing_usage_unavailable", "暂时无法"],
] as const)("distinguishes HTTP %i and streaming failures without retrying", async (status, code, hint) => {
  const directory = await directoryFixture();
  let requests = 0;
  for (const stream of [false, true]) {
    await expect(completeChatGptResponsesStill({ ...review, directory }, async () => {
      requests++;
      return stream
        ? new Response(`data: {"type":"response.failed","response":{"error":{"code":"${code}"}}}\n\n`)
        : Response.json({ error: { code } }, { status });
    })).rejects.toMatchObject({ code, message: expect.stringContaining(hint) });
  }
  expect(requests).toBe(2);
});

it.each(["openid profile", undefined])("does not turn missing model access into a model session (%s)", async scope => {
  await expect(exchangeChatGptToken(
    { code: "fixture", clientId: "fixture", verifier: "fixture", redirectUri: "http://127.0.0.1/auth/callback" },
    async () => Response.json({ access_token: "offline", scope }),
  )).rejects.toMatchObject({ code: "PLAN_ACCESS_DENIED" });
});
