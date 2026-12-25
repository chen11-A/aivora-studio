// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { StoryFactsPanel } from "./StoryFactsPanel";

const mocks = vi.hoisted(() => ({
  list: vi.fn(async () => ({ events: [], history: [], props: [], beliefs: [], warnings: [] })),
  append: vi.fn(async () => ({ events: [], history: [], props: [], beliefs: [], warnings: [] })),
  state: { workspace: { project: { id: "p" }, episodes: [{ id: "e", title: "第一集" }], shots: [{ id: "s", episodeId: "e", title: "镜头" }], assets: [{ id: "prop", kind: "prop", name: "玉佩" }, { id: "a", kind: "character", name: "甲" }] }, activeEpisodeId: "e" },
}));
vi.mock("../lib/desktop-client", () => ({ getDesktopClient: () => ({ listStoryFacts: mocks.list, appendStoryFact: mocks.append }) }));
vi.mock("../store/useStudioStore", () => ({ useStudioStore: (selector: (state: typeof mocks.state) => unknown) => selector(mocks.state) }));

it("offers a real author input and sends typed, sourced custody event", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const control = (label: string) => [...host.querySelectorAll("label")].find((item) => item.textContent?.startsWith(label))!.querySelector("input, select") as HTMLInputElement | HTMLSelectElement;
  const change = async (label: string, value: string) => { const element = control(label); await act(async () => { const proto = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLSelectElement.prototype; Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value); element.dispatchEvent(new Event("input", { bubbles: true })); element.dispatchEvent(new Event("change", { bubbles: true })); }); };
  try {
    await act(async () => { root.render(<StoryFactsPanel onClose={() => {}} />); });
    expect(mocks.list).toHaveBeenCalledWith({ projectId: "p", branch: "现实" });
    await change("来源镜头", "s"); await change("道具", "prop"); await change("持有", "a"); await change("出处原文", "甲拿着玉佩");
    await act(async () => { [...host.querySelectorAll("button")].find((button) => button.textContent === "确认记录")!.click(); });
    expect(mocks.append).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p", episodeId: "e", shotId: "s", propId: "prop", toCharacterId: "a", evidence: "甲拿着玉佩", kind: "observe_prop" }));
    expect(host.textContent).toContain("已记录作者确认的事件");
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
