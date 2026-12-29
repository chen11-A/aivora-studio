import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  GEMINI_OFFICIAL_BASE_URL,
  GEMINI_OMNI_VIDEO_MODEL,
} from "../../shared/types/provider";
import { translateEpisodeSubtitlesForDubbing } from "../media/subtitle-translate-service";
import { inspectShotVisuals } from "../media/visual-review-service";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { consumeAuxiliaryApproval, prepareAuxiliaryAction } from "./auxiliary-approval";

const fakeVault = {
  isAvailable: () => true,
  encryptToBase64: (s: string) => Buffer.from(s).toString("base64"),
  decryptFromBase64: (s: string) => Buffer.from(s, "base64").toString(),
};

describe("auxiliary-approval consent and isolation boundaries", () => {
  it("never sends unapproved auxiliary translation or visual requests", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-aux-consent-"));
    const projects = new ProjectStore(path.join(root, "projects"));
    const config = new GlobalConfigStore(path.join(root, "config"), fakeVault);
    try {
      const ws = projects.createProject({ name: "辅助入口", aspectRatio: "16:9" });
      const shotId = ws.shots[0]!.id;
      projects.updateShot({ projectId: ws.project.id, shotId, dialogue: "你好" });
      const png = path.join(root, "image.png");
      writeFileSync(
        png,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rrsAAAAASUVORK5CYII=",
          "base64",
        ),
      );
      projects.importShotTakeFromPath({
        projectId: ws.project.id,
        shotId,
        kind: "image",
        sourceFilePath: png,
      });
      const text = config.saveProvider({
        name: "text",
        protocol: "openai-chat",
        baseUrl: "https://example.test/v1",
        apiKey: "mock",
        models: ["vision-text"],
        enabled: true,
      });
      const scriptRoute = { source: "provider" as const, sourceId: text.id, modelId: "vision-text" };
      expect(() => config.updateRouting({ script: scriptRoute })).toThrow(/目录/);
      expect(config.getSnapshot().routing.script).toBeNull();
      const catalog = config.getProviderCredentials(text.id, "catalog")!;
      expect(config.saveProviderModelsIfUnchanged(catalog, text.models)).toBe(true);
      config.updateRouting({
        script: scriptRoute,
        image: null,
        video: null,
        tts: null,
      });

      let posts = 0;
      const fetcher: typeof fetch = async () => {
        posts += 1;
        return Response.json({
          choices: [{ message: { content: JSON.stringify([{ cueId: "x", translated: "Hello" }]) } }],
        });
      };

      const translation = await translateEpisodeSubtitlesForDubbing({
        projects,
        globalConfig: config,
        workspace: projects.openProject(ws.project.id),
        episodeId: ws.episodes[0]!.id,
        targetLang: "English",
        fetcher,
      });
      expect(translation.ok).toBe(false);
      expect(translation.message).toContain("明确确认");

      const visual = await inspectShotVisuals({
        projects,
        globalConfig: config,
        projectId: ws.project.id,
        shotId,
        fetcher,
      });
      expect(visual.ok).toBe(true);
      expect(visual.localOnly).toBe(true);
      expect(posts).toBe(0);
    } finally {
      projects.closeAll();
      config.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("blocks video-only connections, enforces single-use exact approvals, and isolates credentials", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-aux-purpose-"));
    const projects = new ProjectStore(path.join(root, "projects"));
    const globalConfig = new GlobalConfigStore(path.join(root, "config"), fakeVault);
    try {
      const { project, shots, episodes } = projects.createProject({
        name: "逐项确认",
        aspectRatio: "16:9",
      });
      const shotId = shots[0]!.id;
      projects.updateShot({ projectId: project.id, shotId, dialogue: "你好" });

      const general = globalConfig.saveProvider({
        name: "通用",
        protocol: "gemini-official",
        baseUrl: GEMINI_OFFICIAL_BASE_URL,
        apiKey: "mock-general-secret",
        models: ["lyria-3.5", "gemini-2.5-pro"],
        enabled: true,
      });
      const limited = globalConfig.saveProvider({
        name: "视频",
        purpose: "video-only",
        protocol: "gemini-official",
        baseUrl: GEMINI_OFFICIAL_BASE_URL,
        apiKey: "mock-limited",
        models: [GEMINI_OMNI_VIDEO_MODEL],
        enabled: true,
      });

      for (const source of [general, limited]) {
        const catalog = globalConfig.getProviderCredentials(source.id, "catalog")!;
        expect(globalConfig.saveProviderModelsIfUnchanged(catalog, source.models)).toBe(true);
      }
      expect(globalConfig.getProviderCredentials(limited.id)).toBeNull();
      const musicInput = {
        kind: "music" as const,
        projectId: project.id,
        modelId: "lyria-3.5",
        providerId: general.id,
        prompt: "音乐需求",
      };
      expect(() =>
        prepareAuxiliaryAction(projects, globalConfig, { ...musicInput, providerId: limited.id }),
      ).toThrow(/仅限视频/);

      const preview = prepareAuxiliaryAction(projects, globalConfig, musicInput);
      expect(preview.endpoint).toBe(`${GEMINI_OFFICIAL_BASE_URL}/v1beta/interactions`);
      expect(preview.content).toBe(musicInput.prompt);
      expect(JSON.stringify(preview)).not.toContain("mock-general-secret");

      // Altered input must fail consumption; single-use prevents replay
      expect(() =>
        consumeAuxiliaryApproval(
          projects,
          globalConfig,
          { ...musicInput, prompt: "改稿" },
          preview.approvalId,
        ),
      ).toThrow(/明确确认/);
      const assertValid = consumeAuxiliaryApproval(
        projects,
        globalConfig,
        musicInput,
        preview.approvalId,
      );
      expect(() => assertValid()).not.toThrow();
      expect(() =>
        consumeAuxiliaryApproval(projects, globalConfig, musicInput, preview.approvalId),
      ).toThrow(/明确确认/);

      // Gemini translation request enforces redirect:"error" and exact approved endpoint
      globalConfig.updateRouting({
        script: { source: "provider", sourceId: general.id, modelId: "gemini-2.5-pro" },
        video: { source: "provider", sourceId: limited.id, modelId: GEMINI_OMNI_VIDEO_MODEL },
        image: null,
        tts: null,
      });
      const request = {
        kind: "translation" as const,
        projectId: project.id,
        episodeId: episodes[0]!.id,
        targetLang: "English",
      };
      const translation = await prepareAuxiliaryAction(projects, globalConfig, {
        ...request,
        glossary: undefined,
        shotIds: undefined,
      });
      const [{ cueId }] = JSON.parse(translation.content.trim().split("\n").at(-1)!);
      expect(cueId).toMatch(/^cue_/);

      let sentTo: string | null = null;
      const result = await translateEpisodeSubtitlesForDubbing({
        ...request,
        projects,
        globalConfig,
        workspace: projects.openProject(project.id),
        approvalId: translation.approvalId,
        fetcher: async (url, init) => {
          expect(init?.redirect).toBe("error");
          expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("mock-general-secret");
          sentTo = String(url);
          return Response.json({
            candidates: [
              {
                content: {
                  parts: [{ text: JSON.stringify([{ cueId, translated: "Hello" }]) }],
                },
              },
            ],
          });
        },
      });
      expect(result.ok, result.message).toBe(true);
      expect(sentTo).toBe(translation.endpoint);
      expect(result.cues?.[0]?.translated).toBe("Hello");
    } finally {
      projects.closeAll();
      globalConfig.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
