import { useMemo } from "react";
import { Activity, AlertTriangle, CheckCircle2 } from "lucide-react";
import { analyzeShortDramaEpisodeBeats } from "@shared/short-drama-diagnostics";
import type { Shot } from "@shared/types/domain";

export function ShortDramaDiagnosticsBar({
  scriptText,
  shots,
  episodeIndex = 0,
  totalEpisodes = 1,
}: {
  scriptText: string;
  shots: Shot[];
  episodeIndex?: number;
  totalEpisodes?: number;
}) {
  const report = useMemo(
    () => analyzeShortDramaEpisodeBeats(shots, episodeIndex, totalEpisodes),
    [shots, episodeIndex, totalEpisodes],
  );
  if (!scriptText.trim() && shots.length === 0) return null;

  const warns = report.items.filter((i) => i.severity === "warn");
  const infos = report.items.filter((i) => i.severity === "info");
  const alerts = [...warns, ...infos];
  const hasWarn = warns.length > 0;

  return (
    <div
      data-testid="short-drama-diagnostics-bar"
      className={`mx-4 mt-2 rounded-lg border px-3 py-1.5 flex items-center gap-2 text-[11px] flex-wrap ${
        hasWarn
          ? "bg-[var(--accent-amber-soft)] border-[var(--accent-amber-border)] text-[var(--accent-amber-text)]"
          : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
      }`}
    >
      <span className="inline-flex items-center gap-1 font-medium shrink-0">
        {hasWarn ? (
          <AlertTriangle className="w-3.5 h-3.5" />
        ) : alerts.length === 0 ? (
          <CheckCircle2 className="w-3.5 h-3.5 text-[var(--accent-success-text)]" />
        ) : (
          <Activity className="w-3.5 h-3.5" />
        )}
        短剧节奏体检
      </span>
      <span className="tabular-nums opacity-80">
        总时长 {report.totalDurationSec.toFixed(0)}s · 首镜 {report.hookShotSec.toFixed(1)}s · 爽点间隔≤{report.longestGapWithoutBeatSec.toFixed(0)}s
      </span>
      {alerts.length === 0 ? (
        <span className="text-[var(--accent-success-text)]">黄金前3秒钩子、反转密度与集尾悬念健康</span>
      ) : (
        <span className="truncate" title={alerts.map((i) => i.message).join(" | ")}>
          {alerts.slice(0, 2).map((i) => i.message).join(" · ")}
          {alerts.length > 2 ? `（另 ${alerts.length - 2} 项）` : ""}
        </span>
      )}
    </div>
  );
}
