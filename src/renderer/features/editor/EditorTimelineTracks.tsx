import { memo, useMemo, useRef, useState } from "react";
import { Film, GripVertical, Music, Volume2 } from "lucide-react";
import { SEAM_SFX_OPTIONS } from "@shared/bgm-cues";
import type { Asset, EpisodeBgmCue, EpisodeSubtitleCue, ShotTimedCue } from "@shared/types/domain";
import { hasActiveReframe, IMPACT_FX_OPTIONS } from "@shared/types/v24-cinematics";
import { EditorSubtitleLane } from "./EditorSubtitleLane";
import { computeTrimDragPatch, type SegmentLayout } from "./timeline-math";
import { TimelineWaveformCanvas } from "./TimelineWaveformCanvas";
import type { TimelineSegment } from "./useTimelinePlayback";

type TrimDragState = {
  shotId: string;
  edge: "left" | "right";
  startX: number;
  origSeg: TimelineSegment;
  lastIn: number;
  lastOut: number;
};

type ReorderDragState = {
  fromIdx: number;
  startX: number;
  laneLeftX: number;
};

/**
 * Renders the 4 synchronized Editor timeline lanes (Video with edge trim & drag-reorder handles,
 * Dialogue + BGM with real FFmpeg peak waveforms, and draggable timed Subtitles).
 */
export const EditorTimelineTracks = memo(function EditorTimelineTracks(props: {
  projectId: string;
  segments: TimelineSegment[];
  layouts: SegmentLayout[];
  pxPerSec: number;
  activeVersionByShotId: Map<string, number | null>;
  sourceMediaDurationByShotId?: Map<string, number | null>;
  speechMediaByShotId: Map<string, string | null>;
  activeIndex: number | null;
  bgmAsset: Asset | null;
  bgmVolumeDb: number;
  bgmCues: EpisodeBgmCue[];
  episodeSubtitleCues?: EpisodeSubtitleCue[];
  musicAssets: Asset[];
  selectedCueId: string | null;
  onSelectBgmCue?: (cueId: string) => void;
  onTrimShot?: (shotId: string, trimInSec: number, trimOutSec: number) => void;
  onUpdateShotSubtitleCues?: (shotId: string, dialogueCues: ShotTimedCue[]) => void;
  onUpdateEpisodeSubtitleCues?: (cues: EpisodeSubtitleCue[]) => void;
  onReorderShots?: (orderedShotIds: string[]) => void;
  onTrimDragActiveChange?: (label: string | null) => void;
}) {
  const {
    projectId,
    segments,
    layouts,
    pxPerSec,
    activeVersionByShotId,
    sourceMediaDurationByShotId,
    speechMediaByShotId,
    activeIndex,
    bgmAsset,
    bgmVolumeDb,
    bgmCues,
    episodeSubtitleCues = [],
    musicAssets,
    selectedCueId,
    onSelectBgmCue,
    onTrimShot,
    onUpdateShotSubtitleCues,
    onUpdateEpisodeSubtitleCues,
    onReorderShots,
    onTrimDragActiveChange,
  } = props;
  const musicById = useMemo(() => new Map(musicAssets.map((a) => [a.id, a])), [musicAssets]);
  const trimDragRef = useRef<TrimDragState | null>(null);
  const reorderDragRef = useRef<ReorderDragState | null>(null);
  const videoLaneRef = useRef<HTMLDivElement | null>(null);
  const [draggingFromIdx, setDraggingFromIdx] = useState<number | null>(null);
  const [dropTargetIdx, setDropTargetIdx] = useState<number | null>(null);

  function startTrimDrag(
    e: React.PointerEvent<HTMLDivElement>,
    seg: TimelineSegment,
    edge: "left" | "right",
  ) {
    if (!onTrimShot) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    trimDragRef.current = {
      shotId: seg.shot.id,
      edge,
      startX: e.clientX,
      origSeg: seg,
      lastIn: seg.trimInSec,
      lastOut: seg.trimOutSec,
    };
    onTrimDragActiveChange?.(`${seg.shot.title} · ${seg.trimInSec}s~${seg.trimOutSec}s`);
  }

  function moveTrimDrag(e: React.PointerEvent<HTMLDivElement>) {
    const st = trimDragRef.current;
    if (!st || !onTrimShot) return;
    e.stopPropagation();
    const deltaSec = (e.clientX - st.startX) / Math.max(12, pxPerSec);
    const sourceDur = sourceMediaDurationByShotId?.get(st.shotId) ?? null;
    const next = computeTrimDragPatch(st.origSeg, st.edge, deltaSec, sourceDur);
    if (next.trimInSec !== st.lastIn || next.trimOutSec !== st.lastOut) {
      st.lastIn = next.trimInSec;
      st.lastOut = next.trimOutSec;
      onTrimShot(st.shotId, next.trimInSec, next.trimOutSec);
      onTrimDragActiveChange?.(`${st.origSeg.shot.title} · ${next.trimInSec}s~${next.trimOutSec}s`);
    }
  }

  function endTrimDrag(e: React.PointerEvent<HTMLDivElement>) {
    if (!trimDragRef.current) return;
    e.stopPropagation();
    trimDragRef.current = null;
    onTrimDragActiveChange?.(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }

  function resolveDropIndex(clientX: number, laneLeftX: number): number {
    const localX = clientX - laneLeftX;
    for (let i = 0; i < layouts.length; i += 1) {
      const lay = layouts[i]!;
      if (localX < lay.startX + lay.width / 2) return i;
    }
    return Math.max(0, layouts.length - 1);
  }

  function startReorderDrag(e: React.PointerEvent<HTMLDivElement>, idx: number) {
    if (!onReorderShots || segments.length < 2) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const laneLeftX = videoLaneRef.current?.getBoundingClientRect().left ?? 0;
    reorderDragRef.current = { fromIdx: idx, startX: e.clientX, laneLeftX };
    setDraggingFromIdx(idx);
    setDropTargetIdx(idx);
    onTrimDragActiveChange?.(`拖动调整镜序：${segments[idx]!.shot.title}`);
  }

  function moveReorderDrag(e: React.PointerEvent<HTMLDivElement>) {
    const st = reorderDragRef.current;
    if (!st) return;
    e.stopPropagation();
    const target = resolveDropIndex(e.clientX, st.laneLeftX);
    setDropTargetIdx(target);
    onTrimDragActiveChange?.(
      target === st.fromIdx
        ? `拖动调整镜序：${segments[st.fromIdx]!.shot.title}`
        : `移至第 ${target + 1} 镜位置`,
    );
  }

  function endReorderDrag(e: React.PointerEvent<HTMLDivElement>) {
    const st = reorderDragRef.current;
    if (!st) return;
    e.stopPropagation();
    const target = resolveDropIndex(e.clientX, st.laneLeftX);
    reorderDragRef.current = null;
    setDraggingFromIdx(null);
    setDropTargetIdx(null);
    onTrimDragActiveChange?.(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (onReorderShots && target !== st.fromIdx) {
      const ids = segments.map((s) => s.shot.id);
      const [moved] = ids.splice(st.fromIdx, 1);
      if (moved) {
        ids.splice(target, 0, moved);
        onReorderShots(ids);
      }
    }
  }

  return (
    <>
      {/* Video Track */}
      <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2 h-9">
        <span className="text-[11px] text-[var(--text-secondary)] flex items-center gap-1">
          <Film className="w-3 h-3 text-[var(--accent-primary-text)]" /> 视频
        </span>
        <div ref={videoLaneRef} className="relative h-full">
          {segments.map((seg, idx) => {
            const { shot } = seg;
            const versionNumber = activeVersionByShotId.get(shot.id) ?? null;
            const active = idx === activeIndex;
            const isDragging = draggingFromIdx === idx;
            const isDropTarget =
              draggingFromIdx !== null && dropTargetIdx === idx && draggingFromIdx !== idx;
            const sfxLabel =
              idx < segments.length - 1 && shot.seamSfxType && shot.seamSfxType !== "none"
                ? (SEAM_SFX_OPTIONS.find((o) => o.id === shot.seamSfxType)?.shortLabel ?? "")
                : "";
            const fxShort =
              shot.impactFx && shot.impactFx !== "none"
                ? (IMPACT_FX_OPTIONS.find((o) => o.id === shot.impactFx)?.shortLabel ?? "")
                : "";
            return (
              <div
                key={shot.id}
                data-testid={`timeline-video-clip-${idx}`}
                title={`${shot.title} · 版本 ${versionNumber ?? "-"} (${seg.trimInSec}s~${seg.trimOutSec}s，拖动手柄调镜序，左右缘拖拉裁切)`}
                style={{ position: "absolute", left: layouts[idx]!.startX, width: `${layouts[idx]!.width}px` }}
                className={`group relative h-full px-2 rounded-md border text-left flex items-center justify-between gap-1 overflow-hidden text-[11px] shrink-0 transition-colors ${
                  isDropTarget
                    ? "ring-2 ring-cyan-400 border-cyan-400"
                    : ""
                } ${
                  isDragging
                    ? "opacity-60 border-dashed border-cyan-400"
                    : active
                      ? "bg-[var(--track-video-active)] border-[var(--accent-primary)] text-white font-medium"
                      : "bg-[var(--track-video-bg)] border-[var(--track-video-border)] text-[var(--text-primary)]"
                }`}
              >
                {onTrimShot && (
                  <div
                    role="slider"
                    aria-label={`拖动手柄调整 ${shot.title} 入点`}
                    aria-valuenow={seg.trimInSec}
                    data-testid={`trim-handle-left-${idx}`}
                    title="左缘拖动调整入点（0.1s 吸附）"
                    onPointerDown={(e) => startTrimDrag(e, seg, "left")}
                    onPointerMove={moveTrimDrag}
                    onPointerUp={endTrimDrag}
                    onPointerCancel={endTrimDrag}
                    className="absolute left-0 top-0 bottom-0 w-2 cursor-ew-resize z-10 hover:bg-amber-400/75 group-hover:bg-white/20 transition-colors"
                  />
                )}
                <div className="flex items-center gap-0.5 min-w-0">
                  {onReorderShots && segments.length > 1 && (
                    <div
                      role="button"
                      tabIndex={0}
                      aria-label={`按住拖动调整 ${shot.title} 顺序`}
                      data-testid={`clip-reorder-handle-${idx}`}
                      title="按住左右拖动调整镜头顺序"
                      onPointerDown={(e) => startReorderDrag(e, idx)}
                      onPointerMove={moveReorderDrag}
                      onPointerUp={endReorderDrag}
                      onPointerCancel={endReorderDrag}
                      className="p-0.5 -ml-0.5 rounded hover:bg-white/15 cursor-grab active:cursor-grabbing shrink-0 opacity-70 hover:opacity-100 inline-flex items-center"
                    >
                      <GripVertical className="w-3 h-3" />
                    </div>
                  )}
                  <span className="block truncate min-w-0 tabular-nums">
                    {shot.title} ({seg.durationSec}s)
                  </span>
                </div>
                <div
                  className="flex items-center gap-1 shrink-0"
                  style={
                    seg.outgoingTransition?.type === "dissolve" && seg.outgoingTransition.overlapReductionSec > 0
                      ? {
                          marginRight: `${Math.min(
                            Math.ceil(seg.outgoingTransition.overlapReductionSec * pxPerSec),
                            Math.max(0, Math.floor(layouts[idx]!.width - 36)),
                          )}px`,
                        }
                      : undefined
                  }
                >
                  {Math.abs(seg.playbackRate - 1) > 0.01 && (
                    <span className={`px-1 rounded text-[9px] font-semibold tabular-nums ${active ? "bg-black/30 text-cyan-100" : "bg-[var(--accent-cyan-soft)] text-[var(--accent-cyan-text)]"}`}>
                      {seg.playbackRate}x
                    </span>
                  )}
                  {seg.freezeTailSec > 0.05 && (
                    <span className={`px-1 rounded text-[9px] font-semibold ${active ? "bg-black/30 text-sky-100" : "bg-[var(--track-srt-badge-bg)] text-[var(--track-srt-text)]"}`}>
                      ❄
                    </span>
                  )}
                  {fxShort && (
                    <span className={`px-1 rounded text-[9px] font-semibold ${active ? "bg-black/30 text-amber-100" : "bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)]"}`}>
                      {fxShort}
                    </span>
                  )}
                  {hasActiveReframe(shot.reframe) && (
                    <span className={`px-1 rounded text-[9px] font-semibold ${active ? "bg-black/30 text-emerald-100" : "bg-[var(--accent-success-soft)] text-[var(--accent-success-text)]"}`}>
                      构图
                    </span>
                  )}
                  {shot.overlayCard && (
                    <span className={`px-1 rounded text-[9px] font-semibold ${active ? "bg-black/30 text-violet-100" : "bg-[var(--accent-violet-soft)] text-[var(--accent-violet-text)]"}`}>
                      ✨包装
                    </span>
                  )}
                  {(shot.actionSfxCues?.length ?? 0) > 0 && (
                    <span className={`px-1 rounded text-[9px] font-semibold tabular-nums ${active ? "bg-black/30 text-sky-100" : "bg-[var(--track-srt-badge-bg)] text-[var(--track-srt-text)]"}`}>
                      🔊{shot.actionSfxCues!.length}
                    </span>
                  )}
                  {sfxLabel && (
                    <span className={`px-1 rounded text-[9px] font-semibold ${active ? "bg-black/30 text-amber-100" : "bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)]"}`}>
                      ⚡{sfxLabel}
                    </span>
                  )}
                  {versionNumber !== null && (
                    <span className={`text-[10px] tabular-nums ${active ? "text-white/85" : "text-[var(--accent-primary-text)]"}`}>
                      v{versionNumber}
                    </span>
                  )}
                </div>
                {onTrimShot && (
                  <div
                    role="slider"
                    aria-label={`拖动手柄调整 ${shot.title} 出点`}
                    aria-valuenow={seg.trimOutSec}
                    data-testid={`trim-handle-right-${idx}`}
                    title="右缘拖动调整出点（0.1s 吸附）"
                    onPointerDown={(e) => startTrimDrag(e, seg, "right")}
                    onPointerMove={moveTrimDrag}
                    onPointerUp={endTrimDrag}
                    onPointerCancel={endTrimDrag}
                    className="absolute right-0 top-0 bottom-0 w-2 cursor-ew-resize z-10 hover:bg-amber-400/75 group-hover:bg-white/20 transition-colors"
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Dialogue Track (with real FFmpeg audio peak waveform) */}
      <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2 h-7">
        <span className="text-[11px] text-[var(--text-secondary)] flex items-center gap-1">
          <Volume2 className="w-3 h-3 text-[var(--accent-success-text)]" /> 对白
        </span>
        <div className="relative h-full">
          {segments.map((seg, idx) => {
            const { shot } = seg;
            const hasDialogue = Boolean(shot.dialogue.trim());
            const speechMediaPath = speechMediaByShotId.get(shot.id) ?? null;
            const hasSpeech = Boolean(speechMediaPath);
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
                style={{ position: "absolute", left: layouts[idx]!.startX, width: `${layouts[idx]!.width}px` }}
                className={`relative h-full px-2 rounded-md flex items-center overflow-hidden text-[10px] shrink-0 ${toneClass}`}
              >
                {speechMediaPath && (
                  <TimelineWaveformCanvas
                    projectId={projectId}
                    mediaPath={speechMediaPath}
                    widthPx={layouts[idx]!.width}
                    heightPx={26}
                    offsetSec={seg.speechOffsetSec ?? shot.speechOffsetSec ?? 0}
                    spanSec={seg.durationSec}
                    color="#10b981"
                  />
                )}
                <span className="relative z-[1] block truncate min-w-0">{label}</span>
              </div>
            );
          })}
        </div>
      </div>

      {/* BGM Track (Interactive Segmented Cue Blocks + real waveform) */}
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
              const spanSec = Math.max(0.5, layouts[eIdx]!.endSec - layouts[sIdx]!.startSec);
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
                  {!isSilent && asset.mediaPath && (
                    <TimelineWaveformCanvas
                      projectId={projectId}
                      mediaPath={asset.mediaPath}
                      widthPx={widthPx}
                      heightPx={26}
                      offsetSec={cue.startOffsetSec}
                      spanSec={spanSec}
                      color="#38bdf8"
                    />
                  )}
                  <span className="relative z-[1] block truncate min-w-0 tabular-nums">{label}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="relative h-full rounded-md bg-[var(--track-bgm-bg)] border border-[var(--track-bgm-border)] px-2.5 flex items-center overflow-hidden text-[10px] text-[var(--track-bgm-text)]">
            {bgmAsset?.mediaPath && (
              <TimelineWaveformCanvas
                projectId={projectId}
                mediaPath={bgmAsset.mediaPath}
                widthPx={Math.max(240, layouts.reduce((acc, l) => Math.max(acc, l.startX + l.width), 0))}
                heightPx={26}
                color="#38bdf8"
              />
            )}
            <span className="relative z-[1] block truncate min-w-0 tabular-nums">
              {bgmAsset
                ? `背景配乐：${bgmAsset.name} · ${bgmVolumeDb} dB（对白段自动压低 8 dB）`
                : "未选用配乐（在右侧「声音」页可一键铺设按场配乐或内置配乐）"}
            </span>
          </div>
        )}
      </div>

      {/* Subtitle Track */}
      <EditorSubtitleLane
        segments={segments}
        layouts={layouts}
        pxPerSec={pxPerSec}
        episodeSubtitleCues={episodeSubtitleCues}
        onUpdateShotSubtitleCues={onUpdateShotSubtitleCues}
        onUpdateEpisodeSubtitleCues={onUpdateEpisodeSubtitleCues}
        onDragHintChange={onTrimDragActiveChange}
      />
    </>
  );
});
