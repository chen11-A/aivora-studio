// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Shot, Take } from "@shared/types/domain";
import { useStudioStore } from "../../store/useStudioStore";
import { advanceStudioSession } from "../../store/studio-session";
import { getDesktopClient } from "../../lib/desktop-client";
import { CandidateReview, failedReview, ReviewDraftNotice, reviewKey } from "./CandidateReview";

const target = {
  projectId: "p",
  shot: { id: "s", episodeId: "e", trimInSec: 1, trimOutSec: 5, durationSec: 4, selectedVideoTakeId: "old",
    performanceSheet: { beats: [{ timeRange: "0-2s", action: "伸手" }, { timeRange: "2-4s", action: "放下" }] },
  } as Shot,
  take: { id: "new", versionNumber: 3, kind: "video", mediaPath: "candidate.mp4", mediaSha256: "a".repeat(64), shotId: "s" } as Take,
};
let root: Root;
let host: HTMLDivElement;
const seek = vi.fn();
const changed = vi.fn();
const el = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
const click = (id: string) => act(() => el(id).click());
function render() {
  act(() => root.render(<CandidateReview {...target} seek={seek} changed={changed} />));
}
beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  advanceStudioSession();
  localStorage.clear();
  host = document.createElement("div");
  root = createRoot(host);
  const client = getDesktopClient();
  const ws = await client.openDemoProject();
  delete target.take.candidateReview;
  useStudioStore.setState({ workspace: { ...ws, project: { ...ws.project, id: "p" },
    shots: [target.shot], takes: [target.take] } });
  vi.spyOn(client, "saveCandidateReview").mockImplementation(async input => [{
    ...input, revision: input.expectedRevision + 1, blocked: input.marks.includes("fail"),
    verdict: { ...input, checkedAt: new Date().toISOString() },
  }]);
  render();
});
afterEach(() => {
  act(() => root.unmount());
  useStudioStore.setState({ workspace: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("screens only the explicitly named version and does not mark an action as passed", async () => {
  const qc = vi.spyOn(getDesktopClient(), "inspectShotVisuals").mockResolvedValue({ ok: true, message: "初筛完成" });
  await act(async () => el("candidate-local-qc").click());
  expect(qc).toHaveBeenCalledWith({ projectId: "p", shotId: "s", candidateTakeId: "new" });
  expect(el("save-candidate-review").disabled).toBe(true);
  click("seek-beat-1");
  expect(seek).toHaveBeenCalledWith(3);
});

it("requires explicit decisions and notes, then invalidates the verdict on input changes", async () => {
  click("pass-beat-0");
  click("fail-beat-1");
  expect(el("save-candidate-review").disabled).toBe(true);
  const note = host.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "未放下");
    note.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => el("save-candidate-review").click());
  target.take = useStudioStore.getState().workspace!.takes[0]!;
  expect(target.take.candidateReview?.verdict?.note).toBe("未放下");
  localStorage.clear();
  expect(failedReview(target)).toBe(true);
  act(() => root.render(null));
  render();
  expect(el("fail-beat-1").getAttribute("aria-pressed")).toBe("true");
  for (const alt of [
    { ...target, projectId: "other" },
    { ...target, shot: { ...target.shot, trimOutSec: 4 } },
    { ...target, shot: { ...target.shot, visualPrompt: "changed" } },
    { ...target, take: { ...target.take, mediaSha256: "changed" } },
    { ...target, take: { ...target.take, id: "other" } },
  ]) {
    expect(reviewKey(alt)).not.toBe(reviewKey(target));
    expect(failedReview(alt)).toBe(alt.shot !== target.shot);
  }
  const prior = useStudioStore.getState();
  const client = getDesktopClient();
  const ws = await client.openDemoProject();
  const send = vi.spyOn(client, "directorAskShotAssistantV33");
  vi.spyOn(client, "listShotFeedback").mockResolvedValue({ items: [], aiTurns: [] });
  vi.spyOn(client, "directorListShotAssistantTurnsV33").mockResolvedValue([]);
  try {
    await act(async () => {
      useStudioStore.setState({ workspace: { ...ws, project: { ...ws.project, id: "p" },
        shots: [target.shot], takes: [target.take] } });
      el("candidate-review-repair").click();
    });
    const value = el("assistant-question-input").value;
    expect(value).toContain("未放下");
    expect(value).toContain("第2拍 2-4s 放下");
    expect(value).not.toContain("伸手");
    expect(send).not.toHaveBeenCalled();
  } finally {
    act(() => useStudioStore.setState(prior, true));
  }
  const changedPlan = { ...target, shot: { ...target.shot, visualPrompt: "新计划" } };
  act(() => root.render(<CandidateReview key={reviewKey(changedPlan)} {...changedPlan} seek={seek} changed={changed} />));
  expect(el("candidate-repair-history")).toBeTruthy();
  expect(el("fail-beat-1").getAttribute("aria-pressed")).toBe("false");
  expect(host.querySelector("textarea")!.value).toBe("");
  render();
  click("pass-beat-1");
  await act(async () => el("save-candidate-review").click());
  target.take = useStudioStore.getState().workspace!.takes[0]!;
  expect(target.take.candidateReview?.revision).toBe(2);
  expect(failedReview(target)).toBe(false);
});

it("keeps the unsaved note and never reports success when the project refuses the write", async () => {
  vi.mocked(getDesktopClient().saveCandidateReview).mockRejectedValueOnce(new Error("视频内容已变化"));
  click("pass-beat-0");
  click("pass-beat-1");
  await act(async () => el("save-candidate-review").click());
  expect(host.textContent).toContain("视频内容已变化");
  expect(host.textContent).not.toContain("已记录达标");
  expect(el("save-candidate-review").disabled).toBe(false);
  expect(useStudioStore.getState().workspace!.takes[0]!.candidateReview).toBeUndefined();
});

function typeInto(input: HTMLInputElement | HTMLTextAreaElement, value:string) {
  act(() => {
    const proto = input.tagName === "INPUT" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles:true }));
  });
}

function switchReview(next: typeof target) {
  act(() => root.render(<>
    <ReviewDraftNotice {...next} activeKey={reviewKey(next)} />
    <CandidateReview key={reviewKey(next)} {...next} seek={seek} changed={changed} />
  </>));
}

it("keeps separate unsaved reviews on switching, including an observation still being typed", () => {
  const other = {...target,take:{...target.take,id:"peer",versionNumber:4,mediaSha256:"b".repeat(64)}};
  const detail = () => host.querySelector<HTMLInputElement>('[aria-label="实际观察"]')!;
  const name = () => host.querySelector<HTMLInputElement>('[aria-label="动作名称"]')!;
  const order = () => host.querySelector<HTMLSelectElement>('[aria-label="观看顺序"]')!;
  switchReview(target);
  click("pass-beat-0");
  click("fail-beat-1");
  typeInto(host.querySelector("textarea")!, "保留这次停顿");
  typeInto(detail(), "尚在核对纸角");
  act(() => [...host.querySelectorAll("button")].find(b=>b.textContent==="记录一次尝试")!.click());
  typeInto(name(), "抽出信纸");
  act(() => { order().value="one"; order().dispatchEvent(new Event("change",{bubbles:true})); });
  switchReview(other);
  expect(host.querySelector("textarea")!.value).toBe("");
  expect(detail().value).toBe("");
  expect(el("review-draft-notice").textContent).toContain("保留这次停顿");
  typeInto(host.querySelector("textarea")!, "另一版");
  act(() => root.render(null));
  switchReview(target);
  expect(el("pass-beat-0").getAttribute("aria-pressed")).toBe("true");
  expect(detail().value).toBe("尚在核对纸角");
  expect(name().value).toBe("抽出信纸");
  expect(order().value).toBe("one");
  expect(host.querySelector("textarea")!.value).toBe("保留这次停顿");
  expect(el("review-draft-notice").textContent).toContain("另一版");
  switchReview({...target,shot:{...target.shot,visualPrompt:"新动作"}});
  expect(host.querySelector("textarea")!.value).toBe("");
  expect(el("review-draft-notice").textContent).toContain("保留这次停顿");
  act(() => { root.render(null); advanceStudioSession(); });
  switchReview(target);
  expect(el("review-draft-notice")).toBeNull();
  expect(host.querySelector("textarea")!.value).toBe("");
  expect(getDesktopClient().saveCandidateReview).not.toHaveBeenCalled();
});

it("does not discard later typing on a delayed receipt or attach it to the newer verdict", async () => {
  const save = vi.mocked(getDesktopClient().saveCandidateReview);
  let finish!: () => void;
  save.mockImplementationOnce(input => new Promise(resolve => {
    finish=()=>resolve([{...input,revision:1,blocked:false,verdict:{...input,checkedAt:new Date().toISOString()}}]);
  }));
  switchReview(target);
  click("pass-beat-0"); click("pass-beat-1");
  typeInto(host.querySelector("textarea")!, "提交的内容");
  await act(async () => el("save-candidate-review").click());
  act(() => root.render(null));
  switchReview(target);
  typeInto(host.querySelector("textarea")!, "还在修改的内容");
  await act(async () => finish());
  switchReview({...target,take:useStudioStore.getState().workspace!.takes[0]!});
  expect(host.querySelector("textarea")!.value).toBe("提交的内容");
  expect(el("review-draft-notice").textContent).toContain("还在修改的内容");
  expect(save).toHaveBeenCalledTimes(1);
});
