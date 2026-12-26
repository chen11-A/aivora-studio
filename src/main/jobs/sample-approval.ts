import { createHash } from "node:crypto";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { SampleCoverage } from "../../shared/types/creative-decision";
import { readSampleCoverage } from "../storage/creative-decisions";
import type { ProjectStore } from "../storage/project-store";
import type { BatchWorkspace } from "./batch-workspace";

export type DecisionIndex = { samples: SampleCoverage[]; revisions: { topic: string; revision: number }[] };
const status = { pending: "待决定", accepted: "已认可", changed: "已变化", withdrawn: "已撤回", paused: "暂停", returned: "已退回" };

// Follow recorded source shots across scenes, never infer dependency from a shared actor or label.
export function sampleDependencies(ws: ProjectWorkspace, shot: Shot) {
  const ids = new Set([shot.id]);
  for (const id of ids) {
    const current = ws.shots.find(s => s.id === id && s.episodeId === shot.episodeId);
    const upstream = current?.seamState?.upstreamSeam ?? current?.performanceSheet?.upstreamSeam;
    if (!current) continue;
    if (upstream) ids.add(upstream.sourceShotId);
    for (const relation of ws.shotRelations ?? []) {
      if (relation.projectId !== ws.project.id) continue;
      if ((relation.relationType === "continuous_action" && relation.toShotId === id) ||
          (relation.relationType === "insert" && relation.returnToShotId === id)) ids.add(relation.fromShotId);
    }
  }
  return ids;
}

export function batchSampleProblem(ws: ProjectWorkspace, shot: Shot, samples: SampleCoverage[]) {
  const ids = sampleDependencies(ws, shot);
  const blocked = samples.find(c => c.status !== "accepted" && c.shotIds.some(id => ids.has(id)));
  return blocked ? "关联样片 " + blocked.revision + " " + status[blocked.status] +
    "，已排除量产；可单镜返修并重新审看样片。" : null;
}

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
