// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSpeechSnapshot } from "@shared/media-selection";
import type { ProjectWorkspace, Shot, Take } from "@shared/types/domain";
import { createBrowserPreviewApi } from "../../lib/browser-preview-api";
import { useStudioStore } from "../../store/useStudioStore";
import { CharacterVoicePreview } from "./voice-preview";

let root: Root;
let host: HTMLDivElement;
let ws: ProjectWorkspace;
let shot: Shot;
const showToast = vi.fn();
const oldState = useStudioStore.getState();

beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  ws = await createBrowserPreviewApi().openDemoProject();
  const actor = ws.assets.find((a) => a.kind === "character")!;
  shot = {
    ...ws.shots[0]!, dialogue: "原来你还在。", speaker: actor.name, speakerStatus: "confirmed",
    speakerAssetId: actor.id, selectedSpeechTakeId: "spoken",
  };
  const take: Take = {
    id: "spoken", kind: "speech", shotId: shot.id, mediaPath: "assets/已采用.wav",
    promptSnapshot: buildSpeechSnapshot(shot.dialogue, actor.voiceId!), mediaSha256: "hash",
    versionNumber: 1, providerInfo: "本地导入音频", isSelected: true, createdAt: "2026-01-01", durationSec: 2,
  };
  ws.shots = [shot];
  ws.takes = [{ ...take, id: "candidate", mediaPath: "assets/未采用.wav", isSelected: false }, take];
  useStudioStore.setState({ activeEpisodeId: shot.episodeId, showToast });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useStudioStore.setState(oldState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function render() {
  act(() => root.render(<CharacterVoicePreview workspace={ws} actor={ws.assets.find((a) => a.kind === "character")!} />));
  return host.querySelector("button")!;
}

describe("角色页试听本集有效配音", () => {
  it("播放已采用台词，切换分集时停止，不回退到别集", async () => {
    const btn = render();
    const audio = host.querySelector("audio")!;
    expect(audio.getAttribute("src")).toBe("assets/已采用.wav");
    expect(btn.title).toContain(shot.dialogue);
    const play = vi.spyOn(audio, "play").mockResolvedValue();
    const pause = vi.spyOn(audio, "pause").mockImplementation(() => undefined);
    await act(async () => btn.click());
    expect(play).toHaveBeenCalledOnce();
    act(() => audio.dispatchEvent(new Event("playing")));
    expect(btn.textContent).toBe("停止");
    act(() => useStudioStore.setState({ activeEpisodeId: "elsewhere" }));
    expect(pause).toHaveBeenCalled();
    expect(host.querySelector("audio")).toBeNull();
    expect(host.querySelector("button")!.disabled).toBe(true);
  });

  it("拆镜共享同一个音频时，试听只播当前台词采用的区间", async () => {
    shot.speechOffsetSec = 2;
    shot.speechTrimEndSec = 3.75;
    ws.takes[1]!.durationSec = 4;
    const btn = render();
    const audio = host.querySelector("audio")!;
    expect(audio.getAttribute("src")).toBe("assets/已采用.wav#t=2,3.75");
    vi.spyOn(audio, "play").mockResolvedValue();
    const pause = vi.spyOn(audio, "pause").mockImplementation(() => undefined);
    await act(async () => btn.click());
    expect(audio.currentTime).toBe(2);
    act(() => {
      audio.currentTime = 3.5;
      audio.dispatchEvent(new Event("timeupdate"));
    });
    expect(pause).not.toHaveBeenCalled();
    act(() => {
      audio.currentTime = 3.75;
      audio.dispatchEvent(new Event("timeupdate"));
    });
    expect(pause).toHaveBeenCalledOnce();
    await act(async () => btn.click());
    expect(audio.currentTime).toBe(2);
  });

  it.each([
    { dialogue: "" }, { dialogue: "改了台词" }, { speakerStatus: "unconfirmed" as const },
    { speakerAssetId: "someone-else" }, { selectedSpeechTakeId: null },
  ])("无已确认的有效台词时不模拟声音 %o", (changes) => {
    Object.assign(shot, changes);
    expect(render().disabled).toBe(true);
    expect(host.querySelector("audio")).toBeNull();
  });

  it("声线变更后不播旧声线，旧工程同名角色不按名字猜", () => {
    const actor = ws.assets.find((a) => a.kind === "character")!;
    const originalVoice = actor.voiceId;
    actor.voiceId = "zh_male_elder";
    expect(render().disabled).toBe(true);
    actor.voiceId = originalVoice;
    shot.speakerAssetId = null;
    expect(render().disabled).toBe(false);
    ws.assets.push({ ...actor, id: "same-name" });
    expect(render().disabled).toBe(true);
  });

  it("音频无法播放时给出修复入口说明", async () => {
    const btn = render();
    vi.spyOn(host.querySelector("audio")!, "play").mockRejectedValue(new Error("broken file"));
    await act(async () => btn.click());
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("分镜页"));
    expect(btn.textContent).toBe("试听本集");
  });
});
