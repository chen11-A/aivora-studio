// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AivoraDesktopApi } from "../../../shared/ipc-contract";
import { createBrowserPreviewApi } from "../../lib/browser-preview-api";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";
import { GeminiDirectorHandoff } from "./GeminiDirectorHandoff";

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
  await act(async () => {
    root.unmount();
  });
  host.remove();
  delete (window as Window & { aivora?: AivoraDesktopApi }).aivora;
  useAiGenerationStore.setState({
    directorProposal: null,
    directorProposalTarget: null,
    directorApplyError: null,
  });
});

function findButton(labelSubstring: string): HTMLButtonElement {
  const buttons = [...document.querySelectorAll("button")];
  const found = buttons.find((b) => b.textContent?.includes(labelSubstring));
  if (!found) throw new Error(`Button not found: ${labelSubstring}`);
  return found;
}

describe("GeminiDirectorHandoff modal (Antigravity auto-agent + cancel + web fallback)", () => {
  it("runs Antigravity director agent, supports live cancellation, and guards browser-preview mode", async () => {
    const baseApi = createBrowserPreviewApi();
    const demo = await baseApi.openDemoProject();
    useStudioStore.setState({
      workspace: demo,
      activeEpisodeId: demo.episodes[0]!.id,
      saveState: "saved",
    });

    // 1. Browser-preview mode honestly informs user that Antigravity requires desktop app
    const browserRes = await baseApi.proposeDirectorSplit({
      projectId: demo.project.id,
      episodeId: demo.episodes[0]!.id,
      antigravity: { kind: "run" },
    });
    expect(browserRes.ok).toBe(false);
    expect(browserRes.message).toContain("仅在桌面软件可用");

    // 2. Desktop IPC mock: test in-flight cancel button & non-destructive abort message
    let resolveRun!: (res: Awaited<ReturnType<AivoraDesktopApi["proposeDirectorSplit"]>>) => void;
    const proposeSpy = vi.fn((input: Parameters<AivoraDesktopApi["proposeDirectorSplit"]>[0]) => {
      if (input.antigravity?.kind === "cancel") {
        resolveRun({ ok: false, message: "已取消导演任务，当前镜头未改动。" });
        return Promise.resolve({ ok: true, message: "已请求取消，当前镜头未改动。" });
      }
      if (input.antigravity?.kind === "run") {
        return new Promise<Awaited<ReturnType<AivoraDesktopApi["proposeDirectorSplit"]>>>((r) => {
          resolveRun = r;
        });
      }
      return baseApi.proposeDirectorSplit(input);
    });

    (window as Window & { aivora?: AivoraDesktopApi }).aivora = {
      ...baseApi,
      proposeDirectorSplit: proposeSpy,
    };

    await act(async () => {
      root.render(
        <GeminiDirectorHandoff
          projectId={demo.project.id}
          episodeId={demo.episodes[0]!.id}
          disabled={false}
          softTargetShotsPerScene={10}
        />,
      );
    });

    await act(async () => {
      findButton("Google 账户拆镜（免 API）").click();
    });
    expect(findButton("开始 Antigravity 自动拆镜")).toBeTruthy();

    // Start agent -> shows running label & cancel button
    await act(async () => {
      findButton("开始 Antigravity 自动拆镜").click();
      await Promise.resolve();
    });
    expect(findButton("导演 Agent 执行中…")).toBeTruthy();
    expect(findButton("取消任务")).toBeTruthy();

    // Click cancel -> invokes antigravity: { kind: "cancel" } and renders alert without touching shots
    await act(async () => {
      findButton("取消任务").click();
    });
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("已取消导演任务");
    expect(alert?.className).toContain("text-[var(--accent-danger-text)]");
    expect(alert?.className).not.toContain("text-red-400");
    expect(proposeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ antigravity: { kind: "cancel" } }),
    );
  });

  it("renders styled input-field textareas when preparing Gemini web handoff", async () => {
    const baseApi = createBrowserPreviewApi();
    const demo = await baseApi.openDemoProject();
    useStudioStore.setState({
      workspace: demo,
      activeEpisodeId: demo.episodes[0]!.id,
      saveState: "saved",
    });
    (window as Window & { aivora?: AivoraDesktopApi }).aivora = {
      ...baseApi,
      openExternalUrl: vi.fn().mockResolvedValue({ ok: true }),
      proposeDirectorSplit: vi.fn().mockResolvedValue({
        ok: true,
        message: "ok",
        webHandoff: { ticket: "t1", prompt: "测试拆镜指令" },
      }),
    };

    await act(async () => {
      root.render(
        <GeminiDirectorHandoff
          projectId={demo.project.id}
          episodeId={demo.episodes[0]!.id}
          disabled={false}
          softTargetShotsPerScene={10}
        />,
      );
    });

    await act(async () => {
      findButton("Google 账户拆镜（免 API）").click();
    });
    await act(async () => {
      findButton("复制指令并打开 Gemini").click();
      await Promise.resolve();
    });
    const textareas = [...document.querySelectorAll("textarea")];
    expect(textareas).toHaveLength(2);
    for (const ta of textareas) {
      expect(ta.className).toContain("input-field");
      expect(ta.className).not.toContain("aivora-input");
    }
  });
});
