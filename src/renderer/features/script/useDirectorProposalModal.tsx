import type { DirectorCharacterResolution, DirectorNormalizationItem, DirectorProposalInspectionResult } from "@shared/director-v33-types";

import { reviewPropContinuity } from "@shared/prop-continuity";
import { matchProposedScenesToExisting, matchProposedShotsToExisting, type FlatProposedShot } from "@shared/shot-matcher";

import { useCallback, useEffect, useRef, useState } from "react";

import { getDesktopClient } from "../../lib/desktop-client";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";

export type ProposalTab = "outline" | "shots" | "review";

function extractLocalNormalizations(
  proposal: NonNullable<ReturnType<typeof useAiGenerationStore.getState>["directorProposal"]>,
): DirectorNormalizationItem[] {
  const items: DirectorNormalizationItem[] = [];
  let flatShotIndex = 0;
  for (const scene of proposal.scenes) {
    for (const shot of scene.shots) {
      for (const raw of shot.normalizationWarnings ?? []) {
        const match = raw.match(/^([^：:]+)[：:]\s*(.+?)\s*→\s*(.+?)(?:（([^）]+)）)?$/);
        items.push({
          flatShotIndex,
          sceneTitle: scene.title,
          shotTitle: shot.title,
          fieldLabel: match?.[1]?.trim() ?? "镜头参数",
          originalValue: match?.[2]?.trim() ?? "原始建议",
          replacementValue: match?.[3]?.trim() ?? "系统默认值",
          reason: match?.[4]?.trim() ?? raw,
          raw,
        });
      }
      flatShotIndex += 1;
    }
  }
  return items;
}

export function useDirectorProposalModal() {
  const proposal = useAiGenerationStore((s) => s.directorProposal);
  const proposalTarget = useAiGenerationStore((s) => s.directorProposalTarget);
  const directorApplyError = useAiGenerationStore((s) => s.directorApplyError);
  const directorLoading = useAiGenerationStore((s) => s.directorLoading);
  const close = useAiGenerationStore((s) => s.closeDirectorProposal);
  const apply = useAiGenerationStore((s) => s.applyDirector);
  const proposeDirector = useAiGenerationStore((s) => s.proposeDirector);
  const workspace = useStudioStore((s) => s.workspace);
  const activeEpisodeId = useStudioStore((s) => s.activeEpisodeId);
  const setStage = useStudioStore((s) => s.setStage);

  const [tab, setTab] = useState<ProposalTab>("shots");
  const [allowIncompleteEnding, setAllowIncompleteEnding] = useState(false);
  const [allowDialogueAdaptation, setAllowDialogueAdaptation] = useState(false);
  const [acceptNormalizations, setAcceptNormalizations] = useState(false);
  const [shotFieldChoices, setShotFieldChoices] = useState<Record<string, "keep" | "proposal">>({});
  const [characterResolutions, setCharacterResolutions] = useState<
    Record<string, DirectorCharacterResolution>
  >({});
  const [inspection, setInspection] = useState<DirectorProposalInspectionResult | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);
  const inspectSeqRef = useRef(0);

  const lastProposalRef = useRef(proposal);
  if (proposal) lastProposalRef.current = proposal;
  const activeProposal = proposal ?? lastProposalRef.current;

  useEffect(() => {
    if (proposal) {
      setTab("shots");
      setAllowIncompleteEnding(false);
      setAllowDialogueAdaptation(false);
      setAcceptNormalizations(false);
      setShotFieldChoices({});
      setCharacterResolutions({});
      setInspection(null);
    }
  }, [proposal]);

  const targetProjectId = proposalTarget?.projectId ?? activeProposal?.targetProjectId ?? null;
  const targetEpId =
    proposalTarget?.episodeId ??
    activeProposal?.targetEpisodeId ??
    activeEpisodeId ??
    workspace?.episodes[0]?.id ??
    null;
  const targetEpTitle =
    proposalTarget?.episodeTitle ??
    activeProposal?.targetEpisodeTitle ??
    workspace?.episodes.find((e) => e.id === targetEpId)?.title ??
    "";
  const isProjectMatch = !targetProjectId || !workspace || workspace.project.id === targetProjectId;
  const currentEpId = activeEpisodeId ?? workspace?.episodes[0]?.id ?? null;
  const isEpisodeMatch = !targetEpId || !currentEpId || targetEpId === currentEpId;
  const propReview = activeProposal && isProjectMatch && isEpisodeMatch
    ? reviewPropContinuity(activeProposal, workspace, targetEpId ?? undefined) : null;
  const isDifferentActiveEpisode = Boolean(targetEpId && currentEpId && targetEpId !== currentEpId);

  const runInspect = useCallback(
    async (resolutionsOverride?: Record<string, DirectorCharacterResolution>) => {
      if (!proposal || !workspace || !targetProjectId || !targetEpId || !isProjectMatch) return;
      const client = getDesktopClient();
      if (typeof client.directorInspectProposal !== "function") return;
      const seq = ++inspectSeqRef.current;
      setInspectLoading(true);
      try {
        const res = await client.directorInspectProposal({
          projectId: targetProjectId,
          episodeId: targetEpId,
          proposal,
          characterResolutions: resolutionsOverride ?? characterResolutions,
        });
        if (seq === inspectSeqRef.current) {
          setInspection(res);
        }
      } catch {
        // leave previous inspection intact
      } finally {
        if (seq === inspectSeqRef.current) {
          setInspectLoading(false);
        }
      }
    },
    [proposal, workspace, targetProjectId, targetEpId, isProjectMatch, characterResolutions],
  );

  useEffect(() => {
    if (!proposal || !isProjectMatch || !isEpisodeMatch) return;
    void runInspect(characterResolutions);
  }, [proposal, isProjectMatch, isEpisodeMatch, workspace?.project.updatedAt, characterResolutions, runInspect]);

  const prevScenes =
    workspace && targetEpId && isProjectMatch
      ? workspace.scenes
          .filter((s) => s.episodeId === targetEpId)
          .sort((a, b) => a.orderIndex - b.orderIndex)
      : [];
  const prevShots =
    workspace && targetEpId && isProjectMatch
      ? workspace.shots
          .filter((s) => s.episodeId === targetEpId)
          .sort((a, b) => a.orderIndex - b.orderIndex)
      : [];

  const flatProposed: FlatProposedShot[] = [];
  if (activeProposal) {
    activeProposal.scenes.forEach((sc, scIdx) => {
      for (const sh of sc.shots) {
        flatProposed.push({ flatIndex: flatProposed.length, sceneIndex: scIdx, shot: sh });
      }
    });
  }
  const matchedScenes = activeProposal
    ? matchProposedScenesToExisting(activeProposal.scenes, prevScenes)
    : new Map();
  const matchedMap = matchProposedShotsToExisting(flatProposed, prevShots, {
    matchedSceneByIndex: matchedScenes,
  });
  const matchedIds = new Set([...matchedMap.values()].map((s) => s.id));
  const removedCount = prevShots.filter((s) => !matchedIds.has(s.id)).length;
  const newCount = flatProposed.length - matchedMap.size;
  const totalShots = flatProposed.length;
  const paidVideoShots =
    activeProposal?.grounding?.paidVideoShotCount ??
    flatProposed.filter((f) => (f.shot.videoPlanMode ?? "paid_video") === "paid_video").length;
  const keyBeatCount =
    activeProposal?.grounding?.keyBeatCount ?? flatProposed.filter((f) => f.shot.keyBeat).length;
  const unconfirmedSpeakers = flatProposed.filter(
    (f) => f.shot.speakerStatus === "unconfirmed",
  ).length;
  const totalSec = activeProposal
    ? activeProposal.scenes.reduce((acc, sc) => acc + sc.shots.reduce((s, sh) => s + sh.durationSec, 0), 0)
    : 0;
  const reviewIssues = activeProposal?.reviewReport?.issues ?? [];
  const hasEndingUncoveredError =
    activeProposal?.grounding?.endingCovered === false ||
    reviewIssues.some((i) => i.category === "ending_uncovered");

  const normalizationItems =
    inspection?.normalizations ?? (activeProposal ? extractLocalNormalizations(activeProposal) : []);
  const hasNormalizations = normalizationItems.length > 0;
  const fieldConflicts = inspection?.merge.conflicts ?? [];
  const hasUnresolvedFieldConflicts = fieldConflicts.some((item) => !shotFieldChoices[item.key]);
  const hasBlockingMergeError = Boolean(inspection?.merge.mergeError);
  const characterIssues = inspection?.characterIssues ?? [];
  const hasUnresolvedCharacterIssues =
    characterIssues.length > 0 && !(inspection?.characterValidationPassed ?? false);
  const hasWrongSpeaker = Boolean(inspection?.dialogueStatus.hasWrongSpeaker);
  const needsDialogueAdaptationApproval =
    Boolean(inspection?.dialogueStatus.hasAdaptationsNeedingApproval) ||
    Boolean(directorApplyError?.includes("对白与原文存在冲突")) ||
    Boolean(directorApplyError?.includes("原对白改编批准已失效")) ||
    reviewIssues.some(
      (i) => i.severity === "error" && i.category === "ungrounded_dialogue",
    );

  const acceptDisabled =
    directorLoading ||
    propReview?.status === "conflict" ||
    inspectLoading ||
    Boolean(inspection?.scriptChanged) ||
    hasBlockingMergeError ||
    hasUnresolvedFieldConflicts ||
    (hasNormalizations && !acceptNormalizations) ||
    hasUnresolvedCharacterIssues ||
    hasWrongSpeaker ||
    (needsDialogueAdaptationApproval && !allowDialogueAdaptation) ||
    (hasEndingUncoveredError && !allowIncompleteEnding);

  async function handleAccept() {
    const applied = await apply({
      allowIncompleteEnding,
      allowDialogueAdaptation,
      allowNormalizations: acceptNormalizations,
      shotFieldChoices,
      characterResolutions,
    });
    if (applied) {
      await setStage("storyboard");
    }
  }

  return {
    proposal, directorApplyError, directorLoading, close, proposeDirector, tab, setTab,
    allowIncompleteEnding, setAllowIncompleteEnding, allowDialogueAdaptation,
    setAllowDialogueAdaptation, acceptNormalizations, setAcceptNormalizations, shotFieldChoices,
    setShotFieldChoices, characterResolutions, setCharacterResolutions, inspection,
    inspectLoading, activeProposal, propReview, targetEpTitle, isProjectMatch, isEpisodeMatch,
    isDifferentActiveEpisode, runInspect, matchedMap, removedCount, newCount, totalShots,
    paidVideoShots, keyBeatCount, unconfirmedSpeakers, totalSec, reviewIssues,
    hasEndingUncoveredError, normalizationItems, hasNormalizations, characterIssues,
    hasWrongSpeaker, needsDialogueAdaptationApproval, acceptDisabled, handleAccept,
  };
}
