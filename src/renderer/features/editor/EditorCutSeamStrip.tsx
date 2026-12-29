import { memo } from "react";
import { Eye } from "lucide-react";
import type { SeamContinuityAudit } from "@shared/seam-continuity-audit";
import type { SegmentLayout } from "./timeline-math";
import type { TimelineSegment } from "./useTimelinePlayback";

export const EditorCutSeamStrip = memo(function EditorCutSeamStrip(props: {
  segments: TimelineSegment[];
  layouts: SegmentLayout[];
  seamAudits?: SeamContinuityAudit[];
  activeSeamIndex?: number | null;
  onPlaySeam: (cutTimeSec: number, seamIndex: number) => void;
}) {
  const { segments, layouts, seamAudits = [], activeSeamIndex = null, onPlaySeam } = props;
  if (segments.length < 2 || layouts.length < 2) return null;

  return (
    <div
      data-testid="editor-cut-seam-strip"
      className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2 h-5"
    >
      <span className="text-[10px] text-[var(--text-muted)] flex items-center gap-1">
        <Eye className="w-3 h-3 text-[var(--accent-primary-text)] shrink-0" />
        <span>接缝</span>
      </span>
      <div className="relative h-full">
        {segments.slice(0, -1).map((segA, idx) => {
          const layA = layouts[idx];
          const segB = segments[idx + 1];
          if (!layA || !segB) return null;
          const cutX = layA.startX + layA.width;
          const cutTimeSec = Number(((segA.endSec + segB.startSec) / 2).toFixed(3));
          const audit = seamAudits[idx];
          const tone = audit?.overallTone ?? "amber";
          const isActive = activeSeamIndex === idx;
          const visualLabel = audit?.visualLabel ?? "待看片";
          const deterministicNote = audit
            ? `${audit.refCheck.label} · ${audit.versionCheck.label} · ${audit.planConflictCheck.label}`
            : "点击连续播放切镜前后各 1 秒";
          const toneCls =
            tone === "danger"
              ? "bg-[var(--accent-danger-soft)] border-[var(--accent-danger-border)] text-[var(--accent-danger-text)]"
              : tone === "success"
                ? "bg-[var(--accent-success-soft)] border-[var(--accent-success-border)] text-[var(--accent-success-text)]"
                : "bg-[var(--accent-amber-soft)] border-[var(--accent-amber-border)] text-[var(--accent-amber-text)]";
          const dotCls =
            tone === "danger"
              ? "bg-[var(--accent-danger)]"
              : tone === "success"
                ? "bg-[var(--accent-success)]"
                : "bg-[var(--accent-amber)]";
          const compact = layA.width < 58;

          return (
            <div
              key={`cut-seam-${segA.shot.id}-${segB.shot.id}`}
              role="button"
              tabIndex={0}
              aria-label={`看接缝 第 ${idx + 1} 到 ${idx + 2} 镜`}
              data-testid={`cut-seam-play-${idx}`}
              data-seam-tone={tone}
              data-visual-status={audit?.visualStatus ?? "pending_watch"}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => onPlaySeam(cutTimeSec, idx)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onPlaySeam(cutTimeSec, idx);
                }
              }}
              style={{ left: `${cutX}px` }}
              title={`第 ${idx + 1}→${idx + 2} 镜切点 (${cutTimeSec.toFixed(1)}s) · 前后各播 1 秒 · ${visualLabel} · ${deterministicNote}`}
              className={`aivora-pressable absolute top-0 -translate-x-1/2 h-5 ${
                compact ? "px-1" : "px-1.5"
              } rounded-full border text-[9px] font-medium inline-flex items-center gap-1 whitespace-nowrap cursor-pointer z-10 shadow-sm ${toneCls} ${
                isActive ? "ring-2 ring-[var(--accent-primary)]" : ""
              }`}
            >
              <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotCls}`} />
              <span>{compact ? "接缝" : "看接缝"}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
});
