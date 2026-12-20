// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPreviewGenerationPlan } from "../lib/browser-preview-story";
import { getDesktopClient } from "../lib/desktop-client";
import { useAiGenerationStore } from "../store/useAiGenerationStore";
import { ConfirmJobModal } from "./ConfirmJobModal";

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
  useAiGenerationStore.setState({ pendingPlan: null });
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function setPlan(lockedPath: string, confirmedPath: string) {
  const ws = await getDesktopClient().openDemoProject();
  const plan = buildPreviewGenerationPlan(ws, { projectId: ws.project.id, shotId: ws.shots[0]!.id, kind: "video" });
  plan.videoGenMode = "first_frame";
  plan.firstFramePath = confirmedPath;
  plan.lockedInput.referenceMediaPath = lockedPath;
  plan.upstreamDurationNote = "Gemini 请求 8 秒 · 剪辑计划 8 秒 · 本地预估 $1.12；不代表实际扣费或赠金额度资格";
  useAiGenerationStore.setState({ pendingPlan: plan });
  await act(async () => root.render(<ConfirmJobModal />));
  return plan;
}

describe("locked image in video confirmation", () => {
  it("uses the actual planned payload, not a different confirmed take, and shows a local-only quote", async () => {
    const mock = vi.spyOn(getDesktopClient(), "mediaUrl").mockReturnValue("aivora-media://project/assets/locked.jpg");
    const plan = await setPlan("assets/locked.jpg", "assets/not-sent.jpg");
    const section = document.querySelector('[data-testid="confirm-video-primary-reference"]')!;
    expect(mock).toHaveBeenCalledWith(plan.projectId, plan.lockedInput.referenceMediaPath);
    const img = section.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("aivora-media://project/assets/locked.jpg");
    expect(section.textContent).toContain("备用参考图 · locked.jpg");
    expect(section.textContent).not.toContain("not-sent.jpg");
    expect(document.body.textContent).toContain("本地预估 $1.12");
    expect(document.body.textContent).toContain("不代表实际扣费或赠金额度资格");

    await act(async () => img.dispatchEvent(new Event("error")));
    expect(section.querySelector("img")).toBeNull();
    expect(section.textContent).toContain("预览不可用");
    expect(section.textContent).toContain("locked.jpg");
  });

  it("does not request absolute paths even when the plan carries one", async () => {
    const mock = vi.spyOn(getDesktopClient(), "mediaUrl");
    await setPlan("/private/locked.jpg", "/private/locked.jpg");
    const section = document.querySelector('[data-testid="confirm-video-primary-reference"]')!;
    expect(mock).not.toHaveBeenCalled();
    expect(section.querySelector("img")).toBeNull();
    expect(section.textContent).toContain("预览不可用");
    expect(section.textContent).not.toContain("/private/");
  });
});
