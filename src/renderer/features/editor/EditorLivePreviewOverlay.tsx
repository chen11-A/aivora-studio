import { SEAM_SFX_OPTIONS } from "@shared/bgm-cues";
import type { SeamSfxKind } from "@shared/types/domain";
import type { LiveTransitionState } from "./timeline-math";

/**
 * Renders live WYSIWYG dip-to-black / cross-dissolve overlays and triggered WebAudio SFX pulse
 * badges directly over the Editor preview frame during real-time playback.
 */
export function EditorLivePreviewOverlay(props: {
  transition: LiveTransitionState;
  incomingPreviewSrc: string | null;
  incomingIsVideo: boolean;
  lastTriggeredSfx: { kind: SeamSfxKind; seq: number } | null;
}) {
  const { transition, incomingPreviewSrc, incomingIsVideo, lastTriggeredSfx } = props;
  const sfxLabel =
    lastTriggeredSfx && lastTriggeredSfx.kind !== "none"
      ? (SEAM_SFX_OPTIONS.find((o) => o.id === lastTriggeredSfx.kind)?.label ?? "")
      : "";

  return (
    <>
      {transition.type === "dip_to_black" && (
        <div
          data-testid="live-transition-dipblack"
          className="pointer-events-none absolute inset-0 bg-black z-10"
          style={{ opacity: transition.blackOpacity }}
        />
      )}
      {transition.type === "dissolve" && (
        <div
          data-testid="live-transition-dissolve"
          className="pointer-events-none absolute inset-0 z-10 overflow-hidden"
          style={{ opacity: transition.blendOpacity }}
        >
          {incomingPreviewSrc && !incomingIsVideo ? (
            <img src={incomingPreviewSrc} alt="" className="w-full h-full object-cover" />
          ) : (
            <div className="w-full h-full bg-white/12 backdrop-blur-[1px]" />
          )}
        </div>
      )}
      {transition.type !== "none" && (
        <div
          data-testid="live-transition-badge"
          className="pointer-events-none absolute top-2.5 left-2.5 z-20 px-2 py-0.5 rounded bg-black/70 text-[10px] text-white font-medium"
        >
          {transition.type === "dip_to_black" ? "实时预演：淡黑转场" : "实时预演：叠化转场"}
        </div>
      )}
      {sfxLabel && (
        <div
          key={lastTriggeredSfx?.seq}
          data-testid="live-sfx-pulse-badge"
          className="pointer-events-none absolute top-2.5 right-2.5 z-20 px-2 py-0.5 rounded bg-black/75 border border-amber-400/50 text-[10px] text-amber-300 font-medium aivora-icon-pop"
        >
          ⚡ {sfxLabel}
        </div>
      )}
    </>
  );
}
