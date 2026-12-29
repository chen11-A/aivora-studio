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
  it("counts an actual upstream first frame even when no character or scene asset was injected", async () => {
    const plan = await setPlan("assets/tail.png", "assets/tail.png");
    plan.injectedRefs = [];
    plan.canRun = true;
    const image = { mediaPath: "assets/tail.png", label: "上镜出点", mime: "image/png" as const,
      mediaSha256: "fixture-only", role: "first_frame" as const, assetId: null };
    plan.visualInputs = { images: [image], video: false };
    await act(async () => useAiGenerationStore.setState({ pendingPlan: { ...plan } }));
    expect(document.body.textContent).toContain("1 张图片");
    expect(document.body.textContent).not.toContain("仅文字");
    expect(document.body.textContent).not.toContain("0 项");
    expect(document.body.textContent).not.toContain("按下方画面描述直接生成");
  });

  it("separates a written camera direction from images and from a motion-video attachment", async () => {
    const plan = await setPlan("", "");
    plan.visualInputs = { images: [], video: false, spatial: { text: true, image: false, motion: false } };
    plan.canRun = true;
    plan.promptPreview = "old draft";
    plan.lockedInput.finalPrompt = "指尖触碰后再抽出纸笺";
    await act(async () => useAiGenerationStore.setState({ pendingPlan: { ...plan } }));
    const summary = document.querySelector('[data-testid="planned-visual-inputs"]')!;
    expect(summary.textContent).toContain("仅文字");
    expect(summary.textContent).toContain("没有上传上一镜画面");
    expect(summary.textContent).toContain("机位与走位文字");
    expect(summary.textContent).toContain("不发送沙盘视频");
    expect(document.querySelector('[data-testid="locked-generation-prompt"]')?.textContent).toBe(plan.lockedInput.finalPrompt);
    expect(document.body.textContent).not.toContain("old draft");
  });

  it("labels an empty first-frame slot as text-to-video when there is no input image", async () => {
    await setPlan("", "");
    expect(document.body.textContent).toContain("文生视频");
    expect(document.body.textContent).toContain("无输入图");
    expect(document.body.textContent).not.toContain("首帧图生");
  });
  it("uses the actual planned payload, not a different confirmed take, and shows a local-only quote", async () => {
    const mock = vi.spyOn(getDesktopClient(), "mediaUrl").mockReturnValue("aivora-media://project/assets/locked.jpg");
    const plan = await setPlan("assets/locked.jpg", "assets/not-sent.jpg");
    const section = document.querySelector('[data-testid="confirm-video-primary-reference"]')!;
    expect(mock).toHaveBeenCalledWith(plan.projectId, plan.lockedInput.referenceMediaPath);
    const img = section.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("aivora-media://project/assets/locked.jpg");
    expect(section.textContent).toContain("备用参考图 · locked.jpg");
    expect(document.body.textContent).toContain("首帧图生");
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

it("requires explicit paid regeneration for this plan and never carries consent to another", async () => {
  const plan = await setPlan("", "");
  const repeat = { ...plan, canRun: true, priorSucceededJobId: "previous", planId: "first" };
  const original = useAiGenerationStore.getState().confirmRunPendingPlan;
  const confirm = vi.fn(async () => {});
  try {
    await act(async () => useAiGenerationStore.setState({ pendingPlan: repeat, confirmRunPendingPlan: confirm }));
    const run = () => document.querySelector<HTMLButtonElement>('[data-testid="confirm-run-job"]')!;
    const agree = () => document.querySelector<HTMLInputElement>('[data-testid="confirm-video-regenerate"]')!;
    expect(run().disabled).toBe(true);
    await act(async () => agree().click());
    expect(run().disabled).toBe(false);
    await act(async () => run().click());
    expect(confirm).toHaveBeenCalledWith("previous");
    await act(async () => useAiGenerationStore.setState({ pendingPlan: { ...repeat, planId: "second" } }));
    expect(agree().checked).toBe(false);
    expect(run().disabled).toBe(true);
  } finally {
    await act(async () => useAiGenerationStore.setState({ confirmRunPendingPlan: original }));
  }
});
