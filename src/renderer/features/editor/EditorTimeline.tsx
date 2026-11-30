import { memo, useMemo, useRef, useState } from "react";
import { Film, Music, Subtitles, Volume2 } from "lucide-react";
import { SEAM_SFX_OPTIONS } from "@shared/bgm-cues";
import { resolveEffectiveSpeechTake, resolvePreviewVisualTake } from "@shared/media-selection";
import type { Asset, EpisodeBgmCue, Shot, Take } from "@shared/types/domain";
import { useStudioStore } from "../../store/useStudioStore";
import type { TimelineSegment } from "./useTimelinePlayback";

function fmtTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const tenth = Math.floor((sec % 1) * 10);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${tenth}`;
}

const PX_PER_SEC = 48;
const LABEL_OFFSET_PX = 72;
const SEGMENT_GAP_PX = 4;

type SegmentLayout = {
  startX: number;
  width: number;
  startSec: number;
  endSec: number;
  durationSec: number;
};

function computePlayheadX(layouts: SegmentLayout[], playheadSec: number): number {
  if (layouts.length === 0) return 0;
  let lo = 0;
  let hi = layouts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (playheadSec < layouts[mid]!.endSec) hi = mid;
    else lo = mid + 1;
  }
  const seg = layouts[lo]!;
  if (playheadSec >= seg.endSec) return seg.startX + seg.width;
  if (playheadSec <= seg.startSec) return seg.startX;
  const frac = (playheadSec - seg.startSec) / Math.max(0.1, seg.durationSec);
  return seg.startX + frac * seg.width;
}

function locateTimeAtX(layouts: SegmentLayout[], localX: number, totalSec: number): number {
  if (layouts.length === 0) return 0;
  let lo = 0;
  let hi = layouts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const seg = layouts[mid]!;
    if (localX <= seg.startX + seg.width + SEGMENT_GAP_PX / 2) hi = mid;
    else lo = mid + 1;
  }
  const seg = layouts[lo]!;
  if (lo === layouts.length - 1 && localX >= seg.startX + seg.width) return totalSec;
  const frac = Math.max(0, Math.min(1, (localX - seg.startX) / Math.max(1, seg.width)));
  return Number((seg.startSec + frac * seg.durationSec).toFixed(2));
}

const TimelineTracks = memo(function TimelineTracks(props: {
  segments: TimelineSegment[];
  layouts: SegmentLayout[];
  activeVersionByShotId: Map<string, number | null>;
  hasSpeechByShotId: Map<string, boolean>;
  activeIndex: number | null;
  bgmAsset: Asset | null;
  bgmVolumeDb: number;
  bgmCues: EpisodeBgmCue[];
  musicAssets: Asset[];
  selectedCueId: string | null;
  onSelectBgmCue?: (cueId: string) => void;
}) {
  const {
    segments,
    layouts,
    activeVersionByShotId,
    hasSpeechByShotId,
    activeIndex,
    bgmAsset,
    bgmVolumeDb,
    bgmCues,
    musicAssets,
    selectedCueId,
    onSelectBgmCue,
  } = props;
  const musicById = useMemo(() => new Map(musicAssets.map((a) => [a.id, a])), [musicAssets]);

  return (
    <>
      {/* Video Track */}
      <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2 h-9">
        <span className="text-[11px] text-[var(--text-secondary)] flex items-center gap-1">
          <Film className="w-3 h-3 text-[var(--accent-primary-text)]" /> 视频
        </span>
        <div className="flex items-center gap-1 h-full">
          {segments.map((seg, idx) => {
            const { shot } = seg;
            const versionNumber = activeVersionByShotId.get(shot.id) ?? null;
            const active = idx === activeIndex;
            const sfxLabel =
              idx < segments.length - 1 && shot.seamSfxType && shot.seamSfxType !== "none"
                ? SEAM_SFX_OPTIONS.find((o) => o.id === shot.seamSfxType)?.shortLabel ?? ""
                : "";
            return (
              <div
                key={shot.id}
                title={`${shot.title} · 版本 ${versionNumber ?? "-"} (${seg.trimInSec}s~${seg.trimOutSec}s)`}
                style={{ width: `${layouts[idx]!.width}px` }}
                className={`h-full px-2 rounded-md border text-left flex items-center justify-between gap-1 overflow-hidden text-[11px] shrink-0 transition-colors ${
                  active
                    ? "bg-[var(--track-video-active)] border-[var(--accent-primary)] text-white font-medium"
                    : "bg-[var(--track-video-bg)] border-[var(--track-video-border)] text-[var(--text-primary)]"
                }`}
              >
                <span className="block truncate min-w-0 tabular-nums">
                  {shot.title} ({seg.durationSec}s)
                </span>
                <div className="flex items-center gap-1 shrink-0">
                  {sfxLabel && (
                    <span
                      className={`px-1 rounded text-[9px] font-medium ${
                        active
                          ? "bg-black/25 text-[#fde68a]"
                          : "bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)]"
                      }`}
                    >
                      ⚡{sfxLabel}
                    </span>
                  )}
                  {versionNumber !== null && (
                    <span
                      className={`text-[10px] tabular-nums ${
                        active ? "text-white/85" : "text-[var(--accent-primary-text)]"
                      }`}
                    >
                      v{versionNumber}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Dialogue Track */}
      <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2 h-7">
        <span className="text-[11px] text-[var(--text-secondary)] flex items-center gap-1">
          <Volume2 className="w-3 h-3 text-[var(--accent-success-text)]" /> 对白
        </span>
        <div className="flex items-center gap-1 h-full">
          {segments.map(({ shot }, idx) => {
            const hasDialogue = Boolean(shot.dialogue.trim());
            const hasSpeech = Boolean(hasSpeechByShotId.get(shot.id));
            const speakerLabel =
              shot.speakerStatus === "confirmed" ? shot.speaker.trim() || "旁白" : "说话人待确认";
            const label = !hasDialogue
              ? "无对白"
              : `${speakerLabel}${hasSpeech ? "" : " · 未配音"}：${shot.dialogue}`;
            const toneClass = !hasDialogue
              ? "bg-[var(--bg-inset)] border border-dashed border-[var(--border-subtle)] text-[var(--text-muted)]"
              : hasSpeech && shot.speakerStatus === "confirmed"
                ? "bg-[var(--track-dialogue-bg)] border border-[var(--accent-success-border)] text-[var(--accent-success-ink)]"
                : "bg-[var(--accent-amber-soft)] border border-dashed border-[var(--accent-amber-border)] text-[var(--accent-amber-ink)]";
            return (
              <div
                key={shot.id}
                title={label}
                style={{ width: `${layouts[idx]!.width}px` }}
                className={`h-full px-2 rounded-md flex items-center overflow-hidden text-[10px] shrink-0 ${toneClass}`}
              >
                <span className="block truncate min-w-0">{label}</span>
              </div>
            );
          })}
        </div>
      </div>

      {/* BGM Track (Interactive Segmented Cue Blocks) */}
      <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2 h-7">
        <span className="text-[11px] text-[var(--text-secondary)] flex items-center gap-1">
          <Music className="w-3 h-3 text-[var(--accent-primary-text)]" /> 配乐
        </span>
        {bgmCues.length > 0 && layouts.length > 0 ? (
          <div className="relative h-full w-full">
            {bgmCues.map((cue, idx) => {
              const sIdx = Math.max(0, Math.min(layouts.length - 1, cue.startShotIndex));
              const eIdx = Math.max(sIdx, Math.min(layouts.length - 1, cue.endShotIndex));
              const leftPx = layouts[sIdx]!.startX;
              const rightPx = layouts[eIdx]!.startX + layouts[eIdx]!.width;
              const widthPx = Math.max(36, rightPx - leftPx);
              const asset = cue.assetId ? musicById.get(cue.assetId) : null;
              const isSilent = !cue.assetId || !asset;
              const isSelected = cue.id === selectedCueId;
              const label = isSilent
                ? `🔇 留白静音（镜 ${sIdx + 1}${eIdx > sIdx ? `-${eIdx + 1}` : ""}）`
                : `🎵 ${asset.name.replace(/^内置配乐 · /, "")}${cue.startOffsetSec > 0 ? ` · 起点${cue.startOffsetSec}s` : ""} · ${cue.volumeDb}dB`;
              return (
                <button
                  key={cue.id}
                  type="button"
                  data-testid={`timeline-bgm-cue-${idx}`}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => onSelectBgmCue?.(cue.id)}
                  title={label}
                  style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                  className={`absolute top-0 bottom-0 px-2 rounded-md border text-left flex items-center overflow-hidden text-[10px] cursor-pointer transition-colors ${
                    isSilent
                      ? isSelected
                        ? "bg-[var(--bg-inset)] border-[var(--accent-primary)] border-dashed text-[var(--text-primary)]"
                        : "bg-[var(--bg-inset)] border-dashed border-[var(--border-strong)] text-[var(--text-muted)]"
                      : isSelected
                        ? "bg-[var(--track-bgm-bg)] border-[var(--accent-primary)] ring-1 ring-[var(--ring-focus)] text-[var(--text-primary)] font-medium"
                        : "bg-[var(--track-bgm-bg)] border-[var(--track-bgm-border)] text-[var(--track-bgm-text)] hover:border-[var(--accent-primary)]"
                  }`}
                >
                  <span className="block truncate min-w-0 tabular-nums">{label}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="h-full rounded-md bg-[var(--track-bgm-bg)] border border-[var(--track-bgm-border)] px-2.5 flex items-center overflow-hidden text-[10px] text-[var(--track-bgm-text)]">
            <span className="block truncate min-w-0 tabular-nums">
              {bgmAsset
                ? `背景配乐：${bgmAsset.name} · ${bgmVolumeDb} dB（对白段自动压低 8 dB）`
                : "未选用配乐（可在右侧点「按场自动配乐」或「内置配乐」一键铺设）"}
            </span>
          </div>
        )}
      </div>

      {/* Subtitle Track */}
      <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2 h-7">
        <span className="text-[11px] text-[var(--text-secondary)] flex items-center gap-1">
          <Subtitles className="w-3 h-3 text-[var(--accent-amber-text)]" /> 字幕
        </span>
        <div className="flex items-center gap-1 h-full">
          {segments.map(({ shot }, idx) => (
            <div
              key={shot.id}
              title={shot.subtitle || "无字幕"}
              style={{ width: `${layouts[idx]!.width}px` }}
              className={`h-full px-2 rounded-md flex items-center overflow-hidden text-[10px] shrink-0 ${
                shot.subtitle
                  ? "bg-[var(--track-subtitle-bg)] border border-[var(--accent-amber-border)] text-[var(--track-subtitle-text)]"
                  : "bg-[var(--bg-inset)] border border-dashed border-[var(--border-subtle)] text-[var(--text-muted)]"
              }`}
            >
              <span className="block truncate min-w-0">{shot.subtitle || "无字幕"}</span>
            </div>
          ))}
        </div>
      </div>
    </>
  );
});

export function EditorTimeline(props: {
  shots: Shot[];
  takes: Take[];
  segments: TimelineSegment[];
  activeIndex: number | null;
  playheadSec: number;
  totalSec: number;
  playing?: boolean;
  seekMotion?: "glide" | "instant";
  bgmAsset: Asset | null;
  bgmVolumeDb: number;
  bgmCues?: EpisodeBgmCue[];
  musicAssets?: Asset[];
  selectedCueId?: string | null;
  onSelectBgmCue?: (cueId: string) => void;
  onSeekTime: (sec: number, motion?: "glide" | "instant") => void;
  onScrubStart?: () => void;
}) {
  const {
    takes,
    segments,
    activeIndex,
    playheadSec,
    totalSec,
    playing = false,
    seekMotion = "glide",
    bgmAsset,
    bgmVolumeDb,
    bgmCues = [],
    musicAssets = [],
    selectedCueId = null,
    onSelectBgmCue,
    onSeekTime,
    onScrubStart,
  } = props;

  const trackAreaRef = useRef<HTMLDivElement | null>(null);
  const pointerStateRef = useRef<{ active: boolean; startX: number; dragged: boolean }>({
    active: false,
    startX: 0,
    dragged: false,
  });
  const [scrubbing, setScrubbing] = useState(false);

  const { layouts, trackTotalWidth } = useMemo(() => {
    let cursorX = 0;
    const nextLayouts: SegmentLayout[] = segments.map((seg, idx) => {
      const width = Math.max(148, seg.durationSec * PX_PER_SEC);
      const startX = cursorX;
      cursorX += width + (idx < segments.length - 1 ? SEGMENT_GAP_PX : 0);
      return {
        startX,
        width,
        startSec: seg.startSec,
        endSec: seg.endSec,
        durationSec: seg.durationSec,
      };
    });
    return { layouts: nextLayouts, trackTotalWidth: cursorX };
  }, [segments]);

  const workspaceAssets = useStudioStore((s) => s.workspace?.assets ?? []);

  const activeVersionByShotId = useMemo(() => {
    const map = new Map<string, number | null>();
    for (const seg of segments) {
      const tk = resolvePreviewVisualTake(seg.shot, takes);
      map.set(seg.shot.id, tk ? tk.versionNumber : null);
    }
    return map;
  }, [segments, takes]);

  const hasSpeechByShotId = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const seg of segments) {
      map.set(seg.shot.id, Boolean(resolveEffectiveSpeechTake(seg.shot, takes, workspaceAssets).take));
    }
    return map;
  }, [segments, takes, workspaceAssets]);

  const playheadX = computePlayheadX(layouts, playheadSec);

  function clientXToTimeSec(clientX: number): number {
    const el = trackAreaRef.current;
    if (!el || layouts.length === 0) return 0;
    const rect = el.getBoundingClientRect();
    const localX = Math.max(0, clientX - rect.left - LABEL_OFFSET_PX);
    return locateTimeAtX(layouts, localX, totalSec);
  }

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (totalSec <= 0) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const rect = trackAreaRef.current?.getBoundingClientRect();
    if (!rect || e.clientX - rect.left < LABEL_OFFSET_PX - 6) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pointerStateRef.current = { active: true, startX: e.clientX, dragged: false };
    onScrubStart?.();
    onSeekTime(clientXToTimeSec(e.clientX), "glide");
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const st = pointerStateRef.current;
    if (!st.active) return;
    if (!st.dragged && Math.abs(e.clientX - st.startX) >= 3) {
      st.dragged = true;
      setScrubbing(true);
    }
    if (st.dragged) {
      onSeekTime(clientXToTimeSec(e.clientX), "instant");
    }
  }

  function finishPointer(e?: React.PointerEvent<HTMLDivElement>) {
    pointerStateRef.current.active = false;
    pointerStateRef.current.dragged = false;
    setScrubbing(false);
    if (e && e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }

  const useInstantPlayhead = scrubbing || playing || seekMotion === "instant";

  return (
    <section
      className="bg-[var(--bg-surface)] border-t border-[var(--border-subtle)] flex flex-col min-h-0 overflow-hidden select-none"
      data-testid="editor-timeline"
    >
      <div className="h-8 px-4 border-b border-[var(--border-subtle)] flex items-center justify-between text-[11px] text-[var(--text-muted)] shrink-0">
        <span className="truncate">
          四轨时间轴（视频 · 对白 · 配乐 · 字幕）· 点击轻滑定位，拖动或 ←/→ 直接跟手
        </span>
        <span className="tabular-nums shrink-0">总时长：{fmtTime(totalSec)}</span>
      </div>

      <div className="flex-1 min-h-0 overflow-x-auto overflow-y-hidden px-3 py-2">
        <div
          ref={trackAreaRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishPointer}
          onPointerCancel={finishPointer}
          onLostPointerCapture={() => finishPointer()}
          className={`relative flex flex-col gap-1.5 ${scrubbing ? "cursor-grabbing" : "cursor-pointer"}`}
          style={{ minWidth: `${trackTotalWidth + 80}px` }}
        >
          {/* GPU-Composited Playhead: 1:1 instant during scrub/playback/keyboard, smooth spring glide on click jump */}
          {totalSec > 0 && (
            <div
              aria-hidden="true"
              data-testid="timeline-playhead"
              data-motion={useInstantPlayhead ? "instant" : "glide"}
              className="pointer-events-none absolute top-0 bottom-0 left-0 w-0.5 bg-[var(--accent-danger)] z-20"
              style={{
                transform: `translate3d(${LABEL_OFFSET_PX + playheadX}px, 0, 0)`,
                transition: useInstantPlayhead ? "none" : "transform var(--dur-fast) var(--ease-spring)",
                willChange: "transform",
              }}
            >
              <span
                className="absolute -top-1 -left-[4px] w-[10px] h-[10px] rounded-full bg-[var(--accent-danger)] shadow-sm ring-2 ring-[var(--bg-surface)] transition-transform duration-[var(--dur-press)] ease-[var(--ease-out)]"
                style={{ transform: scrubbing ? "scale(1.28)" : "scale(1)" }}
              />
            </div>
          )}

          <TimelineTracks
            segments={segments}
            layouts={layouts}
            activeVersionByShotId={activeVersionByShotId}
            hasSpeechByShotId={hasSpeechByShotId}
            activeIndex={activeIndex}
            bgmAsset={bgmAsset}
            bgmVolumeDb={bgmVolumeDb}
            bgmCues={bgmCues}
            musicAssets={musicAssets}
            selectedCueId={selectedCueId}
            onSelectBgmCue={onSelectBgmCue}
          />
        </div>
      </div>
    </section>
  );
}
