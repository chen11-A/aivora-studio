import type {
  DirectorCharacterResolution,
  DirectorProposalInspectionResult,
} from "../../shared/director-v33-types";
import { DirectorProposalSchema, type DirectorProposal } from "../../shared/types/jobs";
import { readWorkspaceFromDb } from "../storage/project-reader";
import type { ProjectStore } from "../storage/project-store";
import {
  inspectDirectorCharacterIdentities,
  resolveDirectorCharacterIdentities,
} from "./director-character-identity";
import { inspectProposalDialogueApprovals } from "./director-dialogue-gate";
import { collectDirectorNormalizations } from "./director-normalizations";
import { loadDirectorProposalBaseline } from "./director-proposal-baseline";
import { inspectDirectorProposalMerge } from "./director-proposal-merge";
import type { ProposedShotWithTurns } from "./offline-shot-options";
import { computeScriptSha256 } from "./proposal-snapshot";
import { DialogueTurnSchema } from "../../shared/types/domain";
import { z } from "zod";

export function inspectDirectorProposalInDb(
  projects: ProjectStore,
  input: {
    projectId: string;
    episodeId: string;
    proposal: DirectorProposal;
    characterResolutions?: Record<string, DirectorCharacterResolution>;
  },
): DirectorProposalInspectionResult {
  const parsed = DirectorProposalSchema.parse(input.proposal);
  const valid: DirectorProposal = {
    ...parsed,
    scenes: parsed.scenes.map((sc, scIdx) => ({
      ...sc,
      shots: sc.shots.map((sh, shIdx) => {
        const rawTurns = (input.proposal.scenes[scIdx]?.shots[shIdx] as ProposedShotWithTurns | undefined)
          ?.dialogueTurns;
        const checkedTurns = rawTurns?.length
          ? z.array(DialogueTurnSchema).max(16).safeParse(rawTurns)
          : null;
        return checkedTurns?.success ? { ...sh, dialogueTurns: checkedTurns.data } : sh;
      }),
    })),
  };

  return projects.withProjectDb(input.projectId, (db, dirPath) => {
    const ws = readWorkspaceFromDb(db, input.projectId, dirPath);
    const ep = ws.episodes.find((e) => e.id === input.episodeId);
    if (!ep) {
      return {
        ok: false,
        scriptChanged: false,
        merge: {
          dependencyChanged: false,
          hasTrustedBaseline: false,
          mergeError: "目标分集不存在",
          conflicts: [],
          preservedAuthorEdits: [],
        },
        normalizations: collectDirectorNormalizations(valid),
        characterIssues: [],
        characterValidationPassed: false,
        characterValidationError: "目标分集不存在",
        dialogueStatus: {
          hasWrongSpeaker: false,
          hasAdaptationsNeedingApproval: false,
          hasInvalidatedApprovals: false,
          items: [],
        },
        message: "目标分集不存在",
      };
    }

    const scriptChanged = Boolean(
      valid.targetScriptSha256 && computeScriptSha256(ep.scriptText) !== valid.targetScriptSha256,
    );
    const baseline = loadDirectorProposalBaseline(db, valid, input.projectId, input.episodeId);
    const merge = inspectDirectorProposalMerge(valid, baseline, ws, input.episodeId);
    const normalizations = collectDirectorNormalizations(valid);

    const confirmedEpisodeSpeakers = new Set(
      ws.shots
        .filter((s) => s.episodeId === ep.id && s.speakerStatus === "confirmed" && s.speaker.trim())
        .map((s) => s.speaker.trim()),
    );

    // Original character issues BEFORE resolution so the UI keeps showing the controls for all original items
    const originalCharacterIssues = inspectDirectorCharacterIdentities(
      valid,
      ws.assets,
      ep.scriptText,
      confirmedEpisodeSpeakers,
    );

    const resolutionResult = resolveDirectorCharacterIdentities(
      valid,
      ws.assets,
      ep.scriptText,
      confirmedEpisodeSpeakers,
      input.characterResolutions,
    );

    // Inspect dialogue approvals against the resolved proposal (if resolved cleanly) or original proposal
    const proposalForDialogue = resolutionResult.ok ? resolutionResult.proposal : valid;
    const dialogueStatus = inspectProposalDialogueApprovals(
      db,
      ws,
      input.episodeId,
      proposalForDialogue,
    );

    return {
      ok: true,
      scriptChanged,
      merge,
      normalizations,
      characterIssues: originalCharacterIssues,
      characterValidationPassed: resolutionResult.ok,
      characterValidationError: resolutionResult.ok ? null : resolutionResult.error,
      dialogueStatus,
      message: "已完成拆镜提案核验",
    };
  });
}
