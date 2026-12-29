// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DirectorProposalInspectionResult } from "@shared/director-v33-types";
import type { DirectorProposal } from "@shared/types/jobs";
import { getDesktopClient } from "../../lib/desktop-client";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";
import { DirectorProposalModal } from "./DirectorProposalModal";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useAiGenerationStore.setState({
    directorProposal: null,
    directorProposalTarget: null,
    directorApplyError: null,
    directorLoading: false,
  });
  useStudioStore.setState({ workspace: null, activeEpisodeId: null, toast: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeBaseProposal(projectId: string, episodeId: string, episodeTitle: string): DirectorProposal {
  return {
    proposalId: "prop_v33_ui",
    targetProjectId: projectId,
    targetEpisodeId: episodeId,
    targetEpisodeTitle: episodeTitle,
    targetScriptSha256: "sha_script",
    targetDependencySha256: "sha_dep",
    sourceMode: "ai",
    providerSummary: "MockAI",
    assets: [{ kind: "character", name: "韩冬", description: "" }],
    scenes: [
      {
        title: "第一场 · 书店",
        summary: "测试场",
        shots: [
          {
            title: "镜 01 · 门口",
            scale: "中景",
            cameraMove: "固定",
            durationSec: 4,
            visualPrompt: "提案新画面",
            dialogue: "已经驶进东门。",
            speaker: "林晚",
            subtitle: "提案字幕",
            sourceExcerpt: "我亲眼看到",
            sourceSpan: { paragraphStart: 0, paragraphEnd: 0 },
            characters: ["林晚", "韩冬"],
            normalizationWarnings: ["景别：微距 → 中景（不支持原值）"],
          },
        ],
      },
    ],
  };
}

describe("DirectorProposalModal v3.3 author decision gates (R09 / R37 / R16 / R15)", () => {
  it("blocks adoption until all 3-way field conflicts, normalization confirmation, character disambiguation, and dialogue adaptation checks pass", async () => {
    const client = getDesktopClient();
    const ws = await client.openDemoProject();
    const ep = ws.episodes[0]!;
    const shot = ws.shots[0]!;
    const proposal = makeBaseProposal(ws.project.id, ep.id, ep.title);

    const inspectSpy = vi
      .spyOn(client, "directorInspectProposal")
      .mockImplementation(async ({ characterResolutions }) => {
        const hanRes = characterResolutions?.["韩冬"];
        const resolvedOk =
          hanRes?.action === "create_character" && hanRes.provenance.trim().length >= 2;
        const result: DirectorProposalInspectionResult = {
          ok: true,
          scriptChanged: false,
          merge: {
            dependencyChanged: true,
            hasTrustedBaseline: true,
            mergeError: null,
            conflicts: [
              {
                key: `${shot.id}:visualPrompt`,
                shotId: shot.id,
                shotTitle: shot.title,
                field: "visualPrompt",
                fieldLabel: "画面",
                baseline: "基线画面",
                current: "作者改画面",
                proposed: "提案新画面",
                baselineDisplay: "基线画面",
                currentDisplay: "作者改画面",
                proposedDisplay: "提案新画面",
                conflict: true,
              },
              {
                key: `${shot.id}:characters`,
                shotId: shot.id,
                shotTitle: shot.title,
                field: "characters",
                fieldLabel: "角色",
                baseline: ["林晚"],
                current: ["林晚", "沈砚"],
                proposed: ["林晚", "韩冬"],
                baselineDisplay: "林晚",
                currentDisplay: "林晚、沈砚",
                proposedDisplay: "林晚、韩冬",
                conflict: true,
              },
            ],
            preservedAuthorEdits: [],
          },
          normalizations: [
            {
              flatShotIndex: 0,
              sceneTitle: "第一场 · 书店",
              shotTitle: "镜 01 · 门口",
              fieldLabel: "景别",
              originalValue: "微距",
              replacementValue: "中景",
              reason: "不支持原值",
              raw: "景别：微距 → 中景（不支持原值）",
            },
          ],
          characterIssues: [
            {
              name: "韩冬",
              kind: "missing_provenance",
              reason: "角色「韩冬」未在原文中出现且非已有角色，缺少独立出处依据。",
              collidingAssets: [],
              availableCharacters: [{ id: "char_lin", name: "林晚" }],
              referencedInShotCount: 1,
              usedAsSpeaker: false,
            },
          ],
          characterValidationPassed: resolvedOk,
          characterValidationError: resolvedOk ? null : "请为「韩冬」完成消歧并填写出处。",
          dialogueStatus: {
            hasWrongSpeaker: false,
            hasAdaptationsNeedingApproval: true,
            hasInvalidatedApprovals: true,
            items: [
              {
                shotIndex: 0,
                shotId: shot.id,
                shotTitle: "镜 01 · 门口",
                paragraphIndex: 0,
                status: "invalidated",
                message: "跨镜拆句合并后与原文第 1 段不一致。",
                reason: "原批准对应的跨镜拆句组合已变化",
                approvedAt: "2026-12-24T10:00:00.000Z",
                isCrossShotSplit: true,
              },
            ],
          },
          message: "已完成检查",
        };
        return result;
      });

    const applySpy = vi.spyOn(client, "directorApplyProposalV33").mockResolvedValue({
      ok: true,
      workspace: ws,
      undoToken: "undo_new",
      message: "已写入分镜",
    });

    await act(async () => {
      useStudioStore.setState({ workspace: ws, activeEpisodeId: ep.id });
      useAiGenerationStore.setState({
        directorProposal: proposal,
        directorProposalTarget: { projectId: ws.project.id, episodeId: ep.id, episodeTitle: ep.title },
      });
      root.render(<DirectorProposalModal />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });

    const acceptBtn = () =>
      document.body.querySelector<HTMLButtonElement>('[data-testid="accept-director-proposal"]')!;

    // 1. All 4 gates visible and Accept button strictly DISABLED
    expect(document.body.querySelector('[data-testid="director-field-conflicts-panel"]')).not.toBeNull();
    expect(document.body.textContent).toContain("基线画面");
    expect(document.body.textContent).toContain("作者改画面");
    expect(document.body.textContent).toContain("提案新画面");
    expect(document.body.querySelector('[data-testid="director-normalizations-panel"]')).not.toBeNull();
    expect(document.body.textContent).toContain("微距");
    expect(document.body.querySelector('[data-testid="director-character-disambiguation-panel"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="director-dialogue-adaptation-panel"]')).not.toBeNull();
    expect(document.body.textContent).toContain("原改编批准已失效");
    expect(acceptBtn().disabled).toBe(true);

    // 2. Resolve R09 field conflicts
    await act(async () => {
      document.body
        .querySelector<HTMLInputElement>(`[data-testid="conflict-choice-keep-${shot.id}:visualPrompt"]`)!
        .click();
      document.body
        .querySelector<HTMLInputElement>(`[data-testid="conflict-choice-proposal-${shot.id}:characters"]`)!
        .click();
    });
    expect(acceptBtn().disabled).toBe(true);

    // 3. Check R37 normalization confirmation
    await act(async () => {
      document.body.querySelector<HTMLInputElement>('[data-testid="accept-normalizations"]')!.click();
    });
    expect(acceptBtn().disabled).toBe(true);

    // 4. Resolve R16 character disambiguation (create character with provenance) -> re-validates via inspectSpy
    await act(async () => {
      document.body.querySelector<HTMLInputElement>('[data-testid="disambig-action-create-韩冬"]')!.click();
    });
    const provInput = document.body.querySelector<HTMLInputElement>('[data-testid="disambig-provenance-韩冬"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        provInput,
        "作者分场笔记第2条",
      );
      provInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(inspectSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(document.body.querySelector('[data-testid="disambig-validation-status"]')?.textContent).toContain(
      "已通过",
    );
    expect(acceptBtn().disabled).toBe(true); // still waiting on R15 adaptation checkbox

    // 5. Check R15 dialogue adaptation confirmation -> Accept button now ENABLED!
    await act(async () => {
      document.body
        .querySelector<HTMLInputElement>('[data-testid="checkbox-allow-dialogue-adaptation"]')!
        .click();
    });
    expect(acceptBtn().disabled).toBe(false);

    // 6. Click Accept -> sends exact fieldChoices, allowNormalizations, allowDialogueAdaptation, characterResolutions!
    await act(async () => acceptBtn().click());
      expect(applySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: ws.project.id,
          episodeId: ep.id,
          allowNormalizations: true,
          allowDialogueAdaptation: true,
          shotFieldChoices: {
            [`${shot.id}:visualPrompt`]: "keep",
            [`${shot.id}:characters`]: "proposal",
          },
          characterResolutions: {
            韩冬: {
              action: "create_character",
              provenance: "作者分场笔记第2条",
              newName: undefined,
            },
          },
        }),
      );
    });

  it("R45 & R15: renders offline compact multi-turn proposal disclaimer and blocks wrong speaker regardless of adaptation checkbox", async () => {
    const client = getDesktopClient();
    const ws = await client.openDemoProject();
    const ep = ws.episodes[0]!;
    const offlineCompactProposal = {
      proposalId: "prop_offline_compact",
      targetProjectId: ws.project.id,
      targetEpisodeId: ep.id,
      targetEpisodeTitle: ep.title,
      targetScriptSha256: "sha_s",
      targetDependencySha256: "sha_d",
      sourceMode: "offline_preview" as const,
      providerSummary: "本地规则合镜候选（非 AI，镜头位置与表演需作者确认）",
      assets: [],
      scenes: [
        {
          title: "第一场 · 月台",
          summary: "四镜合镜候选",
          shots: [
            {
              title: "镜 01 · 站台对话",
              scale: "中景" as const,
              cameraMove: "固定" as const,
              durationSec: 6,
              visualPrompt: "同镜对白候选",
              dialogue: "你来了。\n刚到。",
              dialogueTurns: [
                { id: "turn_1", speaker: "林晚", speakerAssetId: null, text: "你来了。" },
                { id: "turn_2", speaker: "沈砚", speakerAssetId: null, text: "刚到。" },
              ],
              creativeRationale: "相邻两句合为一个固定中景候选",
              speaker: "林晚",
              subtitle: "你来了。\n刚到。",
              sourceExcerpt: "林晚：你来了。 / 沈砚：刚到。",
              sourceSpan: { paragraphStart: 0, paragraphEnd: 1 },
              characters: ["林晚", "沈砚"],
            },
          ],
        },
      ],
    } as unknown as DirectorProposal;

    vi.spyOn(client, "directorInspectProposal").mockResolvedValue({
      ok: true,
      scriptChanged: false,
      merge: {
        dependencyChanged: false,
        hasTrustedBaseline: true,
        mergeError: null,
        conflicts: [],
        preservedAuthorEdits: [],
      },
      normalizations: [],
      characterIssues: [],
      characterValidationPassed: true,
      characterValidationError: null,
      dialogueStatus: {
        hasWrongSpeaker: true,
        hasAdaptationsNeedingApproval: false,
        hasInvalidatedApprovals: false,
        items: [
          {
            shotIndex: 0,
            shotId: null,
            shotTitle: "镜 01 · 站台对话",
            paragraphIndex: 0,
            status: "wrong_speaker",
            message: "原文说话人为「林晚」，与镜头说话人不一致。",
          },
        ],
      },
      message: "ok",
    });

    await act(async () => {
      useStudioStore.setState({ workspace: ws, activeEpisodeId: ep.id });
      useAiGenerationStore.setState({
        directorProposal: offlineCompactProposal,
        directorProposalTarget: { projectId: ws.project.id, episodeId: ep.id, episodeTitle: ep.title },
      });
      root.render(<DirectorProposalModal />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });

    expect(document.body.querySelector('[data-testid="offline-proposal-disclaimer"]')?.textContent).toContain(
      "本地规则建议，非模型/观众评估",
    );
    expect(document.body.querySelector('[data-testid="shot-dialogue-turns-0"]')?.textContent).toContain(
      "林晚：你来了。",
    );
    expect(document.body.querySelector('[data-testid="shot-dialogue-turns-0"]')?.textContent).toContain(
      "沈砚：刚到。",
    );
    expect(document.body.textContent).toContain("原文第 1–2 段");
    expect(document.body.textContent).toContain("说话人错误（阻断）");
    expect(document.body.querySelector<HTMLButtonElement>('[data-testid="accept-director-proposal"]')!.disabled).toBe(
      true,
    );
  });
});
