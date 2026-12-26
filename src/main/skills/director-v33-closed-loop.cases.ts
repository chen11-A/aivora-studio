import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { buildDirectorShotAssistantContext } from "../../shared/director-assistant-context";
import {
  V33_DIRECTOR_IPC_CHANNELS,
  type V33DirectorDesktopApi,
} from "../../shared/types/v33-director-ipc";
import { OAuthManager } from "../auth/auth-manager";
import { registerV33DirectorIpcHandlers } from "../ipc/register-v33-director-ipc";
import { GenerationJobQueue } from "../jobs/job-queue";
import { buildGenerationPlan } from "../jobs/plan-builder";
import { createV33DirectorPlanExtensions } from "../jobs/v33-director-extensions";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { buildShotFeedbackContext } from "../storage/shot-feedback";
import { buildDirectorShotConnectionSummary } from "./director-feedback-assist";
import { parseDirectorProposalJson } from "./director-prompt";
import { DirectorService } from "./director-service";
import { stampDirectorProposalSnapshot } from "./proposal-snapshot";

export function createDirectorEnv(
  ipcHandlers: ReadonlyMap<string, (event: object, ...args: unknown[]) => unknown>,
  cleanups: Array<() => void>,
  fetcher?: typeof fetch,
) {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-v33-director-e2e-"));
  const projects = new ProjectStore(path.join(root, "ws"));
  const globalConfig = new GlobalConfigStore(path.join(root, "cfg"), {
    isAvailable: () => true,
    encryptToBase64: (plain: string) => Buffer.from(plain).toString("base64"),
    decryptFromBase64: (encoded: string) => Buffer.from(encoded, "base64").toString(),
  });
  const oauth = new OAuthManager(globalConfig, async () => undefined);
  const jobQueue = new GenerationJobQueue(projects, globalConfig, oauth, fetcher);
  const director = new DirectorService(projects, globalConfig, oauth, fetcher);
  cleanups.push(() => {
    projects.closeAll();
    globalConfig.close();
    rmSync(root, { recursive: true, force: true });
  });

  const fakeEvent = { sender: {}, senderFrame: {} };
  registerV33DirectorIpcHandlers({
    projects,
    globalConfig,
    jobQueue,
    director,
    getWindow: () => null,
    allowedRevealPaths: new Set(),
    assertAuthorized: () => undefined,
    fetcher,
  });

  const callIpc = async <K extends keyof V33DirectorDesktopApi>(
    channel: (typeof V33_DIRECTOR_IPC_CHANNELS)[keyof typeof V33_DIRECTOR_IPC_CHANNELS],
    ...args: unknown[]
  ) => {
    const fn = ipcHandlers.get(channel);
    if (!fn) throw new Error(`Missing handler: ${channel}`);
    return (await fn(fakeEvent, ...args)) as Awaited<ReturnType<V33DirectorDesktopApi[K]>>;
  };

  return { root, projects, globalConfig, director, callIpc };
}

export function registerSpeechAndAssistantCases(
  createEnv: (fetcher?: typeof fetch) => ReturnType<typeof createDirectorEnv>,
) {
  it("R15: detects cross-shot split negation drop, repeated dialogue verification, and approval invalidation across apply and speech plan", async () => {
    const { projects, globalConfig, callIpc } = createEnv();
    const ttsProv = globalConfig.saveProvider({
      name: "TTS",
      protocol: "openai-tts",
      baseUrl: "https://api.openai.com/v1",
      models: ["tts-1"],
      apiKey: "sk-test",
      enabled: true,
    });
    expect(globalConfig.saveProviderModelsIfUnchanged(
      globalConfig.getProviderCredentials(ttsProv.id, "catalog")!, ttsProv.models,
    )).toBe(true);
    globalConfig.updateRouting({
      script: null,
      image: null,
      video: null,
      tts: { source: "provider", sourceId: ttsProv.id, modelId: "tts-1" },
    });

    const script = [
      "林晚：我亲眼看到那辆蓝色卡车没有驶进东门，天亮以后我们一起作证。",
      "林晚：你听见了吗？",
      "沈砚：听见了。",
      "林晚：你听见了吗？",
    ].join("\n");
    const ws0 = projects.createProject({ name: "跨镜拆句与重复对白", aspectRatio: "16:9", initialScript: script });
    const projectId = ws0.project.id;
    const episodeId = ws0.episodes[0]!.id;
    projects.createAsset({ projectId, kind: "character", name: "林晚", voiceId: "nova" });
    projects.createAsset({ projectId, kind: "character", name: "沈砚", voiceId: "onyx" });
    const ws = projects.openProject(projectId);

    // Cross-shot split of paragraph 0 DROPS "没有" right across the split boundary!
    // Paragraph 1 & 3 are legitimate repeated dialogue ("你听见了吗？")
    const splitDropProposal = stampDirectorProposalSnapshot(
      ws,
      episodeId,
      parseDirectorProposalJson(
        JSON.stringify({
          scenes: [
            {
              title: "东门",
              shots: [
                {
                  sourceAnchor: "split_1",
                  title: "镜 01 · 拆句前半",
                  scale: "近景",
                  cameraMove: "固定",
                  durationSec: 4,
                  visualPrompt: "林晚陈述",
                  dialogue: "我亲眼看到那辆蓝色卡车",
                  speaker: "林晚",
                  subtitle: "",
                  sourceSpan: { paragraphStart: 0, paragraphEnd: 0 },
                  characters: ["林晚"],
                },
                {
                  sourceAnchor: "split_2",
                  title: "镜 02 · 拆句后半",
                  scale: "特写",
                  cameraMove: "固定",
                  durationSec: 4,
                  visualPrompt: "林晚特写",
                  dialogue: "驶进东门，天亮以后我们一起作证。",
                  speaker: "林晚",
                  subtitle: "",
                  sourceSpan: { paragraphStart: 0, paragraphEnd: 0 },
                  characters: ["林晚"],
                },
                {
                  sourceAnchor: "rep_1",
                  title: "镜 03 · 重复第一次",
                  scale: "近景",
                  cameraMove: "固定",
                  durationSec: 3,
                  visualPrompt: "林晚追问",
                  dialogue: "你听见了吗？",
                  speaker: "林晚",
                  subtitle: "",
                  sourceSpan: { paragraphStart: 1, paragraphEnd: 1 },
                  characters: ["林晚"],
                },
                {
                  sourceAnchor: "rep_2",
                  title: "镜 04 · 重复第二次",
                  scale: "近景",
                  cameraMove: "固定",
                  durationSec: 3,
                  visualPrompt: "林晚再次追问",
                  dialogue: "你听见了吗？",
                  speaker: "林晚",
                  subtitle: "",
                  sourceSpan: { paragraphStart: 3, paragraphEnd: 3 },
                  characters: ["林晚"],
                },
              ],
            },
          ],
        }),
        "MockAI",
      ),
    );

    // 1. Inspect flags cross-shot split drop AND verifies repeated dialogue!
    const inspect1 = await callIpc<"directorInspectProposal">(
      V33_DIRECTOR_IPC_CHANNELS.INSPECT_PROPOSAL,
      { projectId, episodeId, proposal: splitDropProposal },
    );
    expect(inspect1.dialogueStatus.hasAdaptationsNeedingApproval).toBe(true);
    expect(
      inspect1.dialogueStatus.items.some((i) => i.status === "needs_approval" && i.isCrossShotSplit),
    ).toBe(true);
    expect(
      inspect1.dialogueStatus.items.filter((i) => i.status === "repeated_verified" && i.isRepeatedDialogue),
    ).toHaveLength(2);

    // 2. Blocked without allowDialogueAdaptation
    const blocked = await callIpc<"directorApplyProposalV33">(
      V33_DIRECTOR_IPC_CHANNELS.APPLY_PROPOSAL,
      { projectId, episodeId, proposal: splitDropProposal, allowIncompleteEnding: true },
    );
    expect(blocked.ok).toBe(false);

    // 3. Approved with allowDialogueAdaptation -> succeeds and passes v33 PlanExtension!
    const approved = await callIpc<"directorApplyProposalV33">(
      V33_DIRECTOR_IPC_CHANNELS.APPLY_PROPOSAL,
      {
        projectId,
        episodeId,
        proposal: splitDropProposal,
        allowIncompleteEnding: true,
        allowDialogueAdaptation: true,
      },
    );
    expect(approved.ok, approved.message).toBe(true);

    const afterApply = projects.openProject(projectId);
    const shot1 = afterApply.shots.find((s) => s.title === "镜 01 · 拆句前半")!;
    const shot2 = afterApply.shots.find((s) => s.title === "镜 02 · 拆句后半")!;
    const v33Ext = createV33DirectorPlanExtensions();

    const approvedSpeechPlan = buildGenerationPlan({
      projects,
      globalConfig,
      activeInputHashes: new Set(),
      extensions: v33Ext,
      input: { projectId, shotId: shot1.id, kind: "speech" },
    });
    expect(approvedSpeechPlan.canRun, approvedSpeechPlan.blockingReason ?? "").toBe(true);

    // 4. Modify sibling split shot (shot2) -> invalidates split-sentence approval for shot1!
    projects.updateShot({
      projectId,
      shotId: shot2.id,
      dialogue: "已经驶进东门，我们明天作证。",
    });
    const staleSpeechPlan = buildGenerationPlan({
      projects,
      globalConfig,
      activeInputHashes: new Set(),
      extensions: v33Ext,
      input: { projectId, shotId: shot1.id, kind: "speech" },
    });
    expect(staleSpeechPlan.canRun).toBe(false);
    expect(staleSpeechPlan.blockingReason).toContain("失效");

    // 5. Re-inspecting a new proposal against modified shots surfaces invalidated approval status in modal!
    const afterSiblingEdit = projects.openProject(projectId);
    const updatedProposal = stampDirectorProposalSnapshot(
      afterSiblingEdit,
      episodeId,
      parseDirectorProposalJson(
        JSON.stringify({
          scenes: [
            {
              title: "东门",
              shots: [
                {
                  existingShotId: shot1.id,
                  sourceAnchor: "split_1",
                  title: "镜 01 · 拆句前半",
                  scale: "近景",
                  cameraMove: "固定",
                  durationSec: 4,
                  visualPrompt: "林晚陈述",
                  dialogue: "我亲眼看到那辆蓝色卡车",
                  speaker: "林晚",
                  subtitle: "",
                  sourceSpan: { paragraphStart: 0, paragraphEnd: 0 },
                  characters: ["林晚"],
                },
                {
                  existingShotId: shot2.id,
                  sourceAnchor: "split_2",
                  title: "镜 02 · 拆句后半",
                  scale: "特写",
                  cameraMove: "固定",
                  durationSec: 4,
                  visualPrompt: "林晚特写",
                  dialogue: "已经驶进东门，我们明天作证。",
                  speaker: "林晚",
                  subtitle: "",
                  sourceSpan: { paragraphStart: 0, paragraphEnd: 0 },
                  characters: ["林晚"],
                },
              ],
            },
          ],
        }),
        "MockAI",
      ),
    );
    const inspectInvalidated = await callIpc<"directorInspectProposal">(
      V33_DIRECTOR_IPC_CHANNELS.INSPECT_PROPOSAL,
      { projectId, episodeId, proposal: updatedProposal },
    );
    expect(inspectInvalidated.dialogueStatus.hasInvalidatedApprovals).toBe(true);
    expect(
      inspectInvalidated.dialogueStatus.items.some((i) => i.status === "invalidated" && i.isCrossShotSplit),
    ).toBe(true);
  });

  it("R57: strictly separates pure Q&A answers from optional proposals, enforces history/context integrity, and persists across reopen", async () => {
    const requests: string[] = [];
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
      requests.push(body.messages[1]!.content);
      if (requests.length === 1) {
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  answer: "文字证据未说明信件来源，属于未知，不能编造。",
                  proposal: null,
                }),
              },
            },
          ],
        });
      }
      if (requests.length === 2) {
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  answer: "已按要求放慢推镜并突出纸角细节。",
                  proposal: {
                    refinedVisualPrompt: "缓推近景，灯光落在书页夹层露出信角。",
                    suggestedScale: "近景",
                    suggestedCameraMove: "缓推",
                    suggestedDurationSec: 5,
                    actionBeats: ["起势停顿", "缓慢推近", "聚焦信角"],
                    keyBeat: true,
                    keyBeatReason: "核心道具信角揭示",
                  },
                }),
              },
            },
          ],
        });
      }
      return Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                answer: "这里保留纯文字回答，但提案字段故意缺损。",
                proposal: { refinedVisualPrompt: "" },
              }),
            },
          },
        ],
      });
    });

    const { projects, globalConfig, callIpc } = createEnv(fetcher as unknown as typeof fetch);
    const provider = globalConfig.saveProvider({
      name: "TestText",
      protocol: "openai-chat",
      baseUrl: "https://example.test",
      apiKey: "test-key",
      models: ["gpt-test"],
      enabled: true,
    });
    const route = { source: "provider" as const, sourceId: provider.id, modelId: "gpt-test" };
    expect(globalConfig.saveProviderModelsIfUnchanged(
      globalConfig.getProviderCredentials(provider.id, "catalog")!, provider.models,
    )).toBe(true);
    globalConfig.updateRouting({ script: route, image: null, video: null, tts: null });

    const created = projects.createProject({ name: "纯回答与提案分离", aspectRatio: "16:9" });
    const projectId = created.project.id;
    const shot = created.shots[0]!;
    const ws = projects.openProject(projectId);

    // Parity assertion: shared context builder === main storage context builder
    const sharedCtx = buildDirectorShotAssistantContext(ws, shot.id);
    const mainCtx = buildShotFeedbackContext(ws, shot.id);
    expect(sharedCtx).toBe(mainCtx);

    const conn = buildDirectorShotConnectionSummary(globalConfig.getSnapshot());

    // 1. Pure answer turn (proposal === null)
    const pureRes = await callIpc<"directorAskShotAssistantV33">(
      V33_DIRECTOR_IPC_CHANNELS.ASK_SHOT_ASSISTANT,
      {
        projectId,
        shotId: shot.id,
        feedback: "信是从哪里来的？",
        approvedContext: sharedCtx,
        approvedConnection: conn,
        approvedRoute: route,
      },
    );
    expect(pureRes.ok, pureRes.message).toBe(true);
    expect(pureRes.answer).toContain("未知");
    expect(pureRes.proposal).toBeUndefined();
    expect(pureRes.turnId).toBeTruthy();

    // Pure answer MUST NOT be accepted as a shot edit
    const acceptPure = await callIpc<"directorAcceptShotAssistantProposalV33">(
      V33_DIRECTOR_IPC_CHANNELS.ACCEPT_SHOT_ASSISTANT_PROPOSAL,
      { projectId, shotId: shot.id, turnId: pureRes.turnId! },
    );
    expect(acceptPure.ok).toBe(false);
    expect(acceptPure.message).toContain("没有可采纳的提案");

    // 2. Tampered history rejected BEFORE dispatch (fetcher still called only once)
    const tampered = await callIpc<"directorAskShotAssistantV33">(
      V33_DIRECTOR_IPC_CHANNELS.ASK_SHOT_ASSISTANT,
      {
        projectId,
        shotId: shot.id,
        feedback: "放慢节奏",
        parentId: pureRes.turnId!,
        approvedHistory: "伪造历史",
        approvedContext: sharedCtx,
        approvedConnection: conn,
        approvedRoute: route,
      },
    );
    expect(tampered.ok).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // 3. Valid follow-up with optional proposal
    const savedTurns1 = await callIpc<"directorListShotAssistantTurnsV33">(
      V33_DIRECTOR_IPC_CHANNELS.LIST_SHOT_ASSISTANT_TURNS,
      { projectId, shotId: shot.id },
    );
    expect(savedTurns1).toHaveLength(1);
    expect(savedTurns1[0]!.proposal).toBeNull();
    const validHistory = JSON.stringify(
      [{ question: savedTurns1[0]!.question, response: savedTurns1[0]!.rawResponse }],
      null,
      2,
    );

    const withProposal = await callIpc<"directorAskShotAssistantV33">(
      V33_DIRECTOR_IPC_CHANNELS.ASK_SHOT_ASSISTANT,
      {
        projectId,
        shotId: shot.id,
        feedback: "改成缓推突出信角",
        parentId: pureRes.turnId!,
        approvedHistory: validHistory,
        approvedContext: sharedCtx,
        approvedConnection: conn,
        approvedRoute: route,
      },
    );
    expect(withProposal.ok, withProposal.message).toBe(true);
    expect(withProposal.answer).toContain("放慢推镜");
    expect(withProposal.proposal?.refinedVisualPrompt).toContain("信角");

    // 4. Malformed proposal still preserves pure answer without offering adoption
    const badProp = await callIpc<"directorAskShotAssistantV33">(
      V33_DIRECTOR_IPC_CHANNELS.ASK_SHOT_ASSISTANT,
      {
        projectId,
        shotId: shot.id,
        feedback: "再分析一下",
        approvedContext: sharedCtx,
        approvedConnection: conn,
        approvedRoute: route,
      },
    );
    expect(badProp.ok, badProp.message).toBe(true);
    expect(badProp.answer).toContain("保留纯文字回答");
    expect(badProp.proposal).toBeUndefined();
    expect(badProp.message).toContain("无效");

    // 5. Explicit acceptance of Turn 2 updates shot and persists across reopen
    const accepted = await callIpc<"directorAcceptShotAssistantProposalV33">(
      V33_DIRECTOR_IPC_CHANNELS.ACCEPT_SHOT_ASSISTANT_PROPOSAL,
      { projectId, shotId: shot.id, turnId: withProposal.turnId! },
    );
    expect(accepted.ok, accepted.message).toBe(true);

    projects.closeAll();
    const reopenedShot = projects.openProject(projectId).shots.find((s) => s.id === shot.id)!;
    expect(reopenedShot.visualPrompt).toBe("缓推近景，灯光落在书页夹层露出信角。");
    expect(reopenedShot.durationSec).toBe(5);
    const reopenedTurns = await callIpc<"directorListShotAssistantTurnsV33">(
      V33_DIRECTOR_IPC_CHANNELS.LIST_SHOT_ASSISTANT_TURNS,
      { projectId, shotId: shot.id },
    );
    expect(reopenedTurns).toHaveLength(3);
    expect(reopenedTurns[0]!.proposal).toBeNull();
    expect(reopenedTurns[1]!.acceptedAt).toBeTruthy();
    expect(reopenedTurns[2]!.proposal).toBeNull();
  });
}
