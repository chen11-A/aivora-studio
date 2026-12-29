// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectWorkspace } from "@shared/types/domain";
import { useStudioStore as store } from "../../store/useStudioStore";
import { SeamActionPreview } from "./SeamActionPreview";

const beat = "  抬手。\n停住。 ";
const draft = "窗边。";
const base = store.getState();
let root: Root;
let host: HTMLDivElement;
const editShot = vi.fn(({ shotId, visualPrompt = "" }: { shotId: string; visualPrompt?: string }) => {
  const ws = store.getState().workspace!;
  store.setState({ workspace: { ...ws, shots: ws.shots.map(s => s.id === shotId ? { ...s, visualPrompt } : s) } });
});

function render(change: Record<string, unknown> = {}, prev = {}, text = draft, id = "b") {
  const candidate = {
    id: "c", status: "packed_awaiting_manual_flow", placement: "replace_next",
    prevShotId: "a", nextShotId: "b", sourcePrevTakeId: "t", sourcePrevTrimInSec: 0,
    sourcePrevTrimOutSec: 3, actionBeat: beat, prompt: "不能用提示词替代", ...change,
  };
  const workspace = {
    project: { id: "p" }, episodes: [{ id: "e" }], shots: [
      { id: "a", episodeId: "e", orderIndex: 0, selectedVideoTakeId: "t", durationSec: 3, ...prev },
      { id: "b", episodeId: "e", orderIndex: 1, visualPrompt: text, seamState: { seamContinuations: [candidate] } },
    ], takes: [{ id: "t", shotId: "a", kind: "video" }, { id: "u", shotId: "a", kind: "video" }],
  } as unknown as ProjectWorkspace;
  act(() => {
    store.setState({ workspace, activeShotId: id, activeEpisodeId: "e", editShot });
    root.render(<SeamActionPreview shotId={id} />);
  });
}

const button = (name: string) => host.querySelector<HTMLButtonElement>(`[data-testid="seam-action-${name}"]`);
const click = (name: string) => act(() => button(name)!.click());

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
  render();
});
afterEach(() => {
  act(() => root.unmount());
  store.setState(base, true);
  editShot.mockClear();
  vi.unstubAllGlobals();
});

it("previews the literal text, appends only to the draft and restores it exactly", () => {
  click("preview");
  expect(host.textContent).toContain(draft);
  expect(host.textContent).toContain(beat);
  expect(editShot).not.toHaveBeenCalled();
  click("confirm");
  expect(editShot.mock.calls).toEqual([[{ shotId: "b", visualPrompt: draft + "\n" + beat }]]);
  click("undo");
  expect(editShot).toHaveBeenLastCalledWith({ shotId: "b", visualPrompt: draft });
});

it.each([
  { status: "discarded" }, { status: "returned_candidate" }, { status: "api_submitted" },
  { status: "adopted" }, { placement: "insert_between" }, { placement: "replace_prev" },
  { nextShotId: "other" }, { actionBeat: " " }, { sourcePrevTakeId: null },
])("does not offer another target or non-pending text %j", change => {
  render(change);
  expect(button("preview")).toBeNull();
});

it.each([
  () => render({ actionBeat: "新原文" }),
  () => render({}, {}, "新的现稿"),
  () => render({}, { selectedVideoTakeId: "u" }),
  () => render({}, { trimOutSec: 2 }),
  () => render({}, { trimInSec: 1 }),
  () => render({}, { episodeId: "another" }),
  () => render({ prevShotId: "different" }),
])("expires the confirmation when the binding changes %#", mutate => {
  click("preview");
  mutate();
  expect(host.textContent).toContain("已失效");
  render();
  expect(button("confirm")).toBeNull();
  expect(editShot).not.toHaveBeenCalled();
});

it("drops preview on navigation and guards later author edits from undo", () => {
  click("preview");
  render({}, {}, draft, "a");
  render();
  expect(button("confirm")).toBeNull();
  click("preview");
  click("confirm");
  render({}, {}, "后续手写");
  expect(button("undo")).toBeNull();
  expect(host.textContent).toContain("撤销已失效");
  expect(editShot).toHaveBeenCalledTimes(1);
});

it("does not duplicate existing text", () => {
  render({}, {}, draft + beat);
  expect(button("preview")).toBeNull();
});
