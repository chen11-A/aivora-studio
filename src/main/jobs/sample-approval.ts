import { createHash } from "node:crypto";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { SampleCoverage } from "../../shared/types/creative-decision";
import { readSampleCoverage } from "../storage/creative-decisions";
import type { ProjectStore } from "../storage/project-store";
import type { BatchWorkspace } from "./batch-workspace";

export type DecisionIndex = { samples: SampleCoverage[]; revisions: { topic: string; revision: number }[] };
const status = { pending: "待决定", accepted: "已认可", changed: "已变化", withdrawn: "已撤回", paused: "暂停", returned: "已退回" };

export function shotDecisionBasis(projects: ProjectStore, ws: ProjectWorkspace, shot: Shot, batch?: BatchWorkspace) {
  const data = batch?.decisions ?? projects.withProjectDb(ws.project.id, db => ({
    samples: readSampleCoverage(db, ws, shot.episodeId, batch ? undefined : [shot.id]),
    revisions: db.all<{ topic: string; revision: number }>(
      "SELECT topic, MAX(revision) AS revision FROM creative_decisions WHERE project_id=? AND scope_id=? AND topic IN ('script','style','budget') GROUP BY topic ORDER BY topic",
      ws.project.id, shot.episodeId),
  }));
  if (batch) batch.decisions = data;
  const samples = data.samples.filter(c => c.shotIds.includes(shot.id));
  const creativeBasis = createHash("sha256").update(JSON.stringify([data.revisions,
    samples.map(c => [c.shotIds, c.revision, c.basis, c.status])])).digest("hex");
  const creativeNotes = samples.map(c => "样片记录 " + c.revision + " · " + status[c.status] +
    (c.risks.length ? " · " + c.risks.join("、") : ""));
  return { creativeBasis, creativeNotes };
}
