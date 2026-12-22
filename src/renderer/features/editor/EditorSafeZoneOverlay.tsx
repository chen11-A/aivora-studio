import type { AspectRatio, ColorGradePreset, ShotImpactFx, ShotReframe } from "@shared/types/domain";
import { getColorGradePreviewCss, hasActiveReframe } from "@shared/types/v24-cinematics";

/**
 * Computes real-time CSS preview transform/filter/flash opacity matching FFmpeg v2.4 export semantics
 * so creators see color grades, focal reframe, opening white flash, and camera shake live in Editor.
 */
export function computeLiveCinematicPreview(input: {
  colorGrade: ColorGradePreset;
  reframe?: ShotReframe | null;
  impactFx?: ShotImpactFx;
  offsetInShotSec: number;
  inFreezeTail?: boolean;
  isStillImage?: boolean;
  cameraMove?: string;
  shotDurationSec?: number;
}): {
  mediaStyle: React.CSSProperties;
  flashOpacity: number;
} {
  const filter = getColorGradePreviewCss(input.colorGrade);
  let zoom = hasActiveReframe(input.reframe) ? Math.max(1, Math.min(2.5, input.reframe!.zoom)) : 1;
  let txPct = hasActiveReframe(input.reframe) ? -(input.reframe!.panX * ((zoom - 1) / (2 * zoom)) * 100) : 0;
  let tyPct = hasActiveReframe(input.reframe) ? -(input.reframe!.panY * ((zoom - 1) / (2 * zoom)) * 100) : 0;

  if (input.isStillImage && input.cameraMove && input.cameraMove !== "固定") {
    const dur = Math.max(0.5, input.shotDurationSec ?? 4);
    const p = Math.max(0, Math.min(1, input.offsetInShotSec / dur));
    if (input.cameraMove === "缓推") {
      zoom *= 1 + 0.12 * p;
    } else if (input.cameraMove === "缓拉") {
      zoom *= 1.12 - 0.12 * p;
    } else if (input.cameraMove === "横摇" || input.cameraMove === "跟拍") {
      zoom = Math.max(zoom, 1.08);
      txPct += -3 + 6 * p;
    } else if (input.cameraMove === "微摇") {
      zoom = Math.max(zoom, 1.04);
      txPct += Math.sin(input.offsetInShotSec * 1.8) * 1.1;
      tyPct += Math.cos(input.offsetInShotSec * 1.4) * 0.7;
    }
  }

  let shakePxX = 0;
  let shakePxY = 0;
  if (input.impactFx === "shake_light" && input.offsetInShotSec < 0.75) {
    const decay = 1 - input.offsetInShotSec / 0.75;
    zoom = Math.max(zoom, 1.04);
    shakePxX = Math.sin(input.offsetInShotSec * 44) * 5 * decay;
    shakePxY = Math.cos(input.offsetInShotSec * 37) * 4 * decay;
  } else if (input.impactFx === "shake_heavy" && input.offsetInShotSec < 0.9) {
    const decay = 1 - input.offsetInShotSec / 0.9;
    zoom = Math.max(zoom, 1.07);
    shakePxX = Math.sin(input.offsetInShotSec * 54) * 10 * decay;
    shakePxY = Math.cos(input.offsetInShotSec * 45) * 8 * decay;
  }

  const flashOpacity =
    input.impactFx === "impact_flash" && input.offsetInShotSec >= 0 && input.offsetInShotSec < 0.28
      ? Number((1 - input.offsetInShotSec / 0.28).toFixed(3))
      : 0;

  const transformParts: string[] = [];
  if (zoom > 1.001) transformParts.push(`scale(${zoom.toFixed(3)})`);
  if (Math.abs(txPct) > 0.05 || Math.abs(tyPct) > 0.05) {
    transformParts.push(`translate(${txPct.toFixed(2)}%, ${tyPct.toFixed(2)}%)`);
  }
  if (Math.abs(shakePxX) > 0.1 || Math.abs(shakePxY) > 0.1) {
    transformParts.push(`translate(${shakePxX.toFixed(1)}px, ${shakePxY.toFixed(1)}px)`);
  }

  return {
    mediaStyle: {
      filter: filter === "none" ? undefined : filter,
      transform: transformParts.length > 0 ? transformParts.join(" ") : undefined,
      transformOrigin: "center center",
    },
    flashOpacity,
  };
}

/**
 * Pure preview-only safe-zone guide overlay (NEVER burned into exported MP4):
 * - 9:16: Douyin / Hongguo short-drama UI exclusion masks (top bar, right interaction buttons, bottom caption zone)
 * - 16:9: Broadcast 90% action-safe and 80% title-safe frame guides
 */
export function EditorSafeZoneOverlay(props: {
  visible: boolean;
  aspectRatio: AspectRatio;
  flashOpacity: number;
  inFreezeTail: boolean;
}) {
  const { visible, aspectRatio, flashOpacity, inFreezeTail } = props;

  return (
    <>
      {flashOpacity > 0.01 && (
        <div
          aria-hidden="true"
          data-testid="live-impact-flash"
          className="pointer-events-none absolute inset-0 z-20 bg-white"
          style={{ opacity: flashOpacity }}
        />
      )}
      {inFreezeTail && (
        <div
          data-testid="live-freeze-tail-badge"
          className="pointer-events-none absolute top-2.5 right-2.5 z-20 px-2 py-0.5 rounded-full bg-cyan-950/85 border border-cyan-400/70 text-[10px] font-medium text-cyan-200"
        >
          ❄ 末帧定格中
        </div>
      )}
      {visible && (
        <div
          aria-hidden="true"
          data-testid="editor-safe-zone-overlay"
          className="pointer-events-none absolute inset-0 z-30"
        >
          {aspectRatio === "9:16" ? (
            <>
              <div className="absolute top-0 left-0 right-0 h-[11%] bg-rose-500/18 border-b border-dashed border-rose-400/70 flex items-center justify-center">
                <span className="text-[9px] text-rose-200/95 bg-black/55 px-1.5 rounded">顶部状态栏避让</span>
              </div>
              <div className="absolute right-0 top-[40%] bottom-[21%] w-[17%] bg-rose-500/18 border-l border-y border-dashed border-rose-400/70 flex items-center justify-center">
                <span className="text-[8px] text-rose-200/95 bg-black/55 px-0.5 rounded [writing-mode:vertical-rl]">
                  点赞/评论区
                </span>
              </div>
              <div className="absolute bottom-0 left-0 right-0 h-[21%] bg-rose-500/20 border-t border-dashed border-rose-400/75 flex items-end justify-start p-2">
                <span className="text-[9px] text-rose-200/95 bg-black/60 px-1.5 py-0.5 rounded">
                  抖音/红果底部文案与进度条避让区
                </span>
              </div>
              <div className="absolute top-[11%] bottom-[21%] left-[4%] right-[17%] border border-dashed border-emerald-400/75 rounded-sm" />
            </>
          ) : (
            <>
              <div className="absolute inset-[5%] border border-dashed border-amber-400/65 rounded-sm">
                <span className="absolute top-1 left-1.5 text-[9px] text-amber-200/90 bg-black/55 px-1 rounded">
                  90% 动作安全框
                </span>
              </div>
              <div className="absolute inset-[10%] border border-dashed border-emerald-400/75 rounded-sm">
                <span className="absolute bottom-1 right-1.5 text-[9px] text-emerald-200/90 bg-black/55 px-1 rounded">
                  80% 字幕/标题安全框
                </span>
              </div>
            </>
          )}
        </div>
      )}
    </>
  );
}
