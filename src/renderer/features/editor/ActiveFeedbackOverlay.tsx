import { X } from "lucide-react";
import type { ShotFeedback } from "@shared/types/shot-feedback";

export function ActiveFeedbackOverlay(props: {
  feedback: ShotFeedback | null;
  activeShotId: string | null;
  onDismiss: () => void;
}) {
  const { feedback, activeShotId, onDismiss } = props;
  if (!feedback || feedback.shotId !== activeShotId) return null;
  const annotations = feedback.annotations ?? [];

  return (
    <div
      data-testid="editor-active-feedback-overlay"
      className="absolute inset-0 z-20 pointer-events-none"
    >
      {annotations.map((ann, idx) =>
        ann.kind === "rect" && ann.w && ann.h ? (
          <div
            key={ann.id}
            className="absolute border-2 border-amber-400 bg-amber-400/15"
            style={{
              left: `${ann.x * 100}%`,
              top: `${ann.y * 100}%`,
              width: `${ann.w * 100}%`,
              height: `${ann.h * 100}%`,
            }}
          >
            <span className="absolute -top-4 left-0 bg-amber-400 text-slate-950 text-[9px] font-semibold px-1 rounded whitespace-nowrap shadow">
              #{idx + 1} {ann.label}
            </span>
          </div>
        ) : (
          <div
            key={ann.id}
            className="absolute -translate-x-1/2 -translate-y-1/2 flex items-center gap-0.5"
            style={{ left: `${ann.x * 100}%`, top: `${ann.y * 100}%` }}
          >
            <span className="w-3 h-3 rounded-full bg-rose-500 border-2 border-white shadow block" />
            <span className="bg-rose-500 text-white text-[9px] font-semibold px-1 rounded whitespace-nowrap shadow">
              #{idx + 1} {ann.label}
            </span>
          </div>
        ),
      )}
      <div className="pointer-events-auto absolute top-2 left-2 right-2 flex items-center justify-between gap-2 px-2 py-1 rounded-md bg-slate-950/80 border border-amber-400/60 text-white text-[10px]">
        <span className="truncate">
          审片意见（{annotations.length > 0 ? `${annotations.length} 处标注` : "文字"}）：{feedback.text}
        </span>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="隐藏预览圈注"
          className="inline-flex items-center gap-0.5 text-amber-300 hover:text-white shrink-0 cursor-pointer"
        >
          <X className="w-3 h-3" />
          <span>隐藏</span>
        </button>
      </div>
    </div>
  );
}
