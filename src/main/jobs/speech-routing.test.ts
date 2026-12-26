import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseSpeechSnapshot, resolveEffectiveSpeechTake } from "../../shared/media-selection";
import { buildShotSubtitleCues } from "../media/episode-timeline-plan";
import { generateSubtitles } from "../media/subtitles";
import { splitShotAtTimeInDb, unsplitShotInDb } from "../storage/shot-timeline-ops";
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
    const { prepare, projects, projectId, shotId, queue, ws, bodies } = setupSpeech();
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

function setupSpeech(baseUrl = gemini, model = modelId) {
  const { input, fetcher, bodies } = setup();
  const projects = new ProjectStore(join(input.projectDir, "ws"));
  const cfg = new GlobalConfigStore(join(input.projectDir, "settings"), {
    isAvailable: () => true,
    encryptToBase64: (s: string) => Buffer.from(s).toString("base64"),
    decryptFromBase64: (s: string) => Buffer.from(s, "base64").toString(),
  });
  cleanups.push(() => projects.closeAll(), () => cfg.close());
  const provider = cfg.saveProvider({
    name: "配音测试", protocol: "gemini-official", baseUrl, models: [model], apiKey: input.apiKey, enabled: true,
  });
  const catalog = cfg.getProviderCredentials(provider.id, "catalog")!;
  expect(cfg.saveProviderModelsIfUnchanged(catalog, provider.models)).toBe(true);
  cfg.updateRouting({
    script: null, image: null, video: null, tts: { source: "provider", sourceId: provider.id, modelId: model },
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
  return { prepare, projects, projectId, shotId, queue, ws, bodies };
}

describe("读法与台词隔离", () => {
  const style = "先压住气，问到「路」时停一下";
  it("锁定读法，确认后改变读法拦截旧计划，重新确认仅以独立注解送出", async () => {
    const { prepare, projects, projectId, shotId, queue, bodies } = setupSpeech();
    const first = prepare();
    projects.updateShot({ projectId, shotId, speechStyle: style });
    const current = prepare();
    expect(current.inputSha256).not.toBe(first.inputSha256);
    await expect(queue.confirmAndRun(first)).rejects.toThrow(/读法/);
    expect(bodies).toHaveLength(0);
    expect(queue.listJobs(projectId)).toHaveLength(0);
    expect(current.promptPreview).toBe(text);
    expect(current.lockedInput).toMatchObject({ finalPrompt: text, speechStyle: style });
    expect((await queue.confirmAndRun(current)).ok).toBe(true);
    const candidate = projects.openProject(projectId).takes.find((t) => t.kind === "speech" && t.shotId === shotId)!;
    projects.selectTake({ projectId, shotId, kind: "speech", takeId: candidate.id });
    expect(bodies).toEqual([{
      model: modelId, stream: false,
      input: [{ type: "user_input", content: [
        { type: "text", text, annotations: [{ type: "speech_metadata", style }] },
      ] }],
      response_format: { type: "audio" },
      generation_config: { speech_config: [{ voice: "Zephyr" }] },
    }]);

    projects.closeAll();
    const reopened = projects.openProject(projectId);
    const shot = reopened.shots[0]!;
    expect(shot).toMatchObject({ speechStyle: style, dialogue: text, subtitle: "十年以后" });
    const subtitles = generateSubtitles(buildShotSubtitleCues(shot, 0, 3));
    expect(subtitles.srt).toContain("十年以后");
    expect(subtitles.srt + subtitles.ass).not.toContain(style);
    const selected = resolveEffectiveSpeechTake(shot, reopened.takes, reopened.assets);
    expect(selected.status).toEqual({ state: "ready", label: "已配音" });
    expect(parseSpeechSnapshot(selected.take?.promptSnapshot)).toEqual({
      voiceId: "zh_female_crisp", text, speechStyle: style,
      owner: { speaker: "林晚", speakerAssetId: shot.speakerAssetId },
    });

    const pending = prepare();
    expect(pending.canRun, pending.blockingReason ?? "").toBe(true);
    projects.updateShot({ projectId, shotId, speechStyle: "" });
    await expect(queue.confirmAndRun(pending)).rejects.toThrow(/读法/);
    await expect(queue.confirmAndRun(current)).rejects.toThrow(/已过期/);
    const changed = projects.openProject(projectId);
    const kept = resolveEffectiveSpeechTake(changed.shots[0]!, changed.takes, changed.assets);
    expect(kept.status.styleChanged).toBe(true);
    expect(kept.take?.id).toBe(selected.take?.id);
    expect(new BatchJobScheduler(projects, queue).prepareBatchPlan({
      projectId, episodeId: shot.episodeId, mode: "speech",
    }).plans).toHaveLength(0);
    expect(bodies).toHaveLength(1);
  });

  it.each([[gemini, "gemini-2.5-flash-preview-tts"], ["https://tts.example", modelId]])(
    "未验证的端点或型号提示跳过，保持纯台词请求：%s %s", async (url, model) => {
      const { prepare, projects, projectId, shotId, queue, bodies } = setupSpeech(url, model);
      projects.updateShot({ projectId, shotId, speechStyle: style });
      const plan = prepare();
      expect(plan.speechStyleSkipped).toBe(true);
      expect(plan.lockedInput.speechStyle).toBeUndefined();
      expect((await queue.confirmAndRun(plan)).ok).toBe(true);
      expect(bodies).toEqual([{
        model, input: text, response_format: { type: "audio" },
        generation_config: { speech_config: [{ voice: "Zephyr" }] }, stream: false,
      }]);
    },
  );

  it("拆分与撤销沿用读法，不把它拼进任一半台词或字幕", async () => {
    const { prepare, projects, projectId, shotId, queue } = setupSpeech();
    projects.updateShot({ projectId, shotId, speechStyle: style, durationSec: 4 });
    expect((await queue.confirmAndRun(prepare())).ok).toBe(true);
    const candidate = projects.openProject(projectId).takes.find((t) => t.kind === "speech" && t.shotId === shotId)!;
    projects.selectTake({ projectId, shotId, kind: "speech", takeId: candidate.id });
    const split = projects.withProjectDb(projectId, (db) => splitShotAtTimeInDb(db, { projectId, shotId, splitOffsetSec: 2 }));
    const splitWs = projects.openProject(projectId);
    expect(splitWs.shots).toHaveLength(2);
    for (const shot of splitWs.shots) {
      expect(shot.speechStyle).toBe(style);
      expect(shot.dialogue + shot.subtitle).not.toContain(style);
      const take = splitWs.takes.find((t) => t.id === shot.selectedSpeechTakeId);
      expect(parseSpeechSnapshot(take?.promptSnapshot).speechStyle).toBe(style);
    }
    projects.withProjectDb(projectId, (db) => unsplitShotInDb(db, { projectId, ...split }));
    expect(projects.openProject(projectId).shots[0]).toMatchObject({ speechStyle: style, dialogue: text });
  });
});
