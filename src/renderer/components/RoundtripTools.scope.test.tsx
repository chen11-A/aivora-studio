// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { previewTimelineSnapshotKey } from "@shared/preview-timeline";
import { resolvePreviewVisualTake } from "@shared/media-selection";
import { getDesktopClient } from "../lib/desktop-client";
import { useStudioStore } from "../store/useStudioStore";
import { RoundtripTools } from "./RoundtripTools";

it("retains the unsaved marker across pages, refuses a moved frame and hands off only after explicit rebinding", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const original = useStudioStore.getState();
  const client = getDesktopClient();
  const ws = structuredClone(await client.openDemoProject());
  const shot = ws.shots[0]!;
  const take = resolvePreviewVisualTake(shot, ws.takes);
  const digest = previewTimelineSnapshotKey(ws, shot.episodeId);
  const target = { projectId: ws.project.id, episodeId: shot.episodeId, shotId: shot.id };
  const saved = vi.spyOn(client, "saveShotFeedback").mockResolvedValue({ ok: true, id: "bound" });
  const send = vi.spyOn(client, "directorAskShotAssistantV33");
  vi.spyOn(client, "listShotFeedback").mockImplementation(async () => ({
    aiTurns: [], items: saved.mock.calls.length ? [{
      ...target, id: "bound", createdAt: "now", note: "纸角压低", takeId: take?.id ?? null,
      episodeDigest: digest, episodeTimeSec: 2, sourceTimeSec: 2,
    }] : [],
  }));
  const node = <T extends HTMLElement>(id: string) => host.querySelector<T>('[data-testid="' + id + '"]')!;
  const show = (sec: number) => act(async () => root.render(<RoundtripTools projectId={ws.project.id}
    episodeId={shot.episodeId} shots={[shot]} tab="feedback" activeShotId={shot.id}
    anchor={{ episodeTimeSec: sec, sourceTimeSec: sec, expectedEpisodeDigest: digest, expectedTakeId: take?.id ?? null }} />));
  try {
    useStudioStore.setState({ workspace: ws, activeShotId: shot.id });
    await show(1);
    await act(async () => {
      const note = node<HTMLTextAreaElement>("feedback-note-input");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "纸角压低");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => root.render(null));
    await show(2);
    expect(node<HTMLTextAreaElement>("feedback-note-input").value).toBe("纸角压低");
    expect(node<HTMLButtonElement>("feedback-prepare").disabled).toBe(true);
    await act(async () => node("feedback-reanchor").click());
    await act(async () => {
      node("feedback-note-input").dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }));
    });
    expect(saved).toHaveBeenCalledTimes(1);
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({ ...target, anchor: expect.objectContaining({ sourceTimeSec: 2 }) }));
    expect(node<HTMLSelectElement>("assistant-feedback").value).toBe("bound");
    expect(node<HTMLTextAreaElement>("assistant-question-input").value).toBe("纸角压低");
    expect(node("assistant-annotations").textContent).toContain("2 秒");
    expect(send).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useStudioStore.setState(original);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
