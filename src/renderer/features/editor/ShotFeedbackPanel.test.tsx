// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { ShotFeedbackPanel, type FeedbackContext } from "./ShotFeedbackPanel";

it("records a paused shot concern locally and makes its unsent state visible", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = getDesktopClient();
  const context: FeedbackContext = { projectId: "p", shotId: "s", shotTitle: "信", episodeTimeSec: 18.4, sourceTimeSec: 1.2, expectedTakeId: "take", expectedEpisodeDigest: "version" };
  vi.spyOn(client, "listShotFeedback").mockResolvedValue([]);
  const save = vi.spyOn(client, "saveShotFeedback").mockImplementation(async (input) => ({ ...input, id: "f", episodeId: "e", takeId: "take", mediaSha256: "abc", previousShotId: "prev", nextShotId: "next", episodeDigest: "version", createdAt: "2026-01-01" }));
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => { root.render(React.createElement(ShotFeedbackPanel, { context, onClose: () => undefined })); });
    const area = document.body.querySelector<HTMLTextAreaElement>('[aria-label="镜头意见"]')!;
    await act(async () => { const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!; setter.call(area, "信从哪里来？"); area.dispatchEvent(new Event("input", { bubbles: true })); });
    const button = Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent === "保存意见")!;
    await act(async () => { button.click(); });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ shotId: "s", text: "信从哪里来？", episodeTimeSec: 18.4, sourceTimeSec: 1.2, expectedTakeId: "take" }));
    expect(document.body.textContent).toContain("尚未发送给 AI");
  } finally { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});
