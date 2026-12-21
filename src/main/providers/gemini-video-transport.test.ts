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
    expect(error).toMatchObject({ message: "DEADLINE_EXCEEDED: backend timed out" });
  });
});
