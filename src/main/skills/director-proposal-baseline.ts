import { createHash } from "node:crypto";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { DirectorProposalSchema, type DirectorProposal } from "../../shared/types/jobs";
import type { ProjectStore } from "../storage/project-store";
import type { SqliteDriver } from "../storage/sqlite-driver";
import { computeEpisodeDependencySha256, computeScriptSha256 } from "./proposal-snapshot";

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
      JSON.stringify(ws),
      new Date().toISOString(),
    ),
  );
}

export function loadDirectorProposalBaseline(
  db: SqliteDriver,
  proposal: DirectorProposal,
  projectId: string,
  episodeId: string,
): ProjectWorkspace | null {
  if (!proposal.proposalId) return null;
  const row = db.get<{ proposal_digest: string; snapshot_json: string }>(
    `SELECT proposal_digest, snapshot_json FROM director_proposal_baselines WHERE proposal_id = ? AND project_id = ? AND episode_id = ?`,
    proposal.proposalId,
    projectId,
    episodeId,
  );
  if (!row || row.proposal_digest !== digest(proposal)) return null;
  try {
    return JSON.parse(row.snapshot_json) as ProjectWorkspace;
  } catch {
    return null;
  }
}
