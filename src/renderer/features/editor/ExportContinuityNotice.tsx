import { useMemo } from "react";
import { AlertTriangle } from "lucide-react";
import { auditEpisodeSeamsContinuity } from "@shared/seam-continuity-audit";
import type { ProjectWorkspace } from "@shared/types/domain";

export function ExportContinuitySummaryRow(props: {
  workspace: ProjectWorkspace;
  episodeId: string | null;
}) {
  const { workspace, episodeId } = props;
  const audit = useMemo(
    () => (episodeId ? auditEpisodeSeamsContinuity(workspace, episodeId) : null),
    [workspace, episodeId],
  );

  if (!audit) return null;
  if (audit.totalSeams === 0) {
    return (
      <div className="flex justify-between gap-2">
        <span>画面连戏核验</span>
        <span data-testid="export-modal-continuity-status" className="text-[var(--text-muted)]">
          单镜无接缝
        </span>
      </div>
    );
  }

  const hasHardProblem = audit.issueCount > 0 || audit.conflictCount > 0 || audit.missingRefCount > 0;
  const hasPending = audit.pendingWatchCount > 0 || audit.staleVersionCount > 0;

  let toneCls = "text-[var(--accent-success-text)] font-medium";
  let label = `连戏已看片通过（${audit.verifiedCount}/${audit.totalSeams}）`;
  if (hasHardProblem) {
    toneCls = "text-[var(--accent-danger-text)] font-medium";
    const flags: string[] = [];
    if (audit.issueCount > 0) flags.push(`${audit.issueCount} 处穿帮`);
    if (audit.conflictCount > 0) flags.push(`${audit.conflictCount} 处计划冲突`);
    if (audit.missingRefCount > 0) flags.push(`${audit.missingRefCount} 处漏传或串区参考`);
    if (audit.pendingWatchCount > 0) flags.push(`${audit.pendingWatchCount} 处待看片`);
    label = `连戏异常（${flags.join(" · ")}）`;
  } else if (hasPending) {
    toneCls = "text-[var(--accent-amber-text)] font-medium";
    label =
      audit.staleVersionCount > 0
        ? `待看片（${audit.pendingWatchCount}/${audit.totalSeams} 处未视觉核验 · ${audit.staleVersionCount} 处上镜已换版）`
        : `待看片（${audit.pendingWatchCount}/${audit.totalSeams} 处接缝未视觉核验）`;
  }

  return (
    <div className="flex justify-between gap-2">
      <span>画面连戏核验</span>
      <span
        data-testid="export-modal-continuity-status"
        data-visual-verified={String(!hasHardProblem && !hasPending)}
        className={toneCls}
      >
        {label}
      </span>
    </div>
  );
}

export function ExportQcContinuityCaveat(props: {
  workspace: ProjectWorkspace;
  episodeId: string | null;
  qcPassed: boolean;
}) {
  const { workspace, episodeId, qcPassed } = props;
  const audit = useMemo(
    () => (episodeId ? auditEpisodeSeamsContinuity(workspace, episodeId) : null),
    [workspace, episodeId],
  );
  if (!qcPassed || !audit || audit.totalSeams === 0) return null;
  const unverified = audit.pendingWatchCount + audit.issueCount + audit.conflictCount + audit.missingRefCount;
  if (unverified === 0 && audit.staleVersionCount === 0) return null;

  return (
    <div
      data-testid="export-qc-visual-caveat"
      className="rounded-lg bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] px-2.5 py-1.5 text-[11px] text-[var(--accent-amber-ink)] flex items-start gap-1.5 leading-snug"
    >
      <AlertTriangle className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0 mt-0.5" />
      <span>
        注意：上方绿灯仅代表 FFmpeg 技术质检通过（黑屏/静帧/响度），仍有{" "}
        {audit.pendingWatchCount > 0 ? `${audit.pendingWatchCount} 处接缝处于「待看片」` : "接缝存在版本或计划提醒"}
        ，技术通过不等于连戏通过。
      </span>
    </div>
  );
}
