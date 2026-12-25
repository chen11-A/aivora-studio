// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { AstraLocalToolsPanel } from "./AstraLocalToolsPanel";
import type { ShotFeedbackAiTurn } from "@shared/types/shot-feedback-ai";

it("requires the author to run the model suggestion and separately accept a local preview", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = getDesktopClient(), ws = await client.openDemoProject(), old = useStudioStore.getState(), shot = ws.shots[0]!;
  const turn: ShotFeedbackAiTurn = { id: "turn", projectId: ws.project.id, shotId: shot.id, parentId: null, feedbackId: null, question: "试排", approvedContext: "context", approvedConnection: "connection", approvedRoute: { source: "provider", sourceId: "offline", modelId: "text" }, proposal: null, answer: "画面未知", rawResponse: JSON.stringify({ answer: "画面未知", localTools: [{ kind: "preview_cut", trimInSec: 0.2, trimOutSec: 1.6 }] }), ledgerId: null, costStatus: "unknown", createdAt: "now", acceptedAt: null };
  vi.spyOn(client, "listAstraLocalChanges").mockResolvedValue([]);
  const run = vi.spyOn(client, "runAstraLocalTool").mockResolvedValue({ kind: "preview_cut", text: "裁切前后差异", mediaPath: ".cache/seam-previews/test.mp4", approvalId: "approval", message: "本地试排，未上传媒体" });
  const apply = vi.spyOn(client, "applyAstraLocalCut").mockResolvedValue({ changeId: "change", workspace: ws });
  vi.spyOn(client, "undoAstraLocalCut").mockResolvedValue(ws);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => { useStudioStore.setState({ workspace: ws, activeShotId: shot.id }); root.render(<AstraLocalToolsPanel turn={turn} />); });
    const button = (text: string) => [...host.querySelectorAll("button")].find((item) => item.textContent?.includes(text))!;
    expect(host.textContent).toContain("文本模型看不到画面"); expect(run).not.toHaveBeenCalled(); expect(apply).not.toHaveBeenCalled();
    await act(async () => button("允许：在隔离副本试排").click());
    expect(run).toHaveBeenCalledWith({ projectId: ws.project.id, shotId: shot.id, turnId: "turn", toolIndex: 0 });
    expect(host.querySelector("video")).toBeTruthy(); expect(host.textContent).toContain("裁切前后差异"); expect(apply).not.toHaveBeenCalled();
    await act(async () => button("确认采纳此裁切").click());
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ approvalId: "approval" })); expect(button("撤销本地工具裁切")).toBeTruthy();
  } finally { await act(async () => { root.unmount(); useStudioStore.setState(old); }); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});
