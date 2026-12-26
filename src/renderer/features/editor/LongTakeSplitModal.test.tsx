// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";
import { ShotActionPolishBox } from "../storyboard/ShotActionPolishBox";
import { ShotCinematicControls } from "./ShotCinematicControls";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const client = getDesktopClient();
const button = (id: string) => host.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')!;
const click = async (id: string) => act(async () => button(id).click());

beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const ws = await client.openDemoProject();
  const shot = { ...ws.shots[0]!, orderIndex: 0, locked: undefined, trimInSec: 1, trimOutSec: 7, selectedVideoTakeId: "src" };
  const next = { ...shot, id: "target", orderIndex: 1, selectedVideoTakeId: null };
  const take = {
    id: "src", shotId: shot.id, kind: "video" as const, versionNumber: 1, isSelected: true,
    mediaPath: "assets/clip.mp4", mediaSha256: "clip", promptSnapshot: "", providerInfo: "fixture",
    durationSec: 8, createdAt: new Date().toISOString(),
  };
  useStudioStore.setState({
    workspace: { ...ws, shots: [shot, next], takes: [take] },
    activeEpisodeId: shot.episodeId, activeShotId: shot.id,
  });
  useEditHistoryStore.getState().clear();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useStudioStore.setState({ workspace: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openEditor() {
  const workspace = useStudioStore.getState().workspace!;
  const shot = workspace.shots[0]!;
  await act(async () => root.render(<ShotCinematicControls
    shot={shot} episodeId={shot.episodeId} episodeColorGrade="none"
    projectId={workspace.project.id} onUpdateShot={() => {}}
  />));
  await click("toggle-cinematic-controls");
  await click("btn-open-long-take-split");
  return { workspace, shot };
}

it("dispatches reviewed trim and source from the live editor and ignores a late reply after an episode switch", async () => {
  const { workspace, shot } = await openEditor();
  const split = vi.spyOn(client, "splitLongTakeMultiCut").mockImplementation(async () => {
    useStudioStore.setState({ activeEpisodeId: "other" });
    return { ok: true, message: "late", workspace: { ...workspace, shots: [] } };
  });
  await click("btn-confirm-long-take-split");
  expect(split).toHaveBeenCalledExactlyOnceWith({
    projectId: workspace.project.id, shotId: shot.id, expectedTakeId: "src",
    expectedTrimInSec: 1, expectedTrimOutSec: 7, cutPointsSec: [4],
  });
  expect(useStudioStore.getState().workspace?.shots).toHaveLength(2);
});

it("assigns reviewed source ranges without selecting candidates or splitting the source", async () => {
  const { workspace, shot } = await openEditor();
  const assign = vi.spyOn(client, "assignSharedTakeSegments").mockResolvedValue({ ok: true, message: "assigned", workspace });
  const split = vi.spyOn(client, "splitLongTakeMultiCut");
  await act(async () => Array.from(host.querySelectorAll("button")).find(el => el.textContent?.includes("模式 B"))!.click());
  await click("btn-confirm-long-take-split");
  expect(assign).toHaveBeenCalledExactlyOnceWith({
    projectId: workspace.project.id, sourceTakeId: "src", assignments: [
      { shotId: shot.id, trimInSec: 1, trimOutSec: 4 }, { shotId: "target", trimInSec: 4, trimOutSec: 7 },
    ],
  });
  expect(split).not.toHaveBeenCalled();
  expect(useStudioStore.getState().workspace?.shots[1]?.selectedVideoTakeId).toBeNull();
  expect(host.querySelector('[data-testid="long-take-split-modal"]')).toBeNull();
});

it("locks via the inspector, rejects edits before optimistic mutation, and undoes the initial absent lock", async () => {
  const workspace = useStudioStore.getState().workspace!;
  const shot = workspace.shots[0]!;
  const save = vi.spyOn(client, "updateShot").mockImplementation(async input => ({
    ...shot, locked: input.locked || undefined, updatedAt: new Date().toISOString(),
  }));
  await act(async () => root.render(<ShotActionPolishBox currentShot={shot} />));
  await click("toggle-shot-lock");
  await act(async () => {
    useStudioStore.getState().editShot({ shotId: shot.id, title: "should not persist" });
    expect(await flushPendingSaves()).toBe(true);
  });
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ shotId: shot.id, locked: true }));
  expect(useStudioStore.getState().workspace?.shots[0]?.title).toBe(shot.title);
  await act(async () => { expect(await useEditHistoryStore.getState().undo()).toBe(true); });
  expect(save).toHaveBeenLastCalledWith({ projectId: workspace.project.id, shotId: shot.id, locked: false, expectedFields: { locked: true } });
  expect(useStudioStore.getState().workspace?.shots[0]?.locked).toBeFalsy();
});
