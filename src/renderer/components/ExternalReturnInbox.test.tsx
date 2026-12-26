// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExternalReturnInboxTopbarWidget } from "./ExternalReturnInboxDrawer";
import { getDesktopClient } from "../lib/desktop-client";
import { advanceStudioSession } from "../store/studio-session";
import { useStudioStore } from "../store/useStudioStore";
import { TakeCompareModal } from "../features/storyboard/TakeCompareModal";

let root: Root;
let host: HTMLDivElement;
const client = getDesktopClient();

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useStudioStore.setState({ workspace: null, toast: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("M6 Global External Return Inbox Drawer & Take A/B Compare Modal (DOM)", () => {
  const listing = (recommendedShotId: string) => ({
    ok: true, watchEnabled: false, watchFolderDir: "",
    items: [{ id: "download", mediaKind: "video" as const, durationSec: 2, sizeBytes: 42,
      sha256: "sha", filePath: "01.mp4", fileName: "01.mp4", detectedAt: "now",
      thumbnailDataUrl: null, recommendedShotId, recommendedShotLabel: null, similarityPct: null, matchReason: null }],
  });
  const click = (id: string) => act(async () => host.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')!.click());
  const select = () => host.querySelector<HTMLSelectElement>("select")!;
  async function choose(shotId: string) {
    expect(select().value).toBe("");
    await act(async () => { select().value = shotId; select().dispatchEvent(new Event("change", { bubbles: true })); });
    expect(select().value).toBe(shotId);
  }
  const renderEpisode = async (episodeId: string, ids: string[]) => {
    const ws = await client.openDemoProject();
    const epShots = ids.map(id => ({ ...ws.shots[0]!, episodeId, id, title: id }));
    await act(async () => root.render(<ExternalReturnInboxTopbarWidget projectId="p" episodeId={episodeId} epShots={epShots} />));
  };

  it.each([true, false])("uses the displayed episode after a closed-drawer switch, adopt=%s", async adopt => {
    const assign = vi.spyOn(client, "assignExternalInboxItem").mockResolvedValue({ ok: true, message: "ok" });
    vi.spyOn(client, "listExternalInbox").mockImplementation(async ({ episodeId }) => listing(episodeId + "s1"));
    await renderEpisode("ep1", ["ep1s1"]);
    await renderEpisode("ep2", ["ep2s1"]);
    await click("btn-open-external-inbox");
    await choose("ep2s1");
    await click(adopt ? "btn-inbox-assign-adopt-download" : "btn-inbox-assign-candidate-download");
    expect(assign).toHaveBeenCalledExactlyOnceWith({
      projectId: "p", episodeId: "ep2", shotId: "ep2s1", itemId: "download", adoptImmediately: adopt,
    });
  });

  it("invalidates a deleted choice and never silently adopts a replacement after refresh", async () => {
    vi.spyOn(client, "listExternalInbox").mockResolvedValue(listing("removed"));
    const assign = vi.spyOn(client, "assignExternalInboxItem").mockResolvedValue({ ok: true, message: "ok" });
    await renderEpisode("ep", ["removed", "other"]);
    await click("btn-open-external-inbox");
    await choose("removed");
    await renderEpisode("ep", ["other"]);
    expect(select().value).toBe("");
    await click("btn-inbox-assign-adopt-download");
    expect(assign).not.toHaveBeenCalled();
    await act(async () => { select().value = "other"; select().dispatchEvent(new Event("change", { bubbles: true })); });
    await click("btn-inbox-assign-candidate-download");
    expect(assign).toHaveBeenCalledWith(expect.objectContaining({ episodeId: "ep", shotId: "other" }));
  });

  it("ignores late lists, clears same-project session choices and rejects empty episodes", async () => {
    let finish!: (result: ReturnType<typeof listing>) => void;
    const late = new Promise<ReturnType<typeof listing>>(resolve => { finish = resolve; });
    const list = vi.spyOn(client, "listExternalInbox").mockReturnValueOnce(late).mockResolvedValue(listing("second"));
    await renderEpisode("ep", ["first", "second"]);
    await click("btn-open-external-inbox");
    await act(async () => finish({ ...listing("first"), items: [] }));
    await choose("second");
    list.mockResolvedValue(listing("first"));
    advanceStudioSession();
    await renderEpisode("ep", ["first", "second"]);
    expect(select()).toBeNull();
    await click("btn-open-external-inbox");
    await choose("first");
    await renderEpisode("empty", []);
    await click("btn-open-external-inbox");
    expect(select().disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('[data-testid="btn-inbox-assign-candidate-download"]')!.disabled).toBe(true);
  });

  it("renders queued multi-file inbox items with dHash similarity match badge and supports candidate-only vs adopt-immediately assignment", async () => {
    const ws = await client.openDemoProject();
    const ep = ws.episodes[0]!;
    const epShots = ws.shots.filter((s) => s.episodeId === ep.id);
    const shot2 = epShots[1]!;

    vi.spyOn(client, "listExternalInbox").mockResolvedValue({
      ok: true,
      watchEnabled: true,
      watchFolderDir: "/home/user/Downloads",
      items: [
        {
          id: "inb_flow_1",
          filePath: "/home/user/Downloads/flow_random_uuid.mp4",
          fileName: "flow_random_uuid.mp4",
          sizeBytes: 2_400_000,
          mediaKind: "video",
          sha256: "sha_flow_1",
          detectedAt: new Date().toISOString(),
          durationSec: 5.2,
          thumbnailDataUrl: "data:image/jpeg;base64,/9j/4AAQ",
          recommendedShotId: shot2.id,
          recommendedShotLabel: `镜 02 · ${shot2.title}`,
          similarityPct: 96,
          matchReason: "dhash",
        },
      ],
    });

    const assignSpy = vi.spyOn(client, "assignExternalInboxItem").mockResolvedValue({
      ok: true,
      takeId: "tk_new_cand",
      workspace: ws,
      message: "已归入候选篮",
    });

    await act(async () => {
      useStudioStore.setState({ workspace: ws, activeEpisodeId: ep.id });
      root.render(
        React.createElement(ExternalReturnInboxTopbarWidget, {
          projectId: ws.project.id,
          episodeId: ep.id,
          epShots,
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Badge displays count = 1
    expect(host.querySelector('[data-testid="external-inbox-count-badge"]')?.textContent).toBe("1");

    // Open inbox drawer
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="btn-open-external-inbox"]')!.click();
    });
    expect(host.querySelector('[data-testid="external-return-inbox-drawer"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="inbox-dhash-match-badge"]')?.textContent).toContain(
      "首帧相似度 96%",
    );
    await choose(shot2.id);
    expect(
      host.querySelector<HTMLSelectElement>('[data-testid="inbox-shot-select-inb_flow_1"]')!.value,
    ).toBe(shot2.id);

    // Click "归为候选" -> adoptImmediately: false (F04 safe)
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>('[data-testid="btn-inbox-assign-candidate-inb_flow_1"]')!
        .click();
    });
    expect(assignSpy).toHaveBeenCalledWith({
      projectId: ws.project.id,
      episodeId: ep.id,
      itemId: "inb_flow_1",
      shotId: shot2.id,
      adoptImmediately: false,
    });

    // Click "归入并采用" -> adoptImmediately: true
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>('[data-testid="btn-inbox-assign-adopt-inb_flow_1"]')!
        .click();
    });
    expect(assignSpy).toHaveBeenCalledWith({
      projectId: ws.project.id,
      episodeId: ep.id,
      itemId: "inb_flow_1",
      shotId: shot2.id,
      adoptImmediately: true,
    });
  });

  it("supports side-by-side dual-video synced A/B playback, promptSnapshot inspection, starring, and non-selected candidate deletion", async () => {
    const ws = await client.openDemoProject();
    const shot = ws.shots[0]!;
    shot.trimInSec = 0;
    shot.trimOutSec = 4;
    shot.durationSec = 4;
    const tk1 = ws.takes.find((t) => t.shotId === shot.id)!;
    ws.takes = ws.takes.filter((t) => t.shotId !== shot.id || t.id === tk1.id);
    tk1.kind = "video";
    tk1.mediaPath = "assets/v1.mp4";
    tk1.promptSnapshot = "第一版慢推镜头提示词";
    tk1.isSelected = true;
    shot.selectedVideoTakeId = tk1.id;

    const tk2 = {
      ...tk1,
      id: "tk_cand_2",
      versionNumber: 2,
      mediaPath: "assets/v2.mp4",
      promptSnapshot: "第二版雨夜特写提示词",
      isSelected: false,
      favorite: false,
    };
    ws.takes.push(tk2);

    const starSpy = vi.spyOn(client, "updateTakeMeta");
    const delSpy = vi.spyOn(client, "deleteCandidateTake");
    const onSelectTake = vi.fn();

    await act(async () => {
      useStudioStore.setState({ workspace: ws });
      root.render(
        React.createElement(TakeCompareModal, {
          open: true,
          onClose: () => {},
          projectId: ws.project.id,
          shot,
          allShotTakes: ws.takes.filter((t) => t.shotId === shot.id),
          resolveSrc: (p) => p ?? null,
          onSelectTake,
        }),
      );
    });

    const modal = document.body.querySelector('[data-testid="take-compare-modal"]')!;
    expect(modal).not.toBeNull();
    expect(modal.querySelector('[data-testid="slot-A-prompt-snapshot"]')?.textContent).toContain(
      "第一版慢推镜头提示词",
    );
    expect(modal.querySelector('[data-testid="slot-B-prompt-snapshot"]')?.textContent).toContain(
      "第二版雨夜特写提示词",
    );

    // Synced play button triggers play on both Slot A and Slot B videos
    await act(async () => {
      modal.querySelector<HTMLButtonElement>('[data-testid="btn-ab-sync-play"]')!.click();
    });
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2);

    const sync = modal.querySelector<HTMLButtonElement>('[data-testid="btn-ab-sync-play"]')!;
    const a = modal.querySelector<HTMLVideoElement>('[data-testid="ab-compare-slot-A"] video')!;
    const b = modal.querySelector<HTMLVideoElement>('[data-testid="ab-compare-slot-B"] video')!;
    a.currentTime = 1.25;
    b.currentTime = 1.31;
    await act(async () => sync.click());
    expect([a.currentTime, b.currentTime]).toEqual([1.25, 1.31]); // Manual pause must not seek.
    await act(async () => sync.click());
    await act(async () => {
      a.currentTime = 3.948292;
      b.currentTime = 4;
      b.dispatchEvent(new Event("timeupdate"));
    });
    expect([a.currentTime, b.currentTime]).toEqual([4, 4]);
    await act(async () => sync.click());
    expect([a.currentTime, b.currentTime]).toEqual([0, 0]);
    await act(async () => {
      a.currentTime = 3;
      b.currentTime = 2.95;
      Object.defineProperty(a, "duration", { configurable: true, value: 3 });
      a.dispatchEvent(new Event("ended"));
    });
    expect([a.currentTime, b.currentTime]).toEqual([3, 3]); // Real media shorter than trim.

    // Adopt Slot B
    await act(async () => {
      modal.querySelector<HTMLButtonElement>('[data-testid="btn-adopt-slot-B"]')!.click();
    });
    expect(onSelectTake).toHaveBeenCalledWith(shot.id, "tk_cand_2", "video", { keepOriginalAudio: true });
    await act(async () => modal.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await act(async () => modal.querySelector<HTMLButtonElement>('[data-testid="btn-adopt-slot-B"]')!.click());
    expect(onSelectTake).toHaveBeenLastCalledWith(shot.id, "tk_cand_2", "video");

    // Star & delete non-selected candidate take (while selected take has no delete button!)
    expect(modal.querySelector(`[data-testid="btn-delete-candidate-${tk1.id}"]`)).toBeNull();
    await act(async () => {
      modal.querySelector<HTMLButtonElement>(`[data-testid="btn-modal-star-${tk2.id}"]`)!.click();
    });
    expect(starSpy).toHaveBeenCalledWith({
      projectId: ws.project.id,
      takeId: tk2.id,
      favorite: true,
    });

    await act(async () => {
      modal.querySelector<HTMLButtonElement>(`[data-testid="btn-delete-candidate-${tk2.id}"]`)!.click();
    });
    expect(delSpy).toHaveBeenCalledWith({
      projectId: ws.project.id,
      shotId: shot.id,
      takeId: tk2.id,
    });
  });
});
