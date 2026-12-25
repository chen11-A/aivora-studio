// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { useStudioStore } from "../../store/useStudioStore";
import { StoryboardStage } from "./StoryboardStage";
import { StoryboardCanvasView } from "./StoryboardCanvasView";
import { computeVisualReviewInputDigest } from "@shared/visual-review-digest";

let root: Root;
let host: HTMLDivElement;
const client = getDesktopClient();

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLElement.prototype.setPointerCapture = vi.fn();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  useEditHistoryStore.getState().clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useEditHistoryStore.getState().clear();
  useStudioStore.setState({ workspace: null, activeShotId: null, toast: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("M6 StoryboardCanvasView Single-Source-of-Truth Swimlane Graph & selectTake/moveShot Undo", () => {
  it("marks saved review stale after its visual prompt changes", async () => {
    const ws = structuredClone(await client.openDemoProject());
    const models = await client.getModelCenter();
    const shot = ws.shots[0]!;
    shot.seamState = { visualQcReport: { inputDigest: computeVisualReviewInputDigest(ws, shot.id, models), flaggedDrift: false, issues: [], summary: "抽样", checkedAt: new Date().toISOString() } };
    const render = () => root.render(React.createElement(StoryboardCanvasView, { scenes: ws.scenes, shots: ws.shots, takes: ws.takes, assets: ws.assets, activeShotId: shot.id, resolveSrc: () => null, onSelectShot: () => {}, onOpenDetailShot: () => {} }));
    await act(async () => { useStudioStore.setState({ workspace: ws, modelCenter: models }); render(); });
    expect(host.textContent).not.toContain("审片待复核");
    const updated = structuredClone(ws); updated.shots[0]!.visualPrompt += "改稿";
    await act(async () => { useStudioStore.setState({ workspace: updated }); root.render(React.createElement(StoryboardCanvasView, { scenes: updated.scenes, shots: updated.shots, takes: updated.takes, assets: updated.assets, activeShotId: shot.id, resolveSrc: () => null, onSelectShot: () => {}, onOpenDetailShot: () => {} })); });
    expect(host.textContent).toContain("审片待复核");
  });
  it("switches to Canvas view, renders scene swimlanes with character wardrobe/prop anchor nodes and tail_match connectors, and supports selectTake Ctrl+Z undo", async () => {
    const ws = await client.openDemoProject();
    const ep = ws.episodes[0]!;
    const epShots = ws.shots
      .filter((s) => s.episodeId === ep.id)
      .sort((a, b) => a.orderIndex - b.orderIndex);

    // Add a character with a locked wardrobe variant + a prop asset, and bind them to Shot 1
    const charAsset = ws.assets.find((a) => a.kind === "character")!;
    charAsset.variants = [
      {
        id: "look_raincoat",
        label: "雨夜蓑衣",
        description: "披深青蓑衣",
        mediaPath: charAsset.mediaPath,
        mediaSha256: null,
        locked: true,
        baseLookDerived: true,
      },
    ];
    ws.assets.push({
      ...charAsset,
      id: "prop_brass_key",
      kind: "prop",
      name: "黄铜钥匙",
      description: "刻有渡口编号的旧黄铜钥匙",
      mediaPath: null,
      mediaSha256: null,
      candidatePaths: [],
      variants: undefined,
    });

    const shot1 = epShots[0]!;
    shot1.characterAssetIds = [charAsset.id];
    shot1.assetVariantMap = { [charAsset.id]: "look_raincoat" };
    shot1.propAssetIds = ["prop_brass_key"];
    shot1.seamTransitionType = "tail_match";

    // Give Shot 1 two candidate image takes so cycling versions & Undo/Redo can be tested
    const tk1 = ws.takes.find((t) => t.shotId === shot1.id)!;
    ws.takes = ws.takes.filter((t) => t.shotId !== shot1.id || t.id === tk1.id);
    shot1.selectedVideoTakeId = null;
    shot1.selectedImageTakeId = tk1.id;
    const tk2 = {
      ...tk1,
      id: "tk_canvas_v2",
      versionNumber: 2,
      isSelected: false,
    };
    ws.takes.push(tk2);

    vi.spyOn(client, "selectTake").mockImplementation(async (req) => {
      const next = structuredClone(useStudioStore.getState().workspace!);
      const sh = next.shots.find((s) => s.id === req.shotId)!;
      if (req.kind === "image") sh.selectedImageTakeId = req.takeId;
      if (req.kind === "video") sh.selectedVideoTakeId = req.takeId;
      return next;
    });

    await act(async () => {
      useStudioStore.setState({
        workspace: ws,
        activeEpisodeId: ep.id,
        activeShotId: shot1.id,
        activeStage: "storyboard",
      });
      root.render(React.createElement(StoryboardStage));
    });

    // Switch to 3rd view mode: "节点画布"
    const canvasTab = host.querySelector<HTMLButtonElement>('[data-testid="btn-storyboard-view-canvas"]')!;
    expect(canvasTab).not.toBeNull();
    await act(async () => {
      canvasTab.click();
    });

    const canvas = host.querySelector('[data-testid="storyboard-canvas-view"]')!;
    expect(canvas).not.toBeNull();
    expect(canvas.querySelector('[data-testid="canvas-scene-swimlane-0"]')).not.toBeNull();

    // Character wardrobe variant & prop anchor nodes rendered from single source of truth
    expect(canvas.querySelector(`[data-testid="canvas-asset-node-${charAsset.id}"]`)?.textContent).toContain(
      "衣橱：雨夜蓑衣",
    );
    expect(canvas.querySelector('[data-testid="canvas-asset-node-prop_brass_key"]')?.textContent).toContain(
      "黄铜钥匙",
    );

    // Tail-match edge connector between Shot 1 and Shot 2
    const edge0 = canvas.querySelector('[data-testid="canvas-edge-0"]')!;
    expect(edge0.getAttribute("data-tail-match")).toBe("true");
    expect(edge0.textContent).toContain("尾帧接龙");

    // Zoom in control works
    await act(async () => {
      canvas.querySelector<HTMLButtonElement>('[data-testid="canvas-zoom-in"]')!.click();
    });
    expect(canvas.querySelector('[data-testid="canvas-zoom-label"]')?.textContent).toBe("115%");

    // Cycle candidate version on Shot 1 node -> selects tk_canvas_v2 AND records Undo command!
    await act(async () => {
      canvas.querySelector<HTMLButtonElement>('[data-testid="canvas-btn-cycle-0"]')!.click();
    });
    expect(
      useStudioStore.getState().workspace!.shots.find((s) => s.id === shot1.id)!.selectedImageTakeId,
    ).toBe("tk_canvas_v2");
    expect(useEditHistoryStore.getState().undoStack).toHaveLength(1);

    // Undo restores tk1.id!
    await act(async () => {
      await useEditHistoryStore.getState().undo();
    });
    expect(
      useStudioStore.getState().workspace!.shots.find((s) => s.id === shot1.id)!.selectedImageTakeId,
    ).toBe(tk1.id);
  });
});
