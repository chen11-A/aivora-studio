import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { V3_IPC_CHANNELS } from "../../shared/types/v3-production";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { runStsVoiceSwapRequest } from "../providers/dialogue-media-adapters";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { registerV3IpcHandlers } from "./register-v3-ipc";

const handlers = vi.hoisted(() => new Map<string, (event: object, input: unknown) => Promise<{ ok: boolean; message: string }>>());
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, fn: never) => handlers.set(name, fn), removeHandler: (name: string) => handlers.delete(name) }, dialog: {} }));

for (const kind of ["lipsync", "sts"] as const) {
  it(`${kind} keeps the result unselected after the source video changes during the actual IPC request`, async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-dialogue-stale-"));
    const projects = new ProjectStore(path.join(root, "projects"));
    const globalConfig = new GlobalConfigStore(path.join(root, "config"), { isAvailable: () => true, encryptToBase64: (s) => Buffer.from(s).toString("base64"), decryptFromBase64: (s) => Buffer.from(s, "base64").toString() });
    try {
      const ff = await probeFfmpegStatus();
      expect(ff.available && ff.ffmpegPath).toBeTruthy();
      const sourceFixture = path.join(root, "source.mp4"), audioFixture = path.join(root, "speech.wav");
      await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=0.5", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.5", "-c:v", "libx264", "-c:a", "aac", "-shortest", sourceFixture]);
      await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", "sine=frequency=550:duration=0.5", "-c:a", "pcm_s16le", audioFixture]);
      const ws = projects.createProject({ name: "test", aspectRatio: "16:9" });
      const shotId = ws.shots[0]!.id;
      const actor = projects.createAsset({ projectId: ws.project.id, kind: "character", name: "甲", voiceId: "voice-1" });
      projects.updateShot({ projectId: ws.project.id, shotId, speaker: "甲", speakerAssetId: actor.id, dialogue: "你好" });
      mkdirSync(path.join(ws.dirPath, "assets"), { recursive: true });
      const video = path.join(ws.dirPath, "assets", "source.mp4");
      copyFileSync(sourceFixture, video);
      copyFileSync(audioFixture, path.join(ws.dirPath, "assets", "speech.wav"));
      projects.withProjectDb(ws.project.id, (db) => {
        const now = new Date().toISOString();
        db.run("INSERT INTO takes (id, shot_id, kind, version_number, media_path, prompt_snapshot, provider_info, is_selected, created_at) VALUES (?, ?, 'video', 1, 'assets/source.mp4', '', '', 1, ?)", "source-video", shotId, now);
        db.run("INSERT INTO takes (id, shot_id, kind, version_number, media_path, prompt_snapshot, provider_info, is_selected, created_at) VALUES (?, ?, 'speech', 1, 'assets/speech.wav', '[voice:voice-1] 你好', '', 1, ?)", "source-speech", shotId, now);
        db.run("UPDATE shots SET selected_video_take_id = ?, selected_speech_take_id = ? WHERE id = ?", "source-video", "source-speech", shotId);
      });
      const protocol = kind === "lipsync" ? "lipsync-cloud" : "sts-elevenlabs";
      const modelId = kind === "lipsync" ? "lip-model" : "test-sts-model";
      const provider = globalConfig.saveProvider({ name: "test", protocol, baseUrl: "https://example.test", apiKey: "test", models: [modelId], enabled: true });
      globalConfig.updateRouting({ image: null, video: null, tts: null, script: null, [kind]: { source: "provider", sourceId: provider.id, modelId } });
      let respond!: (response: Response) => void;
      let sent!: () => void;
      const started = new Promise<void>((resolve) => { sent = resolve; });
      let request: RequestInit | undefined;
      const fetcher = vi.fn((_url, init) => { request = init; sent(); return new Promise<Response>((resolve) => { respond = resolve; }); }) as typeof fetch;
      registerV3IpcHandlers({ projects, globalConfig, getWindow: () => null, allowedRevealPaths: new Set(), assertAuthorized: () => undefined, fetcher });
      const channel = kind === "lipsync" ? V3_IPC_CHANNELS.RUN_LIPSYNC_JOB : V3_IPC_CHANNELS.RUN_STS_VOICE_SWAP;
      if (kind === "sts") {
        const missingVoice = projects.createAsset({ projectId: ws.project.id, kind: "character", name: "未配声" });
        const blocked = await handlers.get(channel)!({}, { projectId: ws.project.id, shotId, targetCharacterAssetId: missingVoice.id });
        expect(blocked.ok).toBe(false);
        expect(blocked.message).toContain("音色");
        expect(fetcher).not.toHaveBeenCalled();
        projects.updateAsset({ projectId: ws.project.id, assetId: actor.id, voiceProfile: { refAudioPath: "assets/speech.wav", speed: 1, styleNotes: "", pronunciationDict: {} } });
        const seed = globalConfig.saveProvider({ name: "unknown worker", protocol: "sts-seedvc-worker", baseUrl: "https://worker.test", apiKey: "test", models: ["seed"], enabled: true });
        globalConfig.updateRouting({ image: null, video: null, tts: null, script: null, sts: { source: "provider", sourceId: seed.id, modelId: "seed" } });
        const unknownWorker = vi.fn(async (_url: string | URL | Request) => Response.json({ status: "ok" }));
        registerV3IpcHandlers({ projects, globalConfig, getWindow: () => null, allowedRevealPaths: new Set(), assertAuthorized: () => undefined, fetcher: unknownWorker });
        const unknown = await handlers.get(channel)!({}, { projectId: ws.project.id, shotId });
        expect(unknown.ok).toBe(false);
        expect(unknown.message).toContain("未声明");
        expect(unknownWorker).toHaveBeenCalledTimes(1);
        expect(String(unknownWorker.mock.calls[0]?.[0])).toContain("/health");
        const supportedWorker = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
          if (String(url).endsWith("/health")) return Response.json({ aivora_sts_capabilities: { version: "aivora-sts-capabilities-v1", models: [{ id: "seed", endpoint: "/v1/voice-swap", inputs: ["model_id", "source_wav_base64", "ref_wav_base64"] }] } });
          expect(JSON.parse(String(init?.body)).model_id).toBe("seed");
          return new Response("simulated failure", { status: 503 });
        });
        registerV3IpcHandlers({ projects, globalConfig, getWindow: () => null, allowedRevealPaths: new Set(), assertAuthorized: () => undefined, fetcher: supportedWorker });
        const declared = await handlers.get(channel)!({}, { projectId: ws.project.id, shotId });
        expect(declared.ok).toBe(false);
        expect(supportedWorker).toHaveBeenCalledTimes(2);
        expect(String(supportedWorker.mock.calls[1]?.[0])).toContain("/v1/voice-swap");
        projects.updateAsset({ projectId: ws.project.id, assetId: actor.id, voiceProfile: null });
        globalConfig.updateRouting({ image: null, video: null, tts: null, script: null, sts: { source: "provider", sourceId: provider.id, modelId } });
        registerV3IpcHandlers({ projects, globalConfig, getWindow: () => null, allowedRevealPaths: new Set(), assertAuthorized: () => undefined, fetcher });
      }
      const pending = handlers.get(channel)!({}, { projectId: ws.project.id, shotId });
      await started;
      if (kind === "sts") expect((request?.body as FormData).get("model_id")).toBe(modelId);
      writeFileSync(video, "replacement");
      respond(new Response(readFileSync(kind === "sts" ? audioFixture : sourceFixture), { headers: { "content-type": kind === "sts" ? "audio/wav" : "video/mp4" } }));
      const result = await pending;
      expect(result.ok, result.message).toBe(true);
      expect(result.message).toContain("候选");
      const latest = projects.openProject(ws.project.id);
      expect(latest.shots.find((s) => s.id === shotId)?.selectedVideoTakeId).toBe("source-video");
      expect(latest.takes.some((t) => t.shotId === shotId && t.kind === "video" && t.id !== "source-video" && !t.isSelected && t.promptSnapshot.startsWith(kind === "sts" ? "STS 换声:" : "Lip-Sync:"))).toBe(true);
    } finally { handlers.clear(); projects.closeAll(); globalConfig.close(); rmSync(root, { recursive: true, force: true }); }
  }, 30000);
}

it("sends Seed-VC the configured model and reference bytes without claiming Worker consumption", async () => {
  let requestUrl = "";
  let init: RequestInit | undefined;
  const fetcher: typeof fetch = async (url, options) => {
    requestUrl = String(url); init = options;
    return Response.json({ audio_base64: Buffer.from("output").toString("base64") });
  };
  const result = await runStsVoiceSwapRequest({ protocol: "sts-seedvc-worker", baseUrl: "https://worker.test", apiKey: "token", modelId: "chosen-model", sourceWavBytes: Buffer.from("source"), refVoiceWavBytes: Buffer.from("reference") }, fetcher);
  expect(requestUrl).toBe("https://worker.test/v1/voice-swap");
  expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer token");
  expect(JSON.parse(String(init?.body))).toMatchObject({ model_id: "chosen-model", source_wav_base64: Buffer.from("source").toString("base64"), ref_wav_base64: Buffer.from("reference").toString("base64") });
  expect(result.audioBytes.toString()).toBe("output");
});
