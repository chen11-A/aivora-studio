import type { EpisodeContentQcResult } from "../../shared/types/delivery";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { ProjectStore } from "../storage/project-store";
import { readProjectExportOptions } from "../storage/project-export-options";
import { deliveryIntegrityProblem } from "./delivery-integrity";
import { listDeliveryRecords, sha256FileHex } from "./delivery-journal";
import { isPassingTechQcReport } from "./multi-episode-qc";

export function verifyDeliveryStatus(projects: ProjectStore, ws: ProjectWorkspace, report: EpisodeContentQcResult) {
  const { episodeId, snapshotDigest } = report;
  const previewIssue = deliveryIntegrityProblem(projects, ws, episodeId, false);
  const reason = previewIssue || (!report.ok && report.summary) ||
    deliveryIntegrityProblem(projects, ws, episodeId, true, true);
  if (reason) return { preview: !previewIssue, formal: false, delivered: false, reason };
  const { revision } = readProjectExportOptions(projects, ws.project.id);
  const records = projects.withProjectDb(ws.project.id, db => listDeliveryRecords(db, ws.project.id, episodeId));
  const delivered = records.some(r => {
    if (r.status !== "published" || r.exportMode !== "formal" || r.snapshotDigest !== snapshotDigest ||
        !r.contentQc?.ok || !r.techQc || r.techQc.optionsRevision !== revision ||
        !isPassingTechQcReport(r.techQc)) return false;
    try { return sha256FileHex(r.outputPath) === r.outputSha256; } catch { return false; }
  });
  return { preview: true, formal: true, delivered, reason: delivered ?
    "本次核对时，当前方案的正式文件与交付记录一致。" : "尚无当前方案下校验通过的正式文件，旧版仅留历史。" };
}
