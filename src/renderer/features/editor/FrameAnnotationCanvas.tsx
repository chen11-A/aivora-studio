import { useRef, useState, type PointerEvent } from "react";
import { MapPin, Square, Trash2 } from "lucide-react";
import type { AspectRatio } from "@shared/types/domain";
import type { ShotFeedbackAnnotation } from "@shared/types/shot-feedback";

type DragState = {
  startX: number;
  startY: number;
  curX: number;
  curY: number;
};

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function FrameAnnotationCanvas(props: {
  aspectRatio: AspectRatio;
  videoSec?: number;
  previewImageUrl?: string | null;
  annotations: ShotFeedbackAnnotation[];
  onChange: (next: ShotFeedbackAnnotation[]) => void;
}) {
  const { aspectRatio, previewImageUrl, annotations, onChange } = props;
  const [tool, setTool] = useState<"rect" | "pin">("rect");
  const [draftLabel, setDraftLabel] = useState("");
  const [drag, setDrag] = useState<DragState | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const [videoReady, setVideoReady] = useState(false);
  const waiting = !!previewImageUrl && props.videoSec !== undefined && !videoReady;
  function checkFrame(video: HTMLVideoElement) {
    setVideoReady(!video.seeking && !video.error && video.readyState >= 2 && props.videoSec !== undefined &&
      Math.abs(video.currentTime - props.videoSec) < 0.00001 && video.currentTime < video.duration);
  }

  function toNormalizedPoint(event: PointerEvent<HTMLDivElement>): { x: number; y: number } {
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return { x: 0.5, y: 0.5 };
    return {
      x: clamp01((event.clientX - rect.left) / rect.width),
      y: clamp01((event.clientY - rect.top) / rect.height),
    };
  }

  function handlePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (waiting || annotations.length >= 12) return;
    const pt = toNormalizedPoint(event);
    if (tool === "pin") {
      const label = draftLabel.trim() || `点位 ${annotations.length + 1}`;
      onChange([
        ...annotations,
        {
          id: `ann_${Date.now().toString(36)}_${annotations.length + 1}`,
          kind: "pin",
          x: Number(pt.x.toFixed(4)),
          y: Number(pt.y.toFixed(4)),
          label,
        },
      ]);
      setDraftLabel("");
      return;
    }
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDrag({ startX: pt.x, startY: pt.y, curX: pt.x, curY: pt.y });
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!drag) return;
    const pt = toNormalizedPoint(event);
    setDrag((prev) => (prev ? { ...prev, curX: pt.x, curY: pt.y } : null));
  }

  function handlePointerUp(event: PointerEvent<HTMLDivElement>) {
    if (!drag) return;
    const pt = toNormalizedPoint(event);
    const x = Math.min(drag.startX, pt.x);
    const y = Math.min(drag.startY, pt.y);
    const w = Math.abs(pt.x - drag.startX);
    const h = Math.abs(pt.y - drag.startY);
    setDrag(null);
    if (w < 0.02 || h < 0.02) return;
    const label = draftLabel.trim() || `画框 ${annotations.length + 1}`;
    onChange([
      ...annotations,
      {
        id: `ann_${Date.now().toString(36)}_${annotations.length + 1}`,
        kind: "rect",
        x: Number(x.toFixed(4)),
        y: Number(y.toFixed(4)),
        w: Number(Math.min(1 - x, w).toFixed(4)),
        h: Number(Math.min(1 - y, h).toFixed(4)),
        label,
      },
    ]);
    setDraftLabel("");
  }

  const isPortrait = aspectRatio === "9:16";
  const dragBox = drag
    ? {
        x: Math.min(drag.startX, drag.curX),
        y: Math.min(drag.startY, drag.curY),
        w: Math.abs(drag.curX - drag.startX),
        h: Math.abs(drag.curY - drag.startY),
      }
    : null;

  return (
    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2 flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="ann-tool-rect"
            onClick={() => setTool("rect")}
            className={`h-6 px-2 rounded text-[10px] border inline-flex items-center gap-1 cursor-pointer ${
              tool === "rect"
                ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)] font-medium"
                : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
            }`}
          >
            <Square className="w-3 h-3" />
            <span>拖框标注</span>
          </button>
          <button
            type="button"
            data-testid="ann-tool-pin"
            onClick={() => setTool("pin")}
            className={`h-6 px-2 rounded text-[10px] border inline-flex items-center gap-1 cursor-pointer ${
              tool === "pin"
                ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)] font-medium"
                : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
            }`}
          >
            <MapPin className="w-3 h-3" />
            <span>落点标注</span>
          </button>
        </div>
        <input
          type="text"
          aria-label="画框标注说明"
          value={draftLabel}
          maxLength={60}
          onChange={(e) => setDraftLabel(e.target.value)}
          placeholder="标注标签（如：信纸悬空/手指变形）"
          className="input-field h-6 text-[10px] flex-1 min-w-[140px]"
        />
      </div>

      <div className="flex justify-center">
        <div
          ref={surfaceRef}
          data-testid="frame-annotation-surface"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={() => setDrag(null)}
          className="relative rounded-md overflow-hidden border border-[var(--border-strong)] bg-slate-950 select-none cursor-crosshair"
          style={{
            width: isPortrait ? "132px" : "260px",
            aspectRatio: isPortrait ? "9 / 16" : "16 / 9",
          }}
        >
          {previewImageUrl && props.videoSec !== undefined ? (
            <video muted preload="auto" className="absolute inset-0 h-full w-full object-contain pointer-events-none"
              src={previewImageUrl} key={previewImageUrl + props.videoSec}
              onSeeking={() => setVideoReady(false)} onError={() => setVideoReady(false)}
              onLoadedData={e => checkFrame(e.currentTarget)} onSeeked={e => checkFrame(e.currentTarget)}
              onLoadedMetadata={e => { if (props.videoSec! < e.currentTarget.duration) e.currentTarget.currentTime = props.videoSec!; }} />
          ) : previewImageUrl ? (
            <img
              src={previewImageUrl}
              alt="当前镜头帧参考"
              draggable={false}
              className="w-full h-full object-contain pointer-events-none opacity-85"
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center text-[10px] text-slate-400 pointer-events-none px-2 text-center">
              {tool === "rect" ? "在画面上拖拽框选问题区域" : "点击画面落点标注问题位置"}
            </div>
          )}
          {waiting && <span role="status" className="absolute inset-0 grid place-items-center text-center bg-black/70 text-white">等待当前帧解码，暂不可圈注</span>}
          {!waiting && annotations.map((ann, idx) =>
            ann.kind === "rect" && ann.w && ann.h ? (
              <div
                key={ann.id}
                className="absolute border-2 border-amber-400 bg-amber-400/15 pointer-events-none"
                style={{
                  left: `${ann.x * 100}%`,
                  top: `${ann.y * 100}%`,
                  width: `${ann.w * 100}%`,
                  height: `${ann.h * 100}%`,
                }}
              >
                <span className="absolute -top-4 left-0 bg-amber-400 text-slate-950 text-[9px] font-semibold px-1 rounded whitespace-nowrap">
                  #{idx + 1} {ann.label}
                </span>
              </div>
            ) : (
              <div
                key={ann.id}
                className="absolute -translate-x-1/2 -translate-y-1/2 pointer-events-none flex items-center gap-0.5"
                style={{ left: `${ann.x * 100}%`, top: `${ann.y * 100}%` }}
              >
                <span className="w-2.5 h-2.5 rounded-full bg-rose-500 border border-white block" />
                <span className="bg-rose-500 text-white text-[9px] font-semibold px-1 rounded whitespace-nowrap">
                  #{idx + 1} {ann.label}
                </span>
              </div>
            ),
          )}
          {dragBox && (
            <div
              className="absolute border border-dashed border-sky-400 bg-sky-400/20 pointer-events-none"
              style={{
                left: `${dragBox.x * 100}%`,
                top: `${dragBox.y * 100}%`,
                width: `${dragBox.w * 100}%`,
                height: `${dragBox.h * 100}%`,
              }}
            />
          )}
        </div>
      </div>

      {annotations.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {annotations.map((ann, idx) => (
            <span
              key={ann.id}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)]"
            >
              <span>
                #{idx + 1} {ann.label} ({Math.round(ann.x * 100)}%,{Math.round(ann.y * 100)}%)
              </span>
              <button
                type="button"
                aria-label={`删除标注 ${ann.label}`}
                onClick={() => onChange(annotations.filter((item) => item.id !== ann.id))}
                className="text-[var(--text-muted)] hover:text-rose-500 cursor-pointer"
              >
                <Trash2 className="w-2.5 h-2.5" />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
