import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Activity, Frame, Monitor, Smartphone, UserCheck } from "lucide-react";
import type { AspectRatio, Shot } from "../../shared/types/domain";
import { useStudioStore } from "../store/useStudioStore";
import {
  type SafeZonePreset,
  type SpeakerBboxInput,
  type SpeakerBboxOverlayItem,
  computeSafeZoneRegions,
  toggleSafeZoneAspectMode,
  computeSpeakerBboxStyle,
  computeAudioSyncBadge,
} from "./player-overlay-geometry";
export {
  type SafeZonePreset,
  type SafeZoneRegion,
  type NormalizedBbox,
  type SpeakerBboxInput,
  type SpeakerBboxOverlayItem,
  type AudioSyncStatus,
  type AudioSyncBadgeInfo,
  SAFE_ZONE_PRESET_LABELS,
  computeSafeZoneRegions,
  toggleSafeZoneAspectMode,
  normalizeSpeakerBbox,
  computeSpeakerBboxStyle,
  computeAudioSyncBadge,
} from "./player-overlay-geometry";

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
