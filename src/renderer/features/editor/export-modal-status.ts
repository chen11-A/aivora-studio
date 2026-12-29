import type { ExportMode } from "@shared/ipc-contract";
import type { EpisodeExportReadiness, EpisodeFormalBlockingIssue } from "@shared/media-selection";
import type { EpisodeDeliveryTruth } from "@shared/studio-truth";

export type ExportPreflightBadgeTone = "success" | "amber" | "danger" | "muted";

export type ExportModalStatusSummary = {
  hardFormalIssues: EpisodeFormalBlockingIssue[];
  unvoicedFormalIssues: EpisodeFormalBlockingIssue[];
  formalBlockedByPlaceholder: boolean;
  formalHardBlocked: boolean;
  formalBlockedBySignOff: boolean;
  hardBlocked: boolean;
  blocked: boolean;
  badge: {
    tone: ExportPreflightBadgeTone;
    label: string;
  };
};

/**
 * Unifies ExportModal's preflight status & gating with EditorInspectorPanel (`readiness.formalBlockingIssues`)
 * and backend `content-qc.ts`:
 * - Missing TTS (`有对白未配音`) is surfaced honestly in amber (`待修 N 项`) instead of green `已就绪`,
 *   while preserving native clip audio and the human sign-off workflow for formal export.
 * - Real content-QC errors (unconfirmed visual/speaker, stale TTS, unaligned split subtitle, SVG placeholder)
 *   block formal sign-off & formal export cleanly in red.
 */
export function deriveExportModalStatus(input: {
  exportMode: ExportMode;
  ffReady: boolean;
  preflightLoading: boolean;
  preflightBlocking: ReadonlyArray<string>;
  preflightWarnings: ReadonlyArray<string>;
  readiness: EpisodeExportReadiness;
  deliveryTruth: EpisodeDeliveryTruth | null;
  isHumanSignedOff: boolean;
}): ExportModalStatusSummary {
  const {
    exportMode,
    ffReady,
    preflightLoading,
    preflightBlocking,
    preflightWarnings,
    readiness,
    deliveryTruth,
    isHumanSignedOff,
  } = input;

  const formalBlockedByPlaceholder =
    exportMode === "formal" && Boolean(deliveryTruth && deliveryTruth.svgPlaceholderCount > 0);
  const unvoicedFormalIssues = readiness.formalBlockingIssues.filter(
    (issue) => issue.reason === "有对白未配音",
  );
  const hardFormalIssues = readiness.formalBlockingIssues.filter(
    (issue) => issue.reason !== "有对白未配音" && issue.reason !== "仍为占位画板",
  );
  const formalHardBlocked =
    exportMode === "formal" && (deliveryTruth?.canFormalDeliver === false || formalBlockedByPlaceholder || hardFormalIssues.length > 0);
  const formalBlockedBySignOff = exportMode === "formal" && !isHumanSignedOff;
  const hardBlocked =
    deliveryTruth?.canPreviewExport === false || !readiness.canExport || !ffReady || preflightBlocking.length > 0 || formalHardBlocked;
  const blocked = hardBlocked || formalBlockedBySignOff;

  let badge: ExportModalStatusSummary["badge"];
  if (!ffReady) {
    badge = { tone: "danger", label: "未检测到导出引擎" };
  } else if (preflightLoading) {
    badge = { tone: "muted", label: "正在检查素材与磁盘空间…" };
  } else if (formalBlockedByPlaceholder) {
    badge = {
      tone: "danger",
      label: `含 ${deliveryTruth?.svgPlaceholderCount ?? 0} 镜占位画板（可切「快速试片」）`,
    };
  } else if (deliveryTruth && (!deliveryTruth.canPreviewExport || (exportMode === "formal" && !deliveryTruth.canFormalDeliver))) {
    badge = { tone: "danger", label: deliveryTruth.reason };
  } else if (!readiness.canExport) {
    badge = { tone: "danger", label: "缺少可用画面，暂无法导出" };
  } else if (preflightBlocking.length > 0) {
    badge = { tone: "danger", label: `发现 ${preflightBlocking.length} 项待处理问题` };
  } else if (exportMode === "formal" && hardFormalIssues.length > 0) {
    badge = {
      tone: "danger",
      label: `正式成片待修 ${hardFormalIssues.length} 项（可切「快速试片」）`,
    };
  } else if (exportMode === "formal" && unvoicedFormalIssues.length > 0) {
    badge = {
      tone: "amber",
      label: `待修 ${unvoicedFormalIssues.length} 项（未配音 · 保留原声可审片）`,
    };
  } else if (preflightWarnings.length > 0) {
    badge = {
      tone: "amber",
      label:
        exportMode === "preview"
          ? `可试片（含 ${preflightWarnings.length} 项提醒）`
          : `已就绪（含 ${preflightWarnings.length} 项提醒）`,
    };
  } else {
    badge = { tone: "success", label: "已就绪" };
  }

  return {
    hardFormalIssues,
    unvoicedFormalIssues,
    formalBlockedByPlaceholder,
    formalHardBlocked,
    formalBlockedBySignOff,
    hardBlocked,
    blocked,
    badge,
  };
}
