import { ANTIGRAVITY_DIRECTOR_SOURCE, WEB_DIRECTOR_SOURCE } from "@shared/director-web-handoff";

import { Sparkles, X } from "lucide-react";

import type { useDirectorProposalModal } from "./useDirectorProposalModal";

export function DirectorProposalHeader({ model }: { model: ReturnType<typeof useDirectorProposalModal> }) {
  const { activeProposal, targetEpTitle, totalShots, paidVideoShots, totalSec, close } = model;
  if (!activeProposal) return null;
  return (
  <div className="h-12 px-5 border-b border-[var(--border-subtle)] flex items-center justify-between gap-2 shrink-0">
    <div className="flex items-center gap-2 min-w-0">
      <Sparkles className="w-4 h-4 text-[var(--accent-primary-text)] shrink-0" />
      <h2 className="text-[15px] font-semibold text-[var(--text-primary)] truncate tabular-nums">
        拆镜提案{targetEpTitle ? ` · ${targetEpTitle}` : ""}（{activeProposal.scenes.length} 场 · {totalShots} 剪辑镜 / {paidVideoShots} 付费视频镜 · {totalSec}s）
      </h2>
      <span
        className={`px-2 py-0.5 rounded text-[11px] shrink-0 ${
          activeProposal.sourceMode === "ai" && activeProposal.providerSummary !== WEB_DIRECTOR_SOURCE
            ? "bg-[var(--accent-success-soft)] text-[var(--accent-success-text)]"
            : "bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)]"
        }`}
      >
        {activeProposal.providerSummary === WEB_DIRECTOR_SOURCE
          ? "Gemini 网页回填"
          : activeProposal.providerSummary === ANTIGRAVITY_DIRECTOR_SOURCE
            ? "Antigravity Agent"
            : activeProposal.sourceMode === "ai"
              ? "AI 拆镜"
              : "本地规则建议"}
      </span>
    </div>
    <button
      type="button"
      aria-label="关闭"
      onClick={close}
      className="aivora-pressable p-1 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
    >
      <X className="w-4 h-4" />
    </button>
  </div>
  );
}
