import { expect, it } from "vitest";
import { runLipSyncRequest } from "./dialogue-media-adapters";

it.each([
  { protocol: "lipsync-worker", path: "/v1/lipsync", workflow: false },
  { protocol: "comfy-worker", path: "/aivora/lipsync", workflow: true },
])("uses the $protocol path and payload", async ({ protocol, path, workflow }) => {
  let seen: { path: string; headers: Headers; body: Record<string, unknown> } | undefined;
  const result = await runLipSyncRequest({ protocol, baseUrl: "https://worker.test", apiKey: "secret", modelId: "latentsync", videoBase64: "video", audioBase64: "audio", audioMime: "audio/wav" }, async (url, init) => {
    seen = { path: new URL(String(url)).pathname, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) };
    return new Response(Buffer.from("video"), { headers: { "content-type": "video/mp4", "x-task-id": "job-1" } });
  });
  expect(seen?.path).toBe(path);
  expect(seen?.headers.get("authorization")).toBe("Bearer secret");
  expect(seen?.body).toMatchObject({ model: "latentsync", video_base64: "video", audio_base64: "audio", audio_mime: "audio/wav" });
  expect(seen?.body.workflow).toBe(workflow ? "latentsync" : undefined);
  expect(result.remoteTaskId).toBe("job-1");
});

it("never sends a Worker bearer token to a returned foreign host", async () => {
  const urls: string[] = [];
  await expect(runLipSyncRequest({ protocol: "comfy-worker", baseUrl: "https://worker.test", apiKey: "secret", modelId: "latentsync", videoBase64: "video", audioBase64: "audio", audioMime: "audio/wav" }, async (url) => {
    urls.push(String(url));
    return Response.json({ task_id: "job-1", video_url: "https://foreign.test/video.mp4" });
  })).rejects.toThrow(/授权 Worker/);
  expect(urls).toEqual(["https://worker.test/aivora/lipsync"]);
});
