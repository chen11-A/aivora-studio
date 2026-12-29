// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeAudioSyncBadge,
  computeSafeZoneRegions,
  computeSpeakerBboxStyle,
  MediaPlayerOverlay,
  normalizeSpeakerBbox,
  toggleSafeZoneAspectMode,
} from "./MediaPlayerOverlay";

describe("MediaPlayerOverlay geometry helpers", () => {
  it("computes 9:16 TikTok/Shorts/Reels exclusion regions and 16:9 broadcast frames", () => {
    const tiktok = computeSafeZoneRegions("9:16_tiktok");
    expect(tiktok.map((r) => r.id)).toEqual([
      "top-bar-avoid",
      "right-icons-avoid",
      "bottom-caption-avoid",
      "vertical-safe-content",
    ]);
    const bottomAvoid = tiktok.find((r) => r.id === "bottom-caption-avoid")!;
    const rightAvoid = tiktok.find((r) => r.id === "right-icons-avoid")!;
    expect(bottomAvoid.heightPct).toBe(22);
    expect(bottomAvoid.topPct).toBe(78);
    expect(rightAvoid.widthPct).toBe(17);
    expect(rightAvoid.leftPct).toBe(83);

    const shorts = computeSafeZoneRegions("9:16_shorts");
    expect(shorts.find((r) => r.id === "bottom-caption-avoid")?.heightPct).toBe(24);

    const reels = computeSafeZoneRegions("9:16_reels");
    expect(reels.find((r) => r.id === "right-icons-avoid")?.widthPct).toBe(15);

    const broadcast = computeSafeZoneRegions("16:9_broadcast");
    expect(broadcast).toHaveLength(2);
    expect(broadcast[0]).toMatchObject({ id: "action-safe", topPct: 5, leftPct: 5, widthPct: 90, heightPct: 90 });
    expect(broadcast[1]).toMatchObject({ id: "title-safe", topPct: 10, leftPct: 10, widthPct: 80, heightPct: 80 });

    expect(computeSafeZoneRegions("off")).toEqual([]);
  });

  it("toggles cleanly between 9:16 vertical presets and 16:9 broadcast frame", () => {
    expect(toggleSafeZoneAspectMode("9:16_tiktok", "9:16_shorts")).toBe("16:9_broadcast");
    expect(toggleSafeZoneAspectMode("16:9_broadcast", "9:16_shorts")).toBe("9:16_shorts");
    expect(toggleSafeZoneAspectMode("off", "9:16_reels")).toBe("16:9_broadcast");
  });

  it("normalizes and clamps speaker bounding boxes in both object and tuple formats", () => {
    expect(normalizeSpeakerBbox({ x: -0.2, y: 0.1, width: 0.5, height: 1.4 })).toEqual({
      x: 0,
      y: 0.1,
      width: 0.5,
      height: 0.9,
    });
    expect(normalizeSpeakerBbox([0.2, 0.25, 0.7, 0.85])).toEqual({
      x: 0.2,
      y: 0.25,
      width: 0.5,
      height: 0.6,
    });
    expect(normalizeSpeakerBbox({ x: 0.5, y: 0.5, width: 0, height: 0.2 })).toBeNull();

    const style = computeSpeakerBboxStyle([0.1, 0.2, 0.6, 0.8], { width: 1080, height: 1920 });
    expect(style).not.toBeNull();
    expect(style!.css).toEqual({ left: "10%", top: "20%", width: "50%", height: "60%" });
    expect(style!.pixelRect).toEqual({ x: 108, y: 384, width: 540, height: 1152 });
  });

  it("computes audio-video sync status and frame-step label", () => {
    expect(computeAudioSyncBadge({ avDriftMs: 18, fps: 24, currentFrame: 12, totalFrames: 72 })).toEqual({
      status: "aligned",
      label: "音画同步 +18ms",
      frameLabel: "F 012/072 · 24fps",
    });
    expect(computeAudioSyncBadge({ avDriftMs: -85 }).status).toBe("minor_drift");
    expect(computeAudioSyncBadge({ avDriftMs: 165 }).status).toBe("out_of_sync");
    expect(computeAudioSyncBadge({ avDriftMs: null, hasSpeech: false }).status).toBe("idle");
  });
});

describe("MediaPlayerOverlay component", () => {
  let host: HTMLDivElement;
  let root: Root;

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
    vi.unstubAllGlobals();
  });

  it("toggles 9:16 vertical safe zones vs 16:9 safe box and renders speakerBbox & sync badges", async () => {
    await act(async () => {
      root.render(
        <MediaPlayerOverlay
          aspectRatio="9:16"
          avDriftMs={15}
          fps={24}
          currentFrame={24}
          totalFrames={96}
          speakerBboxes={[
            {
              id: "char-1",
              label: "林晚照",
              bbox: [0.2, 0.15, 0.75, 0.75],
              confidence: 0.94,
              isSpeaking: true,
            },
          ]}
        />,
      );
    });

    expect(host.querySelector('[data-testid="media-player-frame-badge"]')?.textContent).toContain(
      "F 024/096 · 24fps",
    );
    expect(host.querySelector('[data-testid="media-player-av-sync-badge"]')?.textContent).toContain(
      "音画同步 +15ms",
    );
    expect(host.querySelectorAll('[data-testid="media-player-speaker-bbox"]')).toHaveLength(1);
    expect(host.textContent).toContain("林晚照 94%");

    // Click safe zone toggle -> activates 9:16 TikTok safe zone
    await act(async () => {
      (host.querySelector('[data-testid="btn-overlay-toggle-aspect"]') as HTMLButtonElement).click();
    });
    expect(host.querySelector('[data-testid="media-player-safe-zones"]')?.getAttribute("data-preset")).toBe(
      "9:16_tiktok",
    );
    expect(host.textContent).toContain("TikTok 底部文案与进度避让");

    // Click again -> switches to 16:9 broadcast safe box
    await act(async () => {
      (host.querySelector('[data-testid="btn-overlay-toggle-aspect"]') as HTMLButtonElement).click();
    });
    expect(host.querySelector('[data-testid="media-player-safe-zones"]')?.getAttribute("data-preset")).toBe(
      "16:9_broadcast",
    );
    expect(host.textContent).toContain("90% 动作安全框");

    // Toggle speaker boxes off
    await act(async () => {
      (host.querySelector('[data-testid="btn-overlay-toggle-speakers"]') as HTMLButtonElement).click();
    });
    expect(host.querySelectorAll('[data-testid="media-player-speaker-bbox"]')).toHaveLength(0);
  });
});
