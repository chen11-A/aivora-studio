// @vitest-environment happy-dom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useGuidedView, ViewControls } from "./StudioGuide";
import { stageKeyBlocked } from "../lib/keyboard-focus";
import { getDesktopClient } from "../lib/desktop-client";
import { useStudioStore } from "../store/useStudioStore";
import { navigateIssue, returnToOrigin, useTaskNavigation } from "../store/task-navigation";

it("keeps the same editable DOM and selection across mode changes and restores only this workspace preference", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const ws = await getDesktopClient().openDemoProject();
  function Fixture({ dir }: { dir: string }) {
    const view = useGuidedView({ ...ws, dirPath: dir });
    return <><ViewControls {...view} /><input defaultValue="" /></>;
  }
  const render = async (dir: string) => React.act(async () => { root.render(<Fixture key={dir} dir={dir} />); });
  try {
    await render("alpha");
    const draft = host.querySelector("input")!;
    draft.value = "尚未保存";
    draft.setSelectionRange(1, 3);
    await React.act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="toggle-guided-view"]')!.click(); });
    expect(host.querySelector("input")).toBe(draft);
    expect(draft.value).toBe("尚未保存");
    expect(draft.selectionStart).toBe(1);
    expect(host.textContent).toContain("切换专业视图");
    await render("beta");
    expect(host.textContent).toContain("切换引导视图");
    await render("alpha");
    expect(host.textContent).toContain("切换专业视图");
  } finally {
    await React.act(async () => root.unmount());
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});

it("restores the actual previous episode and refuses a mismatched repair target", async () => {
  const ws = await getDesktopClient().openDemoProject();
  const shot = ws.shots[0]!;
  const ep = { ...ws.episodes[0]!, id: "next" };
  const other = { ...shot, id: "other", episodeId: ep.id };
  useStudioStore.setState({ workspace: { ...ws, episodes: [...ws.episodes, ep], shots: [...ws.shots, other] },
    activeEpisodeId: shot.episodeId, activeShotId: shot.id, activeStage: "script" });
  try {
    expect(await navigateIssue(ws.project.id, ep.id, shot.id)).toBe(false);
    expect(await navigateIssue(ws.project.id, ep.id, other.id)).toBe(true);
    expect(useStudioStore.getState()).toMatchObject({ activeEpisodeId: ep.id, activeShotId: other.id, activeStage: "storyboard" });
    await returnToOrigin();
    expect(useStudioStore.getState()).toMatchObject({ activeEpisodeId: shot.episodeId, activeShotId: shot.id, activeStage: "script" });
  } finally {
    useStudioStore.setState({ workspace: null, activeEpisodeId: null, activeShotId: null });
    useTaskNavigation.setState({ pending: null, back: null });
  }
});

it("leaves keyboard controls to the focussed input or open dialog", () => {
  const input = document.createElement("input");
  document.body.append(input);
  input.focus();
  try {
    expect(stageKeyBlocked(new KeyboardEvent("keydown", { key: "." }))).toBe(true);
    input.blur();
    input.setAttribute("role", "alertdialog");
    expect(stageKeyBlocked(new KeyboardEvent("keydown", { key: "z", ctrlKey: true }))).toBe(true);
  } finally { input.remove(); }
});
