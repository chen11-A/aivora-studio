import { useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, Info } from "lucide-react";
import type { PreGenQcReport } from "@shared/types/v22-workbench";

export function PreGenQcBar(props: {
  report: PreGenQcReport;
  onLocateShot: (shotId: string) => void;
}) {
  const { report, onLocateShot } = props;
  const [expanded, setExpanded] = useState(false);

  const hasIssues = report.issues.length > 0;
  const hasWarns = report.warnCount > 0;

  return (
    <div
      data-testid="pregen-qc-bar"
      className={`border-b border-[var(--border-subtle)] px-4 py-1.5 text-[11px] shrink-0 ${
        hasWarns
          ? "bg-[var(--accent-amber-soft)]/50"
          : hasIssues
            ? "bg-[var(--bg-surface)]"
            : "bg-[var(--bg-surface)]"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          data-testid="btn-toggle-pregen-qc"
          onClick={() => hasIssues && setExpanded((v) => !v)}
          className={`flex items-center gap-1.5 min-w-0 text-left ${hasIssues ? "cursor-pointer" : "cursor-default"}`}
        >
          {hasWarns ? (
            <AlertTriangle className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0" />
          ) : hasIssues ? (
            <Info className="w-3.5 h-3.5 text-[var(--accent-primary-text)] shrink-0" />
          ) : (
            <CheckCircle2 className="w-3.5 h-3.5 text-[var(--accent-success-text)] shrink-0" />
          )}
          <span
            className={`truncate font-medium ${
              hasWarns
                ? "text-[var(--accent-amber-ink)]"
                : hasIssues
                  ? "text-[var(--text-primary)]"
                  : "text-[var(--accent-success-text)]"
            }`}
          >
            生成前防崩体检：{report.summary}
          </span>
        </button>
        {hasIssues && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] inline-flex items-center gap-0.5 shrink-0 cursor-pointer"
          >
            <span>{expanded ? "收起" : `展开 ${report.issues.length} 条`}</span>
            {expanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
          </button>
        )}
      </div>

      {expanded && hasIssues && (
        <div
          data-testid="pregen-qc-list"
          className="mt-2 max-h-36 overflow-y-auto flex flex-col gap-1.5 pb-1"
        >
          {report.issues.map((item, idx) => (
            <div
              key={item.id}
              className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-1.5 flex items-center justify-between gap-3"
            >
              <div className="min-w-0">
                <div className="text-[11px] text-[var(--text-primary)]">
                  <span
                    className={`font-semibold mr-1.5 tabular-nums ${
                      item.severity === "warn"
                        ? "text-[var(--accent-amber-text)]"
                        : "text-[var(--accent-primary-text)]"
                    }`}
                  >
                    镜 {String(item.shotIndex).padStart(2, "0")}
                  </span>
                  <span>{item.message}</span>
                </div>
                <div className="text-[10px] text-[var(--text-muted)] truncate">
                  建议：{item.suggestion}
                </div>
              </div>
              <button
                type="button"
                data-testid={`btn-pregen-locate-${idx}`}
                onClick={() => {
                  onLocateShot(item.shotId);
                  setExpanded(false);
                }}
                className="aivora-pressable px-2 py-0.5 rounded bg-[var(--accent-primary-soft)] text-[var(--accent-primary-text)] text-[10px] font-medium shrink-0 cursor-pointer"
              >
                定位该镜
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
