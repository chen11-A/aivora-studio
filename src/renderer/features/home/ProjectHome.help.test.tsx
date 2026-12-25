// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ProjectHome } from "./ProjectHome";

const mocks = vi.hoisted(() => ({
  openDemoProject: vi.fn(async () => {}),
  state: { projects: [], createProject: vi.fn(), openProject: vi.fn(), deleteProject: vi.fn(), importArchive: vi.fn() },
}));
vi.mock("../../store/useStudioStore", () => ({ useStudioStore: (selector: (state: typeof mocks.state & { openDemoProject: typeof mocks.openDemoProject }) => unknown) => selector({ ...mocks.state, openDemoProject: mocks.openDemoProject }) }));
vi.mock("../../lib/desktop-client", () => ({ getDesktopClient: () => ({ mediaUrl: () => "" }) }));

it("shows a read-only example in help and creates a copy only after explicit action", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<ProjectHome />); });
    expect(host.querySelector('[data-testid="home-open-demo"]')).toBeNull();
    await act(async () => { (host.querySelector('[data-testid="home-help"]') as HTMLButtonElement).click(); });
    expect(host.textContent).toContain("只读预览");
    expect(mocks.openDemoProject).not.toHaveBeenCalled();
    await act(async () => { (host.querySelector('[data-testid="home-open-demo"]') as HTMLButtonElement).click(); });
    expect(mocks.openDemoProject).toHaveBeenCalledTimes(1);
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
