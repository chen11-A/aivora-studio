import type { Snapshot } from "../app/contracts";
import { currentDirectorProposal } from "../film";
import { TICKS_PER_SECOND } from "../timeline";
import { cutState } from "./cut-state";
import { findPlan } from "./studio";

// These are moments to inspect in the adopted source, never observations.
export function inspectionTicks(snapshot: Snapshot, takeId: string | undefined, clipId: string) {
  if (!takeId || !snapshot.stage?.studio?.plans.length) return [];
  const t = snapshot.production.takes.find(x => x.id === takeId);
  const shot = currentDirectorProposal(snapshot.film)?.shots.find(s => s.id === t?.shotId);
  if (!shot || !t || t.staleReason) return [];
  const stage = findPlan(snapshot,shot);
  if (!stage) return [];
  const cut = cutState(snapshot,shot);
  if (!cut.acceptsBasis(stage.basis) || cut.spans.length !== 1) return [];
  const span = cut.spans[0]!;
  if (span.clipId !== clipId || span.takeId !== t.id) return [];
  const p = stage.plan;
  const keys = [p.touchSec, p.startSec, p.stopSec].filter((v):v is number => v !== undefined)
    .map(s => t.sourceInTick + Math.round(s*TICKS_PER_SECOND))
    .filter(k => k >= span.sourceInTick && k < span.sourceOutTick);
  return [...new Set(keys)];
}
