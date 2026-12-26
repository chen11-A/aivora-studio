// @vitest-environment happy-dom
import * as React from "react";
import { markPerformanceSheetDraftDirty } from "../features/storyboard/performance-sheet-draft-state";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GenerationPlan } from "@shared/types/jobs";
import { buildPreviewGenerationPlan } from "../lib/browser-preview-story";
import { getDesktopClient } from "../lib/desktop-client";
import { useAiGenerationStore } from "../store/useAiGenerationStore";
import { useStudioStore } from "../store/useStudioStore";
import { ConfirmJobModal } from "./ConfirmJobModal";

let root: Root;
let host: HTMLDivElement;
let plan: GenerationPlan;
const client = getDesktopClient();
const button = (id = "export-flow-shot") => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
const paid = vi.fn();
const original = useAiGenerationStore.getState().confirmRunPendingPlan;
const response = {
  ok: true, outputDir: "fixture-dir", message: "done",
  nativeVideo: { promptFile: "prompt.txt", manifestFile: "manifest.json", firstFrameFile: null,
    promptSha256: "fixture", spatialUse: "text" as const },
};

beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const workspace = await client.openDemoProject();
  const shot = workspace.shots[0]!;
  useStudioStore.setState({ workspace, activeEpisodeId: shot.episodeId, activeShotId: shot.id, saveState: "saved" });
  plan = buildPreviewGenerationPlan(workspace, { projectId: workspace.project.id, shotId: shot.id, kind: "video" });
  Object.assign(plan, { protocol: "gemini-official", modelId: "gemini-omni-1.2-flash", canRun: true,
    blockingReason: null, videoGenMode: "first_frame", promptPreview: "stale preview",
    visualInputs: { images: [], video: false, spatial: { text: true, image: false, motion: false } } });
  plan.lockedInput.videoGenMode = "first_frame";
  plan.lockedInput.finalPrompt = "已锁定\n机位与动作。";
  useAiGenerationStore.setState({ pendingPlan: plan, confirmRunPendingPlan: paid });
  await act(async () => root.render(<ConfirmJobModal />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useAiGenerationStore.setState({ pendingPlan: null, confirmRunPendingPlan: original });
  useStudioStore.setState({ workspace: null, activeEpisodeId: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(paid).not.toHaveBeenCalled();
});

it("hands off the locked plan without a directory, paid consent or an automatic submission", async () => {
  const save = vi.spyOn(client, "exportExternalShotPack").mockResolvedValue(response);
  await act(async () => useAiGenerationStore.setState({ pendingPlan: { ...plan, priorSucceededJobId: "old" } }));
  expect(button("confirm-run-job")!.disabled).toBe(true);
  expect(document.querySelector('[data-testid="locked-generation-prompt"]')?.textContent).toBe(plan.lockedInput.finalPrompt);
  expect(document.body.textContent).not.toContain("stale preview");
  const instructions = document.querySelector('[data-testid="flow-linked-return-help"]')?.textContent;
  expect(instructions).toContain("关联 Flow 回片");
  expect(instructions).toContain("先选本次导出的 manifest.json，再选原始下载视频");
  expect(instructions).toContain("核对镜头和版本后点「仅加入候选」");
  await act(async () => button()!.click());
  expect(save.mock.calls).toEqual([[{ projectId: plan.projectId, episodeId: useStudioStore.getState().activeEpisodeId,
    confirmedVideoPlan: useAiGenerationStore.getState().pendingPlan }]]);
  expect(document.body.textContent).toContain("原文：prompt.txt。参考图：无。3D 预演：机位与走位文字");
  expect(button("confirm-run-job")!.disabled).toBe(true);
});

it("reports an exported image and spatial composition from the actual receipt", async () => {
  const image = { mediaPath: "assets/example.png", label: "首帧", mime: "image/png" as const,
    role: "first_frame" as const, mediaSha256: "fixture", assetId: null };
  await act(async () => useAiGenerationStore.setState({ pendingPlan: { ...plan,
    lockedInput: { ...plan.lockedInput, referenceMediaPath: image.mediaPath, referenceMediaSha256: image.mediaSha256 },
    visualInputs: { images: [image], video: false, spatial: { text: true, image: true, motion: false } } } }));
  vi.spyOn(client, "exportExternalShotPack").mockResolvedValue({ ...response,
    nativeVideo: { ...response.nativeVideo, firstFrameFile: "frame.png", spatialUse: "text+image" } });
  await act(async () => button()!.click());
  expect(document.body.textContent).toContain("参考图：1 张（见 manifest.json）。3D 预演：机位与走位文字、沙盘参考图");
});

it("hides unsupported, blocked and cross-episode plans", async () => {
  for (const change of [{ kind: "image" }, { kind: "speech" }, { protocol: "other" }, { canRun: false }, { skippedStalePerformanceSheet: true },
    { visualInputs: { images: [], video: true } }, { projectId: "other" }, { shotId: "other" }, { videoGenMode: "first_last" }, { videoGenMode: "multimodal_ref" },
    { lockedInput: { ...plan.lockedInput, referenceMediaPath: "assets/mismatch.png" } },
    { lockedInput: { ...plan.lockedInput, seamContinuationOverride: true } }] as Partial<GenerationPlan>[]) {
    await act(async () => useAiGenerationStore.setState({ pendingPlan: { ...plan, ...change } }));
    expect(button()).toBeNull();
  }
  await act(async () => {
    useStudioStore.setState({ activeEpisodeId: "other" });
    useAiGenerationStore.setState({ pendingPlan: plan });
  });
  expect(button()).toBeNull();
});

it("displays cancellation and expired plans without accepting a generic episode export as success", async () => {
  const save = vi.spyOn(client, "exportExternalShotPack")
    .mockResolvedValueOnce({ ok: false, message: "取消导出" })
    .mockResolvedValueOnce({ ok: false, message: "计划过期" })
    .mockResolvedValueOnce({ ok: true, message: "generic", outputDir: "other" })
    .mockRejectedValueOnce(new Error("private detail"));
  for (const text of ["取消导出", "计划过期", "导出失败", "导出失败"]) {
    await act(async () => button()!.click());
    expect(document.body.textContent).toContain(text);
    expect(document.body.textContent).not.toContain("private detail");
  }
  expect(save).toHaveBeenCalledTimes(4);
});

it("blocks double clicks and ignores results after a plan change", async () => {
  let finish!: (value: typeof response) => void;
  const save = vi.spyOn(client, "exportExternalShotPack").mockReturnValue(new Promise<typeof response>(resolve => { finish = resolve; }));
  await act(async () => { button()!.click(); button()!.click(); });
  expect(save).toHaveBeenCalledOnce();
  expect(button("confirm-run-job")!.disabled).toBe(true);
  await act(async () => useAiGenerationStore.setState({ pendingPlan: { ...plan, planId: "new" } }));
  await act(async () => finish(response));
  expect(document.body.textContent).not.toContain("fixture-dir");
  expect(button("confirm-run-job")!.disabled).toBe(false);
});

function missingRoute() {
  return { ...plan, protocol: "none", modelId: "", canRun: false, blockingReason: "请先在「模型中心」指定默认模型。" };
}

it("prepares an unconfigured shot locally, then exports only after a separate click", async () => {
  const local = { ...plan, canRun: false, flowExportOnly: true, providerSnapshotJson: "", planId: "local",
    priorSucceededJobId: "old", upstreamDurationNote: "paid estimate" };
  const prepare = vi.spyOn(client, "prepareGenerationPlan").mockResolvedValue(local);
  const save = vi.spyOn(client, "exportExternalShotPack").mockResolvedValue(response);
  await act(async () => useAiGenerationStore.setState({ pendingPlan: missingRoute() }));
  expect(button()).toBeNull();
  await act(async () => button("prepare-flow-shot")!.click());
  expect(prepare.mock.calls).toEqual([[{ projectId: plan.projectId, shotId: plan.shotId, kind: "video", flowExportOnly: true }]]);
  expect(save).not.toHaveBeenCalled();
  expect(button("confirm-run-job")).toBeNull();
  expect(button("confirm-video-regenerate")).toBeNull();
  expect(document.body.textContent).toContain("不可下单");
  expect(document.body.textContent).not.toContain("paid estimate");
  expect(document.body.textContent).not.toContain("已拦截");
  await act(async () => button()!.click());
  expect(save.mock.calls[0]![0]).toMatchObject({ confirmedVideoPlan: local });
});

it("rejects a paid response, an invalid snapshot or a blocked handoff", async () => {
  const local = { ...plan, canRun: false, flowExportOnly: true };
  vi.spyOn(client, "prepareGenerationPlan").mockResolvedValueOnce(plan)
    .mockResolvedValueOnce({ ...local, providerSnapshotJson: "unexpected" })
    .mockResolvedValueOnce({ ...local, blockingReason: "缺少必需参考图" });
  await act(async () => useAiGenerationStore.setState({ pendingPlan: missingRoute() }));
  for (let i = 0; i < 3; i++) {
    await act(async () => button("prepare-flow-shot")!.click());
    expect(button()).toBeNull();
  }
  expect(document.body.textContent).toContain("缺少必需参考图");
  expect(button("confirm-run-job")).toBeNull();
});

it("never replaces a new confirmation with a late preparation", async () => {
  let finish!: (value: GenerationPlan) => void;
  vi.spyOn(client, "prepareGenerationPlan").mockReturnValue(new Promise<GenerationPlan>(resolve => { finish = resolve; }));
  await act(async () => useAiGenerationStore.setState({ pendingPlan: missingRoute() }));
  await act(async () => button("prepare-flow-shot")!.click());
  await act(async () => useAiGenerationStore.setState({ pendingPlan: plan }));
  await act(async () => finish({ ...plan, canRun: false, flowExportOnly: true }));
  expect(useAiGenerationStore.getState().pendingPlan).toBe(plan);
});

it("exports before explicitly copying the locked text and opening only the public Flow URL", async () => {
  const log: string[] = [];
  vi.spyOn(client, "exportExternalShotPack").mockImplementation(async () => { log.push("save"); return response; });
  vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async v => { log.push(v); });
  vi.spyOn(client, "openExternalUrl").mockImplementation(async url => { log.push(url); return { ok: true }; });
  const show = vi.spyOn(client, "revealPathInFolder").mockResolvedValue({ ok: true });
  await act(async () => button("open-flow-shot")!.click());
  expect(log).toEqual(["save", plan.lockedInput.finalPrompt, "https://flow.google.com/"]);
  await act(async () => button("locate-flow-files")!.click());
  expect(show).toHaveBeenCalledWith("fixture-dir");
});

it("never opens Flow with a canceled export, a stale project, or a failed clipboard", async () => {
  const write = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
  const launch = vi.spyOn(client, "openExternalUrl");
  vi.spyOn(client, "exportExternalShotPack")
    .mockResolvedValueOnce({ ok: false, message: "取消" })
    .mockResolvedValueOnce(response)
    .mockImplementationOnce(async () => { useStudioStore.setState({ activeEpisodeId: "other" }); return response; });
  await act(async () => button("open-flow-shot")!.click());
  expect(write).not.toHaveBeenCalled();
  await act(async () => button("open-flow-shot")!.click());
  expect(document.body.textContent).toContain("剪贴板写入失败");
  await act(async () => button("open-flow-shot")!.click());
  expect(write).toHaveBeenCalledTimes(1);
  expect(launch).not.toHaveBeenCalled();
});

it("blocks switching shots, saving failures and unsaved direction after confirmation", async () => {
  const save = vi.spyOn(client, "exportExternalShotPack");
  await act(async () => useStudioStore.setState({ activeShotId: "other" }));
  expect(button("open-flow-shot")).toBeNull();
  await act(async () => useStudioStore.setState({ activeShotId: plan.shotId, saveState: "error" }));
  expect(button()).toBeNull();
  await act(async () => useStudioStore.setState({ saveState: "saved" }));
  markPerformanceSheetDraftDirty(plan.shotId, true);
  try {
    await act(async () => button("open-flow-shot")!.click());
    expect(document.body.textContent).toContain("表演单有未保存修改");
    expect(save).not.toHaveBeenCalled();
  } finally { markPerformanceSheetDraftDirty(plan.shotId, false); }
});
