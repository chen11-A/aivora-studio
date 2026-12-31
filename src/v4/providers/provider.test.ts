import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  DispatchLedger, executeDirector, executeImage, prepareRequest,
  type CreditEvidence, type ExecutionDependencies, type ModelCapability, type PreparedRequest, type Target,
} from "./index";

const now = 10_000;
const expiresAt = now + 1000;
const scope = {
  accountId: "account-a", credentialRevision: "key-1", billingScope: "billing-group",
  remoteProjectId: "google-project-a", model: "synthetic-test-model", modelVersion: "synthetic-test-model-version",
  apiVersion: "v1beta",
} as const;
const capability: ModelCapability = {
  scope, task: "director", status: "verified", sourceUrl: "https://aistudio.google.com/docs/structured-output", checkedAt: now - 10, expiresAt,
};
const target: Target = { projectId: "p1", targetId: "episode", revision: "script-1" };
const schema = { type: "object", properties: { title: { type: "string" } }, required: ["title"] };
const input = { task: "director", prompt: "本地模拟导演测试", schema, maxOutputTokens: 500 } as const;
const decode = z.object({ title: z.string().min(1) }).strict().parse;
let dir: string;
let ledger: DispatchLedger;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aivora-provider-"));
  ledger = new DispatchLedger(join(dir, "global.sqlite"));
});
afterEach(() => {
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});
function proof(request: PreparedRequest, extras: Partial<CreditEvidence> = {}): CreditEvidence {
  // Synthetic contract fixture; this is deliberately not a real grant attestation.
  return { requestId: request.id, billingScope: request.scope.billingScope, proofId: "synthetic-proof", funding: "provider-enforced-credits-only",
    availableMicrosUsd: 200, boundMicrosUsd: 100, expiresAt, ...extras };
}
function response(parts: unknown[] = [{ text: '{"title":"镜头一"}' }], extras: object = {}) {
  return Response.json({ modelVersion: scope.modelVersion, responseId: "sample-response-1",
    candidates: [{ finishReason: "STOP", content: { parts } }], ...extras });
}
function deps(request: PreparedRequest, overrides: Partial<ExecutionDependencies> = {}): ExecutionDependencies {
  return {
    ledger,
    currentCapability: () => capability,
    currentTarget: () => request.target,
    approval: { requestId: request.id, maxMicrosUsd: 100, expiresAt },
    verifyCreditOnly: r => proof(r),
    resolveCredential: () => "dummy-test-key",
    transport: vi.fn(async () => response()),
    timeoutMs: 500,
    now: () => now,
    ...overrides,
  };
}

describe("Gemini official unary request contract (injected transport, no live calls)", () => {
  it("canonicalizes schema ordering and freezes scope/target/body", () => {
    const a = prepareRequest(capability, target, "attempt-1", input, now);
    const b = prepareRequest(capability, target, "attempt-1", { ...input, schema: { required: ["title"], properties: schema.properties, type: "object" } }, now);
    expect(a.id).toBe(b.id);
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a.scope)).toBe(true);
    expect(Object.isFrozen(a.target)).toBe(true);
    expect(prepareRequest(capability, { ...target, revision: "script-2" }, "attempt-1", input, now).id).not.toBe(a.id);
  });

  it("sends one explicitly approved, version-bound request; returns a candidate only", async () => {
    const r = prepareRequest(capability, target, "attempt-1", input, now);
    const transport = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/synthetic-test-model:generateContent");
      expect(init.method).toBe("POST");
      expect(init.redirect).toBe("error");
      expect(init.headers).toEqual({ "Content-Type": "application/json", "x-goog-api-key": "dummy-test-key" });
      expect(JSON.parse(String(init.body))).toEqual({
        contents: [{ role: "user", parts: [{ text: input.prompt }] }],
        generationConfig: { candidateCount: 1, maxOutputTokens: 500, responseMimeType: "application/json", responseJsonSchema: schema },
      });
      expect(ledger.find(r.id)?.state).toBe("submitting");
      return response([{ thought: true, text: "not actual output" }, { text: '{"title":' }, { text: '"镜头一"}' }]);
    });
    const result = await executeDirector(r, deps(r, { transport }), decode);
    expect(result).toEqual({ kind: "candidate", requestId: r.id, scope, target, responseId: "sample-response-1", candidate: { title: "镜头一" } });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(ledger.find(r.id)).toMatchObject({ state: "candidate", bound_micros_usd: 100, response_id: "sample-response-1" });
  });

  it("commits actual accepted JSON digest, not a validator-derived projection",async()=>{
    const r=prepareRequest(capability,target,"digest-projection",input,now);
    const result=await executeDirector(r,deps(r),value=>{decode(value);return {title:"local projection"};});
    expect(result.kind).toBe("candidate");
    if(result.kind==="candidate")expect(result.candidate.title).toBe("local projection");
    expect(ledger.find(r.id)).toMatchObject({state:"candidate",response_id:"sample-response-1",
      validated_payload_sha256:createHash("sha256").update('{"title":"镜头一"}').digest("hex")});
  });

  it("rejects unknown/expired capability and mismatched tasks before preparing", () => {
    expect(() => prepareRequest({ ...capability, status: "unknown" }, target, "x", input, now)).toThrow("未验证");
    expect(() => prepareRequest({ ...capability, expiresAt: now }, target, "x", input, now)).toThrow("过期");
    expect(() => prepareRequest(capability, target, "x", { task: "image", prompt: "asset" }, now)).toThrow("不匹配");
  });

  it.each([
    ["missing proof", { verifyCreditOnly: undefined }],
    ["unknown grant", { verifyCreditOnly: () => null }],
    ["expired approval", { approval: { requestId: "old", maxMicrosUsd: 100, expiresAt: now } }],
    ["changed account", { currentCapability: () => ({ ...capability, scope: { ...scope, accountId: "B" } }) }],
    ["changed credential", { currentCapability: () => ({ ...capability, scope: { ...scope, credentialRevision: "key-2" } }) }],
    ["changed source revision", { currentTarget: () => ({ ...target, revision: "script-2" }) }],
    ["missing credential", { resolveCredential: () => null }],
    ["cancelled early", { signal: AbortSignal.abort() }],
  ] as const)("blocks %s with zero transport and zero ledger reservation", async (_label, overrides) => {
    const r = prepareRequest(capability, target, "attempt-1", input, now);
    const d = deps(r, overrides);
    await expect(executeDirector(r, d, decode)).rejects.toThrow();
    expect(d.transport).not.toHaveBeenCalled();
    expect(ledger.find(r.id)).toBeUndefined();
  });

  it.each([
    { billingScope: "another-account" },
    { boundMicrosUsd: 101 },
    { expiresAt: now },
    { availableMicrosUsd: 99 },
    { requestId: "other-request" },
  ])("rejects inappropriate funding evidence %o", async extras => {
    const r = prepareRequest(capability, target, "attempt-1", input, now);
    const d = deps(r, { verifyCreditOnly: () => proof(r, extras) });
    await expect(executeDirector(r, d, decode)).rejects.toThrow();
    expect(d.transport).not.toHaveBeenCalled();
    expect(ledger.find(r.id)).toBeUndefined();
  });

  it("does not accept altered request bytes using old authorization", async () => {
    const r = prepareRequest(capability, target, "attempt-1", input, now);
    const d = deps(r);
    await expect(executeDirector({ ...r, body: "{}" }, d, decode)).rejects.toThrow("已变化");
    expect(d.transport).not.toHaveBeenCalled();
  });

  it.each([
    () => response([{ text: "invalid JSON" }]),
    () => response([{ text: '{"notTitle":1}' }]),
    () => response(undefined, { modelVersion: "unexpected-version" }),
    () => response(undefined, { candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: '{"title":"truncated"}' }] } }] }),
    () => new Response("sensitive-body", { status: 429 }),
    () => new Response("sensitive-body", { status: 503 }),
  ])("never retries or accepts incomplete/invalid/failed response", async makeResponse => {
    const r = prepareRequest(capability, target, "attempt-1", input, now);
    const transport = vi.fn(async () => makeResponse());
    await expect(executeDirector(r, deps(r, { transport }), decode)).rejects.not.toThrow("sensitive-body");
    expect(transport).toHaveBeenCalledTimes(1);
    expect(ledger.find(r.id)).toMatchObject({ state: "uncertain", bound_micros_usd: 100 });
    await expect(executeDirector(r, deps(r, { transport }), decode)).rejects.toThrow("重复");
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("late response from old account or source cannot be adopted", async () => {
    const r = prepareRequest(capability, target, "attempt-1", input, now);
    let revision = target.revision;
    const transport = vi.fn(async () => { revision = "edited-script"; return response(); });
    const validate = vi.fn(decode);
    expect(await executeDirector(r, deps(r, { transport, currentTarget: () => ({ ...target, revision }) }), validate))
      .toEqual({ kind: "stale", requestId: r.id, responseId: "sample-response-1" });
    expect(validate).not.toHaveBeenCalled();
    expect(ledger.find(r.id)?.state).toBe("stale");
  });

  it("cancels without trusting transport to honor abort and preserves possible charge", async () => {
    const r = prepareRequest(capability, target, "attempt-1", input, now);
    const cancel = new AbortController();
    let observed: AbortSignal | null | undefined;
    let release: ((r: Response) => void) | undefined;
    const transport = vi.fn(async (_url: string, init: RequestInit) => {
      observed = init.signal;
      return new Promise<Response>(resolve => { release = resolve; });
    });
    const pending = executeDirector(r, deps(r, { transport, signal: cancel.signal }), decode);
    cancel.abort();
    await expect(pending).rejects.toThrow("取消");
    expect(observed?.aborted).toBe(true);
    expect(ledger.find(r.id)?.state).toBe("uncertain");
    release?.(response());
    await Promise.resolve();
    expect(ledger.find(r.id)?.state).toBe("uncertain");
  });

  it("times out a hanging request, does not send retries", async () => {
    vi.useFakeTimers();
    const r = prepareRequest(capability, target, "attempt-1", input, now);
    const transport = vi.fn(() => new Promise<Response>(() => { /* intentionally never settles */ }));
    const run = executeDirector(r, deps(r, { transport, timeoutMs: 35 }), decode);
    const expected = expect(run).rejects.toThrow("超时");
    await vi.advanceTimersByTimeAsync(35);
    await expected;
    expect(transport).toHaveBeenCalledTimes(1);
    expect(ledger.find(r.id)?.state).toBe("uncertain");
  });

  it("enforces common billing scope across projects, duplicate clicks and reopened ledger", async () => {
    const a = prepareRequest(capability, target, "attempt-a", input, now);
    const b = prepareRequest(capability, { ...target, projectId: "p2" }, "attempt-b", input, now);
    const second = new DispatchLedger(join(dir, "global.sqlite"));
    const transport = vi.fn(async () => response());
    try {
      // Concurrent call sees durable reservation before the first HTTP response.
      const pending = executeDirector(a, deps(a, { transport }), decode);
      await expect(executeDirector(b, deps(b, { ledger: second, transport, verifyCreditOnly: r => proof(r, { availableMicrosUsd: 150 }) }), decode)).rejects.toThrow("额度不足");
      await pending;
      expect(await executeDirector(b, deps(b, { ledger: second, transport }), decode)).toMatchObject({ kind: "candidate" });
      await expect(executeDirector(a, deps(a, { ledger: second, transport }), decode)).rejects.toThrow("重复");
      expect(transport).toHaveBeenCalledTimes(2);
    } finally { second.close(); }
    ledger.close();
    ledger = new DispatchLedger(join(dir, "global.sqlite"));
    expect(ledger.find(a.id)?.bound_micros_usd).toBe(100);
  });

  it("a crash-era submitting entry remains reserved, not eligible for retry", async () => {
    const r = prepareRequest(capability, target, "attempt-1", input, now);
    ledger.reserve(r, proof(r));
    ledger.close();
    ledger = new DispatchLedger(join(dir, "global.sqlite"));
    const d = deps(r);
    await expect(executeDirector(r, d, decode)).rejects.toThrow("重复");
    expect(d.transport).not.toHaveBeenCalled();
    expect(ledger.find(r.id)?.state).toBe("submitting");
  });
});

describe("2D asset candidate contract", () => {
  const imageCapability: ModelCapability = { ...capability, task: "image", imageModalities: ["TEXT", "IMAGE"] };
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/t2sAAAAASUVORK5CYII=";
  it("sends explicit image capability to same official endpoint and returns content-digest candidate bytes", async () => {
    const r = prepareRequest(imageCapability, target, "attempt-image", { task: "image", prompt: "test image" }, now);
    const transport = vi.fn(async (_url: string, init: RequestInit) => {
      expect(JSON.parse(String(init.body)).generationConfig.responseModalities).toEqual(["TEXT", "IMAGE"]);
      return response([{ text: "image metadata" }, { inlineData: { mimeType: "image/png", data: png } }]);
    });
    const result = await executeImage(r, deps(r, { currentCapability: () => imageCapability, transport }));
    expect(result).toMatchObject({ kind: "candidate", candidate: { mimeType: "image/png", digest: createHash("sha256").update(Buffer.from(png, "base64")).digest("hex") } });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("rejects mismatched MIME, no fake image candidate", async () => {
    const r = prepareRequest(imageCapability, target, "attempt-image", { task: "image", prompt: "test image" }, now);
    const transport = vi.fn(async () => response([{ inlineData: { mimeType: "image/jpeg", data: png } }]));
    await expect(executeImage(r, deps(r, { currentCapability: () => imageCapability, transport }))).rejects.toThrow("格式");
    expect(ledger.find(r.id)?.state).toBe("uncertain");
  });
});
