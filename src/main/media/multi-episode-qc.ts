import type { ExportEpisodeResult } from "../../shared/ipc-contract";

export function isPassingTechQcReport(qcReport: ExportEpisodeResult["qcReport"]): boolean {
  if (!qcReport || qcReport.status === "failed" || qcReport.status === "skipped") return false;
  return !qcReport.issues.some((issue) => issue.severity === "error" || issue.type === "black");
}
