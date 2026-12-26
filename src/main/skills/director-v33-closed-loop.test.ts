import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import { undoDirectorApplyInDb } from "./director-apply";
import { buildDirectorShotConnectionSummary } from "./director-feedback-assist";
import { parseDirectorProposalJson } from "./director-prompt";
import { saveDirectorProposalBaseline } from "./director-proposal-baseline";
import { DirectorService } from "./director-service";
import { stampDirectorProposalSnapshot } from "./proposal-snapshot";

const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: object, ...args: unknown[]) => unknown>(),
);
vi.mock("electron", () => ({
  app: { once: vi.fn(), on: vi.fn(), getPath: vi.fn(() => tmpdir()) },
  ipcMain: {
    handle: (name: string, fn: (event: object, ...args: unknown[]) => unknown) =>
      ipcHandlers.set(name, fn),
    removeHandler: (name: string) => ipcHandlers.delete(name),
  },
}));

const cleanups: Array<() => void> = [];
afterEach(() => {
  ipcHandlers.clear();
  while (cleanups.length) cleanups.pop()!();
});

function createEnv(fetcher?: typeof fetch) {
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

describe("v3.3 Director closed-loop (R09 / R37 / R16 / R15 / R57)", () => {
  it("R09: detects and applies author field-level 3-way choices across all 9 fields including characters, with undo and reopen verification", async () => {
    const { projects, callIpc } = createEnv();
    const initialScript = "林晚：你来了。\n沈砚点头。";
    const ws0 = projects.createProject({ name: "九字段冲突", aspectRatio: "16:9", initialScript });
    const projectId = ws0.project.id;
    const episodeId = ws0.episodes[0]!.id;
    const shotId = ws0.shots[0]!.id;

    const charLin = projects.createAsset({ projectId, kind: "character", name: "林晚" });
    const charShen = projects.createAsset({ projectId, kind: "character", name: "沈砚" });
    projects.createAsset({ projectId, kind: "character", name: "顾舟" });
    projects.updateShot({
      projectId,
      shotId,
      title: "基线标题",
      scale: "中景",
      cameraMove: "固定",
      durationSec: 4,
      visualPrompt: "基线画面",
      dialogue: "你来了。",
      speaker: "林晚",
      speakerAssetId: charLin.id,
      speakerStatus: "confirmed",
      subtitle: "基线字幕",
      sourceSpan: { paragraphStart: 0, paragraphEnd: 0 },
      characterAssetIds: [charLin.id],
    });

    const baselineWs = projects.openProject(projectId);
    const proposal = stampDirectorProposalSnapshot(
      baselineWs,
      episodeId,
      parseDirectorProposalJson(
        JSON.stringify({
          scenes: [
            {
              title: "第一场",
              summary: "会面",
              shots: [
                {
                  existingShotId: shotId,
                  title: "提案标题",
                  scale: "特写",
                  cameraMove: "缓推",
                  durationSec: 6,
                  visualPrompt: "提案画面",
                  dialogue: "你来了。",
                  speaker: "林晚",
                  subtitle: "提案字幕",
                  sourceSpan: { paragraphStart: 0, paragraphEnd: 0 },
                  characters: ["林晚", "顾舟"],
                },
              ],
            },
          ],
        }),
        "MockAI",
      ),
    );
    saveDirectorProposalBaseline(projects, baselineWs, proposal);

    // Author modifies multiple fields AFTER proposal baseline was captured
    projects.updateShot({
      projectId,
      shotId,
      title: "作者标题",
      scale: "近景",
      cameraMove: "跟拍",
      durationSec: 5,
      visualPrompt: "作者画面",
      subtitle: "作者字幕",
      characterAssetIds: [charLin.id, charShen.id],
    });

    // 1. Inspect via v33 IPC exposes all 7 conflicting fields with 3 values each
    const inspected = await callIpc<"directorInspectProposal">(
      V33_DIRECTOR_IPC_CHANNELS.INSPECT_PROPOSAL,
      { projectId, episodeId, proposal },
    );
    expect(inspected.ok).toBe(true);
    expect(inspected.merge.dependencyChanged).toBe(true);
    expect(inspected.merge.hasTrustedBaseline).toBe(true);
    const conflictFields = inspected.merge.conflicts.map((c) => c.field);
    expect(conflictFields).toEqual(
      expect.arrayContaining([
        "title",
        "scale",
        "cameraMove",
        "durationSec",
        "visualPrompt",
        "subtitle",
        "characters",
      ]),
    );
    const charConflict = inspected.merge.conflicts.find((c) => c.field === "characters")!;
    expect(charConflict.baselineDisplay).toBe("林晚");
    expect(charConflict.currentDisplay).toBe("林晚、沈砚");
    expect(charConflict.proposedDisplay).toBe("林晚、顾舟");

    // 2. Partial/missing field choices MUST be rejected without mutating DB
    const partialRejected = await callIpc<"directorApplyProposalV33">(
      V33_DIRECTOR_IPC_CHANNELS.APPLY_PROPOSAL,
      {
        projectId,
        episodeId,
        proposal,
        allowIncompleteEnding: true,
        shotFieldChoices: { [`${shotId}:title`]: "keep" },
      },
    );
    expect(partialRejected.ok).toBe(false);
    expect(projects.openProject(projectId).shots.find((s) => s.id === shotId)?.title).toBe("作者标题");

    // 3. Full per-field author choices (mix of keep & proposal) succeed cleanly
    const choices: Record<string, "keep" | "proposal"> = {
      [`${shotId}:title`]: "keep",
      [`${shotId}:scale`]: "proposal",
      [`${shotId}:cameraMove`]: "keep",
      [`${shotId}:durationSec`]: "proposal",
      [`${shotId}:visualPrompt`]: "keep",
      [`${shotId}:subtitle`]: "proposal",
      [`${shotId}:characters`]: "keep",
    };
    const applied = await callIpc<"directorApplyProposalV33">(
      V33_DIRECTOR_IPC_CHANNELS.APPLY_PROPOSAL,
      {
        projectId,
        episodeId,
        proposal,
        allowIncompleteEnding: true,
        shotFieldChoices: choices,
      },
    );
    expect(applied.ok, applied.message).toBe(true);
    expect(applied.undoToken).toBeTruthy();

    // 4. Reopen project and verify exact per-field result
    projects.closeAll();
    const reopened = projects.openProject(projectId);
    const mergedShot = reopened.shots.find((s) => s.id === shotId)!;
    expect(mergedShot.title).toBe("作者标题");
    expect(mergedShot.scale).toBe("特写");
    expect(mergedShot.cameraMove).toBe("跟拍");
    expect(mergedShot.durationSec).toBe(6);
    expect(mergedShot.visualPrompt).toBe("作者画面");
    expect(mergedShot.subtitle).toBe("提案字幕");
    expect(mergedShot.characterAssetIds).toEqual([charLin.id, charShen.id]);

    // 5. Undo + reopen restores exact pre-apply author edits
    const undone = undoDirectorApplyInDb(projects, { projectId, undoToken: applied.undoToken! });
    expect(undone.ok, undone.message).toBe(true);
    projects.closeAll();
    const afterUndo = projects.openProject(projectId).shots.find((s) => s.id === shotId)!;
    expect(afterUndo.scale).toBe("近景");
    expect(afterUndo.durationSec).toBe(5);
    expect(afterUndo.subtitle).toBe("作者字幕");
    expect(afterUndo.characterAssetIds).toEqual([charLin.id, charShen.id]);
  });

  it("R09: detects and applies author 3-way choices for dialogue and speaker fields too", async () => {
    const { projects, callIpc } = createEnv();
    const ws0 = projects.createProject({
      name: "对白与说话人冲突",
      aspectRatio: "16:9",
      initialScript: "雨夜书店。\n林晚与沈砚相对而坐。",
    });
    const projectId = ws0.project.id;
    const episodeId = ws0.episodes[0]!.id;
    const shotId = ws0.shots[0]!.id;
    const charLin = projects.createAsset({ projectId, kind: "character", name: "林晚" });
    const charShen = projects.createAsset({ projectId, kind: "character", name: "沈砚" });

    projects.updateShot({
      projectId,
      shotId,
      dialogue: "基线对白",
      speaker: "林晚",
      speakerAssetId: charLin.id,
      speakerStatus: "confirmed",
    });
    const baselineWs = projects.openProject(projectId);
    const proposal = stampDirectorProposalSnapshot(
      baselineWs,
      episodeId,
      parseDirectorProposalJson(
        JSON.stringify({
          scenes: [
            {
              title: "第一场",
              shots: [
                {
                  existingShotId: shotId,
                  title: baselineWs.shots[0]!.title,
                  scale: baselineWs.shots[0]!.scale,
                  cameraMove: baselineWs.shots[0]!.cameraMove,
                  durationSec: baselineWs.shots[0]!.durationSec,
                  visualPrompt: baselineWs.shots[0]!.visualPrompt,
                  dialogue: "提案对白",
                  speaker: "沈砚",
                  subtitle: "",
                  characters: ["沈砚"],
                },
              ],
            },
          ],
        }),
        "MockAI",
      ),
    );
    saveDirectorProposalBaseline(projects, baselineWs, proposal);

    // Author edits both dialogue and speaker after baseline
    projects.updateShot({
      projectId,
      shotId,
      dialogue: "作者手改对白",
      speaker: "旁白",
      speakerAssetId: null,
      speakerStatus: "confirmed",
    });

    const inspected = await callIpc<"directorInspectProposal">(
      V33_DIRECTOR_IPC_CHANNELS.INSPECT_PROPOSAL,
      { projectId, episodeId, proposal },
    );
    expect(inspected.merge.conflicts.map((c) => c.field)).toEqual(
      expect.arrayContaining(["dialogue", "speaker"]),
    );

    const applied = await callIpc<"directorApplyProposalV33">(
      V33_DIRECTOR_IPC_CHANNELS.APPLY_PROPOSAL,
      {
        projectId,
        episodeId,
        proposal,
        allowIncompleteEnding: true,
        shotFieldChoices: {
          [`${shotId}:dialogue`]: "keep",
          [`${shotId}:speaker`]: "proposal",
          [`${shotId}:characters`]: "proposal",
        },
      },
    );
    expect(applied.ok, applied.message).toBe(true);
    const mergedShot = applied.workspace!.shots.find((s) => s.id === shotId)!;
    expect(mergedShot.dialogue).toBe("作者手改对白");
    expect(mergedShot.speaker).toBe("沈砚");
    expect(mergedShot.speakerAssetId).toBe(charShen.id);
  });

  it("R37: surfaces structured normalization diffs and blocks apply via v33 IPC until allowNormalizations is confirmed", async () => {
    const { projects, callIpc } = createEnv();
    const ws = projects.createProject({ name: "规范化", aspectRatio: "16:9", initialScript: "手上的信。" });
    const projectId = ws.project.id;
    const episodeId = ws.episodes[0]!.id;
    const proposal = stampDirectorProposalSnapshot(
      ws,
      episodeId,
      parseDirectorProposalJson(
        JSON.stringify({
          scenes: [
            {
              title: "书桌",
              shots: [
                {
                  title: "镜 01 · 信封",
                  scale: "微距",
                  cameraMove: "环绕",
                  durationSec: 2.5,
                  visualPrompt: "手上的信。",
                  dialogue: "",
                  speaker: "",
                  subtitle: "",
                  characters: [],
                },
              ],
            },
          ],
        }),
        "MockAI",
      ),
    );

    const inspected = await callIpc<"directorInspectProposal">(
      V33_DIRECTOR_IPC_CHANNELS.INSPECT_PROPOSAL,
      { projectId, episodeId, proposal },
    );
    expect(inspected.normalizations).toHaveLength(3);
    expect(inspected.normalizations[0]).toMatchObject({
      fieldLabel: "景别",
      originalValue: "微距",
      replacementValue: "中景",
    });

    const blocked = await callIpc<"directorApplyProposalV33">(
      V33_DIRECTOR_IPC_CHANNELS.APPLY_PROPOSAL,
      { projectId, episodeId, proposal, allowIncompleteEnding: true },
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.message).toContain("原值和替代值");

    const accepted = await callIpc<"directorApplyProposalV33">(
      V33_DIRECTOR_IPC_CHANNELS.APPLY_PROPOSAL,
      {
        projectId,
        episodeId,
        proposal,
        allowIncompleteEnding: true,
        allowNormalizations: true,
      },
    );
    expect(accepted.ok, accepted.message).toBe(true);
    expect(accepted.workspace?.shots.find((s) => s.title === "镜 01 · 信封")?.scale).toBe("中景");
  });

  it.each(["bind_existing", "create_character", "reclassify_prop", "reclassify_scene", "remove"] as const)(
    "R16: author disambiguation (%s) re-validates and writes strictly typed assets",
    async (actionCase) => {
      const { projects, callIpc } = createEnv();
      const ws0 = projects.createProject({
        name: `消歧-${actionCase}`,
        aspectRatio: "16:9",
        initialScript: "林晚站在书店门口。",
      });
      const projectId = ws0.project.id;
      const episodeId = ws0.episodes[0]!.id;
      const realChar = projects.createAsset({ projectId, kind: "character", name: "林晚" });
      projects.createAsset({ projectId, kind: "prop", name: "青玉" });
      const before = projects.openProject(projectId);

      const proposal = stampDirectorProposalSnapshot(
        before,
        episodeId,
        parseDirectorProposalJson(
          JSON.stringify({
            assets: [
              { kind: "character", name: "青玉", description: "疑似碰撞项" },
              { kind: "character", name: "韩冬", description: "缺少原文依据" },
            ],
            scenes: [
              {
                title: "书店门口",
                shots: [
                  {
                    title: "镜 01 · 门口",
                    scale: "中景",
                    cameraMove: "固定",
                    durationSec: 4,
                    visualPrompt: "林晚站在书店门口。",
                    dialogue: "",
                    speaker: "",
                    subtitle: "",
                    characters: ["林晚", "青玉", "韩冬"],
                  },
                ],
              },
            ],
          }),
          "MockAI",
        ),
      );

      // Initially blocked with 2 issues
      const initialInspect = await callIpc<"directorInspectProposal">(
        V33_DIRECTOR_IPC_CHANNELS.INSPECT_PROPOSAL,
        { projectId, episodeId, proposal },
      );
      expect(initialInspect.characterIssues.map((i) => i.name)).toEqual(
        expect.arrayContaining(["青玉", "韩冬"]),
      );
      expect(initialInspect.characterValidationPassed).toBe(false);

      const blockedApply = await callIpc<"directorApplyProposalV33">(
        V33_DIRECTOR_IPC_CHANNELS.APPLY_PROPOSAL,
        { projectId, episodeId, proposal, allowIncompleteEnding: true },
      );
      expect(blockedApply.ok).toBe(false);

      // Build resolution map based on actionCase
      const resolutions =
        actionCase === "bind_existing"
          ? {
              青玉: { action: "bind_existing" as const, targetAssetId: realChar.id },
              韩冬: { action: "bind_existing" as const, targetAssetId: realChar.id },
            }
          : actionCase === "create_character"
            ? {
                青玉: {
                  action: "create_character" as const,
                  provenance: "作者确认青玉为书店老板角色名，非同名玉佩道具",
                  newName: "青玉掌柜",
                },
                韩冬: {
                  action: "create_character" as const,
                  provenance: "第1集隐藏旁观者，出自作者分场手记",
                },
              }
            : actionCase === "reclassify_prop"
              ? {
                  青玉: { action: "reclassify" as const, targetKind: "prop" as const },
                  韩冬: { action: "remove" as const },
                }
              : actionCase === "reclassify_scene"
                ? {
                    青玉: { action: "reclassify" as const, targetKind: "scene" as const },
                    韩冬: { action: "remove" as const },
                  }
                : {
                    青玉: { action: "remove" as const },
                    韩冬: { action: "remove" as const },
                  };

      // Empty provenance for create_character must fail validation
      if (actionCase === "create_character") {
        const badProv = await callIpc<"directorInspectProposal">(
          V33_DIRECTOR_IPC_CHANNELS.INSPECT_PROPOSAL,
          {
            projectId,
            episodeId,
            proposal,
            characterResolutions: {
              青玉: { action: "create_character", provenance: " " },
              韩冬: { action: "remove" },
            },
          },
        );
        expect(badProv.characterValidationPassed).toBe(false);
      }

      const revalidated = await callIpc<"directorInspectProposal">(
        V33_DIRECTOR_IPC_CHANNELS.INSPECT_PROPOSAL,
        { projectId, episodeId, proposal, characterResolutions: resolutions },
      );
      expect(revalidated.characterValidationPassed, revalidated.characterValidationError ?? "").toBe(true);

      const applied = await callIpc<"directorApplyProposalV33">(
        V33_DIRECTOR_IPC_CHANNELS.APPLY_PROPOSAL,
        {
          projectId,
          episodeId,
          proposal,
          allowIncompleteEnding: true,
          characterResolutions: resolutions,
        },
      );
      expect(applied.ok, applied.message).toBe(true);

      projects.closeAll();
      const reopened = projects.openProject(projectId);
      const shot = reopened.shots.find((s) => s.title === "镜 01 · 门口")!;
      // Every characterAssetId MUST strictly reference kind === "character"
      expect(
        shot.characterAssetIds.every((id) =>
          reopened.assets.some((a) => a.id === id && a.kind === "character"),
        ),
      ).toBe(true);

      if (actionCase === "create_character") {
        const han = reopened.assets.find((a) => a.kind === "character" && a.name === "韩冬");
        const qing = reopened.assets.find((a) => a.kind === "character" && a.name === "青玉掌柜");
        expect(han?.description).toContain("作者分场手记");
        expect(qing?.description).toContain("书店老板");
        const provRows = projects.withProjectDb(projectId, (db) =>
          db.all<{ character_name: string; provenance: string }>(
            `SELECT character_name, provenance FROM director_character_provenance WHERE project_id = ?`,
            projectId,
          ),
        );
        expect(provRows.length).toBe(2);
      } else if (actionCase === "reclassify_prop") {
        const propAsset = reopened.assets.find((a) => a.kind === "prop" && a.name === "青玉")!;
        expect(shot.propAssetIds).toContain(propAsset.id);
        expect(reopened.assets.some((a) => a.kind === "character" && a.name === "青玉")).toBe(false);
        expect(reopened.assets.some((a) => a.name === "韩冬")).toBe(false);
      } else if (actionCase === "reclassify_scene") {
        expect(reopened.assets.some((a) => a.kind === "scene" && a.name === "青玉")).toBe(true);
        expect(reopened.assets.some((a) => a.kind === "character" && a.name === "青玉")).toBe(false);
      } else if (actionCase === "remove") {
        expect(shot.characterAssetIds).toEqual([realChar.id]);
        expect(reopened.assets.some((a) => a.name === "韩冬")).toBe(false);
      }
    },
  );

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
});
