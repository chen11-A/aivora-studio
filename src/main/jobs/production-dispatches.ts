import { createHash } from "node:crypto";
import type { ProductionDispatch } from "../../shared/types/budget";
import type { SqliteDriver } from "../storage/sqlite-driver";

type DispatchRow = {
  at: string; status: string; jobStatus: string | null; kind: string;
  shotId: string | null; jobId: string | null; provider: string; membership: number; reviewed: number;
  quoted: number; settled: number | null; videoSnapshot: string | null;
};

// Rows are indexed in reservation order, including failures and pending requests.
// A network claim can survive a crash without a remote receipt. Never infer service acceptance.
export function productionDispatches(db: SqliteDriver, projectId: string): ProductionDispatch[] {
  const rows = db.all<DispatchRow>(`
    SELECT CASE WHEN l.kind = 'video' THEN j.provider_snapshot END AS videoSnapshot, l.created_at AS at, l.status, j.status AS jobStatus, l.kind, l.shot_id AS shotId,
           l.job_id AS jobId, l.provider_label AS provider, l.quoted_cents AS quoted, r.ledger_id IS NOT NULL AS reviewed,
           l.settled_cents AS settled, l.dispatch_id GLOB 'member_vision_*' AS membership
    FROM budget_ledger l LEFT JOIN jobs j ON j.id=l.job_id AND j.project_id=l.project_id
         AND j.shot_id IS l.shot_id AND j.input_sha256=l.input_sha256 AND j.kind=l.kind
    LEFT JOIN budget_manual_reviews r ON r.ledger_id=l.id AND r.project_id=l.project_id
    WHERE l.project_id=? AND l.dispatched_to_network=1
    ORDER BY l.created_at, l.rowid`, projectId);
  return rows.map(r => {
    const membership = r.membership === 1;
    const channel = membership ? "会员看图" : !r.provider ? "渠道未注明" :
      "渠道 " + createHash("sha256").update(JSON.stringify([projectId, r.provider])).digest("hex").slice(0, 8);
    const returned = r.jobStatus === "succeeded" || (!r.reviewed && !r.jobId && ["settled", "settled_estimated"].includes(r.status));
    const failed = r.status !== "unknown_hold" && (r.jobStatus === "failed" || r.status === "released");
    const amount = !membership && r.status === "settled" && r.settled !== null &&
      Number.isSafeInteger(r.settled) && r.settled >= 0 ? r.settled : null;
    // Only a per-project pseudonym and a closed mode list leave the main process.
    let modelGroup: string | undefined, inputMode: string | undefined;
    if (r.videoSnapshot) {
      try {
        const snap = JSON.parse(r.videoSnapshot);
        if (typeof snap?.modelId === "string" && snap.modelId.trim())
          modelGroup = createHash("sha256").update(JSON.stringify([projectId, snap.protocol, snap.modelId])).digest("hex").slice(0, 10);
        if (["first_frame", "first_last", "multimodal_ref"].includes(snap?.requestedVideoMode))
          inputMode = snap.requestedVideoMode;
      } catch { /* Old rows without proof stay unclassified. */ }
    }
    return {
      ...(modelGroup && { modelGroup }), ...(inputMode && { inputMode }),
      at: r.at, kind: r.kind, jobId: r.jobId, shotId: r.shotId, membership, channel,
      outcome: returned ? "returned" : r.jobStatus === "cancelled" ? "cancelled" : failed ? "failed" : "pending",
      cents: amount, estimate: !membership && r.status === "settled_estimated" ? r.quoted : null,
    };
  });
}
