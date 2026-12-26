import { resolveProviderLegalVideoDuration } from "../jobs/animatic-timing";
import { validateKlingContract } from "./provider-preflight";
import { RemoteRequestRejectedError } from "./remote-rejection";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LockedGenerationInput } from "../../shared/types/jobs";
import { loadLockedReferenceVideo } from "../jobs/dispatch-media-loader";
import { runLipSyncRequest } from "./dialogue-media-adapters";
import {
  clampKlingDurationStr,
  isKlingV3OrLater,
  submitKlingVideoTask,
} from "./kling-adapter";
import { submitKlingLipSyncTask } from "./kling-lipsync-adapter";
import {
  clampSeedanceDurationSec,
  isSeedanceExtendedModel,
  querySeedanceVideoTask,
  submitSeedanceVideoTask,
} from "./seedance-adapter";
import { AmbiguousRemoteError } from "./video-task-runtime";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("v3.1 OOM loader guard, Seedance 2.5/2.6, Kling v3/v4, and Kling official Lip-Sync", () => {
  it("rejects >25MB reference video via fstatSync before reading and verifies SHA-256 on valid files", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aivora-refvid-"));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, "assets"), { recursive: true });

    // Sparse 30MB file — occupies ~0 bytes on disk, would spike RAM if readFileSync ran before fstatSync
    const hugePath = path.join(dir, "assets", "huge.mp4");
    writeFileSync(hugePath, Buffer.alloc(0));
    truncateSync(hugePath, 30 * 1024 * 1024);

    expect(() =>
      loadLockedReferenceVideo(dir, {
        referenceVideoMediaPath: "assets/huge.mp4",
        referenceVideoMediaSha256: "0".repeat(64),
      } as LockedGenerationInput),
    ).toThrow(/25MB/);

    const okBytes = Buffer.from("fake-mp4-bytes-v31");
    const okPath = path.join(dir, "assets", "clip.mp4");
    writeFileSync(okPath, okBytes);
    const sha = createHash("sha256").update(okBytes).digest("hex");

    expect(() =>
      loadLockedReferenceVideo(dir, {
        referenceVideoMediaPath: "assets/clip.mp4",
        referenceVideoMediaSha256: "0".repeat(64),
      } as LockedGenerationInput),
    ).toThrow(/内容已变化/);

    const loaded = loadLockedReferenceVideo(dir, {
      referenceVideoMediaPath: "assets/clip.mp4",
      referenceVideoMediaSha256: sha,
    } as LockedGenerationInput);
    expect(loaded).toEqual({ base64: okBytes.toString("base64"), mime: "video/mp4" });
  });

  it("supports Seedance 2.5/2.6 30s clamp, 480p draft preview, draft_task upscale, return_last_frame, and Accept-Encoding: identity", async () => {
    expect(isSeedanceExtendedModel("doubao-seedance-2-5-260628")).toBe(true);
    expect(isSeedanceExtendedModel("doubao-seedance-2-6-pro")).toBe(true);
    expect(isSeedanceExtendedModel("doubao-seedance-2-0-260128")).toBe(false);
    expect(clampSeedanceDurationSec("doubao-seedance-2-6-pro", 28)).toBe(28);
    expect(clampSeedanceDurationSec("doubao-seedance-2-6-pro", 45)).toBe(30);

    const captured: Array<{ body: Record<string, unknown>; headers: Record<string, string> }> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      captured.push({
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return new Response(JSON.stringify({ id: "cgt-seed26-draft-1" }), { status: 200 });
    };

    // 1. Draft preview + return_last_frame
    await submitSeedanceVideoTask(
      {
        baseUrl: "https://ark.cn-beijing.volces.com",
        apiKey: "ark-key",
        modelId: "doubao-seedance-2-6-pro",
        prompt: "雨夜码头追逐",
        durationSec: 18,
        aspectRatio: "16:9",
        draft: true,
        returnLastFrame: true,
      },
      mockFetch,
    );
    expect(captured[0]!.headers["Accept-Encoding"]).toBe("identity");
    expect(captured[0]!.body).toMatchObject({
      draft: true,
      resolution: "480p",
      duration: 18,
      return_last_frame: true,
    });

    // 2. 1-click draft_task upscale to 4k (must omit ratio/duration and draft flag)
    await submitSeedanceVideoTask(
      {
        baseUrl: "https://ark.cn-beijing.volces.com",
        apiKey: "ark-key",
        modelId: "doubao-seedance-2-6-pro",
        prompt: "ignored when upgrading draft",
        durationSec: 18,
        aspectRatio: "16:9",
        draftTaskId: "cgt-seed26-draft-1",
        resolution: "4k",
        returnLastFrame: true,
      },
      mockFetch,
    );
    expect(captured[1]!.body.content).toEqual([
      { type: "draft_task", draft_task: { id: "cgt-seed26-draft-1" } },
    ]);
    expect(captured[1]!.body.resolution).toBe("4k");
    expect(captured[1]!.body.draft).toBeUndefined();
    expect(captured[1]!.body.duration).toBeUndefined();
    expect(captured[1]!.body.ratio).toBeUndefined();

    // 3. Query parses last_frame_url cleanly
    const queried = await querySeedanceVideoTask(
      { baseUrl: "https://ark.cn-beijing.volces.com", apiKey: "ark-key", taskId: "cgt-seed26-draft-1" },
      async (_url, init) => {
        expect((init?.headers as Record<string, string>)["Accept-Encoding"]).toBe("identity");
        return new Response(
          JSON.stringify({
            status: "succeeded",
            content: {
              video_url: "https://cdn.volces.com/final.mp4",
              last_frame_url: "https://cdn.volces.com/last_frame.png",
            },
          }),
          { status: 200 },
        );
      },
    );
    expect(queried.videoUrl).toBe("https://cdn.volces.com/final.mp4");
    expect(queried.lastFrameUrl).toBe("https://cdn.volces.com/last_frame.png");
  });

  it("supports Kling v3/v4 flexible durations, 4k, native audio, and elementImages while preserving legacy v2 behavior", async () => {
    expect(isKlingV3OrLater("kling-v3-pro")).toBe(true);
    expect(isKlingV3OrLater("kling-v4-master")).toBe(true);
    expect(isKlingV3OrLater("kling-v2-master")).toBe(false);
    expect(clampKlingDurationStr("kling-v3-pro", 8)).toBe("8");
    expect(clampKlingDurationStr("kling-v3-pro", 20)).toBe("15");
    expect(clampKlingDurationStr("kling-v4-master", 24)).toBe("24");
    expect(clampKlingDurationStr("kling-v2-master", 8)).toBe("10");

    const bodies: Record<string, unknown>[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(JSON.stringify({ code: 0, data: { task_id: "kl_v4_1" } }), { status: 200 });
    };

    await submitKlingVideoTask(
      {
        baseUrl: "https://api-beijing.klingai.com",
        accessKey: "ak",
        secretKey: "sk",
        modelId: "kling-v4-master",
        prompt: "雨中双人对峙",
        durationSec: 12,
        aspectRatio: "16:9",
        qualityMode: "4k",
        audio: "native",
        elementImages: ["img1", "img2", "img3", "img4"],
      },
      mockFetch,
    );
    expect(bodies[0]).toMatchObject({
      model_name: "kling-v4-master",
      duration: "12",
      mode: "4k",
      audio: "native",
      elements: [{ image: "img1" }, { image: "img2" }, { image: "img3" }, { image: "img4" }],
    });

    await submitKlingVideoTask(
      {
        baseUrl: "https://api-beijing.klingai.com",
        accessKey: "ak",
        secretKey: "sk",
        modelId: "kling-v2-master",
        prompt: "旧模型兼容",
        durationSec: 7,
        aspectRatio: "16:9",
        audio: "native",
        elementImages: ["img1"],
      },
      mockFetch,
    );
    expect(bodies[1]!.duration).toBe("10");
    expect(bodies[1]!.audio).toBeUndefined();
    expect(bodies[1]!.elements).toBeUndefined();
  });

  it("routes kling-video lip-sync via official /v1/videos/lip-sync with HS256 JWT, GET-only polling, and zero-retry AmbiguousRemoteError", async () => {
    const calls: Array<{ method: string; url: string; auth?: string }> = [];
    let pollCount = 0;
    let receipt: string | undefined;
    const expectedVideo = Buffer.from("lipsync-mp4-bytes");

    const res = await runLipSyncRequest(
      {
        baseUrl: "https://api-beijing.klingai.com",
        apiKey: "ak_live",
        secondaryKey: "sk_live",
        modelId: "kling-lip-sync",
        protocol: "kling-video",
        videoBase64: "dmlkZW8=",
        audioBase64: "YXVkaW8=",
        audioMime: "audio/wav",
        onReceipt: id => { receipt = id; },
        pollIntervalMs: 0,
        maxPollRounds: 4,
      },
      async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
        calls.push({ method, url, auth });
        if (method === "POST" && url.endsWith("/v1/videos/lip-sync")) {
          const payload = JSON.parse(String(init?.body ?? "{}")) as { input?: Record<string, unknown> };
          expect(payload.input).toMatchObject({ mode: "audio2video", audio_type: "file", audio_format: "wav" });
          return new Response(JSON.stringify({ code: 0, data: { task_id: "kl_ls_42" } }), { status: 200 });
        }
        if (method === "GET" && url.endsWith("/v1/videos/lip-sync/kl_ls_42")) {
          expect(receipt).toBe("kl_ls_42");
          pollCount += 1;
          const status = pollCount >= 2 ? "succeed" : "processing";
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                task_status: status,
                task_result: status === "succeed" ? { videos: [{ url: "https://cdn.klingai.com/ls.mp4" }] } : undefined,
              },
            }),
            { status: 200 },
          );
        }
        if (url === "https://cdn.klingai.com/ls.mp4") {
          return new Response(expectedVideo, { status: 200 });
        }
        throw new Error(`unexpected request: ${method} ${url}`);
      },
    );

    expect(res.remoteTaskId).toBe("kl_ls_42");
    expect(res.videoBytes).toEqual(expectedVideo);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.auth?.startsWith("Bearer ")).toBe(true);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);

    // 5xx or network failure MUST throw AmbiguousRemoteError with exactly 1 POST attempt
    let postAttempts = 0;
    await expect(
      submitKlingLipSyncTask(
        {
          baseUrl: "https://api-beijing.klingai.com",
          accessKey: "ak_live",
          secretKey: "sk_live",
          videoBase64: "dmlkZW8=",
          audioBase64: "YXVkaW8=",
          audioMime: "audio/mpeg",
        },
        async () => {
          postAttempts += 1;
          return new Response("upstream gateway timeout", { status: 504 });
        },
      ),
    ).rejects.toBeInstanceOf(AmbiguousRemoteError);
    expect(postAttempts).toBe(1);
  });
});

it("rejects unsupported dispatch before any paid request and retains the full confirmed subject list", async () => {
  let posts = 0;
  const fetcher: typeof fetch = async () => { posts++; throw new Error("unexpected POST"); };
  const source = { baseUrl: "https://example.invalid", prompt: "test", durationSec: 5, aspectRatio: "16:9" as const };
  await expect(submitKlingVideoTask({
    ...source, modelId: "kling-v3-pro", accessKey: "ak", secretKey: "sk", elementImages: ["1","2","3","4","5"],
  }, fetcher)).rejects.toThrow("4 张");
  await expect(submitSeedanceVideoTask({
    ...source, modelId: "custom-seedance-2-60", apiKey: "ak", draft: true,
  }, fetcher)).rejects.toThrow("扩展");
  await expect(runLipSyncRequest({
    baseUrl: source.baseUrl, apiKey: "ak", secondaryKey: "sk", modelId: "kling-v3-pro", protocol: "kling-video",
    videoBase64: "video", audioBase64: "audio", audioMime: "audio/wav",
  }, fetcher)).rejects.toThrow("kling-lip-sync");
  expect(posts).toBe(0);
});

it("distinguishes pre-acceptance 429 from a conflicting response with an accepted task ID", async () => {
  const input = {
    baseUrl: "https://example.invalid", apiKey: "ak", secondaryKey: "sk", modelId: "kling-lip-sync",
    protocol: "kling-video", videoBase64: "v", audioBase64: "a", audioMime: "audio/wav",
  };
  const receipts: string[] = [];
  const send = (data: object) => runLipSyncRequest({ ...input, onReceipt: id => receipts.push(id) },
    async () => Response.json({ code: 429, data }, { status: 429 }));
  await expect(send({})).rejects.toBeInstanceOf(RemoteRequestRejectedError);
  expect(receipts).toHaveLength(0);
  await expect(send({ task_id: "held" })).rejects.toBeInstanceOf(AmbiguousRemoteError);
  expect(receipts).toEqual(["held"]);
});

it("uses matching duration buckets for speech pacing, preflight and dispatch", () => {
  for (const [modelId, expected] of [["kling-v2-master", 10], ["kling-v3-pro", 15], ["kling-v4-master", 18]] as const) {
    expect(resolveProviderLegalVideoDuration({protocol:"kling-video", modelId, desiredDurationSec: 17.1}).providerDurationSec).toBe(expected);
    expect(validateKlingContract({ modelId, mode: "text2video", durationSec: 17.1, hasFirstFrame: false }))
      .toMatchObject({ok: true, normalized: { billedDurationSec: expected }});
    expect(clampKlingDurationStr(modelId, 17.1)).toBe(String(expected));
  }
});
