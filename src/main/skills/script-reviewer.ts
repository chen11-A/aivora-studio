import { resolveSpeechOwner } from "../../shared/speech-selection";
import type { ProjectWorkspace } from "../../shared/types/domain";

import type { ScriptReviewReport } from "../../shared/types/story-pipeline";

import { SCRIPT_REVIEWER_SKILL_VERSION, reviewProposalAgainstScript } from "./proposal-review";
export { SCRIPT_REVIEWER_SKILL_VERSION, reviewProposalAgainstScript } from "./proposal-review";

/**
 * Runs Step 3 (`script-reviewer`) live against an already-saved episode in SQLite,
 * populating real `shotId` values so every review item can jump straight to that shot!
 */
export function reviewWorkspaceEpisode(input: {
  workspace: ProjectWorkspace;
  episodeId: string;
  softTargetShotsPerScene?: number;
}): ScriptReviewReport {
  const { workspace, episodeId } = input;
  const episode = workspace.episodes.find((e) => e.id === episodeId);
  if (!episode) {
    throw new Error("找不到指定分集");
  }
  const epScenes = workspace.scenes
    .filter((sc) => sc.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const epShots = workspace.shots
    .filter((sh) => sh.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const assetById = new Map(workspace.assets.map((a) => [a.id, a]));

  const flatShotIds: string[] = [];
  const proposalScenes = (epScenes.length > 0
    ? epScenes
    : [{ id: "virtual", episodeId, orderIndex: 0, title: "第一场", locationAssetId: null, summary: "", paragraphStart: 0, paragraphEnd: 0 }]
  )
    .map((sc) => {
      const scShots = epShots.filter((sh) => sh.sceneId === sc.id || epScenes.length === 0);
      if (scShots.length === 0) return null;
      return {
        title: sc.title,
        summary: sc.summary,
        paragraphStart: sc.paragraphStart,
        paragraphEnd: sc.paragraphEnd,
        shots: scShots.map((sh) => {
          flatShotIds.push(sh.id);
          return {
            title: sh.title,
            scale: sh.scale,
            cameraMove: sh.cameraMove,
            durationSec: Math.max(1, Math.min(15, Math.round(sh.durationSec))),
            visualPrompt: sh.visualPrompt || sh.title,
            dialogue: sh.dialogue,
            speaker: sh.speaker,
            speakerAssetId: sh.speakerAssetId,
            speakerStatus: sh.speakerStatus,
            subtitle: sh.subtitle,
            ...(sh.dialogueTurns?.length ? { dialogueTurns: sh.dialogueTurns } : {}),
            sourceExcerpt: "",
            sourceSpan: sh.sourceSpan,
            keyBeat: sh.keyBeat,
            keyBeatReason: sh.keyBeatReason,
            videoPlanMode: sh.videoPlanMode,
            characters: sh.characterAssetIds
              .map((id) => assetById.get(id)?.kind === "character" ? assetById.get(id)!.name : "")
              .filter(Boolean),
          };
        }),
      };
    })
    .filter((sc): sc is NonNullable<typeof sc> => Boolean(sc));

  if (proposalScenes.length === 0) {
    return {
      skillTrace: {
        skillId: "script-reviewer",
        skillName: "原文审片",
        skillVersion: SCRIPT_REVIEWER_SKILL_VERSION,
        sourceMode: "deterministic",
        providerSummary: "本地原文对照审片",
        inputRangeLabel: episode.title,
        outputSummary: "当前分集尚无镜头",
        warnings: ["请先拆镜后再执行原文审片"],
        executedAt: new Date().toISOString(),
      },
      ok: false,
      checkedParagraphCount: 0,
      coveredParagraphCount: 0,
      keyBeatCount: 0,
      confirmedSpeakerCount: 0,
      unconfirmedSpeakerCount: 0,
      issues: [],
      summary: "当前分集尚无镜头，请先生成分镜后再审片。",
    };
  }

  const report = reviewProposalAgainstScript({
    proposal: {
      sourceMode: "offline_preview",
      providerSummary: "工作台当前分镜",
      softTargetShotsPerScene: input.softTargetShotsPerScene,
      assets: workspace.assets
        .filter((a) => a.kind === "character" || a.kind === "scene" || a.kind === "prop")
        .map((a) => ({ kind: a.kind as "character" | "scene" | "prop", name: a.name, description: a.description })),
      scenes: proposalScenes,
    },
    scriptText: episode.scriptText,
    contentMode: episode.contentMode,
    existingAssets: workspace.assets,
    episodeTitle: episode.title,
  });

  const shots = new Map(epShots.map((shot) => [shot.id, shot]));
  const identityIssues = flatShotIds.flatMap((id, shotIndex) => {
    const shot = shots.get(id)!;
    const sceneIndex = epScenes.findIndex((scene) => scene.id === shot.sceneId);
    const invalid = shot.characterAssetIds.some((key) => assetById.get(key)?.kind !== "character") ||
      !resolveSpeechOwner(shot, workspace.assets) ||
      shot.dialogueTurns?.some((turn) => !resolveSpeechOwner(turn, workspace.assets));
    return invalid ? [{
      id: `identity_${id}`, severity: "error" as const, category: "wrong_speaker" as const, shotIndex,
      sceneIndex: sceneIndex >= 0 ? sceneIndex : null, shotId: id,
      paragraphIndex: shot.sourceSpan?.paragraphStart ?? null, locationLabel: shot.title,
      message: "出场人物或逐句说话人绑定失效、存在同名歧义或指向非角色资产。",
      suggestion: "请按当前作品的角色 ID 重新确认出场和说话人，旁白可留空角色绑定。",
    }] : [];
  });
  const summary = identityIssues.length ? `有 ${identityIssues.length} 镜角色归属待核对，请先修正绑定。` : report.summary;
  return {
    ...report, summary, ok: report.ok && !identityIssues.length,
    skillTrace: { ...report.skillTrace, outputSummary: summary },
    issues: [...identityIssues, ...report.issues].map((issue) => ({
      ...issue,
      shotId:
        issue.shotIndex !== null && issue.shotIndex >= 0 && issue.shotIndex < flatShotIds.length
          ? flatShotIds[issue.shotIndex]!
          : null,
    })),
  };
}
