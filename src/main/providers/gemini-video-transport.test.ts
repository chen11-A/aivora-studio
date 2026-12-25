import { describe, expect, it, vi } from "vitest";
import {
  pollAndDownloadGeminiVideo,
  queryGeminiVideoTask,
  submitGeminiVideoTask,
} from "./gemini-video-adapter";
import { AmbiguousRemoteError, RemoteVideoTerminalError } from "./video-task-runtime";

const creds = { baseUrl: "https://generativelanguage.googleapis.com", apiKey: "test-only" };
const input = { ...creds, modelId: "gemini-omni-1.2-flash", aspectRatio: "16:9" as const, prompt: "test", durationSec: 8 };
const json = (body: unknown, status = 200) => Response.json(body, { status });

describe("Gemini video transport", () => {
  it("requests a single minimum-cost Omni 1.2 draft via Interactions", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(json({ id: "draft" }, 202));
    await submitGeminiVideoTask({ ...input, aspectRatio: "9:16", durationSec: 3, qualityTier: "draft" }, transport);
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0]!;
    expect(url).toBe(`${creds.baseUrl}/v1beta/interactions`);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: input.modelId, background: true, stream: false,
      response_format: { type: "video", aspect_ratio: "9:16", duration: "3s", resolution: "360p" },
    });
  });

  it.each([undefined, NaN, Infinity, 0, 2, 3.4, 16])("rejects missing or invalid Omni duration %s before POST", async (durationSec) => {
    const transport = vi.fn<typeof fetch>();
    await expect(submitGeminiVideoTask({ ...input, durationSec }, transport)).rejects.toThrow(/Gemini Omni/);
    expect(transport).not.toHaveBeenCalled();
  });

  it("rejects first and last frame interpolation beyond ten seconds before POST", async () => {
    const transport = vi.fn<typeof fetch>();
    await expect(submitGeminiVideoTask({
      ...input, durationSec: 11, imageBase64: "AAAA", lastFrameBase64: "AAAB",
    }, transport)).rejects.toThrow(/首尾帧/);
    expect(transport).not.toHaveBeenCalled();
  });

  it("does not request Omni 1.2 draft resolution from other models", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(json({ id: "other" }, 202));
    await submitGeminiVideoTask({ ...input, modelId: "gemini-omni-1.1-flash", qualityTier: "draft" }, transport);
    expect(JSON.parse(String(transport.mock.calls[0]?.[1]?.body)).response_format).not.toHaveProperty("resolution");
  });

  it.each([303, 307, 308])("does not replay a billable POST after HTTP %i", async (status) => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status, headers: { location: "/redirect" } }));
    await expect(submitGeminiVideoTask(input, transport)).rejects.toBeInstanceOf(AmbiguousRemoteError);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]?.[1]?.method).toBe("POST");
  });

  it("sends one POST with a duration string and follows status redirects only as GET", async () => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ id: "task-1" }, 202))
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: "/status" } }))
      .mockResolvedValueOnce(json({ status: "completed", outputs: [{ type: "video", data: "AAAA" }] }));
    expect(await submitGeminiVideoTask(input, transport)).toEqual({ taskId: "task-1" });
    expect(JSON.parse(String(transport.mock.calls[0]?.[1]?.body)).response_format).toEqual({
      type: "video", aspect_ratio: "16:9", duration: "8s",
    });
    expect(await queryGeminiVideoTask({ ...creds, taskId: "task-1" }, transport)).toMatchObject({ status: "succeeded" });
    expect(transport.mock.calls.map((call) => call[1]?.method)).toEqual(["POST", "GET", "GET"]);
  });

  it.each(["{}", "{"])("holds accepted responses without a usable task ID: %s", async (body) => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status: 202 }));
    await expect(submitGeminiVideoTask(input, transport)).rejects.toBeInstanceOf(AmbiguousRemoteError);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("holds a rejected transport without retrying POST", async () => {
    const transport = vi.fn<typeof fetch>().mockRejectedValue(new Error("socket hang up"));
    await expect(submitGeminiVideoTask(input, transport)).rejects.toBeInstanceOf(AmbiguousRemoteError);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  const poll = { ...creds, taskId: "keep-id", projectDir: "/tmp", pollIntervalMs: 1, maxPollRounds: 1 };
  it("never copies HTTP response bodies into submission or recovery errors", async () => {
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => json({ error: creds.apiKey }, 403));
    await expect(submitGeminiVideoTask(input, transport)).rejects.toMatchObject({
      message: "Gemini 视频提交失败 (HTTP 403)",
    });
    await expect(queryGeminiVideoTask(poll, transport)).rejects.toMatchObject({
      message: "Gemini 查单失败 (HTTP 403)",
    });
    expect(transport.mock.calls.map(call => call[1]?.method)).toEqual(["POST", "GET"]);
  });

  it("sanitizes transport errors without replaying the POST or losing the recovery id", async () => {
    const transport = vi.fn<typeof fetch>().mockRejectedValue(new Error(`HTTP 403 ${creds.apiKey}`));
    const submit = await submitGeminiVideoTask(input, transport).catch((e: Error) => e);
    expect(submit).toBeInstanceOf(AmbiguousRemoteError);
    const get = await pollAndDownloadGeminiVideo(poll, transport).catch((e: Error) => e);
    expect(get).toMatchObject({ name: "AmbiguousRemoteError", remoteTaskId: poll.taskId });
    for (const error of [submit, get]) {
      expect(String(error)).toContain("HTTP 403");
      expect(String(error)).not.toContain(creds.apiKey);
    }
    expect(transport.mock.calls.map(call => call[1]?.method)).toEqual(["POST", "GET"]);
  });

  it("never persists a reflected credential as a task ID or status", async () => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ id: `task-${creds.apiKey}` }))
      .mockResolvedValueOnce(json({ status: creds.apiKey }));
    await expect(submitGeminiVideoTask(input, transport)).rejects.toMatchObject({
      name: "AmbiguousRemoteError", remoteTaskId: null,
    });
    await expect(queryGeminiVideoTask(poll, transport)).resolves.toMatchObject({ rawStatus: "unknown" });
  });

  it("hides a failed media download's transport details and preserves the task ID", async () => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ status: "completed", outputs: [{ type: "video", uri: creds.baseUrl + "/media" }] }))
      .mockRejectedValueOnce(new Error(creds.apiKey));
    const error = await pollAndDownloadGeminiVideo(poll, transport).catch((e: Error) => e);
    expect(error).toMatchObject({ name: "AmbiguousRemoteError", remoteTaskId: poll.taskId });
    expect(String(error)).not.toContain(creds.apiKey);
    expect(transport.mock.calls.map(call => call[1]?.method)).toEqual(["GET", "GET"]);
  });

  it.each([
    { status: "completed", outputs: [] },
    { status: "incomplete", outputs: [{ type: "video", data: "AAAA" }] },
  ])("retains known task ID without treating partial output as success: $status", async (payload) => {
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => json(payload));
    await expect(pollAndDownloadGeminiVideo(poll, transport)).rejects.toMatchObject({
      name: "AmbiguousRemoteError", remoteTaskId: "keep-id",
    });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]?.[1]?.method).toBe("GET");
  });

  it("keeps terminal errors distinct from transport ambiguity even when their message says timed out", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(json({ status: "failed", errors: [{ code: "DEADLINE_EXCEEDED", message: "backend timed out" }] }));
    const error = await pollAndDownloadGeminiVideo(poll, transport).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RemoteVideoTerminalError);
    expect(error).toMatchObject({ message: "Gemini 视频任务未完成（failed）" });
  });
});
