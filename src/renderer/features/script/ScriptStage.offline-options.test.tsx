// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DirectorShotAssistantTurn } from "@shared/director-v33-types";
import { getDesktopClient } from "../../lib/desktop-client";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";
import { ScriptStage } from "./ScriptStage";

afterEach(() => {
  useStudioStore.setState({ workspace: null, activeEpisodeId: null, activeShotId: null, toast: null });
  useAiGenerationStore.setState({
    directorProposal: null,
    directorProposalTarget: null,
    directorSplitError: null,
    directorApplyError: null,
    directorUndoStatus: null,
    lastUndoToken: null,
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ScriptStage v3.3 entry points (R45 / R09 legacy undo migration / R57 assistant)", () => {
  it("R45: sends the chosen conservative/compact offline pacing option and displays non-model disclaimer", async () => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const client = getDesktopClient();
    const ws = await client.openDemoProject();
    const spy = vi
      .spyOn(client, "proposeDirectorSplit")
      .mockResolvedValue({ ok: false, message: "测试未发请求" });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        useStudioStore.setState({
          workspace: ws,
          activeEpisodeId: ws.episodes[0]!.id,
          activeStage: "script",
        });
        root.render(<ScriptStage />);
      });

      const compactBtn = host.querySelector<HTMLButtonElement>('[data-testid="run-offline-director-compact"]')!;
      const conservativeBtn = host.querySelector<HTMLButtonElement>('[data-testid="run-offline-director-split"]')!;
      expect(compactBtn.disabled).toBe(false);
      expect(conservativeBtn.disabled).toBe(false);

      await act(async () => compactBtn.click());
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "offline", offlineOption: "compact" }),
      );

      await act(async () => conservativeBtn.click());
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "offline", offlineOption: "conservative" }),
      );

      expect(host.textContent).toContain("本地节奏方案（保守 / 变化）");
      expect(host.textContent).toContain("本地规则建议，非模型/观众评估");
      expect(host.textContent).toContain("均非 AI");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("R09: renders legacy missing-snapshot warning and safely migrates to read-only archive card", async () => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const client = getDesktopClient();
    const ws = await client.openDemoProject();
    vi.spyOn(client, "getDirectorUndoState").mockResolvedValue({ undoToken: "undo_legacy_1" });
    vi.spyOn(client, "directorInspectUndoStatusV33").mockResolvedValue({
      status: "missing_snapshot",
      undoToken: "undo_legacy_1",
      canUndo: false,
      canMigrateToReadOnly: true,
      message: "检测到历史拆镜撤销记录缺失快照，无法安全自动还原。",
      readonlyArchive: null,
    });
    const migrateSpy = vi.spyOn(client, "directorMigrateLegacyUndoV33").mockResolvedValue({
      ok: true,
      message: "已生成只读归档",
      status: {
        status: "migrated_readonly",
        undoToken: "undo_legacy_1",
        canUndo: false,
        canMigrateToReadOnly: false,
        message: "已迁移为只读归档",
        readonlyArchive: {
          id: "ro_1",
          undoToken: "undo_legacy_1",
          sourceStatus: "missing_snapshot",
          reason: "旧记录缺快照，已冻结为只读归档。",
          migratedAt: "2026-12-25T18:00:00.000Z",
          sceneCount: 1,
          shotCount: 3,
          takeCount: 2,
        },
      },
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        useStudioStore.setState({
          workspace: ws,
          activeEpisodeId: ws.episodes[0]!.id,
          activeStage: "script",
        });
        root.render(<ScriptStage />);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });

      // Live undo button must NOT be shown; safe migration card MUST be shown
      expect(host.querySelector('[data-testid="btn-undo-director"]')).toBeNull();
      expect(host.querySelector('[data-testid="legacy-undo-migration-card"]')).not.toBeNull();

      const migrateBtn = host.querySelector<HTMLButtonElement>('[data-testid="btn-migrate-legacy-undo"]')!;
      await act(async () => migrateBtn.click());

      expect(migrateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: ws.project.id,
          episodeId: ws.episodes[0]!.id,
          undoToken: "undo_legacy_1",
        }),
      );
      expect(host.querySelector('[data-testid="readonly-undo-archive-card"]')).not.toBeNull();
      expect(host.textContent).toContain("只读归档");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("R57: separates pure answer turns (no accept button) from optional proposal turns inside DirectorAssistantPanel", async () => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const client = getDesktopClient();
    const ws = await client.openDemoProject();
    const targetShot = ws.shots[0]!;

    const turns: DirectorShotAssistantTurn[] = [
      {
        id: "turn_pure",
        projectId: ws.project.id,
        shotId: targetShot.id,
        parentId: null,
        feedbackId: null,
        question: "信件来源有交代吗？",
        approvedContext: "{}",
        approvedConnection: "provider:p1",
        approvedRoute: { source: "provider", sourceId: "p1", modelId: "gpt-test" },
        answer: "文字证据未说明信件来历，未知。",
        proposal: null,
        rawResponse: "raw1",
        ledgerId: null,
        costStatus: "unknown",
        createdAt: "2026-12-25T18:00:00.000Z",
        acceptedAt: null,
      },
      {
        id: "turn_with_prop",
        projectId: ws.project.id,
        shotId: targetShot.id,
        parentId: "turn_pure",
        feedbackId: null,
        question: "把镜头推慢一点",
        approvedContext: "{}",
        approvedConnection: "provider:p1",
        approvedRoute: { source: "provider", sourceId: "p1", modelId: "gpt-test" },
        answer: "建议改为缓推近景并延长至 5 秒。",
        proposal: {
          skillTrace: {
            skillId: "action-polish",
            skillName: "镜头问答与可选提案",
            skillVersion: "1.1.0",
            sourceMode: "ai",
            providerSummary: "test",
            inputRangeLabel: targetShot.title,
            outputSummary: "可选提案",
            warnings: [],
            executedAt: "2026-12-25T18:01:00.000Z",
          },
          shotId: targetShot.id,
          originalPrompt: targetShot.visualPrompt,
          refinedVisualPrompt: "缓推近景，灯光聚焦桌面信件。",
          suggestedScale: "近景",
          suggestedCameraMove: "缓推",
          suggestedDurationSec: 5,
          actionBeats: ["起势", "缓推", "定格"],
          keyBeat: true,
          keyBeatReason: "核心道具",
        },
        rawResponse: "raw2",
        ledgerId: null,
        costStatus: "unknown",
        createdAt: "2026-12-25T18:01:00.000Z",
        acceptedAt: null,
      },
    ];

    vi.spyOn(client, "directorListShotAssistantTurnsV33").mockResolvedValue(turns);
    vi.spyOn(client, "directorListShotAssistantAttemptsV33").mockResolvedValue([]);
    const acceptSpy = vi
      .spyOn(client, "directorAcceptShotAssistantProposalV33")
      .mockResolvedValue({ ok: true, workspace: ws, message: "已采纳可选提案" });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        useStudioStore.setState({
          workspace: ws,
          activeEpisodeId: ws.episodes[0]!.id,
          activeShotId: targetShot.id,
          activeStage: "script",
        });
        root.render(<ScriptStage />);
      });

      const toggle = host.querySelector<HTMLButtonElement>('[data-testid="toggle-director-assistant"]')!;
      await act(async () => toggle.click());
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });

      // Pure answer turn shows answer & "纯回答（无提案）" badge and ZERO proposal/accept buttons
      const pureTurnEl = host.querySelector('[data-testid="assistant-turn-turn_pure"]')!;
      expect(pureTurnEl.textContent).toContain("AI 回答：文字证据未说明信件来历，未知。");
      expect(pureTurnEl.textContent).toContain("纯回答（无提案）");
      expect(host.querySelector('[data-testid="btn-view-assistant-proposal-turn_pure"]')).toBeNull();
      expect(host.querySelector('[data-testid="btn-accept-assistant-proposal-turn_pure"]')).toBeNull();

      // Turn with optional proposal shows separate "查看提案" toggle, then explicit "确认采纳提案"
      const viewPropBtn = host.querySelector<HTMLButtonElement>(
        '[data-testid="btn-view-assistant-proposal-turn_with_prop"]',
      )!;
      expect(viewPropBtn).not.toBeNull();
      await act(async () => viewPropBtn.click());

      const proposalCard = host.querySelector('[data-testid="assistant-turn-proposal-turn_with_prop"]')!;
      expect(proposalCard.textContent).toContain("缓推近景，灯光聚焦桌面信件。");

      const acceptBtn = host.querySelector<HTMLButtonElement>(
        '[data-testid="btn-accept-assistant-proposal-turn_with_prop"]',
      )!;
      await act(async () => acceptBtn.click());
      expect(acceptSpy).toHaveBeenCalledWith({
        projectId: ws.project.id,
        shotId: targetShot.id,
        turnId: "turn_with_prop",
      });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
