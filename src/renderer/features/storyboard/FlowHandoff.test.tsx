// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { computePerformanceSheetDependencyDigest } from "@shared/performance-sheet";
import type { GenerationPlan } from "@shared/types/jobs";
import { getDesktopClient } from "../../lib/desktop-client";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import * as studio from "../../store/useStudioStore";
import { clearAllUnsavedPerformanceSheetDrafts } from "./performance-sheet-draft-state";
import { StoryboardStage } from "./StoryboardStage";

const { useStudioStore } = studio;
const client = getDesktopClient();
const state = useStudioStore.getState;
const ai = useAiGenerationStore.getState;
const pending = () => ai().pendingPlan;
let root: Root;
let host: HTMLDivElement;
let plan: GenerationPlan;

const button = (id: string) => host.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')!;
const review = (location: "sheet" | "bar" = "bar") => {
  const container = host.querySelector(location === "sheet" ? '[data-testid="performance-sheet-box"]' : '[data-testid="take-filmstrip"]')!;
  const buttons = Array.from(container.querySelectorAll("button")).filter(b => b.textContent?.includes("Flow"));
  expect(buttons.map(b => b.textContent)).toEqual(location === "sheet"
    ? ["核对本镜并转交 Flow"] : ["核对本镜并转交 Flow", "关联 Flow 回片"]);
  if (location === "bar") expect(buttons[1]?.dataset.testid).toBe("link-flow-return");
  return buttons[0]!;
};
const click = (target: HTMLButtonElement) => act(async () => target.click());

beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  vi.spyOn(client, "configureDownloadWatch").mockRejectedValue(new Error("watch disabled"));
  vi.spyOn(client, "openExternalUrl").mockResolvedValue({ ok: false });
  vi.spyOn(client, "exportExternalShotPack").mockResolvedValue({ ok: false, message: "" });
  vi.spyOn(client, "confirmAndRunJob").mockRejectedValue(new Error("no submissions"));
  vi.spyOn(client, "getModelCenter").mockRejectedValue(new Error("no provider needed"));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  ai().closePendingPlan();
  clearAllUnsavedPerformanceSheetDrafts();
  useStudioStore.setState({ workspace: null, activeEpisodeId: null, activeShotId: null, toast: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(mode: "none" | "ready" | "stale" | "script" = "none") {
  const workspace = structuredClone(await client.openDemoProject());
  const shot = workspace.shots[0]!;
  const episode = workspace.episodes.find((e) => e.id === shot.episodeId)!;
  if (mode === "script") episode.appliedScriptDigest = "obsolete";
  shot.performanceSheet = mode === "ready" || mode === "stale" ? {
    sourceMode: "offline_draft", beats: [{ order: 1, action: "停住", timeRange: "0-4s" }],
    intent: "原稿", openingState: "", endingState: "", keepConstraints: [], providerSummary: "local", updatedAt: "now",
    dependencyDigest: mode === "stale" ? "stale" : computePerformanceSheetDependencyDigest(workspace, shot),
  } : null;
  plan = {
    planId: "local", projectId: workspace.project.id, shotId: shot.id, kind: "video", capability: "video",
    canRun: false, providerSnapshotJson: "", protocol: "gemini-official", flowExportOnly: true,
    usedPerformanceSheet: mode === "ready", blockingReason: null, lockedInput: { finalPrompt: "locked" },
  } as GenerationPlan;
  vi.spyOn(client, "prepareGenerationPlan").mockResolvedValue(plan);
  await act(async () => {
    useStudioStore.setState({ workspace, activeStage: "storyboard", modelCenter: null, activeEpisodeId: shot.episodeId,
      activeShotId: shot.id, saveState: "saved", saveError: null, toast: null });
    root.render(<StoryboardStage />);
  });
}

function assertNoSideEffects() {
  expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  for (const fn of [client.configureDownloadWatch, client.openExternalUrl, client.confirmAndRunJob,
    client.getModelCenter, client.exportExternalShotPack]) expect(fn).not.toHaveBeenCalled();
}

it.each(["bar", "sheet"] as const)("opens the exact local preview from %s with no provider, copy, watch, dispatch or auto-open", async (location) => {
  await mount(location === "sheet" ? "ready" : "none");
  if (location === "sheet") await click(button("btn-toggle-performance-sheet"));
  await click(review(location));
  expect(vi.mocked(client.prepareGenerationPlan).mock.calls).toEqual([[{
    projectId: plan.projectId, shotId: plan.shotId, kind: "video", flowExportOnly: true,
  }]]);
  expect(pending()).toBe(plan);
  await ai().confirmRunPendingPlan();
  assertNoSideEffects();
});

it("never copies a plain fallback for an obsolete performance sheet", async () => {
  await mount("stale");
  await click(button("btn-toggle-performance-sheet"));
  expect(review("sheet").disabled).toBe(true);
  expect(host.textContent).not.toContain("复制原描述");
  await click(review());
  expect(state().toast).toContain("待复核");
  expect(client.prepareGenerationPlan).not.toHaveBeenCalled();
  assertNoSideEffects();
});

it("disables handoff for an unaccepted edit, including the filmstrip shortcut", async () => {
  await mount("ready");
  await click(button("btn-toggle-performance-sheet"));
  await click(Array.from(host.querySelectorAll("button")).find(b => b.textContent?.includes("加一拍"))!);
  expect(review("sheet").disabled).toBe(true);
  await click(review());
  expect(state().toast).toContain("保存表演单");
  expect(client.prepareGenerationPlan).not.toHaveBeenCalled();
  assertNoSideEffects();
  await click(button("btn-copy-perf-draft"));
  expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1);
  expect(client.openExternalUrl).not.toHaveBeenCalled();
});

it("blocks an outdated episode script before preparing", async () => {
  await mount("script");
  await click(review());
  expect(client.prepareGenerationPlan).not.toHaveBeenCalled();
  expect(state().toast).toContain("剧本");
  assertNoSideEffects();
});

it("stops after the persistence queue reports failure", async () => {
  await mount();
  vi.spyOn(studio, "flushPendingSaves").mockResolvedValue(false);
  await click(review());
  expect(client.prepareGenerationPlan).not.toHaveBeenCalled();
  expect(state().toast).toContain("保存");
  assertNoSideEffects();
});

it.each(["shot", "episode", "back", "edit", "close"] as const)("drops a delayed local plan after %s", async (change) => {
  await mount();
  let resolve!: (plan: GenerationPlan) => void;
  vi.mocked(client.prepareGenerationPlan).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await click(review());
  expect(client.prepareGenerationPlan).toHaveBeenCalledOnce();
  await act(async () => {
    if (change === "shot" || change === "back") state().selectShot(state().workspace!.shots[1]!.id);
    if (change === "back") state().selectShot(plan.shotId);
    if (change === "episode") useStudioStore.setState({ activeEpisodeId: "other" });
    if (change === "edit") {
      const ws = structuredClone(state().workspace!);
      ws.shots[0]!.visualPrompt = "新镜头";
      state().applyIncomingWorkspace(ws);
    }
    if (change === "close") ai().closePendingPlan();
    resolve(plan);
  });
  expect(pending()).toBeNull();
  assertNoSideEffects();
});

it.each([
  { canRun: true }, { flowExportOnly: false }, { providerSnapshotJson: "unexpected" },
  { projectId: "other" }, { shotId: "other" }, { skippedStalePerformanceSheet: true }, { usedPerformanceSheet: false },
])("rejects unsafe or mismatched local response %j", async (patch) => {
  await mount("ready");
  vi.mocked(client.prepareGenerationPlan).mockResolvedValueOnce({ ...plan, ...patch });
  await click(review());
  expect(pending()).toBeNull();
  assertNoSideEffects();
});

it("keeps direct video generation separate from the Flow export flag", async () => {
  await mount();
  const normal = { ...plan, canRun: true, flowExportOnly: undefined };
  vi.mocked(client.prepareGenerationPlan).mockResolvedValueOnce(normal);
  await act(async () => ai().openGenerationConfirm(plan.shotId, "video"));
  expect(client.prepareGenerationPlan).toHaveBeenCalledWith({ projectId: plan.projectId, shotId: plan.shotId, kind: "video" });
  expect(pending()).toBe(normal);
  assertNoSideEffects();
});

it("does not lose an unaccepted draft when a background snapshot refreshes the same shot", async () => {
  await mount("ready");
  await click(button("btn-toggle-performance-sheet"));
  await click(Array.from(host.querySelectorAll("button")).find(b => b.textContent?.includes("加一拍"))!);
  await act(async () => state().applyIncomingWorkspace(structuredClone(state().workspace!)));
  expect(review("sheet").disabled).toBe(true);
  expect(button("btn-copy-perf-draft")).toBeTruthy();
  await click(review());
  expect(client.prepareGenerationPlan).not.toHaveBeenCalled();
  assertNoSideEffects();
});

it("checks for a new draft again before accepting a delayed response", async () => {
  await mount("ready");
  await click(button("btn-toggle-performance-sheet"));
  let resolve!: (plan: GenerationPlan) => void;
  vi.mocked(client.prepareGenerationPlan).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await click(review());
  await click(Array.from(host.querySelectorAll("button")).find(b => b.textContent?.includes("加一拍"))!);
  await act(async () => resolve(plan));
  expect(state().toast).toContain("保存表演单");
  expect(pending()).toBeNull();
  assertNoSideEffects();
});

it("ignores a delayed failure after preparation was superseded", async () => {
  await mount();
  let reject!: (error: Error) => void;
  vi.mocked(client.prepareGenerationPlan).mockReturnValueOnce(new Promise((_done, fail) => { reject = fail; }));
  await click(review());
  await click(review());
  await act(async () => reject(new Error("old IPC failure")));
  expect(pending()).toBe(plan);
  expect(state().toast).toBeNull();
  assertNoSideEffects();
});
