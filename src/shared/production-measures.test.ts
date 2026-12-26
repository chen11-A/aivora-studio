import { expect, it } from "vitest";
import { measureProduction, type AssessedDispatch } from "./production-measures";
const fixture: AssessedDispatch = { at: "", channel: "A", kind: "video", jobId: null, shotId: "a",
  outcome: "returned", decision: "pass", membership: false, cents: 10, estimate: null };

it("keeps failed, pending and unreviewed targets and includes discarded requests", () => {
  const report = measureProduction([
    { ...fixture, decision: "fail" }, fixture,
    { ...fixture, shotId: "b", outcome: "failed", decision: "unseen" },
    { ...fixture, shotId: "c", outcome: "pending", cents: null, decision: "unseen" },
    { ...fixture, shotId: "d", decision: "unseen" },
    { ...fixture, channel: "B", kind: "image", cents: 6 },
  ]);
  expect(report).toMatchObject({ targets: 4, first: 0, accepted: 1, retried: 1, rejected: 1, unseen: 1 });
  expect(report.costs[0]).toMatchObject({ perShot: null, known: 40, unknown: 1 });
  expect(report.costs[1]?.perShot).toBe(6);
});

it("never substitutes a dollar bill for membership, estimates or missing outcomes", () => {
  expect(measureProduction([]).targets).toBe(0);
  const r = measureProduction([fixture, { ...fixture, channel: "B", membership: true, cents: null },
    { ...fixture, channel: "C", cents: null, estimate: 7 }]);
  expect(r.first).toBe(1);
  expect(r.costs.map(c => c.perShot)).toEqual([10, null, null]);
  expect(measureProduction([{ ...fixture, shotId: null }]).costs[0]?.perShot).toBeNull();
});
it("keeps cancelled and pending out of terminal failure rates without dropping their targets", () => {
  const r = measureProduction([fixture, { ...fixture, shotId: "b", outcome: "cancelled", decision: "unseen" },
    { ...fixture, shotId: "c", outcome: "pending", decision: "unseen" }]);
  expect(r).toMatchObject({ targets: 3, returned: 1, reviewed: 1, failed: 0, cancelled: 1, pending: 1, first: 1 });
});
