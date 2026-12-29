// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectWorkspace, Shot, Take } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { useStudioStore } from "../../store/useStudioStore";
import { SeamCandidateComparePanel } from "../editor/SeamCandidateComparePanel";
import { DirectorAssistantPanel } from "../script/DirectorAssistantPanel";
import { CandidateReview } from "./CandidateReview";
import { StoryboardStage } from "./StoryboardStage";

const client = getDesktopClient();
let ws: ProjectWorkspace, shot: Shot, a: Take, b: Take;
let host: HTMLDivElement, root: Root;
const button = (id: string) => host.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')!;
const history = () => useEditHistoryStore.getState();
const studio = () => useStudioStore.getState();

async function review(take: Take, fail: boolean) {
  act(() => root.render(<CandidateReview key={take.id} projectId={ws.project.id}
    shot={shot} take={take} seek={vi.fn()} changed={vi.fn()} />));
  act(() => button(fail ? "fail-beat-0" : "pass-beat-0").click());
  if (fail) act(() => {
    const note = host.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "动作中断");
    note.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("save-candidate-review").click());
  ws = studio().workspace!;
  a = ws.takes.find(t => t.id === a.id)!;
  b = ws.takes.find(t => t.id === b.id)!;
  expect(take.id === b.id ? b.candidateReview?.blocked : a.candidateReview?.blocked).toBe(fail);
  act(() => root.render(null));
}

beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  host = document.createElement("div");
  root = createRoot(host);
  ws = structuredClone(await client.openDemoProject());
  shot = ws.shots[0]!;
  const source = ws.takes.find(t => t.shotId === shot.id)!;
  a = { ...source, id: "approved", kind: "video", versionNumber: 1, mediaPath: "a.mp4", mediaSha256: "a".repeat(64) };
  b = { ...a, id: "failed", versionNumber: 2, mediaPath: "b.mp4", mediaSha256: "b".repeat(64), isSelected: false };
  ws.takes = [a, b];
  shot.performanceSheet = null;
  shot.selectedVideoTakeId = a.id;
  shot.selectedImageTakeId = null;
  useStudioStore.setState({ workspace: ws, activeEpisodeId: shot.episodeId, activeShotId: shot.id, toast: null });
  history().clear();
  vi.spyOn(client, "selectTake").mockImplementation(async input => {
    const next = structuredClone(studio().workspace!);
    next.shots[0]!.selectedVideoTakeId = input.takeId;
    return next;
  });
  vi.spyOn(client, "saveCandidateReview").mockImplementation(async input => [{
    ...input, revision: input.expectedRevision + 1, blocked: input.marks.includes("fail"),
    verdict: { ...input, checkedAt: new Date().toISOString() },
  }]);
  await review(b, true);
});

afterEach(() => {
  act(() => root.unmount());
  history().clear();
  useStudioStore.setState({ workspace: null, activeEpisodeId: null, activeShotId: null, toast: null });
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("版本条和画布标明需返修，保留复审，但不能直接采用、留声换画或变速采用", async () => {
  await act(async () => root.render(<StoryboardStage />));
  expect(button("take-card-2").disabled).toBe(true);
  expect(button("take-card-2").textContent).toContain("需返修");
  expect(button("btn-keep-audio-take-2")?.disabled ?? true).toBe(true);
  expect(button("btn-retime-audio-take-2")?.disabled ?? true).toBe(true);
  expect(button("btn-open-take-compare").disabled).toBe(false);
  await act(async () => button("btn-storyboard-view-canvas").click());
  expect(button("canvas-btn-cycle-0").disabled).toBe(true);
  expect(client.selectTake).not.toHaveBeenCalled();
});

it("已打开控件在点击时复核，改稿不解锁，复审通过才允许采用", async () => {
  shot.visualPrompt = "新动作";
  await studio().selectTake(shot.id, b.id, "video");
  await studio().selectTake(shot.id, b.id, "video", { keepOriginalAudio: true });
  expect(client.selectTake).not.toHaveBeenCalled();
  expect(studio().toast).toContain("需返修");
  expect(history().undoStack).toHaveLength(0);
  await review(b, false);
  await studio().selectTake(shot.id, b.id, "video");
  expect(client.selectTake).toHaveBeenCalledOnce();
  expect(studio().workspace!.shots[0]!.selectedVideoTakeId).toBe(b.id);
});

it("只校验撤销和重做的目标，允许换走旧版，失败不移动历史", async () => {
  const after = { ...shot, selectedVideoTakeId: b.id };
  history().recordTakeSelect({ projectId: ws.project.id, shotId: shot.id, beforeTakeId: a.id, afterTakeId: b.id,
    takeKind: "video", beforeShot: shot, afterShot: after });
  useStudioStore.setState({ workspace: { ...ws, shots: [after] } });
  expect(await history().undo()).toBe(true);
  expect(await history().redo()).toBe(false);
  expect(history().redoStack).toHaveLength(1);
  expect(client.selectTake).toHaveBeenCalledOnce();
  await review(b, false);
  expect(await history().redo()).toBe(true);
  await review(a, true);
  expect(await history().undo()).toBe(false);
  expect(history().undoStack).toHaveLength(1);
  expect(client.selectTake).toHaveBeenCalledTimes(2);
});

it("切到首帧后，撤销镜头补丁不能带回未通过视频", async () => {
  const update = vi.spyOn(client, "updateShot").mockResolvedValue(shot);
  history().recordShotPatch({ projectId: ws.project.id, prevShot: { ...shot, selectedVideoTakeId: b.id },
    patch: { shotId: shot.id, selectedVideoTakeId: null } });
  expect(await history().undo()).toBe(false);
  expect(update).not.toHaveBeenCalled();
  expect(history().undoStack).toHaveLength(1);
});

it.each([true, false])("接缝替换也检查指向的返修视频，显式版本 %s", async explicit => {
  const adopt = vi.spyOn(client, "adoptSeamCandidate").mockResolvedValue({ ok: false, message: "unexpected" });
  const candidate = { id: "seam", prevShotId: "prev", placement: "replace_next", status: "returned_candidate",
    candidateTakeId: explicit ? b.id : null, mediaPath: b.mediaPath, mediaSha256: b.mediaSha256 };
  act(() => root.render(<SeamCandidateComparePanel projectId={ws.project.id} episodeId={shot.episodeId}
    prevShotId="prev" nextShotId={shot.id} candidates={[candidate as never]} timelineImpactByPlacement={{} as never}
    onWorkspaceUpdated={vi.fn()} onScanPackDropDir={vi.fn()} />));
  await act(async () => button("btn-adopt-seam-candidate-seam").click());
  expect(adopt).not.toHaveBeenCalled();
  expect(host.textContent).toContain("需返修");
});

it.each(["adopt", "undo"])("问答提案允许本地对比，但不能用 %s 切到返修视频", async operation => {
  const undo = operation === "undo";
  const turn = {
    id: "turn", proposal: { actionBeats: [] }, canUndo: undo,
    acceptedAt: undo ? "today" : null, adoptedCandidateId: undo ? a.id : undefined,
    approvedContext: JSON.stringify({ current: { selectedVisualMetadata: undo ? b : a } }),
  };
  vi.spyOn(client, "directorListShotAssistantTurnsV33").mockResolvedValue([turn as never]);
  vi.spyOn(client, "directorListShotAssistantAttemptsV33").mockResolvedValue([]);
  const accept = vi.spyOn(client, "directorAcceptShotAssistantProposalV33").mockResolvedValue({
    ok: true, message: "ok", preview: { ok: true, message: "预览" }, previewToken: "test",
  });
  const click = (label: string) => act(async () =>
    Array.from(host.querySelectorAll("button")).find(b => b.textContent?.includes(label))!.click());
  await act(async () => root.render(<DirectorAssistantPanel workspace={ws}
    initialQuestion="测试" episodeShots={[shot]} notes={[]} />));
  act(() => button("btn-view-assistant-proposal-turn").click());
  if (!undo) {
    const selector = host.querySelector<HTMLSelectElement>('select[aria-label="本镜候选视频"]')!;
    act(() => {
      selector.value = b.id;
      selector.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click("本地整场 A/B");
    expect(accept).toHaveBeenCalledWith(expect.objectContaining({ operation: "compare" }));
    accept.mockClear();
  }
  await click(undo ? "撤销本次采纳" : "保留原声并采用");
  expect(accept).not.toHaveBeenCalled();
  expect(host.textContent).toContain("需返修");
});
