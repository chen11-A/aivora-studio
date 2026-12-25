// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ProjectWorkspace } from "@shared/types/domain";
import { StoryFactSelectionPanel } from "./StoryFactSelection";

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("../../lib/desktop-client", () => ({ getDesktopClient: () => ({ listStoryFacts: mocks.list }) }));

it("defaults to no disclosure and sends only individually selected fresh facts", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const event = { id: "one", sourceDigest: "hash", storyOrder: 1, kind: "world_fact", propId: null, fromCharacterId: null, toCharacterId: null, fromHand: null, toHand: null, subjectCharacterId: null, factKey: "线索", factValue: "true", evidence: "线索原文", stale: false };
  mocks.list.mockResolvedValue({ events: [event, { ...event, id: "old", stale: true }], props: [], beliefs: [], history: [], warnings: [] });
  const ws = { project: { id: "p" }, assets: [] } as unknown as ProjectWorkspace;
  const changed = vi.fn(); const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => { root.render(<StoryFactSelectionPanel workspace={ws} onChange={changed} />); });
    const boxes = host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(boxes).toHaveLength(2); expect(boxes[0]!.checked).toBe(false); expect(boxes[1]!.disabled).toBe(true);
    expect(host.textContent).toContain("线索原文");
    await act(async () => { boxes[0]!.click(); });
    expect(changed).toHaveBeenLastCalledWith({ branch: "现实", events: [{ id: "one", sourceDigest: "hash" }] });
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
