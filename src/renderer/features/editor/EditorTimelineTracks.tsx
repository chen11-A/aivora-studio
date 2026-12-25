import { memo, useRef, useState } from "react";
import { Film, GripVertical } from "lucide-react";
import { SEAM_SFX_OPTIONS } from "@shared/bgm-cues";
import type {
  Asset,
  EpisodeBgmCue,
  EpisodeSubtitleCue,
  ShotActionSfx,
  ShotTimedCue,
} from "@shared/types/domain";
import { hasActiveReframe, IMPACT_FX_OPTIONS } from "@shared/types/v24-cinematics";
import { EditorAudioTracks } from "./EditorAudioTracks";
import { EditorSubtitleLane } from "./EditorSubtitleLane";
import {
  computeRollTrimPatch,
  computeSlipTrimPatch,
  computeTrimDragPatch,
  type SegmentLayout,
} from "./timeline-math";
import { TimelineActionSfxMarkers, TimelineClipFilmstrip } from "./TimelineRulerAndFilmstrip";
import type { TimelineSegment } from "./useTimelinePlayback";

type TrimDragState =
  | {
      mode: "edge" | "slip";
      shotId: string;
      edge: "left" | "right";
      startX: number;
      origSeg: TimelineSegment;
      lastIn: number;
      lastOut: number;
    }
  | {
      mode: "roll";
      startX: number;
      leftSeg: TimelineSegment;
      rightSeg: TimelineSegment;
      lastLeftOut: number;
      lastRightIn: number;
    };

type ReorderDragState = {
  fromIdx: number;
  startX: number;
  laneLeftX: number;
};

export const EditorTimelineTracks = memo(function EditorTimelineTracks(props: {
  projectId: string;
  segments: TimelineSegment[];
  layouts: SegmentLayout[];
  pxPerSec: number;
  activeVersionByShotId: Map<string, number | null>;
  visualMediaByShotId?: Map<string, string | null>;
  sourceMediaDurationByShotId?: Map<string, number | null>;
  speechMediaByShotId: Map<string, string | null>;
  activeIndex: number | null;
  selectedShotIds?: ReadonlySet<string>;
  bgmAsset: Asset | null;
  bgmVolumeDb: number;
  bgmCues: EpisodeBgmCue[];
  episodeSubtitleCues?: EpisodeSubtitleCue[];
  musicAssets: Asset[];
  selectedCueId: string | null;
  onSelectBgmCue?: (cueId: string) => void;
  onClipClick?: (shotId: string, additive: boolean, timeSec: number) => void;
  onTrimShot?: (shotId: string, trimInSec: number, trimOutSec: number) => void;
  onRollTrimShots?: (
    left: { shotId: string; trimInSec: number; trimOutSec: number },
    right: { shotId: string; trimInSec: number; trimOutSec: number },
  ) => void;
  onUpdateActionSfxCues?: (shotId: string, actionSfxCues: ShotActionSfx[]) => void;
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
    visualMediaByShotId,
    sourceMediaDurationByShotId,
    speechMediaByShotId,
    activeIndex,
    selectedShotIds,
    bgmAsset,
    bgmVolumeDb,
    bgmCues,
    episodeSubtitleCues = [],
    musicAssets,
    selectedCueId,
    onSelectBgmCue,
    onClipClick,
    onTrimShot,
    onRollTrimShots,
    onUpdateActionSfxCues,
    onUpdateShotSubtitleCues,
    onUpdateEpisodeSubtitleCues,
    onReorderShots,
    onTrimDragActiveChange,
  } = props;
  const trimDragRef = useRef<TrimDragState | null>(null);
  const reorderDragRef = useRef<ReorderDragState | null>(null);
  const videoLaneRef = useRef<HTMLDivElement | null>(null);
  const [draggingFromIdx, setDraggingFromIdx] = useState<number | null>(null);
  const [dropTargetIdx, setDropTargetIdx] = useState<number | null>(null);

  function startTrimDrag(
    e: React.PointerEvent<HTMLDivElement>,
    idx: number,
    edge: "left" | "right",
  ) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const seg = segments[idx]!;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);

    const rollLeftIdx = edge === "right" ? idx : idx - 1;
    if (e.altKey && onRollTrimShots && rollLeftIdx >= 0 && rollLeftIdx + 1 < segments.length) {
      const leftSeg = segments[rollLeftIdx]!;
      const rightSeg = segments[rollLeftIdx + 1]!;
      trimDragRef.current = {
        mode: "roll",
        startX: e.clientX,
        leftSeg,
        rightSeg,
        lastLeftOut: leftSeg.trimOutSec,
        lastRightIn: rightSeg.trimInSec,
      };
      onTrimDragActiveChange?.(`滚切 (Roll) · ${leftSeg.shot.title} ↔ ${rightSeg.shot.title}`);
      return;
    }
    if (!onTrimShot) return;
    trimDragRef.current = {
      mode: "edge",
      shotId: seg.shot.id,
      edge,
      startX: e.clientX,
      origSeg: seg,
      lastIn: seg.trimInSec,
      lastOut: seg.trimOutSec,
    };
    onTrimDragActiveChange?.(`${seg.shot.title} · ${seg.trimInSec}s~${seg.trimOutSec}s`);
  }

  function startClipBodyPointerDown(e: React.PointerEvent<HTMLDivElement>, seg: TimelineSegment) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.stopPropagation();
    if (e.altKey && onTrimShot) {
      e.currentTarget.setPointerCapture(e.pointerId);
      trimDragRef.current = {
        mode: "slip",
        shotId: seg.shot.id,
        edge: "left",
        startX: e.clientX,
        origSeg: seg,
        lastIn: seg.trimInSec,
        lastOut: seg.trimOutSec,
      };
      onTrimDragActiveChange?.(`滑移 (Slip) · ${seg.shot.title} ${seg.trimInSec}s~${seg.trimOutSec}s`);
      return;
    }
    const additive = Boolean(e.shiftKey || e.metaKey || e.ctrlKey);
    const rect = e.currentTarget.getBoundingClientRect();
    const fraction = rect.width > 0 ? Math.max(0, Math.min(0.999, (e.clientX - rect.left) / rect.width)) : 0;
    const timeSec = seg.startSec + Math.floor(fraction * seg.durationSec * 30) / 30;
    onClipClick?.(seg.shot.id, additive, timeSec);
  }

  function keyboardTrim(e: React.KeyboardEvent<HTMLDivElement>, seg: TimelineSegment, edge: "left" | "right") {
    if (!onTrimShot || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
    e.preventDefault(); e.stopPropagation();
    const delta = (e.key === "ArrowLeft" ? -1 : 1) * seg.playbackRate / 30;
    const minimumSpan = Math.max(0.5 * seg.playbackRate, 0.001);
    const sourceEnd = sourceMediaDurationByShotId?.get(seg.shot.id) ?? Math.max(seg.shot.durationSec, seg.trimOutSec);
    const nextIn = edge === "left" ? Math.max(0, Math.min(seg.trimOutSec - minimumSpan, seg.trimInSec + delta)) : seg.trimInSec;
    const nextOut = edge === "right" ? Math.max(seg.trimInSec + minimumSpan, Math.min(sourceEnd, seg.trimOutSec + delta)) : seg.trimOutSec;
    onTrimShot(seg.shot.id, Number(nextIn.toFixed(3)), Number(nextOut.toFixed(3)));
  }

  function moveTrimDrag(e: React.PointerEvent<HTMLDivElement>) {
    const st = trimDragRef.current;
    if (!st) return;
    e.stopPropagation();
    const deltaSec = (e.clientX - st.startX) / Math.max(12, pxPerSec);
    if (st.mode === "roll") {
      if (!onRollTrimShots) return;
      const leftDur = sourceMediaDurationByShotId?.get(st.leftSeg.shot.id) ?? null;
      const next = computeRollTrimPatch(st.leftSeg, st.rightSeg, deltaSec, leftDur);
      if (next.left.trimOutSec !== st.lastLeftOut || next.right.trimInSec !== st.lastRightIn) {
        st.lastLeftOut = next.left.trimOutSec;
        st.lastRightIn = next.right.trimInSec;
        onRollTrimShots(
          { shotId: st.leftSeg.shot.id, ...next.left },
          { shotId: st.rightSeg.shot.id, ...next.right },
        );
        onTrimDragActiveChange?.(
          `滚切 (Roll) · 出 ${next.left.trimOutSec}s | 入 ${next.right.trimInSec}s`,
        );
      }
      return;
    }
    if (!onTrimShot) return;
    const sourceDur = sourceMediaDurationByShotId?.get(st.shotId) ?? null;
    const next =
      st.mode === "slip"
        ? computeSlipTrimPatch(st.origSeg, deltaSec, sourceDur)
        : computeTrimDragPatch(st.origSeg, st.edge, deltaSec, sourceDur);
    if (next.trimInSec !== st.lastIn || next.trimOutSec !== st.lastOut) {
      st.lastIn = next.trimInSec;
      st.lastOut = next.trimOutSec;
      onTrimShot(st.shotId, next.trimInSec, next.trimOutSec);
      const prefix = st.mode === "slip" ? "滑移 (Slip) · " : "";
      onTrimDragActiveChange?.(`${prefix}${st.origSeg.shot.title} · ${next.trimInSec}s~${next.trimOutSec}s`);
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
            const visualMediaPath = visualMediaByShotId?.get(shot.id) ?? null;
            const active = idx === activeIndex;
            const isMultiSelected = Boolean(selectedShotIds?.has(shot.id));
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
                data-selected={isMultiSelected ? "true" : undefined}
                onPointerDown={(e) => startClipBodyPointerDown(e, seg)}
                onPointerMove={moveTrimDrag}
                onPointerUp={endTrimDrag}
                onPointerCancel={endTrimDrag}
                title={`${shot.title} · 版本 ${versionNumber ?? "-"} (${seg.trimInSec}s~${seg.trimOutSec}s；点击选镜，Shift多选，Alt+拖拽滑移Slip，Alt+拖接缝滚切Roll)`}
                style={{ position: "absolute", left: layouts[idx]!.startX, width: `${layouts[idx]!.width}px` }}
                className={`group relative h-full px-2 rounded-md border text-left flex items-center justify-between gap-1 overflow-hidden text-[11px] shrink-0 transition-colors ${
                  isDropTarget ? "ring-2 ring-cyan-400 border-cyan-400" : ""
                } ${isMultiSelected ? "ring-2 ring-amber-400" : ""} ${
                  isDragging
                    ? "opacity-60 border-dashed border-cyan-400"
                    : active
                      ? "bg-[var(--track-video-active)] border-[var(--accent-primary)] text-white font-medium"
                      : "bg-[var(--track-video-bg)] border-[var(--track-video-border)] text-[var(--text-primary)]"
                }`}
              >
                <TimelineClipFilmstrip
                  projectId={projectId}
                  mediaPath={visualMediaPath}
                  widthPx={layouts[idx]!.width}
                  trimInSec={seg.trimInSec}
                  trimOutSec={seg.trimOutSec}
                />
                {onTrimShot && (
                  <div
                    role="slider"
                    tabIndex={0}
                    aria-label={`拖动手柄调整 ${shot.title} 入点`}
                    aria-valuenow={seg.trimInSec}
                    aria-valuemin={0} aria-valuemax={Math.max(0, seg.trimOutSec - 0.5 * seg.playbackRate)} aria-valuetext={`${seg.trimInSec} 秒，按左右键逐成片帧调整`}
                    data-testid={`trim-handle-left-${idx}`}
                    title="左缘拖动调整入点（按住 Alt 双边滚切 Roll）"
                    onPointerDown={(e) => startTrimDrag(e, idx, "left")}
                    onKeyDown={(e) => keyboardTrim(e, seg, "left")}
                    onPointerMove={moveTrimDrag}
                    onPointerUp={endTrimDrag}
                    onPointerCancel={endTrimDrag}
                    className="absolute left-0 top-0 bottom-0 w-2 cursor-ew-resize z-10 hover:bg-amber-400/75 group-hover:bg-white/20 transition-colors"
                  />
                )}
                <div className="relative z-[1] flex items-center gap-0.5 min-w-0">
                  {onReorderShots && segments.length > 1 && (
                    <div
                      role="button"
                      tabIndex={0}
                      aria-label={`调整 ${shot.title} 顺序，可用左右方向键`}
                      data-testid={`clip-reorder-handle-${idx}`}
                      title="按住左右拖动调整镜头顺序"
                      onPointerDown={(e) => startReorderDrag(e, idx)}
                      onKeyDown={(e) => {
                        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                        e.preventDefault(); e.stopPropagation();
                        const target = idx + (e.key === "ArrowLeft" ? -1 : 1);
                        if (target < 0 || target >= segments.length) return;
                        const ids = segments.map((item) => item.shot.id);
                        [ids[idx], ids[target]] = [ids[target]!, ids[idx]!];
                        onReorderShots(ids);
                      }}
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
                  className="relative z-[1] flex items-center gap-1 shrink-0"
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
                {shot.actionSfxCues && shot.actionSfxCues.length > 0 && (
                  <TimelineActionSfxMarkers
                    clipIndex={idx}
                    shotId={shot.id}
                    durationSec={seg.durationSec}
                    pxPerSec={pxPerSec}
                    cues={shot.actionSfxCues}
                    onUpdateCues={onUpdateActionSfxCues}
                    onHintChange={onTrimDragActiveChange}
                  />
                )}
                {onTrimShot && (
                  <div
                    role="slider"
                    tabIndex={0}
                    aria-label={`拖动手柄调整 ${shot.title} 出点`}
                    aria-valuenow={seg.trimOutSec}
                    aria-valuemin={seg.trimInSec + 0.5 * seg.playbackRate} aria-valuemax={sourceMediaDurationByShotId?.get(shot.id) ?? Math.max(shot.durationSec, seg.trimOutSec)} aria-valuetext={`${seg.trimOutSec} 秒，按左右键逐成片帧调整`}
                    data-testid={`trim-handle-right-${idx}`}
                    title="右缘拖动调整出点（按住 Alt 双边滚切 Roll）"
                    onPointerDown={(e) => startTrimDrag(e, idx, "right")}
                    onKeyDown={(e) => keyboardTrim(e, seg, "right")}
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

      <EditorAudioTracks
        projectId={projectId}
        segments={segments}
        layouts={layouts}
        speechMediaByShotId={speechMediaByShotId}
        bgmAsset={bgmAsset}
        bgmVolumeDb={bgmVolumeDb}
        bgmCues={bgmCues}
        musicAssets={musicAssets}
        selectedCueId={selectedCueId}
        onSelectBgmCue={onSelectBgmCue}
      />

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
