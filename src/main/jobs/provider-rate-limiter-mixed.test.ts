import { expect, it } from "vitest";
import { ProviderRateLimiter } from "./provider-rate-limiter";

it("uses the waiting task's limit, not the releasing task's limit", async () => {
  const limiter = new ProviderRateLimiter();
  const releaseVideo1 = await limiter.acquire("provider", 2);
  const releaseVideo2 = await limiter.acquire("provider", 2);
  const releaseImage = await limiter.acquire("provider", 4);
  let admitted = false;
  const waiting = limiter.acquire("provider", 2).then((release) => { admitted = true; return release; });
  releaseImage();
  expect(limiter.activeCount("provider")).toBe(2);
  await Promise.resolve();
  expect(admitted).toBe(false);
  releaseVideo1();
  const releaseThird = await waiting;
  expect(admitted).toBe(true);
  releaseVideo2();
  releaseThird();
});

it("enforces the provider total and each capability independently", async () => {
  const limiter = new ProviderRateLimiter();
  const video = { capability: "video", globalLimit: 4 };
  const image = { capability: "image", globalLimit: 4 };
  const releaseV1 = await limiter.acquire("provider", 2, undefined, video);
  const releaseV2 = await limiter.acquire("provider", 2, undefined, video);
  const releaseI1 = await limiter.acquire("provider", 4, undefined, image);
  const releaseI2 = await limiter.acquire("provider", 4, undefined, image);
  let admitted = false;
  const waiting = limiter.acquire("provider", 2, undefined, video).then((release) => { admitted = true; return release; });
  releaseI1();
  await Promise.resolve();
  expect(limiter.activeCount("provider")).toBe(3);
  expect(admitted).toBe(false);
  releaseV1();
  const releaseV3 = await waiting;
  expect(limiter.activeCount("provider")).toBe(3);
  releaseV2(); releaseV3(); releaseI2();
});

it("unblocks an eligible waiter when the cancelled head was the only barrier", async () => {
  const limiter = new ProviderRateLimiter();
  const release1 = await limiter.acquire("provider", 2);
  const release2 = await limiter.acquire("provider", 2);
  const abort = new AbortController();
  const head = limiter.acquire("provider", 2, abort.signal);
  const next = limiter.acquire("provider", 4);
  abort.abort();
  await expect(head).rejects.toThrow(/取消/);
  const release3 = await next;
  expect(limiter.activeCount("provider")).toBe(3);
  release1(); release2(); release3();
});
