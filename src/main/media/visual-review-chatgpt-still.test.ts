import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { crc32, deflateSync } from "node:zlib";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDirectorShotAssistantConnection, buildDirectorShotAssistantContext } from "../../shared/director-assistant-context";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { prepareAuxiliaryAction } from "../jobs/auxiliary-approval";
import { DirectorService } from "../skills/director-service";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { inspectShotVisuals } from "./visual-review-service";

// Minimal valid 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000001050101e226059b0000000049454e44ae426082",
  "hex",
);

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function makeSseResponse(text: string): Response {
  const sse = [
    `data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}`,
    `data: ${JSON.stringify({ type: "response.completed", response: { output: [{ content: [{ type: "output_text", text }] }] } })}`,
    "data: [DONE]",
    "",
  ].join("\n\n");
  return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function solidPng(rgb: [number, number, number]) {
  const chunk = (tag: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const block = Buffer.concat([Buffer.from(tag), data]);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(block));
    return Buffer.concat([length, block, checksum]);
  };
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(32 * 3, Buffer.from(rgb))]);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.from("00000020000000200802000000", "hex")),
    chunk("IDAT", deflateSync(Buffer.concat(Array<Buffer>(32).fill(row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function setupChatGptVisionHarness(imageInputs: Record<string, "declared" | "unknown">, frame = TINY_PNG) {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-gpt-still-"));
  const projects = new ProjectStore(path.join(root, "ws"));
  const vault = createSecretVault({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "dpapi",
    encryptString: (s) => Buffer.from(s),
    decryptString: (b) => b.toString(),
  });
  const globalConfig = new GlobalConfigStore(path.join(root, "config"), vault);
  cleanups.push(() => {
    projects.closeAll();
    globalConfig.close();
    rmSync(root, { recursive: true, force: true });
  });

  globalConfig.saveOAuthSession({
    providerId: "chatgpt-web",
    status: "connected",
    accountLabel: "tester@example.com",
    models: ["gpt-5.4"],
    catalog: {
      names: { "gpt-5.4": "GPT-5.4" },
      fetchedAt: new Date().toISOString(),
      listedCount: 1,
      imageInputs,
    },
    sessionPayload: {
      subject: "fixture", scopes: ["openid", "resource.invoke", "chatgpt.tokens.use.direct"], clientId: "fixture", accessToken: "fake-chatgpt-token",
      refreshToken: "fake-refresh",
      expiresAtMs: Date.now() + 3_600_000,
      email: "tester@example.com",
    },
  });
  globalConfig.updateRouting({
    ...globalConfig.getSnapshot().routing,
    script: { source: "oauth", sourceId: "chatgpt-web", modelId: "gpt-5.4" },
  });

  const ws = projects.createProject({ name: "晚照书店看图测试", aspectRatio: "16:9" });
  const projectId = ws.project.id;
  const shotId = ws.shots[0]!.id;
  const pngPath = path.join(root, "frame.png");
  writeFileSync(pngPath, frame);
  const imported = projects.importShotTakeFromPath({
    projectId,
    shotId,
    kind: "image",
    sourceFilePath: pngPath,
    providerInfoLabel: "test-still",
  });
  const take = imported.takes.find((t) => t.shotId === shotId && t.kind === "image" && t.isSelected)!;
  const frameSha = createHash("sha256").update(frame).digest("hex");

  return { root, projects, globalConfig, projectId, shotId, take, frameSha };
}

describe("ChatGPT completeChatGptResponsesStill wired into visual review & shot feedback assistant", () => {
  it("sends the local PNG still via completeChatGptResponsesStill in inspectShotVisuals after auxiliary approval", async () => {
    const { projects, globalConfig, projectId, shotId } = setupChatGptVisionHarness({ "gpt-5.4": "declared" });
    const receivedUrls: string[] = [];
    const receivedBodies: string[] = [];
    const fakeFetch: typeof fetch = vi.fn(async (url, init) => {
      receivedUrls.push(String(url));
      receivedBodies.push(String(init?.body ?? ""));
      return makeSseResponse(JSON.stringify({ score: 91, issues: ["人物手部轻微偏暗"], summary: "书店门廊光线自然，建议提亮手部细节" }));
    });
    const oauth = new OAuthManager(globalConfig, async () => undefined, fakeFetch);

    const preview = prepareAuxiliaryAction(projects, globalConfig, {
      kind: "visual",
      projectId,
      shotId,
    });
    expect(preview.endpoint).toBe("https://api.openai.com/v1/responses");
    expect(preview.provider).toContain("ChatGPT");

    const result = await inspectShotVisuals({
      projects,
      globalConfig,
      oauth,
      fetcher: fakeFetch,
      projectId,
      shotId,
      approvalId: preview.approvalId,
    });

    expect(result.ok).toBe(true);
    expect(result.localOnly).toBe(false);
    expect(result.score).toBe(91);
    expect(result.issues).toContain("人物手部轻微偏暗");
    expect(receivedUrls).toEqual([preview.endpoint]);
    expect(receivedBodies[0]).toContain("input_image");
    expect(receivedBodies[0]).toContain("data:image/png;base64,");
  });

  it("keeps identical approved prompts but sends exact red/blue frames once each, with no provider fallback", async () => {
    const prompts: string[] = [];
    const images: string[] = [];
    for (const frame of [solidPng([255, 0, 0]), solidPng([0, 0, 255])]) {
      const { projects, globalConfig, projectId, shotId } = setupChatGptVisionHarness({ "gpt-5.4": "declared" }, frame);
      const preview = prepareAuxiliaryAction(projects, globalConfig, { kind: "visual", projectId, shotId });
      const fetcher: typeof fetch = vi.fn(async (url, init) => {
        const request = JSON.parse(String(init?.body));
        expect(url).toBe(preview.endpoint);
        expect(init?.redirect).toBe("error");
        expect(request.model).toBe(preview.modelId);
        expect(request.input).toHaveLength(1);
        expect(request.input[0].content).toEqual([
          { type: "input_text", text: preview.content },
          { type: "input_image", image_url: `data:image/png;base64,${frame.toString("base64")}` },
        ]);
        prompts.push(request.input[0].content[0].text);
        images.push(request.input[0].content[1].image_url);
        return makeSseResponse(JSON.stringify({ score: 80, issues: [], summary: "模拟回包" }));
      });
      const oauth = new OAuthManager(globalConfig, async () => undefined, fetcher);
      const args = { projects, globalConfig, projectId, shotId, oauth, fetcher, approvalId: preview.approvalId };
      const result = await inspectShotVisuals(args);
      expect(result.ok, result.message).toBe(true);
      expect((await inspectShotVisuals(args)).ok).toBe(false);
      const fresh = prepareAuxiliaryAction(projects, globalConfig, { kind: "visual", projectId, shotId });
      const cached = await inspectShotVisuals({ ...args, approvalId: fresh.approvalId });
      expect(cached.cached).toBe(true);
      expect(cached.providerLabel).toBe(result.providerLabel);
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
    expect(prompts[0]).toBe(prompts[1]);
    expect(images[0]).not.toBe(images[1]);
  });

  it("blocks image replacement, account capability drift and missing OAuth before dispatch", async () => {
    const { projects, globalConfig, projectId, shotId, take } = setupChatGptVisionHarness({ "gpt-5.4": "declared" });
    const fetcher: typeof fetch = vi.fn(async () => makeSseResponse("unexpected"));
    const oauth = new OAuthManager(globalConfig, async () => undefined, fetcher);
    const args = { projects, globalConfig, projectId, shotId, fetcher };
    const approve = () => prepareAuxiliaryAction(projects, globalConfig, { kind: "visual", projectId, shotId }).approvalId;
    expect((await inspectShotVisuals({ ...args, approvalId: approve() })).ok).toBe(false);
    const approved = approve();
    const target = path.join(projects.openProject(projectId).dirPath, take.mediaPath);
    writeFileSync(target, solidPng([255, 0, 0]));
    expect((await inspectShotVisuals({ ...args, oauth, approvalId: approved })).ok).toBe(false);
    writeFileSync(target, TINY_PNG);
    const beforeRefresh = approve();
    globalConfig.updateOAuthModels("chatgpt-web", ["gpt-5.4"], {
      names: { "gpt-5.4": "GPT-5.4" }, fetchedAt: new Date().toISOString(), listedCount: 1,
      imageInputs: { "gpt-5.4": "unsupported" },
    });
    expect((await inspectShotVisuals({ ...args, oauth, approvalId: beforeRefresh })).ok).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("blocks visual review auxiliary approval when ChatGPT model does not declare imageInputs (0 network calls)", async () => {
    const { projects, globalConfig, projectId, shotId } = setupChatGptVisionHarness({ "gpt-5.4": "unknown" });
    expect(() =>
      prepareAuxiliaryAction(projects, globalConfig, {
        kind: "visual",
        projectId,
        shotId,
      }),
    ).toThrow("当前会员目录不能证明该项图片权限");
  });

  it("rejects an unselected still from the same shot even when its SHA is correct, with zero requests", async () => {
    const { root, projects, globalConfig, projectId, shotId, take, frameSha } =
      setupChatGptVisionHarness({ "gpt-5.4": "declared" }, solidPng([255, 0, 0]));
    const replacement = path.join(root, "blue.png");
    writeFileSync(replacement, solidPng([0, 0, 255]));
    const ws = projects.importShotTakeFromPath({
      projectId,
      shotId,
      kind: "image",
      sourceFilePath: replacement,
      providerInfoLabel: "current-still",
    });
    const previous = ws.takes.find((item) => item.id === take.id);
    const current = ws.takes.find((item) => item.id === ws.shots.find((shot) => shot.id === shotId)?.selectedImageTakeId);
    expect(previous).toMatchObject({ shotId, isSelected: false, mediaSha256: frameSha });
    expect(current).toMatchObject({ shotId, isSelected: true, kind: "image" });
    expect(current!.mediaSha256).not.toBe(frameSha);

    const fetcher: typeof fetch = vi.fn(async () => makeSseResponse("unexpected"));
    const oauth = new OAuthManager(globalConfig, async () => undefined, fetcher);
    const director = new DirectorService(projects, globalConfig, oauth, fetcher);
    const snap = globalConfig.getSnapshot();
    // Approve the current text and route. Only the attached take is stale.
    const result = await director.runShotFeedbackAssist({
      projectId,
      shotId,
      feedback: "请看这张首帧",
      approvedContext: buildDirectorShotAssistantContext(ws, shotId),
      approvedConnection: buildDirectorShotAssistantConnection(snap),
      approvedRoute: snap.routing.script!,
      attachStillFrame: { takeId: take.id, mediaSha256: frameSha },
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("已确认的首帧已改变");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("wires completeChatGptResponsesStill into DirectorService.runShotFeedbackAssist when user explicitly attaches a verified still frame", async () => {
    const { projects, globalConfig, projectId, shotId, take, frameSha } = setupChatGptVisionHarness({ "gpt-5.4": "declared" });
    const receivedBodies: string[] = [];
    const fakeFetch: typeof fetch = vi.fn(async (_url, init) => {
      receivedBodies.push(String(init?.body ?? ""));
      return makeSseResponse(
        JSON.stringify({
          answer: "从静帧看主体偏暗，建议补一束暖色侧逆光突出人物轮廓。",
          proposal: {
            refinedVisualPrompt: "暖色侧逆光照亮林晚轮廓，书店木门玻璃微反光。",
            suggestedScale: "近景",
            suggestedCameraMove: "缓推",
            suggestedDurationSec: 4,
            actionBeats: ["推开木门", "侧身收伞"],
            keyBeat: true,
            keyBeatReason: "开场建立人物状态",
          },
        }),
      );
    });
    const oauth = new OAuthManager(globalConfig, async () => undefined, fakeFetch);
    const director = new DirectorService(projects, globalConfig, oauth, fakeFetch);
    const ws = projects.openProject(projectId);
    const snap = globalConfig.getSnapshot();

    // Tampered SHA must fail closed with 0 HTTP calls
    const badRes = await director.runShotFeedbackAssist({
      projectId,
      shotId,
      feedback: "请看图提修改建议",
      approvedContext: buildDirectorShotAssistantContext(ws, shotId),
      approvedConnection: buildDirectorShotAssistantConnection(snap),
      approvedRoute: snap.routing.script!,
      attachStillFrame: { takeId: take.id, mediaSha256: "0".repeat(64) },
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.message).toContain("哈希已变化");
    expect(receivedBodies).toHaveLength(0);

    // Verified SHA calls completeChatGptResponsesStill with input_image and returns separated answer + proposal
    const okRes = await director.runShotFeedbackAssist({
      projectId,
      shotId,
      feedback: "请看图分析光线并给出修改提案",
      approvedContext: buildDirectorShotAssistantContext(ws, shotId),
      approvedConnection: buildDirectorShotAssistantConnection(snap),
      approvedRoute: snap.routing.script!,
      attachStillFrame: { takeId: take.id, mediaSha256: frameSha },
    });
    expect(okRes.ok, okRes.message).toBe(true);
    expect(okRes.answer).toContain("暖色侧逆光");
    expect(okRes.proposal?.refinedVisualPrompt).toContain("林晚轮廓");
    expect(receivedBodies).toHaveLength(1);
    expect(receivedBodies[0]).toContain("input_image");
    expect(receivedBodies[0]).toContain("data:image/png;base64,");
  });
});
