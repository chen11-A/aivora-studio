import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { translateEpisodeSubtitlesForDubbing } from "../media/subtitle-translate-service";
import { inspectShotVisuals } from "../media/visual-review-service";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { generateProjectBgmWithBudget } from "./paid-bgm-service";
import { prepareAuxiliaryAction } from "./auxiliary-approval";
import { GEMINI_OFFICIAL_BASE_URL, GEMINI_OMNI_VIDEO_MODEL } from "../../shared/types/provider";

it("never sends unapproved auxiliary requests or picks a music connection implicitly", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-aux-consent-"));
  const projects = new ProjectStore(path.join(root, "projects"));
  const config = new GlobalConfigStore(path.join(root, "config"), { isAvailable: () => true, encryptToBase64: (s) => Buffer.from(s).toString("base64"), decryptFromBase64: (s) => Buffer.from(s, "base64").toString() });
  try {
    const ws = projects.createProject({ name: "辅助入口", aspectRatio: "16:9" });
    const shotId = ws.shots[0]!.id;
    projects.updateShot({ projectId: ws.project.id, shotId, dialogue: "你好" });
    const png = path.join(root, "image.png");
    writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rrsAAAAASUVORK5CYII=", "base64"));
    projects.importShotTakeFromPath({ projectId: ws.project.id, shotId, kind: "image", sourceFilePath: png });
    const text = config.saveProvider({ name: "text", protocol: "openai-chat", baseUrl: "https://example.test/v1", apiKey: "mock", models: ["vision-text"], enabled: true });
    const google = config.saveProvider({ name: "google", protocol: "gemini-official", baseUrl: "https://google.test", apiKey: "mock", models: ["lyria"], enabled: true });
    config.updateRouting({ script: { source: "provider", sourceId: text.id, modelId: "vision-text" }, image: null, video: null, tts: null });
    let posts = 0, musicCalls = 0;
    const fetcher: typeof fetch = async () => { posts++; return Response.json({ choices: [{ message: { content: JSON.stringify([{ shotId, translated: "Hello" }]) } }] }); };
    const translation = await translateEpisodeSubtitlesForDubbing({ projects, globalConfig: config, workspace: projects.openProject(ws.project.id), episodeId: ws.episodes[0]!.id, targetLang: "English", fetcher });
    expect(translation.ok).toBe(false);
    const visual = await inspectShotVisuals({ projects, globalConfig: config, projectId: ws.project.id, shotId, fetcher });
    expect(visual.localOnly).toBe(true);
    const music = await generateProjectBgmWithBudget({ projects, globalConfig: config, musicRunner: async () => { musicCalls++; return { mediaPath: "assets/fake.wav", mediaSha256: "fake" }; } }, { projectId: ws.project.id, prompt: "instrumental" });
    expect(music.ok).toBe(false);
    const noPreview = await generateProjectBgmWithBudget({ projects, globalConfig: config, musicRunner: async () => { musicCalls++; throw new Error("unexpected submission"); } }, { projectId: ws.project.id, providerId: google.id, modelId: "lyria", prompt: "instrumental" });
    expect(noPreview.message).toContain("明确确认");
    expect(posts).toBe(0);
    expect(musicCalls).toBe(0);
  } finally { projects.closeAll(); config.close(); rmSync(root, { recursive: true, force: true }); }
});

it("requires approval for the exact selected connection and cannot reuse approval or redirect it to Omni", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-aux-purpose-"));
  const projects = new ProjectStore(path.join(root, "projects"));
  const globalConfig = new GlobalConfigStore(path.join(root, "config"), {
    isAvailable: () => true, encryptToBase64: (s) => Buffer.from(s).toString("base64"), decryptFromBase64: (s) => Buffer.from(s, "base64").toString(),
  });
  try {
    const { project, shots, episodes } = projects.createProject({ name: "逐项确认", aspectRatio: "16:9" });
    const shotId = shots[0]!.id;
    projects.updateShot({ projectId: project.id, shotId, dialogue: "你好" });
    const general = globalConfig.saveProvider({
      name: "通用", protocol: "gemini-official", baseUrl: GEMINI_OFFICIAL_BASE_URL, apiKey: "mock-general",
      models: ["lyria-3.5", "gemini-2.5-pro"], enabled: true,
    });
    const limited = globalConfig.saveProvider({
      name: "视频", purpose: "video-only", protocol: "gemini-official", baseUrl: GEMINI_OFFICIAL_BASE_URL,
      apiKey: "mock-limited", models: [GEMINI_OMNI_VIDEO_MODEL], enabled: true,
    });
    const input = { kind: "music" as const, projectId: project.id, modelId: "lyria-3.5", providerId: general.id, prompt: "音乐需求" };
    expect(() => prepareAuxiliaryAction(projects, globalConfig, { ...input, providerId: limited.id })).toThrow(/仅限视频/);
    const preview = prepareAuxiliaryAction(projects, globalConfig, input);
    expect(preview.endpoint).toBe(GEMINI_OFFICIAL_BASE_URL + "/v1beta/interactions");
    expect(preview.content).toBe(input.prompt);
    expect(JSON.stringify(preview)).not.toContain("mock-general");
    let calls = 0;
    const deps = { projects, globalConfig, musicRunner: async () => { calls++; throw new Error("synthetic ambiguous result"); } };
    const approved = { ...input, approvalId: preview.approvalId };
    expect((await generateProjectBgmWithBudget(deps, { ...approved, prompt: "改稿" })).ok).toBe(false);
    expect((await generateProjectBgmWithBudget(deps, { ...approved, providerId: limited.id })).ok).toBe(false);
    expect(calls).toBe(0);
    expect((await generateProjectBgmWithBudget(deps, approved)).status).toBe("unknown");
    expect((await generateProjectBgmWithBudget(deps, approved)).message).toContain("明确确认");
    expect(calls).toBe(1);
    globalConfig.updateRouting({
      script: { source: "provider", sourceId: general.id, modelId: "gemini-2.5-pro" },
      video: { source: "provider", sourceId: limited.id, modelId: GEMINI_OMNI_VIDEO_MODEL }, image: null, tts: null,
    });
    const request = { kind: "translation" as const, projectId: project.id, episodeId: episodes[0]!.id, targetLang: "English" };
    const translation = await prepareAuxiliaryAction(projects, globalConfig, { ...request, glossary: undefined, shotIds: undefined });
    const [{ cueId }] = JSON.parse(translation.content.trim().split("\n").at(-1)!);
    expect(cueId).toMatch(/^cue_/);
    let sentTo: string | null = null;
    const result = await translateEpisodeSubtitlesForDubbing({
      ...request, projects, globalConfig, workspace: projects.openProject(project.id), approvalId: translation.approvalId,
      fetcher: async (url, init) => {
        expect(init?.redirect).toBe("error");
        expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("mock-general");
        sentTo = String(url);
        return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify([{ cueId, translated: "Hello" }]) }] } }] });
      },
    });
    expect(result.ok, result.message).toBe(true);
    expect(sentTo).toBe(translation.endpoint);
    expect(result.cues?.[0]?.translated).toBe("Hello");
  } finally { projects.closeAll(); globalConfig.close(); rmSync(root, { recursive: true, force: true }); }
});
