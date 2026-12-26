import type { ProductionDispatch } from "./types/budget";

export type ProductionDecision = "pass" | "fail" | "unseen";
export type AssessedDispatch = ProductionDispatch & { decision: ProductionDecision };

export function measureProduction(rows: AssessedDispatch[]) {
  const targets = new Map<string, AssessedDispatch[]>();
  const channels = new Map<string, AssessedDispatch[]>();
  let unlinked = 0;
  for (const row of rows) {
    const group = channels.get(row.channel) ?? [];
    group.push(row);
    channels.set(row.channel, group);
    if (row.kind !== "video") continue;
    if (!row.shotId) { unlinked++; continue; }
    const shots = targets.get(row.shotId) ?? [];
    shots.push(row);
    targets.set(row.shotId, shots);
  }
  const passed = (r: AssessedDispatch) => r.outcome === "returned" && r.decision === "pass";
  const shots = [...targets.values()];
  const accepted = shots.filter(t => t.some(passed)).length;
  const first = shots.filter(t => passed(t[0]!)).length;
  const count = (outcome: ProductionDispatch["outcome"]) => rows.filter(r => r.outcome === outcome).length;
  return {
    total: rows.length, cancelled: count("cancelled"), pending: count("pending"), failed: count("failed"), returned: count("returned"),
    unlinked, accepted, first, targets: shots.length,
    retried: shots.reduce((n, t) => n + t.length - 1, 0),
    rejected: rows.filter(r => r.kind === "video" && r.outcome === "returned" && r.decision === "fail").length,
    reviewed: rows.filter(r => r.kind === "video" && r.outcome === "returned" && r.decision !== "unseen").length,
    unseen: rows.filter(r => r.kind === "video" && r.outcome === "returned" && r.decision === "unseen").length,
    costs: [...channels].map(([channel, entries]) => {
      const membership = entries.some(e => e.membership);
      const unknown = entries.filter(e => e.cents == null).length;
      const estimated = entries.filter(e => e.estimate != null);
      const known = entries.reduce((n, e) => n + (e.cents ?? 0), 0);
      return {
        channel, membership, calls: entries.length, unknown, known,
        estimates: estimated.reduce((n, e) => n + e.estimate!, 0), estimateCount: estimated.length,
        perShot: !membership && !unknown && accepted && !unlinked && channel !== "渠道未注明" ? known / accepted : null,
      };
    }),
  };
}
