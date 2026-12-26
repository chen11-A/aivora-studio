// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Shot, Take } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { CandidateReview, failedReview, reviewKey } from "./CandidateReview";

const target = {
  projectId: "p",
  shot: { id: "s", episodeId: "e", trimInSec: 1, trimOutSec: 5, durationSec: 4, selectedVideoTakeId: "old",
    performanceSheet: { beats: [{ timeRange: "0-2s", action: "伸手" }, { timeRange: "2-4s", action: "放下" }] },
  } as Shot,
  take: { id: "new", versionNumber: 3, mediaSha256: "hash", shotId: "s" } as Take,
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
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  host = document.createElement("div");
  root = createRoot(host);
  render();
});
afterEach(() => {
  act(() => root.unmount());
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

it("requires explicit decisions and notes, then invalidates the verdict on input changes", () => {
  click("pass-beat-0");
  click("fail-beat-1");
  expect(el("save-candidate-review").disabled).toBe(true);
  const note = host.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "未放下");
    note.dispatchEvent(new Event("input", { bubbles: true }));
  });
  click("save-candidate-review");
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
    expect(failedReview(alt)).toBe(false);
  }
  click("pass-beat-1");
  click("save-candidate-review");
  expect(failedReview(target)).toBe(false);
});
