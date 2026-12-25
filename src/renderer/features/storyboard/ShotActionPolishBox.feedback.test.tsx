// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";
import { ShotActionPolishBox } from "./ShotActionPolishBox";

it("requires an explicit send after showing the route, unknown cost and text evidence", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = getDesktopClient();
  const ws = await client.openDemoProject();
  const center = await client.getModelCenter();
  const oldProposal = (await client.proposeActionPolish({ projectId: ws.project.id, shotId: ws.shots[0]!.id })).proposal!;
  vi.spyOn(client, "listShotFeedback").mockResolvedValue([{ id: "old", projectId: ws.project.id, shotId: ws.shots[0]!.id, episodeId: ws.shots[0]!.episodeId, text: "剪辑意见", episodeTimeSec: 1, sourceTimeSec: 1, expectedEpisodeDigest: "old", expectedTakeId: null, episodeDigest: "old", takeId: null, mediaSha256: null, previousShotId: null, nextShotId: null, createdAt: "2026-01-01" }]);
  vi.spyOn(client, "listShotFeedbackAiTurns").mockResolvedValue([{ id: "pure", projectId: ws.project.id, shotId: ws.shots[0]!.id, parentId: null, feedbackId: null, question: "信从哪里来？", answer: "证据不足，未知。", approvedContext: "old", approvedConnection: "old", approvedRoute: { source: "provider", sourceId: "example", modelId: "text-model" }, proposal: null, rawResponse: "模型原始回答", ledgerId: null, costStatus: "unknown", createdAt: "2026-01-01", acceptedAt: null }, { id: "turn1", projectId: ws.project.id, shotId: ws.shots[0]!.id, parentId: null, feedbackId: "old", question: "旧问题", approvedContext: "old", approvedConnection: "old", approvedRoute: { source: "provider", sourceId: "example", modelId: "text-model" }, proposal: oldProposal, rawResponse: "真实模型上轮文字", ledgerId: null, costStatus: "unknown", createdAt: "2026-01-01", acceptedAt: null }]);
  center.routing.script = { source: "provider", sourceId: "example", modelId: "text-model" };
  center.providers = [{ id: "example", name: "测试", protocol: "openai-chat", baseUrl: "https://example.test", models: ["text-model"], hasSecret: true, keyHint: null, enabled: true, lastTestOk: null, lastTestMessage: null, updatedAt: new Date().toISOString() }];
  const previousStudio = useStudioStore.getState();
  const previousAi = useAiGenerationStore.getState();
  const propose = vi.fn(async (_shotId: string, _input?: unknown) => undefined);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    act(() => {
      useStudioStore.setState({ workspace: ws, modelCenter: center });
      useAiGenerationStore.setState({ proposeActionPolish: propose, actionPolishProposal: null });
      root.render(<ShotActionPolishBox currentShot={ws.shots[0]!} />);
    });
    await act(async () => (host.querySelector('[data-testid="btn-action-polish"]') as HTMLButtonElement).click());
    expect(propose).not.toHaveBeenCalled();
    expect(host.textContent).toContain("AI 回答：证据不足，未知。");
    expect([...host.querySelectorAll("button")].filter((button) => button.textContent === "查看提案")).toHaveLength(1);
    expect(host.textContent).toContain("旧版本或选版不同，需复核");
    act(() => [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("剪辑意见"))!.click());
    expect(propose).not.toHaveBeenCalled();
    act(() => [...host.querySelectorAll("button")].find((button) => button.textContent === "继续此对话")!.click());
    expect(host.textContent).toContain("真实模型上轮文字");
    expect(propose).not.toHaveBeenCalled();
    expect(host.textContent).toContain("费用预估未知");
    expect(host.textContent).toContain("text-model");
    expect(host.textContent).toContain("不发送图片、视频或音频");
    expect(host.textContent).toContain("AI 看不到实际视频");
    expect([...host.querySelectorAll("pre")].some((item) => item.textContent?.includes(ws.shots[0]!.title))).toBe(true);
    const textarea = host.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "镜头停顿更久");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const send = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("确认发送并询问"))!;
    expect(send.disabled).toBe(false);
    act(() => send.click());
    expect(propose).toHaveBeenCalledOnce();
    expect(propose.mock.calls[0]![0]).toBe(ws.shots[0]!.id);
    expect(propose.mock.calls[0]![1]).toEqual(expect.objectContaining({ parentId: "turn1", approvedHistory: expect.stringContaining("真实模型上轮文字") }));
    act(() => useStudioStore.setState({ modelCenter: { ...center, providers: center.providers.map((provider) => ({ ...provider, hasSecret: false })) } }));
    expect(host.textContent).toContain("未配置或不可用");
    expect([...host.querySelectorAll("button")].some((button) => button.textContent?.includes("确认发送并询问"))).toBe(false);
  } finally {
    act(() => { root.unmount(); useStudioStore.setState(previousStudio); useAiGenerationStore.setState(previousAi); });
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
