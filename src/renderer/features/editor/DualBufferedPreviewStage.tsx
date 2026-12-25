import { useEffect, useRef, type ReactNode } from "react";
import type { Shot, ShotReframe } from "@shared/types/domain";
import type { TimelineSegment } from "./useTimelinePlayback";

export const PREWARM_LEAD_SEC = 1.5;

/**
 * Mounts and pre-seeks the upcoming video segment `1.5s` ahead of the cut point during active playback
 * so the browser media pipeline has already decoded the incoming clip's opening GOP (zero cut black flash).
 */
export function PrewarmNextShotVideo(props: {
  src: string;
  targetStartSec: number;
  takeId: string;
}) {
  const ref = useRef<HTMLVideoElement | null>(null);
  const primedKeyRef = useRef<string>("");

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const key = `${props.takeId}|${props.targetStartSec.toFixed(3)}`;
    if (primedKeyRef.current === key) return;
    const prime = () => {
      if (el.readyState >= 1) {
        if (Math.abs(el.currentTime - props.targetStartSec) > 0.01) {
          el.currentTime = props.targetStartSec;
        }
        el.pause();
        primedKeyRef.current = key;
      }
    };
    prime();
    el.addEventListener("loadedmetadata", prime);
    return () => el.removeEventListener("loadedmetadata", prime);
  }, [props.takeId, props.targetStartSec, props.src]);

  return (
    <video
      ref={ref}
      src={props.src}
      muted
      playsInline
      preload="auto"
      aria-hidden="true"
      data-testid="prewarm-next-video"
      data-prewarm="true"
      className="pointer-events-none absolute inset-0 w-full h-full object-contain opacity-0 -z-10"
    />
  );
}

export function resolvePrewarmCandidate(params: {
  segments: ReadonlyArray<TimelineSegment>;
  activeSegment: TimelineSegment | null;
  playheadSec: number;
  playing: boolean;
  inDissolve: boolean;
}): TimelineSegment | null {
  const { segments, activeSegment, playheadSec, playing, inDissolve } = params;
  if (!playing || !activeSegment || inDissolve) return null;
  const next = segments[activeSegment.index + 1];
  if (!next || next.visualIssue || !next.visualTakeId) return null;
  if (next.visualTakeId === activeSegment.visualTakeId) return null;
  const timeToCut = activeSegment.endSec - playheadSec;
  if (timeToCut < 0 || timeToCut > PREWARM_LEAD_SEC) return null;
  return next;
}

/**
 * Interactive preview stage container supporting direct `Alt + Wheel` focal zoom
 * and `Alt + Drag` focal pan (`reframe`) directly on the Editor monitor canvas.
 */
export function InteractiveReframeStage(props: {
  className: string;
  style?: React.CSSProperties;
  shot: Shot | null;
  onUpdateReframe?: (shotId: string, reframe: ShotReframe) => void;
  children: ReactNode;
}) {
  const { className, style, shot, onUpdateReframe, children } = props;
  const dragRef = useRef<{
    shotId: string;
    startX: number;
    startY: number;
    orig: ShotReframe;
    width: number;
    height: number;
  } | null>(null);

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!e.altKey || !shot || !onUpdateReframe) return;
    e.preventDefault();
    const cur = shot.reframe ?? { zoom: 1, panX: 0, panY: 0 };
    const delta = e.deltaY < 0 ? 0.08 : -0.08;
    const nextZoom = Number(Math.max(1, Math.min(2.4, cur.zoom + delta)).toFixed(2));
    onUpdateReframe(shot.id, {
      zoom: nextZoom,
      panX: nextZoom <= 1.01 ? 0 : cur.panX,
      panY: nextZoom <= 1.01 ? 0 : cur.panY,
    });
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.altKey || !shot || !onUpdateReframe) return;
    const cur = shot.reframe ?? { zoom: 1, panX: 0, panY: 0 };
    if (cur.zoom <= 1.01) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = e.currentTarget.getBoundingClientRect();
    dragRef.current = {
      shotId: shot.id,
      startX: e.clientX,
      startY: e.clientY,
      orig: cur,
      width: Math.max(120, rect.width),
      height: Math.max(120, rect.height),
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragRef.current;
    if (!st || !onUpdateReframe) return;
    const dxNorm = (e.clientX - st.startX) / (st.width * 0.35);
    const dyNorm = (e.clientY - st.startY) / (st.height * 0.35);
    const clamp = (v: number) => Number(Math.max(-1, Math.min(1, v)).toFixed(2));
    onUpdateReframe(st.shotId, {
      zoom: st.orig.zoom,
      panX: clamp(st.orig.panX - dxNorm),
      panY: clamp(st.orig.panY - dyNorm),
    });
  };

  const endPointer = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  return (
    <div
      data-testid="editor-preview-canvas"
      title="按住 Alt + 滚轮缩放焦点构图；放大后按住 Alt + 拖拽微调中心焦点"
      onWheel={handleWheel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endPointer}
      onPointerCancel={endPointer}
      className={className}
      style={style}
    >
      {children}
    </div>
  );
}
