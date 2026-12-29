import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as mediaTools from "../media/ffmpeg-locator";
import { saveAndVerifyMp4Bytes, downloadVerifiedRemoteMp4 } from "./video-task-runtime";
import { IPC_EVENT_SPEC, IPC_INVOKE_SPEC } from "../../shared/ipc-bridge-spec";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import { pollAndDownloadComfyWorkerVideo } from "./comfy-worker-adapter";
import { AmbiguousRemoteError, downloadVerifiedKlingMp4 } from "./kling-adapter";
import { pollAndDownloadSeedanceVideo } from "./seedance-adapter";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 2 declarative IPC spec & unified video-task-runtime regressions", () => {
  it("maps every IPC_CHANNELS entry uniquely across IPC_INVOKE_SPEC, IPC_EVENT_SPEC, and APP_FLUSH_COMPLETE", () => {
    const invokeChannels = Object.values(IPC_INVOKE_SPEC);
    const eventChannels = Object.values(IPC_EVENT_SPEC).map((s) => s.channel);
    const allSpecChannels = [...invokeChannels, ...eventChannels, IPC_CHANNELS.APP_FLUSH_COMPLETE];

    // 1. Zero duplicate channel assignments across invoke/event/send specs
    expect(new Set(allSpecChannels).size).toBe(allSpecChannels.length);

    // 2. Every channel defined in IPC_CHANNELS is wired in the preload bridge spec
    const definedChannels = new Set(Object.values(IPC_CHANNELS));
    for (const ch of definedChannels) {
      expect(allSpecChannels).toContain(ch);
    }
  });

  it("does not promote an unverified download or claim a cached clip is valid without FFprobe", async () => {
    const projectDir = mkdtempSync(path.join(tmpdir(), "aivora-no-probe-"));
    tempDirs.push(projectDir);
    const bytes = Buffer.alloc(1024, 1);
    const tools = vi.spyOn(mediaTools, "probeFfmpegStatus").mockResolvedValue({
      available: false, ffmpegPath: null, ffprobePath: null, version: null, message: "请修复媒体工具。",
    });
    try {
      await expect(downloadVerifiedRemoteMp4({ url: "https://fixture.test/out", projectDir },
        async () => new Response(bytes))).rejects.toThrow("请修复媒体工具");
      await expect(saveAndVerifyMp4Bytes({ bytes, projectDir })).rejects.toThrow("查原单");
      expect(readdirSync(path.join(projectDir, "assets"))).toEqual([]);
      const fixture = await saveAndVerifyMp4Bytes({ bytes, projectDir, skipProbe: true });
      await expect(saveAndVerifyMp4Bytes({ bytes, projectDir })).rejects.toThrow("查原单");
      expect(existsSync(path.join(projectDir, fixture.mediaPath))).toBe(true);
    } finally { tools.mockRestore(); }
  });

  it("never leaves corrupt non-video files in <projectDir>/assets/ when ffprobe rejects downloaded bytes", async () => {
    const ff = await mediaTools.probeFfmpegStatus();
    expect(ff.available).toBe(true);

    const projectDir = mkdtempSync(path.join(tmpdir(), "aivora-corrupt-mp4-"));
    tempDirs.push(projectDir);

    // Simulate CDN returning a 2 KB HTML gateway error page with HTTP 200
    const bogusBytes = Buffer.from("<html><body>502 Bad Gateway</body></html>".repeat(60), "utf8");
    await expect(
      downloadVerifiedKlingMp4(
        { videoUrl: "https://cdn.example.test/corrupt.mp4", projectDir },
        async () => new Response(bogusBytes, { status: 200 }),
      ),
    ).rejects.toThrow();

    const assetsDir = path.join(projectDir, "assets");
    if (existsSync(assetsDir)) {
      expect(readdirSync(assetsDir)).toEqual([]);
    }
  });

  it("preserves remoteTaskId via AmbiguousRemoteError when Seedance or ComfyUI polling hits transient HTTP 502", async () => {
    const projectDir = mkdtempSync(path.join(tmpdir(), "aivora-poll-502-"));
    tempDirs.push(projectDir);

    let seedanceErr: unknown;
    try {
      await pollAndDownloadSeedanceVideo(
        {
          baseUrl: "https://ark.cn-beijing.volces.com",
          apiKey: "ark-key",
          taskId: "cgt-seedance-502",
          projectDir,
          pollIntervalMs: 1,
          maxPollRounds: 2,
        },
        async () => new Response("Bad Gateway", { status: 502 }),
      );
    } catch (err) {
      seedanceErr = err;
    }
    expect(seedanceErr).toBeInstanceOf(AmbiguousRemoteError);
    expect((seedanceErr as AmbiguousRemoteError).remoteTaskId).toBe("cgt-seedance-502");

    let comfyErr: unknown;
    try {
      await pollAndDownloadComfyWorkerVideo(
        {
          baseUrl: "https://tunnel.trycloudflare.com",
          apiKey: "tok",
          taskId: "comfy-task-502",
          projectDir,
          pollIntervalMs: 1,
          maxPollRounds: 2,
        },
        async () => new Response("Tunnel restarting", { status: 502 }),
      );
    } catch (err) {
      comfyErr = err;
    }
    expect(comfyErr).toBeInstanceOf(AmbiguousRemoteError);
    expect((comfyErr as AmbiguousRemoteError).remoteTaskId).toBe("comfy-task-502");
  });
});
