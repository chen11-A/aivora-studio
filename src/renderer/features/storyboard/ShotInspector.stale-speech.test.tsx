// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPreservedOriginalAudioSnapshot, buildSpeechSnapshot, resolveEffectiveSpeechTake } from "@shared/media-selection";
import type { Shot, Take } from "@shared/types/domain";
import { useStudioStore } from "../../store/useStudioStore";
import { getDesktopClient } from "../../lib/desktop-client";
import { ShotInspector } from "./ShotInspector";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("ShotInspector stale speech badge regression", () => {
  it("offers re-dubbing for stale dialogue, but only playback when only ambient audio remains", async () => {
    const ws = await getDesktopClient().openDemoProject();
    const charAsset = ws.assets.find((a) => a.kind === "character")!;
    const baseShot = ws.shots[0]!;
    const scene = ws.scenes.find((sc) => sc.id === baseShot.sceneId) ?? ws.scenes[0]!;

    const shot: Shot = {
      ...baseShot,
      dialogue: "这份账本我已经发给律所了！（改词版）",
      subtitle: "这份账本我已经发给律所了！（改词版）",
      speaker: charAsset.name,
      speakerAssetId: charAsset.id,
      speakerStatus: "confirmed",
      selectedSpeechTakeId: "tk_sp_old",
    };

    const oldSpeechTake: Take = {
      id: "tk_sp_old",
      shotId: shot.id,
      kind: "speech",
      versionNumber: 1,
      mediaPath: "assets/old_speech.wav",
      mediaSha256: "abc123",
      promptSnapshot: buildSpeechSnapshot("这份账本我已经发给律所了！", charAsset.voiceId ?? "alloy"),
      providerInfo: "本地导入音频",
      isSelected: true,
      durationSec: 2.5,
      createdAt: "2026-01-01T00:00:00Z",
    };

    const resolution = resolveEffectiveSpeechTake(shot, [oldSpeechTake], ws.assets);
    expect(resolution.take).toBeNull();
    expect(resolution.rawSelectedTake?.id).toBe("tk_sp_old");

    act(() => {
      root.render(
        React.createElement(ShotInspector, {
          currentShot: shot,
          shotIndex: 0,
          epScene: scene,
          epShotsCount: ws.shots.length,
          castAssets: ws.assets,
          speechTake: resolution.take,
          rawSpeechTake: resolution.rawSelectedTake,
          speechSrc: null,
        }),
      );
    });

    const staleBadge = host.querySelector('[data-testid="speech-stale-badge"]');
    expect(staleBadge).toBeTruthy();
    expect(staleBadge?.textContent).toBe("台词已改·待重配");
    expect(host.querySelector('[data-testid="btn-play-speech"]')).toBeNull();
    expect(host.textContent).not.toContain("尚未配音");
    expect(host.textContent).toContain("AI 配音");

    const ambientShot = { ...shot, dialogue: "", subtitle: "十年后" };
    const ambientTake = { ...oldSpeechTake, promptSnapshot: buildPreservedOriginalAudioSnapshot("") };
    const ambient = resolveEffectiveSpeechTake(ambientShot, [ambientTake], ws.assets);
    expect(ambient.take).toBe(ambientTake);
    act(() => {
      root.render(
        React.createElement(ShotInspector, {
          currentShot: ambientShot,
          shotIndex: 0,
          epScene: scene,
          epShotsCount: ws.shots.length,
          castAssets: ws.assets,
          speechTake: ambient.take,
          rawSpeechTake: ambient.rawSelectedTake,
          speechSrc: "data:audio/wav;base64,UklGRg==",
        }),
      );
    });
    expect(host.querySelector('[data-testid="btn-play-speech"]')).toBeTruthy();
    expect(host.textContent).not.toContain("AI 配音");
    expect(host.textContent).not.toContain("怎么说");
  });

  it("编辑怎么说只保存当前镜头的读法，对旧路由明确提示不生效", async () => {
    const client = getDesktopClient();
    const ws = await client.openDemoProject();
    const mc = await client.getModelCenter();
    mc.routing.tts = { source: "provider", sourceId: "test", modelId: "tts-1" };
    const shot = { ...ws.shots[0]!, dialogue: "你去哪儿？", speechStyle: "轻声" };
    const editShot = vi.fn();
    const before = useStudioStore.getState();
    try {
      act(() => {
        useStudioStore.setState({ modelCenter: mc, editShot });
        root.render(React.createElement(ShotInspector, {
          currentShot: shot, shotIndex: 0, epScene: ws.scenes[0], epShotsCount: 1, castAssets: ws.assets,
          speechTake: null, speechSrc: null,
        }));
      });
      const input = host.querySelector<HTMLInputElement>('input[placeholder^="可选，如："]')!;
      expect(input.value).toBe("轻声");
      expect(host.textContent).toContain("本次只读台词");
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(input, "放慢，句尾落下");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(editShot).toHaveBeenCalledExactlyOnceWith({ shotId: shot.id, speechStyle: "放慢，句尾落下" });
    } finally {
      act(() => useStudioStore.setState({ modelCenter: before.modelCenter, editShot: before.editShot }));
    }
  });
});
