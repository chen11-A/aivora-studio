import { useEffect, useState } from "react";
import { AlertTriangle, Check } from "lucide-react";
import type { Shot } from "@shared/types/domain";

/**
 * Shown in the Editor inspector when a shot's subtitle was estimated during a split
 * without word-level timestamps (`subtitleAlignmentStatus === "needs_review"`).
 * Lets the user adjust the subtitle text and confirm alignment to unlock formal export.
 */
export function ShotSubtitleReviewBanner(props: {
  shot: Shot | null;
  onConfirm: (nextSubtitle: string) => void;
}) {
  const { shot, onConfirm } = props;
  const [draft, setDraft] = useState(shot?.subtitle ?? "");

  useEffect(() => {
    setDraft(shot?.subtitle ?? "");
  }, [shot?.id, shot?.subtitle]);

  if (!shot || shot.subtitleAlignmentStatus !== "needs_review") return null;
  if (!shot.subtitle.trim() && !shot.dialogue.trim()) return null;

  return (
    <div
      data-testid="shot-subtitle-review-banner"
      className="rounded-xl p-2.5 bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] text-[var(--accent-amber-ink)] flex flex-col gap-1.5 text-[11px]"
    >
      <div className="flex items-center justify-between gap-2 font-semibold">
        <span className="flex items-center gap-1.5 min-w-0">
          <AlertTriangle className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0" />
          <span className="truncate">拆镜字幕待核对（无时间戳估算）</span>
        </span>
      </div>
      <p className="text-[10px] opacity-90 leading-relaxed">
        原镜无逐词时间戳，当前字幕为按比例草稿切分。请核对本段配音后微调文案并确认对齐：
      </p>
      <div className="flex items-center gap-1.5">
        <input
          type="text"
          data-testid="shot-subtitle-review-input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="输入本段实际说出的字幕（若此段无声可留空）"
          className="flex-1 min-w-0 h-7 px-2 rounded-md bg-[var(--bg-surface)] border border-[var(--accent-amber-border)] text-[var(--text-primary)] text-[11px]"
        />
        <button
          type="button"
          data-testid="btn-confirm-subtitle-aligned"
          onClick={() => onConfirm(draft.trim())}
          className="aivora-pressable h-7 px-2 rounded-md bg-[var(--accent-amber)] hover:opacity-95 text-white font-semibold text-[10px] inline-flex items-center gap-1 shrink-0 cursor-pointer"
        >
          <Check className="w-3 h-3" />
          <span>确认对齐</span>
        </button>
      </div>
    </div>
  );
}
