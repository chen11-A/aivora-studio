import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OAuthManager } from "../auth/auth-manager";
import { runGeminiSpeechSynthesis } from "../providers/gemini-official-adapter";
import { runOpenAiSpeechSynthesis } from "../providers/openai-compat-adapter";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { BatchJobScheduler } from "./batch-scheduler";
import { GenerationJobQueue } from "./job-queue";

const gemini = "https://generativelanguage.googleapis.com";
const openai = "https://api.openai.com/v1/";
const text = "还是这条路？";
const modelId = "gemini-3.8-flash-tts";
const presets = [
  ["zh_female_warm", "Sulafat", "nova"],
  ["zh_female_crisp", "Zephyr", "shimmer"],
  ["zh_male_elder", "Charon", "onyx"],
  ["zh_male_calm", "Algieba", "echo"],
  ["zh_narrator", "Kore", "alloy"],
] as const;
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function setup() {
  const projectDir = mkdtempSync(join(tmpdir(), "aivora-voice-"));
  cleanups.push(() => rmSync(projectDir, { recursive: true, force: true }));
  const bodies: unknown[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    if (String(url).endsWith("/audio/speech")) return new Response(Buffer.alloc(1024));
    return Response.json({
      outputs: [{ type: "audio", mime_type: "audio/L16;rate=24000", data: Buffer.alloc(48000).toString("base64") }],
    });
  };
  return { input: { projectDir, apiKey: "test", text, modelId }, fetcher, bodies };
}

describe("中文声线在实际请求中的映射", () => {
  it.each(presets)("%s 在 Gemini 与 OpenAI 官方端点使用各自预置名", async (voice, googleVoice, openaiVoice) => {
    const { input, fetcher, bodies } = setup();
    await runGeminiSpeechSynthesis({ ...input, baseUrl: gemini, voice }, fetcher);
    await runOpenAiSpeechSynthesis({ ...input, baseUrl: openai, modelId: "tts-1", voice }, fetcher);
    expect(bodies).toEqual([
      {
        model: modelId, input: text, response_format: { type: "audio" },
        generation_config: { speech_config: [{ voice: googleVoice }] }, stream: false,
      },
      { model: "tts-1", input: text, voice: openaiVoice, response_format: "mp3" },
    ]);
  });

  it("尊重直接指定的音色，兼容服务保留其原有标识及字段", async () => {
    const { input, fetcher, bodies } = setup();
    for (const voice of ["Puck", "voice_female_9"]) {
      await runGeminiSpeechSynthesis({ ...input, baseUrl: gemini, voice }, fetcher);
      expect(bodies.at(-1)).toMatchObject({ generation_config: { speech_config: [{ voice }] } });
    }
    for (const [baseUrl, voice] of [[openai, "sage"], ["https://tts.example/v1", "zh_female_crisp"]] as const) {
      await runOpenAiSpeechSynthesis({ ...input, baseUrl, modelId: "tts-1", voice }, fetcher);
      expect(bodies.at(-1)).toEqual({ model: "tts-1", input: text, voice, response_format: "mp3" });
    }
  });

  it("仅朗读确认的台词；清空台词后，即使字幕未改，单镜、旧确认单和批量都不得派发", async () => {
    const { input, fetcher, bodies } = setup();
    const projects = new ProjectStore(join(input.projectDir, "ws"));
    const cfg = new GlobalConfigStore(join(input.projectDir, "settings"), {
      isAvailable: () => true,
      encryptToBase64: (s: string) => Buffer.from(s).toString("base64"),
      decryptFromBase64: (s: string) => Buffer.from(s, "base64").toString(),
    });
    cleanups.push(() => projects.closeAll(), () => cfg.close());
    const provider = cfg.saveProvider({
      name: "配音测试", protocol: "gemini-official", baseUrl: gemini, models: [modelId], apiKey: input.apiKey, enabled: true,
    });
    cfg.updateRouting({
      script: null, image: null, video: null, tts: { source: "provider", sourceId: provider.id, modelId },
    });
    const queue = new GenerationJobQueue(projects, cfg, new OAuthManager(cfg, async () => undefined), fetcher);
    const ws = projects.createProject({ name: "单镜台词", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const shotId = ws.shots[0]!.id;
    const actor = projects.createAsset({ projectId, kind: "character", name: "林晚", voiceId: "zh_female_crisp" });
    projects.updateShot({
      projectId, shotId, speaker: actor.name, speakerAssetId: actor.id, speakerStatus: "confirmed",
      dialogue: text, subtitle: "十年以后", visualPrompt: "迟疑，先望向门边",
    });
    const prepare = () => queue.preparePlan({ projectId, shotId, kind: "speech" });
    const queued = prepare();
    projects.updateShot({ projectId, shotId, dialogue: "", subtitle: text });
    await expect(queue.confirmAndRun(queued)).rejects.toThrow(/台词/);
    expect(prepare()).toMatchObject({ canRun: false, lockedInput: { finalPrompt: "" } });
    const batch = new BatchJobScheduler(projects, queue).prepareBatchPlan({
      projectId, episodeId: ws.episodes[0]!.id, mode: "speech",
    });
    expect(batch.plans).toHaveLength(0);
    expect(bodies).toHaveLength(0);
    expect(queue.listJobs(projectId)).toHaveLength(0);
    projects.updateShot({ projectId, shotId, dialogue: text, subtitle: "十年以后" });
    expect((await queue.confirmAndRun(prepare())).ok).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ input: text, generation_config: { speech_config: [{ voice: "Zephyr" }] } });
  });
});
