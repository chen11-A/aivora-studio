// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Episode } from "../../shared/types/domain";
import { getDesktopClient } from "../lib/desktop-client";
import { useStudioStore } from "../store/useStudioStore";
import {
  EpisodeContentModeBadge,
  getContentModeMeta,
  NewProjectContentModeSelector,
  normalizeContentMode,
} from "./ContentModeSwitch";

describe("ContentModeSwitch helpers", () => {
  it("normalizes legacy/undefined to script and preserves idea", () => {
    expect(normalizeContentMode("idea")).toBe("idea");
    expect(normalizeContentMode("script")).toBe("script");
    expect(normalizeContentMode("legacy")).toBe("script");
    expect(normalizeContentMode(undefined)).toBe("script");
    expect(getContentModeMeta("idea").label).toBe("灵感起步");
    expect(getContentModeMeta("script").label).toBe("剧本起步");
  });
});

describe("ContentModeSwitch components", () => {
  let host: HTMLDivElement;
  let root: Root;
  const client = getDesktopClient();

  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    useStudioStore.setState({ workspace: null });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("toggles episode contentMode via client.updateEpisode and syncs store", async () => {
    const ws = await client.openDemoProject();
    const ep: Episode = { ...ws.episodes[0]!, contentMode: "script" };
    ws.episodes[0] = ep;
    useStudioStore.setState({ workspace: ws });

    const updatedEp: Episode = { ...ep, contentMode: "idea" };
    const updateSpy = vi.spyOn(client, "updateEpisode").mockResolvedValue(updatedEp);

    await act(async () => {
      root.render(
        <EpisodeContentModeBadge projectId={ws.project.id} episode={ep} />,
      );
    });

    expect(
      host.querySelector('[data-testid="episode-content-mode-badge"]')?.getAttribute("data-mode"),
    ).toBe("script");

    await act(async () => {
      (host.querySelector('[data-testid="content-mode-btn-idea"]') as HTMLButtonElement).click();
    });

    expect(updateSpy).toHaveBeenCalledWith({
      projectId: ws.project.id,
      episodeId: ep.id,
      contentMode: "idea",
    });
    expect(useStudioStore.getState().workspace?.episodes[0]?.contentMode).toBe("idea");
  });

  it("allows selecting idea vs script mode in new project entry selector", async () => {
    const onChange = vi.fn();
    await act(async () => {
      root.render(<NewProjectContentModeSelector value="script" onChange={onChange} />);
    });
    await act(async () => {
      (host.querySelector('[data-testid="new-project-mode-idea"]') as HTMLButtonElement).click();
    });
    expect(onChange).toHaveBeenCalledWith("idea");
  });
});
