import { AlertTriangle, CheckCircle2, Eye, Film, Play, ShieldAlert } from "lucide-react";
import type { SeamContinuityAudit } from "@shared/seam-continuity-audit";
import type { SeamVisualReviewStatus } from "@shared/types/continuity";

export function ShotSeamContinuityCard(props: {
  audit: SeamContinuityAudit;
  cutTimeSec: number | null;
  candidateCount?: number;
  onPlaySeam: () => void;
  onSetVisualStatus: (status: SeamVisualReviewStatus) => void;
  onOpenContinuation?: () => void;
}) {
  const { audit, cutTimeSec, candidateCount = 0, onPlaySeam, onSetVisualStatus, onOpenContinuation } = props;

  const badgeCls =
    audit.visualStatus === "verified"
      ? "bg-[var(--accent-success-soft)] border-[var(--accent-success-border)] text-[var(--accent-success-text)]"
      : audit.visualStatus === "issue"
        ? "bg-[var(--accent-danger-soft)] border-[var(--accent-danger-border)] text-[var(--accent-danger-text)]"
        : "bg-[var(--accent-amber-soft)] border-[var(--accent-amber-border)] text-[var(--accent-amber-text)]";

  const checkTone = (kind: "ok" | "warn" | "err") =>
    kind === "err"
      ? "text-[var(--accent-danger-text)]"
      : kind === "warn"
        ? "text-[var(--accent-amber-text)]"
        : "text-[var(--accent-success-text)]";

  return (
    <div
      data-testid="shot-seam-continuity-card"
      className="rounded-xl p-2.5 bg-[var(--bg-inset)] border border-[var(--border-subtle)] flex flex-col gap-2 text-[11px]"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-[var(--text-primary)] flex items-center gap-1.5 min-w-0 truncate">
          <Eye className="w-3.5 h-3.5 text-[var(--accent-primary-text)] shrink-0" />
          <span className="truncate">
            接缝连戏核验（镜 {String(audit.prevShotIndex).padStart(2, "0")} → {String(audit.nextShotIndex).padStart(2, "0")}）
          </span>
        </span>
        <span
          data-testid="seam-visual-status-badge"
          data-visual-status={audit.visualStatus}
          className={`px-2 py-0.5 rounded-full border text-[10px] font-medium shrink-0 ${badgeCls}`}
        >
          {audit.visualLabel}
        </span>
      </div>

      <div className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2 flex flex-col gap-1.5 text-[10px]">
        <div data-testid="seam-check-ref" className="flex flex-col gap-0.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[var(--text-muted)]">程序核查 · 参考图</span>
            <span
              className={`font-medium ${checkTone(
                audit.refCheck.status === "missing_required"
                  ? "err"
                  : audit.refCheck.status === "untracked"
                    ? "warn"
                    : "ok",
              )}`}
            >
              {audit.refCheck.label}
            </span>
          </div>
          <div className="text-[var(--text-muted)] leading-snug">{audit.refCheck.detail}</div>
        </div>

        <div data-testid="seam-check-version" className="flex flex-col gap-0.5 pt-1 border-t border-[var(--border-subtle)]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[var(--text-muted)]">程序核查 · 上游版本</span>
            <span
              className={`font-medium ${checkTone(
                audit.versionCheck.status === "stale_upstream" ? "warn" : "ok",
              )}`}
            >
              {audit.versionCheck.label}
            </span>
          </div>
          <div className="text-[var(--text-muted)] leading-snug">{audit.versionCheck.detail}</div>
        </div>

        <div data-testid="seam-check-plan" className="flex flex-col gap-0.5 pt-1 border-t border-[var(--border-subtle)]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[var(--text-muted)]">程序核查 · 开收镜计划</span>
            <span
              className={`font-medium ${checkTone(
                audit.planConflictCheck.status === "conflict"
                  ? "err"
                  : audit.planConflictCheck.status === "no_plan"
                    ? "warn"
                    : "ok",
              )}`}
            >
              {audit.planConflictCheck.label}
            </span>
          </div>
          <div className="text-[var(--text-muted)] leading-snug">{audit.planConflictCheck.detail}</div>
        </div>
      </div>

      {audit.visualStatus === "pending_watch" && (
        <div className="flex items-start gap-1.5 text-[10px] text-[var(--accent-amber-ink)] bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] rounded-lg px-2 py-1.5 leading-snug">
          <AlertTriangle className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0 mt-0.5" />
          <span>
            {audit.visualInvalidated
              ? "上一镜或本镜已换版/改裁切，旧看片记录已失效，请重新「看接缝」后确认。"
              : "未经过人眼看片前均标「待看片」（灯笼亮灭/换手/跳景不可用 FFmpeg 技术绿灯替代）。"}
          </span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          data-testid="btn-seam-play-1s"
          onClick={onPlaySeam}
          disabled={cutTimeSec === null}
          className="btn-secondary h-6 px-2 text-[10px]"
          title="在主监视器连续播放该切点前后各 1 秒"
        >
          <Play className="w-3 h-3" />
          <span>看接缝 (±1s)</span>
        </button>
        {onOpenContinuation && (
          <button
            type="button"
            data-testid="btn-seam-generate-continuation"
            onClick={onOpenContinuation}
            className="btn-secondary h-6 px-2 text-[10px] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)]"
            title="从项目抽取真实素材并打包/提交生成该接缝的接续或补拍片段"
          >
            <Film className="w-3 h-3" />
            <span>生成接续片段</span>
            {candidateCount > 0 && (
              <span className="px-1 rounded-full bg-[var(--accent-primary)] text-white text-[9px] tabular-nums">
                {candidateCount}
              </span>
            )}
          </button>
        )}
        <button
          type="button"
          data-testid="btn-seam-mark-verified"
          onClick={() => onSetVisualStatus("verified")}
          className={`aivora-pressable h-6 px-2 rounded-md border text-[10px] inline-flex items-center gap-1 cursor-pointer ${
            audit.visualStatus === "verified"
              ? "bg-[var(--accent-success-soft)] border-[var(--accent-success-border)] text-[var(--accent-success-text)] font-medium"
              : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          }`}
        >
          <CheckCircle2 className="w-3 h-3" />
          <span>已看片：连戏通过</span>
        </button>
        <button
          type="button"
          data-testid="btn-seam-mark-issue"
          onClick={() => onSetVisualStatus("issue")}
          className={`aivora-pressable h-6 px-2 rounded-md border text-[10px] inline-flex items-center gap-1 cursor-pointer ${
            audit.visualStatus === "issue"
              ? "bg-[var(--accent-danger-soft)] border-[var(--accent-danger-border)] text-[var(--accent-danger-text)] font-medium"
              : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          }`}
        >
          <ShieldAlert className="w-3 h-3" />
          <span>标为穿帮</span>
        </button>
      </div>
    </div>
  );
}
