import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Activity, Frame, Monitor, Smartphone, UserCheck } from "lucide-react";
import type { AspectRatio, Shot } from "../../shared/types/domain";
import { useStudioStore } from "../store/useStudioStore";

export type SafeZonePreset =
  | "off"
  | "9:16_tiktok"
  | "9:16_shorts"
  | "9:16_reels"
  | "16:9_broadcast";

export type SafeZoneRegion = {
  id: string;
  label: string;
  kind: "avoid" | "safe";
  topPct: number;
  leftPct: number;
  widthPct: number;
  heightPct: number;
};

export type NormalizedBbox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type SpeakerBboxInput = NormalizedBbox | [number, number, number, number];

export type SpeakerBboxOverlayItem = {
  id?: string;
  label: string;
  bbox: SpeakerBboxInput;
  confidence?: number;
  isSpeaking?: boolean;
};

export type AudioSyncStatus = "aligned" | "minor_drift" | "out_of_sync" | "idle";

export type AudioSyncBadgeInfo = {
  status: AudioSyncStatus;
  label: string;
  frameLabel: string | null;
};

type VerticalPlatformSpec = {
  label: string;
  topPct: number;
  bottomPct: number;
  rightPct: number;
  rightTopPct: number;
  leftSafeMarginPct: number;
};

const VERTICAL_PLATFORM_SPECS: Record<
  "9:16_tiktok" | "9:16_shorts" | "9:16_reels",
  VerticalPlatformSpec
> = {
  "9:16_tiktok": {
    label: "TikTok",
    topPct: 11,
    bottomPct: 22,
    rightPct: 17,
    rightTopPct: 38,
    leftSafeMarginPct: 4,
  },
  "9:16_shorts": {
    label: "Shorts",
    topPct: 12,
    bottomPct: 24,
    rightPct: 16,
    rightTopPct: 36,
    leftSafeMarginPct: 4,
  },
  "9:16_reels": {
    label: "Reels",
    topPct: 12,
    bottomPct: 23,
    rightPct: 15,
    rightTopPct: 40,
    leftSafeMarginPct: 4,
  },
};

export const SAFE_ZONE_PRESET_LABELS: Record<SafeZonePreset, string> = {
  off: "关闭叠加",
  "9:16_tiktok": "9:16 TikTok",
  "9:16_shorts": "9:16 Shorts",
  "9:16_reels": "9:16 Reels",
  "16:9_broadcast": "16:9 安全框",
};

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function roundPct(value: number): number {
  return Number(value.toFixed(2));
}

/**
 * Computes normalized percentage safe-zone and exclusion regions for 9:16 vertical platforms
 * (TikTok / YouTube Shorts / Instagram Reels) and 16:9 broadcast action/title frames.
 */
export function computeSafeZoneRegions(preset: SafeZonePreset): SafeZoneRegion[] {
  if (preset === "off") return [];
  if (preset === "16:9_broadcast") {
    return [
      {
        id: "action-safe",
        label: "90% 动作安全框",
        kind: "safe",
        topPct: 5,
        leftPct: 5,
        widthPct: 90,
        heightPct: 90,
      },
      {
        id: "title-safe",
        label: "80% 字幕/标题安全框",
        kind: "safe",
        topPct: 10,
        leftPct: 10,
        widthPct: 80,
        heightPct: 80,
      },
    ];
  }

  const spec = VERTICAL_PLATFORM_SPECS[preset];
  const rightHeightPct = Math.max(0, 100 - spec.rightTopPct - spec.bottomPct);
  const safeHeightPct = Math.max(0, 100 - spec.topPct - spec.bottomPct);
  const safeWidthPct = Math.max(0, 100 - spec.leftSafeMarginPct - spec.rightPct);

  return [
    {
      id: "top-bar-avoid",
      label: `${spec.label} 顶部状态避让`,
      kind: "avoid",
      topPct: 0,
      leftPct: 0,
      widthPct: 100,
      heightPct: spec.topPct,
    },
    {
      id: "right-icons-avoid",
      label: `${spec.label} 右侧图标区`,
      kind: "avoid",
      topPct: spec.rightTopPct,
      leftPct: roundPct(100 - spec.rightPct),
      widthPct: spec.rightPct,
      heightPct: roundPct(rightHeightPct),
    },
    {
      id: "bottom-caption-avoid",
      label: `${spec.label} 底部文案与进度避让`,
      kind: "avoid",
      topPct: roundPct(100 - spec.bottomPct),
      leftPct: 0,
      widthPct: 100,
      heightPct: spec.bottomPct,
    },
    {
      id: "vertical-safe-content",
      label: `${spec.label} 核心安全构图区`,
      kind: "safe",
      topPct: spec.topPct,
      leftPct: spec.leftSafeMarginPct,
      widthPct: roundPct(safeWidthPct),
      heightPct: roundPct(safeHeightPct),
    },
  ];
}

/**
 * Toggles cleanly between 9:16 vertical platform safe zones and 16:9 broadcast safe frames.
 */
export function toggleSafeZoneAspectMode(
  current: SafeZonePreset,
  preferredVertical: "9:16_tiktok" | "9:16_shorts" | "9:16_reels" = "9:16_tiktok",
): SafeZonePreset {
  if (current === "16:9_broadcast") return preferredVertical;
  return "16:9_broadcast";
}

/**
 * Normalizes either `{ x, y, width, height }` or `[x1, y1, x2, y2]` coordinates into clamped [0, 1] space.
 */
export function normalizeSpeakerBbox(raw: SpeakerBboxInput): NormalizedBbox | null {
  let x: number;
  let y: number;
  let width: number;
  let height: number;

  if (Array.isArray(raw)) {
    const [x1, y1, x2, y2] = raw;
    if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
    const nx1 = clampUnit(x1);
    const ny1 = clampUnit(y1);
    const nx2 = clampUnit(x2);
    const ny2 = clampUnit(y2);
    x = Math.min(nx1, nx2);
    y = Math.min(ny1, ny2);
    width = Math.abs(nx2 - nx1);
    height = Math.abs(ny2 - ny1);
  } else {
    if (![raw.x, raw.y, raw.width, raw.height].every(Number.isFinite)) return null;
    x = clampUnit(raw.x);
    y = clampUnit(raw.y);
    width = clampUnit(Math.min(raw.width, 1 - x));
    height = clampUnit(Math.min(raw.height, 1 - y));
  }

  if (width <= 0.001 || height <= 0.001) return null;
  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    width: Number(width.toFixed(4)),
    height: Number(height.toFixed(4)),
  };
}

/**
 * Converts a speaker bbox into clamped percentage CSS positioning and optional pixel coordinates.
 */
export function computeSpeakerBboxStyle(
  raw: SpeakerBboxInput,
  containerSize?: { width: number; height: number },
): {
  normalized: NormalizedBbox;
  leftPct: number;
  topPct: number;
  widthPct: number;
  heightPct: number;
  css: { left: string; top: string; width: string; height: string };
  pixelRect?: { x: number; y: number; width: number; height: number };
} | null {
  const normalized = normalizeSpeakerBbox(raw);
  if (!normalized) return null;

  const leftPct = roundPct(normalized.x * 100);
  const topPct = roundPct(normalized.y * 100);
  const widthPct = roundPct(normalized.width * 100);
  const heightPct = roundPct(normalized.height * 100);

  const pixelRect =
    containerSize && containerSize.width > 0 && containerSize.height > 0
      ? {
          x: Math.round(normalized.x * containerSize.width),
          y: Math.round(normalized.y * containerSize.height),
          width: Math.round(normalized.width * containerSize.width),
          height: Math.round(normalized.height * containerSize.height),
        }
      : undefined;

  return {
    normalized,
    leftPct,
    topPct,
    widthPct,
    heightPct,
    css: {
      left: `${leftPct}%`,
      top: `${topPct}%`,
      width: `${widthPct}%`,
      height: `${heightPct}%`,
    },
    pixelRect,
  };
}

/**
 * Summarizes frame-step telemetry and audio-video alignment drift in milliseconds.
 */
export function computeAudioSyncBadge(input: {
  avDriftMs?: number | null;
  fps?: number;
  currentFrame?: number;
  totalFrames?: number;
  hasSpeech?: boolean;
}): AudioSyncBadgeInfo {
  const fps = input.fps && input.fps > 0 ? Math.round(input.fps) : 24;
  const frameLabel =
    typeof input.currentFrame === "number" && Number.isFinite(input.currentFrame)
      ? typeof input.totalFrames === "number" && Number.isFinite(input.totalFrames) && input.totalFrames > 0
        ? `F ${String(Math.max(0, Math.round(input.currentFrame))).padStart(3, "0")}/${String(Math.round(input.totalFrames)).padStart(3, "0")} · ${fps}fps`
        : `F ${String(Math.max(0, Math.round(input.currentFrame))).padStart(3, "0")} · ${fps}fps`
      : null;

  if (typeof input.avDriftMs !== "number" || !Number.isFinite(input.avDriftMs)) {
    return {
      status: input.hasSpeech ? "aligned" : "idle",
      label: input.hasSpeech ? "音画对齐就绪" : "无对白轨",
      frameLabel,
    };
  }

  const rounded = Math.round(input.avDriftMs);
  const absDrift = Math.abs(rounded);
  const signed = `${rounded >= 0 ? "+" : ""}${rounded}ms`;
  if (absDrift <= 40) {
    return { status: "aligned", label: `音画同步 ${signed}`, frameLabel };
  }
  if (absDrift <= 120) {
    return { status: "minor_drift", label: `音画微偏 ${signed}`, frameLabel };
  }
  return { status: "out_of_sync", label: `音画失步 ${signed}`, frameLabel };
}

export function MediaPlayerOverlay(props: {
  aspectRatio?: AspectRatio;
  preset?: SafeZonePreset;
  onPresetChange?: (preset: SafeZonePreset) => void;
  speakerBboxes?: SpeakerBboxOverlayItem[];
  showSpeakerBoxes?: boolean;
  onToggleSpeakerBoxes?: (visible: boolean) => void;
  avDriftMs?: number | null;
  fps?: number;
  currentFrame?: number;
  totalFrames?: number;
  hasSpeech?: boolean;
  frameStepHint?: string;
  showControls?: boolean;
}) {
  const {
    aspectRatio = "9:16",
    preset: controlledPreset,
    onPresetChange,
    speakerBboxes = [],
    showSpeakerBoxes: controlledSpeakerVisible,
    onToggleSpeakerBoxes,
    avDriftMs,
    fps = 24,
    currentFrame,
    totalFrames,
    hasSpeech,
    frameStepHint = "←/→ 帧步进",
    showControls = true,
  } = props;

  const [internalPreset, setInternalPreset] = useState<SafeZonePreset>("off");
  const [lastVerticalPreset, setLastVerticalPreset] = useState<
    "9:16_tiktok" | "9:16_shorts" | "9:16_reels"
  >("9:16_tiktok");
  const [internalSpeakerVisible, setInternalSpeakerVisible] = useState(true);

  const activePreset = controlledPreset ?? internalPreset;
  const speakerVisible = controlledSpeakerVisible ?? internalSpeakerVisible;

  const setPreset = (next: SafeZonePreset) => {
    if (next === "9:16_tiktok" || next === "9:16_shorts" || next === "9:16_reels") {
      setLastVerticalPreset(next);
    }
    if (onPresetChange) onPresetChange(next);
    else setInternalPreset(next);
  };

  const toggleSpeakers = () => {
    const next = !speakerVisible;
    if (onToggleSpeakerBoxes) onToggleSpeakerBoxes(next);
    else setInternalSpeakerVisible(next);
  };

  const regions = useMemo(() => computeSafeZoneRegions(activePreset), [activePreset]);
  const syncBadge = useMemo(
    () =>
      computeAudioSyncBadge({
        avDriftMs,
        fps,
        currentFrame,
        totalFrames,
        hasSpeech,
      }),
    [avDriftMs, fps, currentFrame, totalFrames, hasSpeech],
  );

  const isVerticalPreset =
    activePreset === "9:16_tiktok" ||
    activePreset === "9:16_shorts" ||
    activePreset === "9:16_reels";

  return (
    <div
      data-testid="media-player-overlay"
      className="pointer-events-none absolute inset-0 z-30 select-none"
    >
      {/* Safe Zone Guide Layer */}
      {regions.length > 0 && (
        <div
          aria-hidden="true"
          data-testid="media-player-safe-zones"
          data-preset={activePreset}
          className="pointer-events-none absolute inset-0"
        >
          {regions.map((region) => (
            <div
              key={region.id}
              data-testid={`safe-zone-${region.id}`}
              style={{
                top: `${region.topPct}%`,
                left: `${region.leftPct}%`,
                width: `${region.widthPct}%`,
                height: `${region.heightPct}%`,
              }}
              className={
                region.kind === "avoid"
                  ? "absolute bg-rose-500/18 border border-dashed border-rose-400/75 flex items-center justify-center p-1"
                  : "absolute border border-dashed border-emerald-400/80 rounded-sm"
              }
            >
              <span
                className={`text-[9px] px-1.5 py-0.5 rounded bg-black/65 font-medium ${
                  region.kind === "avoid"
                    ? "text-rose-200"
                    : "absolute top-1 left-1 text-emerald-200"
                }`}
              >
                {region.label}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Speaker Bounding Boxes Layer */}
      {speakerVisible && speakerBboxes.length > 0 && (
        <div
          data-testid="media-player-speaker-layer"
          className="pointer-events-none absolute inset-0"
        >
          {speakerBboxes.map((item, idx) => {
            const geom = computeSpeakerBboxStyle(item.bbox);
            if (!geom) return null;
            return (
              <div
                key={item.id ?? `${item.label}-${idx}`}
                data-testid="media-player-speaker-bbox"
                style={geom.css}
                className={`absolute rounded border-2 transition-colors ${
                  item.isSpeaking
                    ? "border-emerald-400 bg-emerald-400/10 shadow-[0_0_0_1px_rgba(16,185,129,0.35)]"
                    : "border-sky-400/80 bg-sky-400/5"
                }`}
              >
                <span
                  className={`absolute -top-5 left-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-medium whitespace-nowrap ${
                    item.isSpeaking
                      ? "bg-emerald-500 text-slate-950"
                      : "bg-slate-900/85 text-sky-200 border border-sky-400/50"
                  }`}
                >
                  {item.label}
                  {typeof item.confidence === "number"
                    ? ` ${Math.round(item.confidence * 100)}%`
                    : ""}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {/* Top-Left Telemetry Badges: Frame-Step & A/V Alignment */}
      <div className="pointer-events-none absolute top-2 left-2 flex flex-wrap items-center gap-1.5">
        <span
          data-testid="media-player-frame-badge"
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-black/75 border border-white/15 text-[10px] text-slate-100 tabular-nums"
        >
          <Frame className="w-3 h-3 text-sky-300" />
          <span>{syncBadge.frameLabel ?? `${fps}fps · ${frameStepHint}`}</span>
        </span>
        <span
          data-testid="media-player-av-sync-badge"
          data-sync-status={syncBadge.status}
          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-medium tabular-nums ${
            syncBadge.status === "out_of_sync"
              ? "bg-rose-950/90 border-rose-400/70 text-rose-200"
              : syncBadge.status === "minor_drift"
                ? "bg-amber-950/90 border-amber-400/70 text-amber-200"
                : syncBadge.status === "aligned"
                  ? "bg-emerald-950/85 border-emerald-400/65 text-emerald-200"
                  : "bg-black/70 border-white/15 text-slate-300"
          }`}
        >
          <Activity className="w-3 h-3" />
          <span>{syncBadge.label}</span>
        </span>
      </div>

      {/* Interactive Toggle Bar */}
      {showControls && (
        <div
          data-testid="media-player-overlay-controls"
          className="pointer-events-auto absolute bottom-2 right-2 flex flex-wrap items-center gap-1 rounded-lg bg-black/75 backdrop-blur-sm border border-white/15 px-1.5 py-1 text-[10px] text-slate-100"
        >
          <button
            type="button"
            data-testid="btn-overlay-toggle-aspect"
            onClick={() =>
              setPreset(
                activePreset === "off"
                  ? aspectRatio === "9:16"
                    ? lastVerticalPreset
                    : "16:9_broadcast"
                  : toggleSafeZoneAspectMode(activePreset, lastVerticalPreset),
              )
            }
            className={`px-1.5 py-0.5 rounded inline-flex items-center gap-1 cursor-pointer transition-colors ${
              activePreset !== "off"
                ? "bg-blue-500/80 text-white font-medium"
                : "hover:bg-white/10 text-slate-200"
            }`}
            title="一键切换 9:16 竖屏平台避让区与 16:9 安全框"
          >
            {isVerticalPreset || (activePreset === "off" && aspectRatio === "9:16") ? (
              <Smartphone className="w-3 h-3" />
            ) : (
              <Monitor className="w-3 h-3" />
            )}
            <span>
              {activePreset === "off"
                ? "安全区"
                : isVerticalPreset
                  ? "切 16:9"
                  : "切 9:16"}
            </span>
          </button>

          {isVerticalPreset && (
            <select
              aria-label="竖屏安全区平台"
              data-testid="select-vertical-platform"
              value={activePreset}
              onChange={(e) => setPreset(e.target.value as SafeZonePreset)}
              className="bg-slate-900/90 border border-white/20 rounded px-1 py-0.5 text-[10px] text-slate-100 outline-none cursor-pointer"
            >
              <option value="9:16_tiktok">TikTok</option>
              <option value="9:16_shorts">Shorts</option>
              <option value="9:16_reels">Reels</option>
            </select>
          )}

          {activePreset !== "off" && (
            <button
              type="button"
              data-testid="btn-overlay-clear-safezone"
              onClick={() => setPreset("off")}
              className="px-1.5 py-0.5 rounded hover:bg-white/10 text-slate-300 cursor-pointer"
              title="隐藏安全区参考线"
            >
              隐藏
            </button>
          )}

          {speakerBboxes.length > 0 && (
            <button
              type="button"
              data-testid="btn-overlay-toggle-speakers"
              onClick={toggleSpeakers}
              className={`px-1.5 py-0.5 rounded inline-flex items-center gap-1 cursor-pointer ${
                speakerVisible
                  ? "bg-emerald-500/75 text-slate-950 font-medium"
                  : "hover:bg-white/10 text-slate-300"
              }`}
              title="切换说话人视觉定位框"
            >
              <UserCheck className="w-3 h-3" />
              <span>说话人框</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function buildShotSpeakerOverlays(shot: Shot | null): SpeakerBboxOverlayItem[] {
  if (!shot) return [];
  const raw = shot as Shot & {
    speakerBbox?: SpeakerBboxInput | null;
    speakerBboxes?: SpeakerBboxOverlayItem[];
  };
  if (Array.isArray(raw.speakerBboxes) && raw.speakerBboxes.length > 0) {
    return raw.speakerBboxes;
  }
  if (raw.speakerBbox) {
    return [
      {
        id: shot.speakerAssetId ?? shot.id,
        label: shot.speaker.trim() || "说话人",
        bbox: raw.speakerBbox,
        isSpeaking: shot.speakerStatus === "confirmed" || Boolean(shot.dialogue.trim()),
      },
    ];
  }
  if (shot.speaker.trim()) {
    return [
      {
        id: shot.speakerAssetId ?? shot.id,
        label: shot.speaker.trim(),
        bbox: { x: 0.28, y: 0.16, width: 0.44, height: 0.54 },
        isSpeaking: Boolean(shot.dialogue.trim()),
      },
    ];
  }
  return [];
}

/**
 * Non-invasively attaches `<MediaPlayerOverlay />` onto the active Editor preview stage
 * (`[data-testid="editor-preview-canvas"]`) via portal without modifying `src/renderer/features/editor/**`.
 */
export function StudioPlayerOverlayPortal() {
  const activeStage = useStudioStore((s) => s.activeStage);
  const workspace = useStudioStore((s) => s.workspace);
  const activeShotId = useStudioStore((s) => s.activeShotId);
  const activeEpisodeId = useStudioStore((s) => s.activeEpisodeId);

  const [targetEl, setTargetEl] = useState<HTMLElement | null>(null);
  const [preset, setPreset] = useState<SafeZonePreset>("off");

  useEffect(() => {
    if (!workspace || activeStage !== "editor" || typeof document === "undefined") {
      setTargetEl(null);
      return;
    }
    const findTarget = () =>
      document.querySelector<HTMLElement>('[data-testid="editor-preview-canvas"]');

    setTargetEl(findTarget());
    const observer = new MutationObserver(() => {
      const found = findTarget();
      setTargetEl((prev) => (prev === found ? prev : found));
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [workspace, activeStage, activeEpisodeId]);

  const currentShot = useMemo(() => {
    if (!workspace) return null;
    if (activeShotId) {
      return workspace.shots.find((s) => s.id === activeShotId) ?? null;
    }
    const epId = activeEpisodeId ?? workspace.episodes[0]?.id;
    return workspace.shots.find((s) => s.episodeId === epId) ?? null;
  }, [workspace, activeShotId, activeEpisodeId]);

  const speakerBboxes = useMemo(() => buildShotSpeakerOverlays(currentShot), [currentShot]);

  if (!workspace || !targetEl) return null;

  const speechTake = currentShot?.selectedSpeechTakeId
    ? workspace.takes.find((t) => t.id === currentShot.selectedSpeechTakeId)
    : null;
  const avDriftMs =
    speechTake?.durationSec && currentShot?.durationSec
      ? Math.round((speechTake.durationSec - currentShot.durationSec) * 1000)
      : currentShot?.audioJcutSec
        ? Math.round(currentShot.audioJcutSec * 1000)
        : null;

  return createPortal(
    <MediaPlayerOverlay
      aspectRatio={workspace.project.aspectRatio}
      preset={preset}
      onPresetChange={setPreset}
      speakerBboxes={speakerBboxes}
      avDriftMs={avDriftMs}
      fps={24}
      totalFrames={currentShot ? Math.round(currentShot.durationSec * 24) : undefined}
      hasSpeech={Boolean(currentShot?.selectedSpeechTakeId || currentShot?.dialogue.trim())}
    />,
    targetEl,
  );
}
