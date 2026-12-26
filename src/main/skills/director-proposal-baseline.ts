import type { StoryFactSelection } from "../../shared/types/story-facts";
import { createHash } from "node:crypto";
import { DirectorRequestRecordSchema, type DirectorRequestRecord } from "../../shared/director-v33-types";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { DirectorProposalSchema, type DirectorProposal } from "../../shared/types/jobs";
import { safeDiagnostic } from "../storage/private-diagnostics";
import type { ProjectStore } from "../storage/project-store";
import type { SqliteDriver } from "../storage/sqlite-driver";
import { computeEpisodeDependencySha256, computeScriptSha256 } from "./proposal-snapshot";

// Evidence is created by the main process, outside the editable/model-supplied proposal.
const requestEvidence = new WeakMap<DirectorProposal, DirectorRequestRecord[]>();
type FactRecord = { selection: StoryFactSelection; text: string };
const factEvidence = new WeakMap<DirectorProposal, FactRecord>();
export function recordDirectorEvidence(proposal: DirectorProposal, records: DirectorRequestRecord[], facts?: FactRecord) {
  if (facts) factEvidence.set(proposal, facts);
  requestEvidence.set(proposal, records.map((record) => ({
    ...record, range: safeDiagnostic(record.range), userPrompt: safeDiagnostic(record.userPrompt),
    systemPrompt: safeDiagnostic(record.systemPrompt), rawReply: safeDiagnostic(record.rawReply),
    template: record.template && { ...record.template, name: safeDiagnostic(record.template.name),
      version: safeDiagnostic(record.template.version), id: safeDiagnostic(record.template.id) },
  })));
}

const digest = (proposal: DirectorProposal) =>
  createHash("sha256").update(JSON.stringify(DirectorProposalSchema.parse(proposal))).digest("hex");

export function saveDirectorProposalBaseline(
  projects: ProjectStore,
  ws: ProjectWorkspace,
  proposal: DirectorProposal,
): void {
  if (!proposal.proposalId || proposal.targetProjectId !== ws.project.id || !proposal.targetEpisodeId) {
    return;
  }
  const episode = ws.episodes.find((ep) => ep.id === proposal.targetEpisodeId);
  if (
    !episode ||
    proposal.targetScriptSha256 !== computeScriptSha256(episode.scriptText) ||
    proposal.targetDependencySha256 !== computeEpisodeDependencySha256(ws, episode.id)
  ) {
    return;
  }
  projects.withProjectDb(ws.project.id, (db) =>
    db.run(
      `INSERT OR REPLACE INTO director_proposal_baselines
       (proposal_id, project_id, episode_id, proposal_digest, snapshot_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      proposal.proposalId!,
      ws.project.id,
      proposal.targetEpisodeId!,
      digest(proposal),
      JSON.stringify({ ...ws, directorFacts: factEvidence.get(proposal), directorRequestEvidence: requestEvidence.get(proposal) }),
      new Date().toISOString(),
    ),
  );
}

export function loadDirectorProposalBaseline(
  db: SqliteDriver,
  proposal: DirectorProposal,
  projectId: string,
  episodeId: string,
): (ProjectWorkspace & { directorFacts?: FactRecord; directorRequestEvidence?: DirectorRequestRecord[] }) | null {
  if (!proposal.proposalId) return null;
  const row = db.get<{ proposal_digest: string; snapshot_json: string }>(
    `SELECT proposal_digest, snapshot_json FROM director_proposal_baselines WHERE proposal_id = ? AND project_id = ? AND episode_id = ?`,
    proposal.proposalId,
    projectId,
    episodeId,
  );
  if (!row || row.proposal_digest !== digest(proposal)) return null;
  try {
    const baseline = JSON.parse(row.snapshot_json) as ProjectWorkspace & { directorFacts?: FactRecord; directorRequestEvidence?: DirectorRequestRecord[] };
    const records = DirectorRequestRecordSchema.array().safeParse(baseline.directorRequestEvidence);
    if (!records.success) delete baseline.directorRequestEvidence;
    else baseline.directorRequestEvidence = records.data;
    return baseline;
  } catch {
    return null;
  }
}
