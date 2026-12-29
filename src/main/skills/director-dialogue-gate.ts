import type { DirectorDialogueApprovalStatusItem, DirectorDialogueInspection, DirectorProposedShotExtra } from "../../shared/director-v33-types";
import { matchProposedScenesToExisting, matchProposedShotsToExisting, type FlatProposedShot } from "../../shared/shot-matcher";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { DirectorProposal } from "../../shared/types/jobs";
import type { ScriptReviewIssue } from "../../shared/types/story-pipeline";
import { readWorkspaceFromDb } from "../storage/project-reader";
import type { SqliteDriver } from "../storage/sqlite-driver";

import { uniqueCharacterIds } from "./director-character-validation";
import { reviewProposalAgainstScript } from "./script-reviewer";
import {
  dialogueAdaptationDigest,
  dialogueAdaptationDigestForProposedShot,
  computeSplitDialogueGroupDigest,
  saveDialogueAdaptationApproval,
  saveSplitDialogueApprovalsForEpisode,
} from "./director-dialogue-digest";
export {
  type CrossShotDialogueFinding,
  type RepeatedDialogueInfo,
  dialogueAdaptationDigest,
  dialogueAdaptationDigestForProposedShot,
  computeSplitDialogueGroupDigest,
  saveDialogueAdaptationApproval,
  saveSplitDialogueApprovalsForEpisode,
} from "./director-dialogue-digest";
import { analyzeCrossShotAndRepeatedDialogue } from "./director-dialogue-analysis";
export { analyzeCrossShotAndRepeatedDialogue } from "./director-dialogue-analysis";

export function incompleteEndingMessage(
  proposal: DirectorProposal,
  allowIncomplete: boolean | undefined,
): string | null {
  if (
    allowIncomplete ||
    !(
      proposal.grounding?.endingCovered === false ||
      proposal.reviewReport?.issues.some((issue) => issue.category === "ending_uncovered")
    )
  ) {
    return null;
  }
  const snippet = proposal.grounding?.endingSnippet
    ? `「${proposal.grounding.endingSnippet}」`
    : "收尾段落";
  return `导演审片阻断：当前拆镜未覆盖剧本结尾（${snippet}），已拦截直接采纳；请重新拆镜，或在提案审片栏显式勾选强制采纳后手工补拍收尾镜。`;
}

export function directorDialogueConflicts(
  proposal: DirectorProposal,
  ws: ProjectWorkspace,
  episodeId: string,
): ScriptReviewIssue[] {
  const episode = ws.episodes.find((ep) => ep.id === episodeId);
  const review = reviewProposalAgainstScript({
    proposal,
    scriptText: episode?.scriptText ?? "",
    contentMode: episode?.contentMode,
    existingAssets: ws.assets,
  });
  return review.issues.filter(
    (issue) =>
      issue.severity === "error" &&
      (issue.category === "ungrounded_dialogue" ||
        (issue.category === "wrong_speaker" && !issue.message.startsWith("角色标签"))),
  );
}

export function isWrongSpeakerConflict(issue: ScriptReviewIssue): boolean {
  return issue.category === "wrong_speaker" || issue.message.startsWith("原文说话人");
}

export function inspectProposalDialogueApprovals(
  db: SqliteDriver,
  ws: ProjectWorkspace,
  episodeId: string,
  proposal: DirectorProposal,
): DirectorDialogueInspection {
  const episode = ws.episodes.find((ep) => ep.id === episodeId);
  const scriptText = episode?.scriptText ?? "";
  const conflicts = directorDialogueConflicts(proposal, ws, episodeId);
  const crossAnalysis = analyzeCrossShotAndRepeatedDialogue(proposal, scriptText, ws.assets);

  const prevScenes = ws.scenes
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const prevShots = ws.shots
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const flatProposed: FlatProposedShot[] = [];
  proposal.scenes.forEach((sc, scIdx) => {
    for (const sh of sc.shots) {
      flatProposed.push({ flatIndex: flatProposed.length, sceneIndex: scIdx, shot: sh });
    }
  });
  const matchedScenes = matchProposedScenesToExisting(proposal.scenes, prevScenes);
  const matchedShots = matchProposedShotsToExisting(flatProposed, prevShots, {
    matchedSceneByIndex: matchedScenes,
  });

  const hasApprovalTable = Boolean(
    db.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dialogue_adaptation_approvals'`,
    ),
  );
  const hasSplitTable = Boolean(
    db.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'director_split_dialogue_approvals'`,
    ),
  );

  const approvalByShotId = new Map<string, { input_digest: string; approved_at: string }>();
  if (hasApprovalTable) {
    for (const row of db.all<{ shot_id: string; input_digest: string; approved_at: string }>(
      `SELECT a.shot_id, a.input_digest, a.approved_at
       FROM dialogue_adaptation_approvals a
       JOIN shots s ON s.id = a.shot_id
       WHERE s.episode_id = ?`,
      episodeId,
    )) {
      approvalByShotId.set(row.shot_id, {
        input_digest: row.input_digest,
        approved_at: row.approved_at,
      });
    }
  }

  const splitApprovalByShotId = new Map<
    string,
    { paragraph_index: number; group_digest: string; approved_at: string }
  >();
  if (hasSplitTable) {
    for (const row of db.all<{
      shot_id: string;
      paragraph_index: number;
      group_digest: string;
      approved_at: string;
    }>(
      `SELECT shot_id, paragraph_index, group_digest, approved_at
       FROM director_split_dialogue_approvals
       WHERE episode_id = ?`,
      episodeId,
    )) {
      splitApprovalByShotId.set(row.shot_id, {
        paragraph_index: row.paragraph_index,
        group_digest: row.group_digest,
        approved_at: row.approved_at,
      });
    }
  }

  // Group proposed shots by single-paragraph sourceSpan to compute proposed split group digests
  const proposedSplitGroups = new Map<number, FlatProposedShot[]>();
  for (const item of flatProposed) {
    const span = item.shot.sourceSpan;
    if (item.shot.dialogue.trim() && span && span.paragraphStart === span.paragraphEnd) {
      const list = proposedSplitGroups.get(span.paragraphStart) ?? [];
      list.push(item);
      proposedSplitGroups.set(span.paragraphStart, list);
    }
  }

  const charNameToId = uniqueCharacterIds(ws.assets);
  const boundTurns = (sh: DirectorProposedShotExtra) => sh.dialogueTurns?.map((turn) => ({
    ...turn, speakerAssetId: turn.speakerAssetId ?? charNameToId.get(turn.speaker.trim()) ?? null,
  }));

  const conflictByShotIndex = new Map<number, ScriptReviewIssue[]>();
  for (const c of conflicts) {
    if (c.shotIndex === null) continue;
    const list = conflictByShotIndex.get(c.shotIndex) ?? [];
    list.push(c);
    conflictByShotIndex.set(c.shotIndex, list);
  }

  const repeatedVerifiedSet = new Set(crossAnalysis.verifiedRepeated.map((r) => r.shotIndex));
  const items: DirectorDialogueApprovalStatusItem[] = [];
  let hasWrongSpeaker = false;
  let hasAdaptationsNeedingApproval = false;
  let hasInvalidatedApprovals = false;

  for (const item of flatProposed) {
    const shotIndex = item.flatIndex;
    const sh = item.shot as DirectorProposedShotExtra;
    const existingShot = matchedShots.get(shotIndex) ?? null;
    const shotConflicts = conflictByShotIndex.get(shotIndex) ?? [];
    const wrongSpeakerIssue = shotConflicts.find(isWrongSpeakerConflict);
    const adaptationIssue = shotConflicts.find((c) => !isWrongSpeakerConflict(c));
    const isCrossShotSplit = crossAnalysis.crossShotSplitShotIndices.has(shotIndex);
    const isRepeatedDialogue =
      repeatedVerifiedSet.has(shotIndex) ||
      Boolean(adaptationIssue?.message.includes("重复对白"));

    const cleanSpeaker = sh.speaker.trim();
    const hasDlg = Boolean(sh.dialogue.trim());
    const resolvedStatus: Shot["speakerStatus"] =
      sh.speakerStatus ?? (hasDlg ? (cleanSpeaker ? "confirmed" : "unconfirmed") : "none");
    const resolvedSpeakerAssetId =
      resolvedStatus === "confirmed" && cleanSpeaker && cleanSpeaker !== "旁白"
        ? (sh.speakerAssetId ?? charNameToId.get(cleanSpeaker) ?? null)
        : null;

    const prevApproval = existingShot ? approvalByShotId.get(existingShot.id) : undefined;
    const prevSplitApproval = existingShot ? splitApprovalByShotId.get(existingShot.id) : undefined;

    const proposedDigest = existingShot
      ? dialogueAdaptationDigestForProposedShot(
          ws,
          episodeId,
          existingShot.id,
          { ...sh, dialogueTurns: boundTurns(sh) },
          resolvedSpeakerAssetId,
          resolvedStatus,
        )
      : null;

    const spanPara =
      sh.sourceSpan && sh.sourceSpan.paragraphStart === sh.sourceSpan.paragraphEnd
        ? sh.sourceSpan.paragraphStart
        : null;
    const splitGroup = spanPara !== null ? proposedSplitGroups.get(spanPara) : undefined;
    const proposedSplitDigest =
      splitGroup && splitGroup.length >= 2 && spanPara !== null
        ? computeSplitDialogueGroupDigest(
            scriptText,
            spanPara,
            splitGroup.map((g) => ({
              id: matchedShots.get(g.flatIndex)?.id,
              dialogue: g.shot.dialogue,
              speaker: g.shot.speaker,
              speakerAssetId: g.shot.speakerAssetId ?? charNameToId.get(g.shot.speaker.trim()) ?? null,
              speakerStatus: g.shot.speakerStatus ?? (g.shot.speaker.trim() ? "confirmed" : "unconfirmed"),
              dialogueTurns: boundTurns(g.shot),
            })),
          )
        : null;

    if (wrongSpeakerIssue) {
      hasWrongSpeaker = true;
      items.push({
        shotIndex,
        shotId: existingShot?.id ?? null,
        shotTitle: sh.title,
        paragraphIndex: wrongSpeakerIssue.paragraphIndex,
        status: "wrong_speaker",
        message: wrongSpeakerIssue.message,
        reason: "说话人错误不能通过改编批准豁免，请先更正说话人。",
        approvedAt: prevApproval?.approved_at ?? null,
        isCrossShotSplit,
        isRepeatedDialogue,
      });
      continue;
    }

    if (adaptationIssue) {
      if (prevApproval && proposedDigest) {
        const singleDigestValid = existingShot && prevApproval.input_digest === proposedDigest &&
          dialogueAdaptationDigest(ws, existingShot) === prevApproval.input_digest;
        const currentGroup = prevSplitApproval && prevShots.filter((saved) =>
          saved.dialogue.trim() && saved.sourceSpan?.paragraphStart === prevSplitApproval.paragraph_index &&
          saved.sourceSpan.paragraphEnd === prevSplitApproval.paragraph_index);
        const splitDigestValid = proposedSplitDigest
          ? prevSplitApproval?.group_digest === proposedSplitDigest && currentGroup &&
            computeSplitDialogueGroupDigest(scriptText, prevSplitApproval!.paragraph_index, currentGroup) === proposedSplitDigest
          : !prevSplitApproval;
        if (singleDigestValid && splitDigestValid) {
          items.push({
            shotIndex,
            shotId: existingShot?.id ?? null,
            shotTitle: sh.title,
            paragraphIndex: adaptationIssue.paragraphIndex,
            status: "valid",
            message: `已有有效改编批准（${sh.title}），当前剧本、对白与拆句组合均未改变。`,
            approvedAt: prevApproval.approved_at,
            isCrossShotSplit,
            isRepeatedDialogue,
          });
          continue;
        }
        hasInvalidatedApprovals = true;
        hasAdaptationsNeedingApproval = true;
        const reason = !singleDigestValid
          ? existingShot && dialogueAdaptationDigest(ws, existingShot) !== prevApproval.input_digest
            ? "剧本原文或当前镜头对白/说话人已变更，原改编批准已失效"
            : "新提案修改了对白、说话人或出处范围，原改编批准已失效"
          : "跨镜拆句同段拆分组合已变化，原跨镜改编批准已失效";
        items.push({
          shotIndex,
          shotId: existingShot?.id ?? null,
          shotTitle: sh.title,
          paragraphIndex: adaptationIssue.paragraphIndex,
          status: "invalidated",
          message: adaptationIssue.message,
          reason,
          approvedAt: prevApproval.approved_at,
          isCrossShotSplit,
          isRepeatedDialogue,
        });
        continue;
      }

      hasAdaptationsNeedingApproval = true;
      items.push({
        shotIndex,
        shotId: existingShot?.id ?? null,
        shotTitle: sh.title,
        paragraphIndex: adaptationIssue.paragraphIndex,
        status: "needs_approval",
        message: adaptationIssue.message,
        reason: isCrossShotSplit
          ? "跨镜拆句存在改编差异，需由作者勾选确认改编。"
          : isRepeatedDialogue
            ? "重复对白超出原文出现次数，需由作者确认改编。"
            : "对白与原文存在改编差异，需由作者勾选确认改编。",
        approvedAt: null,
        isCrossShotSplit,
        isRepeatedDialogue,
      });
      continue;
    }

    // No active conflict in the new proposal, yet an old approval exists and became stale on disk
    if (prevApproval && existingShot) {
      const currentSavedValid =
        dialogueAdaptationDigest(ws, existingShot) === prevApproval.input_digest;
      const splitStillValid =
        !prevSplitApproval ||
        (proposedSplitDigest !== null && prevSplitApproval.group_digest === proposedSplitDigest);
      if (!currentSavedValid || !splitStillValid) {
        hasInvalidatedApprovals = true;
        items.push({
          shotIndex,
          shotId: existingShot.id,
          shotTitle: sh.title,
          paragraphIndex: spanPara,
          status: "invalidated",
          message: `镜头「${sh.title}」的旧改编批准记录已失效（新提案已回归原文或拆句组合已变化）。`,
          reason: !currentSavedValid
            ? "原批准对应的剧本或对白已变化"
            : "原批准对应的跨镜拆句组合已变化",
          approvedAt: prevApproval.approved_at,
          isCrossShotSplit,
          isRepeatedDialogue,
        });
        continue;
      }
    }

    if (repeatedVerifiedSet.has(shotIndex)) {
      const repetitions = crossAnalysis.verifiedRepeated.filter(r => r.shotIndex === shotIndex);
      const repInfo = repetitions[0];
      const locations = repetitions.map(({ source, dialogue }) => source
        ? source.speaker + "「" + dialogue + "」原稿 " + source.scriptSha256.slice(0, 12) +
          " · UTF-16 [" + source.start + "," + source.end + ")"
        : "「" + dialogue + "」字符位置待人工复核").join("，");
      items.push({
        shotIndex,
        shotId: existingShot?.id ?? null,
        shotTitle: sh.title,
        paragraphIndex: spanPara,
        status: "repeated_verified",
        message: `重复对白已按原文出处独立核验（原文出现 ${repInfo?.scriptOccurrenceCount ?? 2} 次，提案匹配 ${repInfo?.proposalOccurrenceCount ?? 2} 次）。${locations}`,
        approvedAt: prevApproval?.approved_at ?? null,
        isCrossShotSplit,
        isRepeatedDialogue: true,
      });
    }
  }

  return {
    hasWrongSpeaker,
    hasAdaptationsNeedingApproval,
    hasInvalidatedApprovals,
    items,
  };
}

export function saveDirectorDialogueApprovals(
  db: SqliteDriver,
  projectId: string,
  episodeId: string,
  dirPath: string,
  issues: ScriptReviewIssue[],
  proposalId: string,
  now: string,
): void {
  const ws = readWorkspaceFromDb(db, projectId, dirPath);
  const shots = ws.shots
    .filter((shot) => shot.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const approvedShotIds = new Set<string>();
  for (const index of new Set(
    issues.map((issue) => issue.shotIndex).filter((idx): idx is number => idx !== null),
  )) {
    if (shots[index] && !shots[index]!.locked) {
      saveDialogueAdaptationApproval(db, ws, shots[index]!, proposalId, now);
      approvedShotIds.add(shots[index]!.id);
    }
  }
  saveSplitDialogueApprovalsForEpisode(db, ws, episodeId, approvedShotIds, proposalId, now);
}
