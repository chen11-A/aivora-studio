import { ACTION_SFX_OPTIONS, OVERLAY_PRESETS } from "@shared/soundscape";
import type { ActionSfxKind, ShotOverlayCard, SubtitleStyle } from "@shared/types/domain";
import { subtitlePreviewClass } from "./SubtitleStylePicker";

/**
 * Live WYSIWYG preview renderer for v2.3 2D comic packaging overlays, mirroring
 * the deterministic `libass` export geometry in `overlay-ass.ts`.
 */
export function ShotOverlayPreview(props: {
  card: ShotOverlayCard | null | undefined;
  offsetInShotSec: number;
  lastActionSfx: { kind: ActionSfxKind; seq: number } | null;
}) {
  const { card, offsetInShotSec, lastActionSfx } = props;
  const visible = Boolean(
    card &&
      offsetInShotSec >= Math.max(0, card.startSec - 0.05) &&
      offsetInShotSec <= card.startSec + card.durationSec,
  );
  const meta = card ? OVERLAY_PRESETS.find((p) => p.id === card.preset) : null;
  const actionLabel = lastActionSfx
    ? (ACTION_SFX_OPTIONS.find((o) => o.id === lastActionSfx.kind)?.label ?? lastActionSfx.kind)
    : "";

  return (
    <>
      {visible && card && (
        <>
          {card.preset === "system_panel" && (
            <div
              data-testid="live-overlay-card"
              data-preset="system_panel"
              className="pointer-events-none absolute top-3 right-3 z-20 max-w-[68%] rounded-lg bg-[#0b1218]/88 backdrop-blur-xs shadow-xl overflow-hidden aivora-frame-fade"
              style={{ border: `1.5px solid ${card.accentColor}` }}
            >
              <div className="h-1 w-full" style={{ backgroundColor: card.accentColor }} />
              <div className="px-3 py-2 flex flex-col gap-0.5">
                <span className="text-[9px] font-bold tracking-wider uppercase" style={{ color: card.accentColor }}>
                  [ {meta?.badge ?? "SYSTEM"} ]
                </span>
                <span className="text-[13px] font-bold text-white leading-snug">{card.title}</span>
                {card.subtitle && <span className="text-[10px] text-slate-200">{card.subtitle}</span>}
              </div>
            </div>
          )}

          {card.preset === "character_card" && (
            <div
              data-testid="live-overlay-card"
              data-preset="character_card"
              className="pointer-events-none absolute left-3 bottom-12 z-20 max-w-[64%] rounded-r-md bg-[#0c1014]/88 backdrop-blur-xs shadow-xl flex overflow-hidden aivora-frame-fade"
            >
              <div className="w-1.5 shrink-0" style={{ backgroundColor: card.accentColor }} />
              <div className="px-3 py-1.5 flex flex-col gap-0.5">
                <span className="text-[8px] font-bold tracking-widest uppercase" style={{ color: card.accentColor }}>
                  {meta?.badge ?? "CHARACTER"}
                </span>
                <span className="text-[14px] font-bold text-white leading-tight">{card.title}</span>
                {card.subtitle && <span className="text-[10px] text-slate-300">{card.subtitle}</span>}
              </div>
            </div>
          )}

          {card.preset === "chapter_title" && (
            <div
              data-testid="live-overlay-card"
              data-preset="chapter_title"
              className="pointer-events-none absolute inset-x-8 top-1/2 -translate-y-1/2 z-20 rounded-lg bg-[#0a0d10]/85 backdrop-blur-xs shadow-2xl text-center overflow-hidden aivora-frame-fade"
              style={{ border: `1px solid ${card.accentColor}` }}
            >
              <div className="px-4 py-3 flex flex-col items-center gap-0.5">
                <span className="text-[9px] font-bold tracking-[0.2em]" style={{ color: card.accentColor }}>
                  {meta?.badge ?? "EPISODE TITLE"}
                </span>
                <span className="text-[17px] font-extrabold text-white tracking-wide">{card.title}</span>
                {card.subtitle && <span className="text-[11px] text-slate-200">{card.subtitle}</span>}
              </div>
              <div className="h-1 w-full" style={{ backgroundColor: card.accentColor }} />
            </div>
          )}

          {card.preset === "cliffhanger_outro" && (
            <div
              data-testid="live-overlay-card"
              data-preset="cliffhanger_outro"
              className="pointer-events-none absolute inset-x-10 top-1/3 z-20 rounded-lg bg-[#180a0c]/90 backdrop-blur-xs shadow-2xl text-center overflow-hidden aivora-frame-fade"
              style={{ border: `2px solid ${card.accentColor}` }}
            >
              <div className="h-1.5 w-full" style={{ backgroundColor: card.accentColor }} />
              <div className="px-4 py-2.5 flex flex-col items-center gap-0.5">
                <span className="text-[9px] font-bold tracking-widest" style={{ color: card.accentColor }}>
                  ★ {meta?.badge ?? "NEXT EPISODE"} ★
                </span>
                <span className="text-[16px] font-extrabold text-[#ffd412]">{card.title}</span>
                {card.subtitle && <span className="text-[11px] text-slate-100">{card.subtitle}</span>}
              </div>
            </div>
          )}
        </>
      )}

      {actionLabel && (
        <div
          key={lastActionSfx?.seq}
          data-testid="live-action-sfx-badge"
          className="pointer-events-none absolute bottom-12 right-3 z-20 px-2 py-0.5 rounded bg-black/80 border border-sky-400/50 text-[10px] text-sky-300 font-medium aivora-icon-pop"
        >
          ⚡ 动作音效：{actionLabel}
        </div>
      )}
    </>
  );
}

/**
 * Renders live Editor subtitle preview — with real-time character-by-character gold sweep
 * when `style === "karaoke"`.
 * When episode-global SRT cues (`episodeCues`) are active, resolves continuously by `playheadSec`
 * across shot boundaries so cross-shot subtitles never truncate, flash, or replay Karaoke sweep.
 */
export function EditorSubtitlePreviewBar(props: {
  text: string;
  cues?: ReadonlyArray<{ startSec: number; endSec: number; text: string }>;
  episodeCues?: ReadonlyArray<{ startSec: number; endSec: number; text: string }>;
  playheadSec?: number;
  style: SubtitleStyle;
  aspectRatio?: "16:9" | "9:16";
  offsetInShotSec: number;
  shotDurationSec: number;
}) {
  const { text, cues, episodeCues, playheadSec = 0, style, aspectRatio = "16:9", offsetInShotSec, shotDurationSec } = props;
  const validEpCues = (episodeCues ?? []).filter(
    (c) => c.text.trim().length > 0 && c.endSec > c.startSec + 0.02,
  );
  let activeText = text;
  let localOffset = offsetInShotSec;
  let localDur = shotDurationSec;

  if (validEpCues.length > 0) {
    const hit =
      validEpCues.find((c) => playheadSec >= c.startSec && playheadSec < c.endSec) ??
      validEpCues.find((c) => playheadSec >= c.startSec && playheadSec <= c.endSec);
    if (!hit) return null;
    activeText = hit.text.trim();
    localOffset = Math.max(0, playheadSec - hit.startSec);
    localDur = Math.max(0.1, hit.endSec - hit.startSec);
  } else {
    const timedCues = (cues ?? []).filter((c) => c.text.trim().length > 0 && c.endSec > c.startSec + 0.02);
    if (timedCues.length > 0) {
      const hit =
        timedCues.find((c) => offsetInShotSec >= c.startSec && offsetInShotSec < c.endSec) ??
        timedCues.find((c) => offsetInShotSec >= c.startSec && offsetInShotSec <= c.endSec);
      if (!hit) return null;
      activeText = hit.text.trim();
      localOffset = Math.max(0, offsetInShotSec - hit.startSec);
      localDur = Math.max(0.1, hit.endSec - hit.startSec);
    }
  }
  if (!activeText) return null;

  // Match exported 9:16 ASS MarginV: stay cleanly above the 21% Douyin/Hongguo bottom danger zone.
  const bottomPosClass = aspectRatio === "9:16" ? "bottom-[23%] inset-x-3" : "bottom-3 inset-x-4";

  if (style !== "karaoke") {
    return (
      <div
        data-testid="live-preview-subtitle"
        className={`absolute ${bottomPosClass} text-center pointer-events-none z-20`}
      >
        <span className={`inline-block px-3 py-1 rounded-md text-[13px] ${subtitlePreviewClass(style)}`}>
          {activeText}
        </span>
      </div>
    );
  }

  const chars = Array.from(activeText);
  const progress = Math.max(0.15, Math.min(1, localOffset / Math.max(0.1, localDur)));
  const litCount = Math.max(1, Math.round(chars.length * progress));

  return (
    <div
      data-testid="live-karaoke-subtitle"
      className={`absolute ${bottomPosClass} text-center pointer-events-none z-20`}
    >
      <span className={`inline-block px-3.5 py-1 rounded-md text-[14px] ${subtitlePreviewClass("karaoke")}`}>
        <span className="text-[#ffd412]">{chars.slice(0, litCount).join("")}</span>
        <span className="text-white/90">{chars.slice(litCount).join("")}</span>
      </span>
    </div>
  );
}
