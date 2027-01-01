import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { digest, type ModelCapability } from "./contracts";
import type { ExecutionDependencies } from "./gemini";
import { DispatchLedger } from "./ledger";
import { executeOpenAiText, prepareOpenAiRequest } from "./openai";
import { openAiFailureMessages } from "./openai-failure";

const now = 100, expiresAt = 200;
const scope = {
  provider: "openai", apiVersion: "v1", accountId: "fixture", remoteProjectId: "project",
  credentialRevision: "1", billingScope: "test", model: "test-alias", modelVersion: "test-pinned",
} as const;
const target = { projectId: "p", targetId: "frame", revision: "1" };
const schema = { type: "object", additionalProperties: false, properties: { title: { type: "string" } }, required: ["title"] };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/t2sAAAAASUVORK5CYII=", "base64");
const privateText = "private-fixture-text";
const headers = { "x-request-id": "req_original" };
const part = { type: "output_text", text: '{"title":"有效"}' };
const message = { type: "message", role: "assistant", status: "completed", content: [part] };
const complete = { id: "resp_original", model: scope.modelVersion, status: "completed", error: null, incomplete_details: null, output: [message] };
const decode = z.object({ title: z.string() }).strict().parse;
let ledger: DispatchLedger;
beforeEach(() => { ledger = new DispatchLedger(":memory:"); });
afterEach(() => { ledger.close(); });

function fixture(response: Response, task: "vision" | "director" = "vision") {
  const capability: ModelCapability = {
    scope, task, visionImages: true, status: "verified", checkedAt: now, expiresAt, sourceUrl: "https://example.invalid/models",
  };
  const request = prepareOpenAiRequest(capability, target, "one", {
    task, prompt: privateText, schema, maxOutputTokens: 100,
    images: task === "vision" ? [{ mimeType: "image/png", bytes: png, sha256: digest(png) }] : [],
  }, now);
  const transport = vi.fn(async () => response);
  const deps: ExecutionDependencies = {
    ledger, transport, timeoutMs: 1000, now: () => now, currentCapability: () => capability, currentTarget: () => target,
    resolveCredential: () => "fixture-secret", approval: { requestId: request.id, maxMicrosUsd: 5, expiresAt },
    verifyCreditOnly: () => ({
      requestId: request.id, proofId: "test-only", billingScope: scope.billingScope, funding: "provider-enforced-credits-only",
      availableMicrosUsd: 10, boundMicrosUsd: 5, expiresAt,
    }),
  };
  return { request, deps, transport };
}

describe("OpenAI Responses 的离线审片回执", () => {
  const cases: { reason: string; fields: object }[] = [
    { reason: "max_output_tokens", fields: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] } },
    { reason: "安全过滤", fields: { status: "incomplete", incomplete_details: { reason: "content_filter" } } },
    { reason: "回复不完整", fields: { status: "incomplete", incomplete_details: { reason: privateText } } },
    { reason: "排队或处理中", fields: { status: "queued" } },
    { reason: "排队或处理中", fields: { status: "in_progress" } },
    { reason: "任务已取消", fields: { status: "cancelled" } },
    { reason: "任务失败", fields: { status: "failed", error: { message: privateText } } },
    { reason: "响应状态异常", fields: { status: privateText } },
    { reason: "响应状态异常", fields: { error: { message: privateText } } },
    { reason: "响应状态异常", fields: { incomplete_details: { reason: "content_filter" } } },
    { reason: "响应格式异常", fields: { id: null } },
    { reason: "响应格式异常", fields: { model: 42 } },
    { reason: "模型版本与批准版本不一致", fields: { model: scope.model } },
    { reason: "输出列表格式异常", fields: { output: privateText } },
    { reason: "拒绝回答", fields: { output: [{ ...message, content: [part, { type: "refusal", refusal: privateText }] }] } },
    { reason: "唯一的助手消息", fields: { output: [message, message] } },
    { reason: "唯一的助手消息", fields: { output: [{ type: "reasoning", summary: [] }] } },
    { reason: "消息未完整结束", fields: { output: [{ ...message, status: "incomplete" }] } },
    { reason: "缺少正文", fields: { output: [{ ...message, content: [part, { type: "output_text" }] }] } },
    { reason: "正文为空", fields: { output: [{ ...message, content: [{ ...part, text: " " }] }] } },
    { reason: "有效的结构化 JSON", fields: { output: [{ ...message, content: [{ ...part, text: privateText }] }] } },
    { reason: "须为 JSON 对象", fields: { output: [{ ...message, content: [{ ...part, text: "[]" }] }] } },
  ];
  it.each(cases)("拒绝不可信意见并保留原单 · $reason", async ({ fields, reason }) => {
    const { request, deps, transport } = fixture(Response.json({ ...complete, ...fields }, { headers }));
    const validate = vi.fn(decode);
    const pending = executeOpenAiText(request, deps, validate);
    await expect(pending).rejects.toThrow(reason);
    await expect(pending).rejects.toThrow("不能采纳为审片意见");
    await expect(pending).rejects.not.toThrow(/private-fixture-text|fixture-secret/);
    expect(validate).not.toHaveBeenCalled();
    const record = ledger.find(request.id)!;
    expect(record).toMatchObject({
      request_id: request.id, state: "uncertain", response_id: "req_original", bound_micros_usd: 5, validated_payload_sha256: null,
    });
    expect(openAiFailureMessages[record.openai_failure_code!]).toContain(reason);
    expect(JSON.stringify(record)).not.toMatch(/private-fixture-text|fixture-secret|data:image/);
    await expect(executeOpenAiText(request, deps, validate)).rejects.toThrow("重复");
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("不泄漏 HTTP 正文或 JSON 解析异常", async () => {
    const { request, deps } = fixture(new Response(privateText, { headers }));
    const pending = executeOpenAiText(request, deps, decode);
    await expect(pending).rejects.toThrow("无法读取 OpenAI 响应");
    await expect(pending).rejects.not.toThrow(privateText);
    expect(ledger.find(request.id)).toMatchObject({ state: "uncertain", response_id: "req_original", openai_failure_code: "invalid_response_json" });
  });

  it("传输异常只记通信类别，异常文本不能冒充内容过滤", async () => {
    const { request, deps, transport } = fixture(Response.json(complete));
    transport.mockRejectedValueOnce(Error("content_filter " + privateText));
    await expect(executeOpenAiText(request, deps, decode)).rejects.toThrow("通信失败");
    const record = ledger.find(request.id);
    expect(record).toMatchObject({ state: "uncertain", response_id: null, openai_failure_code: "transport" });
    expect(JSON.stringify(record)).not.toMatch(/content_filter|private-fixture-text|fixture-secret/);
  });

  it("区分结构字段错误和本地审片规则错误", async () => {
    const { request, deps } = fixture(Response.json(complete, { headers }));
    const pending = executeOpenAiText(request, deps, () => { throw Error(privateText); });
    await expect(pending).rejects.toThrow("未通过本地业务校验");
    await expect(pending).rejects.not.toThrow(privateText);
    expect(ledger.find(request.id)).toMatchObject({ state: "uncertain", openai_failure_code: "vision_validation" });
  });

  it("结构校验失败不回显字段", async () => {
    const output = [{ ...message, content: [{ ...part, text: JSON.stringify({ [privateText]: 1 }) }] }];
    const { request, deps } = fixture(Response.json({ ...complete, output }, { headers }));
    const pending = executeOpenAiText(request, deps, decode);
    await expect(pending).rejects.toThrow("字段不符合所要求的结构");
    await expect(pending).rejects.not.toThrow(privateText);
    expect(ledger.find(request.id)).toMatchObject({ state: "uncertain", openai_failure_code: "schema_mismatch" });
  });

  it("保留导演场景冲突的既有业务错误契约", async () => {
    const { request, deps } = fixture(Response.json(complete, { headers }), "director");
    await expect(executeOpenAiText(request, deps, () => { throw Error(privateText); })).rejects.toThrow(/^返回未通过本地业务校验。$/);
  });

  it("允许推理项和分段正文，成功时保留 Responses ID 和已校验正文摘要", async () => {
    const output = [
      { type: "reasoning", summary: [] },
      { ...message, content: [{ ...part, text: '{"title":' }, { ...part, text: '"有效"}' }] },
    ];
    const { request, deps, transport } = fixture(Response.json({ ...complete, output }, { headers }));
    await expect(executeOpenAiText(request, deps, decode)).resolves.toMatchObject({
      kind: "candidate", requestId: request.id, responseId: complete.id, candidate: { title: "有效" },
    });
    expect(ledger.find(request.id)).toMatchObject({
      state: "candidate", response_id: complete.id, validated_payload_sha256: digest(part.text), openai_failure_code: null,
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
