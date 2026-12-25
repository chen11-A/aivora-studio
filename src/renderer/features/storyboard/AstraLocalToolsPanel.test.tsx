// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AstraToolSuggestionTurn } from "../../../shared/types/astra-local-tools";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { AstraLocalToolsPanel } from "./AstraLocalToolsPanel";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("AstraLocalToolsPanel (R46)", () => {
  it("shows description-only privacy boundary, requires per-tool consent, previews locally, adopts separately, and supports undo", async () => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const client = getDesktopClient();
    const ws = await client.openDemoProject();
    const prevState = useStudioStore.getState();
    const shot = ws.shots[0]!;

    const turn: AstraToolSuggestionTurn = {
      id: "turn_1",
      projectId: ws.project.id,
      shotId: shot.id,
      instruction: "试排裁切与调速",
      answer: "已按文字描述给出本地工具建议。",
      tools: [
        { kind: "preview_cut", trimInSec: 0.2, trimOutSec: 1.6 },
        { kind: "adjust_speed", playbackRate: 1.25 },
      ],
      rawResponse: JSON.stringify({
        answer: "已按文字描述给出本地工具建议。",
        localTools: [
          { kind: "preview_cut", trimInSec: 0.2, trimOutSec: 1.6 },
          { kind: "adjust_speed", playbackRate: 1.25 },
        ],
      }),
      approvedContext: "{}",
      outboundAudit: {
        accessMode: "description_only",
        visualConsentGranted: false,
        sentTextBytes: 120,
        sentImageCount: 0,
        sentVideoCount: 0,
        sentMediaSha256s: [],
        outboundNetworkUsed: false,
        modelLabel: "local-fake-text-model",
        note: "仅读取文字描述；发送图片 0 张，视频 0 段，无隐含出网。",
      },
      createdAt: "2026-12-25T10:00:00Z",
    };

    vi.spyOn(client, "listAstraLocalChanges").mockResolvedValue([]);
    const runSpy = vi.spyOn(client, "runAstraLocalTool").mockResolvedValue({
      kind: "preview_cut",
      mediaPath: ".cache/seam-previews/test.mp4",
      mediaKind: "video",
      diff: [
        {
          table: "shots",
          id: shot.id,
          fields: [{ field: "trim_in_sec", before: 0, after: 0.2 }],
        },
      ],
      text: "裁切前后差异",
      approvalId: "approval_1",
      accessMode: "description_only",
      message: "本地 FFmpeg 试排完成，未修改作品。",
    });
    const applySpy = vi
      .spyOn(client, "applyAstraLocalChange")
      .mockResolvedValue({ changeId: "chg_1", workspace: ws });
    const undoSpy = vi.spyOn(client, "undoAstraLocalChange").mockResolvedValue(ws);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        useStudioStore.setState({ workspace: ws, activeShotId: shot.id });
        root.render(<AstraLocalToolsPanel initialTurn={turn} />);
      });

      expect(host.textContent).toContain("图片外发 0");
      expect(host.textContent).toContain("视频外发 0");
      expect(host.textContent).toContain("文本模型看不到画面");
      expect(runSpy).not.toHaveBeenCalled();
      expect(applySpy).not.toHaveBeenCalled();

      // Per-tool consent click runs ONLY tool 0 with consentGranted: true
      const runBtn = host.querySelector<HTMLButtonElement>('[data-testid="btn-astra-run-tool-0"]')!;
      await act(async () => {
        runBtn.click();
      });
      expect(runSpy).toHaveBeenCalledWith({
        projectId: ws.project.id,
        shotId: shot.id,
        turnId: "turn_1",
        toolIndex: 0,
        consentGranted: true,
      });
      expect(host.querySelector("video")).toBeTruthy();
      expect(host.querySelector('[data-testid="astra-tool-diff"]')?.textContent).toContain("trim_in_sec");
      expect(applySpy).not.toHaveBeenCalled();

      // Separate author confirmation click adopts the change
      const applyBtn = host.querySelector<HTMLButtonElement>('[data-testid="btn-astra-apply-change"]')!;
      await act(async () => {
        applyBtn.click();
      });
      expect(applySpy).toHaveBeenCalledWith({
        projectId: ws.project.id,
        shotId: shot.id,
        turnId: "turn_1",
        approvalId: "approval_1",
      });

      // Undo button appears and invokes undoAstraLocalChange
      const undoBtn = host.querySelector<HTMLButtonElement>('[data-testid="btn-astra-undo-chg_1"]')!;
      expect(undoBtn).toBeTruthy();
      await act(async () => {
        undoBtn.click();
      });
      expect(undoSpy).toHaveBeenCalledWith({
        projectId: ws.project.id,
        turnId: "turn_1",
        changeId: "chg_1",
      });
    } finally {
      await act(async () => {
        root.unmount();
        useStudioStore.setState(prevState);
      });
      host.remove();
    }
  });
});
