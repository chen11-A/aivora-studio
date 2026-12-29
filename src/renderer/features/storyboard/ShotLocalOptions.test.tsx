// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Shot, Take } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { ShotLocalOptions } from "./ShotLocalOptions";
import { shotLocalOptions } from "./shot-local-options";

let root: Root;
let host: HTMLDivElement;
let shot: Shot;
let image: Take;
let video: Take;
const onImport = vi.fn();
const onReviewFlow = vi.fn();
const button = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
const click = (id: string) => act(async () => { button(id).click(); });
const mount = () => act(async () => {
  root.render(<ShotLocalOptions shot={shot} takes={[video, image]} activeTake={video}
    resolveSrc={(s) => s ?? null} portrait={false} dragging={false}
    speechSrc={null} preservedAudioSrc={null} videoRef={React.createRef<HTMLVideoElement>()}
    onImport={onImport} onReviewFlow={onReviewFlow} />);
});

beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const ws = structuredClone(await getDesktopClient().openDemoProject());
  shot = ws.shots[0]!;
  image = { ...ws.takes[0]!, shotId: shot.id, kind: "image", id: "i", mediaPath: "shot.png", versionNumber: 1 };
  video = { ...image, id: "v", kind: "video", mediaPath: "shot.mp4", versionNumber: 2 };
  Object.assign(shot, { visualPrompt: "保留手的动作", videoPlanMode: "still_motion", selectedImageTakeId: "i", selectedVideoTakeId: "v" });
  useStudioStore.setState({ modelCenter: null, modelCenterOpen: false, saveState: "saved" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useStudioStore.setState({ modelCenterOpen: false });
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("静帧计划与试拉不播放原视频，也不替换原选版", async () => {
  const before = structuredClone(shot);
  await mount();
  expect(host.querySelector("video")).toBeNull();
  expect(host.querySelector("img")?.getAttribute("src")).toBe("shot.png");
  await click("shot-options-open");
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="预演 V1 缓拉"]')!.click());
  expect(host.querySelector('[data-trial="缓拉"]')?.getAttribute("data-take-id")).toBe("i");
  expect(host.querySelector("video")).toBeNull();
  expect(shot).toEqual(before);
  expect(onImport).not.toHaveBeenCalled();
  expect(onReviewFlow).not.toHaveBeenCalled();
});

it("没连模型时只执行作者点选的本地动作，保持本镜输入", async () => {
  const before = structuredClone(shot);
  await mount();
  await click("shot-options-open");
  expect(host.querySelectorAll('[data-available="false"]')).toHaveLength(2);
  await click("shot-option-import-image");
  expect(onImport).toHaveBeenCalledWith("image");
  expect(onReviewFlow).not.toHaveBeenCalled();
  await click("shot-options-open");
  await click("shot-option-models");
  expect(useStudioStore.getState().modelCenterOpen).toBe(true);
  expect(onReviewFlow).not.toHaveBeenCalled();
  useStudioStore.getState().setModelCenterOpen(false);
  await click("shot-options-open");
  await click("shot-option-flow");
  expect(onReviewFlow).toHaveBeenCalledTimes(1);
  expect(shot).toEqual(before);
});

it("拒绝稿、他镜图片、预演模型及图卡不能用作本镜推拉素材", () => {
  const options = shotLocalOptions(null, shot, [video, { ...image, rejected: true },
    { ...image, shotId: "other" }, { ...image, providerInfo: "[3D预演垫图]" }, { ...image, mediaPath: "card.svg" }]);
  expect(options.raster).toHaveLength(0);
  expect(options.canAddCard).toBe(false);
  const empty = { ...shot, selectedImageTakeId: null, selectedVideoTakeId: null };
  expect(shotLocalOptions(null, { ...empty, locked: false }, []).canAddCard).toBe(true);
  expect(shotLocalOptions(null, { ...empty, locked: true }, []).canAddCard).toBe(false);
});
