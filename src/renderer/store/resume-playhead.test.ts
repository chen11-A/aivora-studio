// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { cancelPlayheadRestore, pendingPlayheadRestore, preparePlayheadRestore, savePlayhead } from "./resume-playhead";

beforeEach(() => { localStorage.clear(); cancelPlayheadRestore(); });
it("restores only a matching project, episode and shot, and explicit navigation cancels it", () => {
  savePlayhead("p", "e", "s", 2.5);
  preparePlayheadRestore("p", "e", "s", true);
  expect(pendingPlayheadRestore("p", "e", "s")?.offset).toBe(2.5);
  expect(pendingPlayheadRestore("other", "e", "s")).toBeNull();
  savePlayhead("p", "e", "s", 0);
  cancelPlayheadRestore();
  preparePlayheadRestore("p", "e", "s", true);
  expect(pendingPlayheadRestore("p", "e", "s")?.offset).toBe(2.5);
  cancelPlayheadRestore();
  expect(pendingPlayheadRestore("p", "e", "s")).toBeNull();
  preparePlayheadRestore("p", "e", "other", true);
  expect(pendingPlayheadRestore("p", "e", "other")).toBeNull();
});

it("cancels the pending restore when the user selects a different shot before preview loads", async () => {
  vi.resetModules();
  vi.doMock("../lib/desktop-client", () => ({ getDesktopClient: () => ({}) }));
  const playhead = await import("./resume-playhead");
  const { useStudioStore } = await import("./useStudioStore");
  playhead.savePlayhead("p", "e", "s", 2.5);
  playhead.preparePlayheadRestore("p", "e", "s", true);
  useStudioStore.getState().selectShot("other");
  expect(useStudioStore.getState().activeShotId).toBe("other");
  expect(playhead.pendingPlayheadRestore("p", "e", "s")).toBeNull();
  vi.doUnmock("../lib/desktop-client");
});
