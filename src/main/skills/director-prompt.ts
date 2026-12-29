import { addOfflineShotOptionWarnings, suggestCompactDialogueScenes, type ProposedShotWithTurns } from "./offline-shot-options";

import { paceScreenplayCuts, screenplayTargetSeconds } from "../../shared/screenplay-writing";
import { isScriptMetadataLine } from "../../shared/story-intake";
import type { Asset } from "../../shared/types/domain";
import { DirectorProposalSchema, type DirectorProposal } from "../../shared/types/jobs";
import type { ScreenwriterSceneDraft } from "../../shared/types/story-pipeline";
import {
  detectKeyBeat,
  extractCanonicalCastAndScenes,
  extractDialogueTurnsFromParagraph,
  inferVideoPlanMode,
  resolveParagraphSpeaker,
} from "./cast-extractor";
import { finalizeDirectorProposal, MAX_SHOTS_PER_SCENE } from "./director-grounding";
import { resolveOnScreenCharacters } from "./onscreen-characters";
import { buildScreenwriterOutline, isChapterHeading, isExplicitSceneHeading, splitNovelParagraphs } from "./screenwriter-outline";
import { reviewProposalAgainstScript } from "./script-reviewer";
import { uniqueCharacterIds } from "./director-character-validation";
import { DIRECTOR_SKILL_VERSION } from "./director-prompt-format";
export {
  DIRECTOR_SKILL_VERSION,
  alignShotSourceSpan,
  DIRECTOR_SYSTEM_PROMPT,
  buildDirectorUserPrompt,
  parseDirectorProposalJson,
  sanitizeDirectorProposal,
} from "./director-prompt-format";

/**
 * Deterministic 3-step local proposal builder (QL-01 + QL-03 + QL-02 + QL-04):
 * 1. Pre-splits long/heading-less chapters via `buildScreenwriterOutline` (or custom `sceneDrafts`).
 * 2. Resolves canonical characters/scenes & `confirmed`/`unconfirmed` speakers without fake verb cards.
 * 3. Protects `keyBeat` shots during soft-target merging and attaches a clickable Step 3 `reviewReport`.
 */
export function buildOfflineDirectorProposal(
  episodeTitle: string,
  scriptText: string,
  options?: {
    existingAssets?: Asset[];
    softTargetShotsPerScene?: number;
    sceneDrafts?: ScreenwriterSceneDraft[];
    offlineOption?: "conservative" | "compact";
    contentMode?: "legacy" | "idea" | "script";
  },
): DirectorProposal {
  const existingAssets = options?.existingAssets ?? [];
  const softTarget = options?.softTargetShotsPerScene ?? MAX_SHOTS_PER_SCENE;
  const paragraphs = splitNovelParagraphs(scriptText);
  const outline = buildScreenwriterOutline({
    rawText: scriptText,
    defaultTitle: episodeTitle,
    existingAssets,
  });

  const sceneDrafts: ScreenwriterSceneDraft[] =
    options?.sceneDrafts && options.sceneDrafts.length > 0
      ? options.sceneDrafts
      : outline.episodes.flatMap((ep) => ep.scenes);

  const { canonicalCharacterNames, assets: extractedAssets } = extractCanonicalCastAndScenes(
    paragraphs,
    existingAssets,
  );
  const assetIdByName = uniqueCharacterIds(existingAssets);

  let globalIdx = 0;
  const scenes = sceneDrafts
    .map((scDraft) => {
      const slicePairs: Array<{ pIdx: number; text: string }> = [];
      for (let p = scDraft.paragraphStart; p <= Math.min(scDraft.paragraphEnd, paragraphs.length - 1); p++) {
        const line = paragraphs[p];
        if (!line) continue;
        if (isExplicitSceneHeading(line) || isChapterHeading(line) || isScriptMetadataLine(line)) continue;
        slicePairs.push({ pIdx: p, text: line });
      }
      if (slicePairs.length === 0) return null;

      const shots: ProposedShotWithTurns[] = slicePairs.map(({ pIdx, text }, localIdx) => {
        globalIdx += 1;
        const speech = resolveParagraphSpeaker(text, canonicalCharacterNames, assetIdByName);
        const extractedTurns = extractDialogueTurnsFromParagraph(
          text,
          canonicalCharacterNames,
          assetIdByName,
        );
        const dialogueTurns =
          extractedTurns.length > 1 && extractedTurns.every((turn) => turn.speaker)
            ? extractedTurns.map((turn, index) => ({ ...turn, id: `turn_${index + 1}` }))
            : undefined;
        const beat = detectKeyBeat(text);
        const scale =
          localIdx === 0 && !beat.keyBeat && !speech.dialogue
            ? ("远景" as const)
            : beat.keyBeat
              ? ("特写" as const)
              : speech.dialogue
                ? ("近景" as const)
                : ("中景" as const);
        const cameraMove =
          localIdx === 0
            ? ("缓推" as const)
            : beat.keyBeat
              ? ("跟拍" as const)
              : ("固定" as const);
        const durationSec = speech.dialogue
          ? Math.max(3, Math.min(12, Math.ceil(speech.dialogue.length / 4) + 1))
          : beat.keyBeat
            ? 4
            : localIdx === 0
              ? 4
              : 3;

        const characters = resolveOnScreenCharacters({
          text,
          canonicalCharacterNames,
          speaker: speech.speaker,
        });

        const videoPlanMode = inferVideoPlanMode({
          keyBeat: beat.keyBeat,
          cameraMove,
          dialogue: speech.dialogue,
          scale,
          visualPrompt: text,
        });

        return {
          title: `镜 ${String(globalIdx).padStart(2, "0")} · ${(speech.dialogue || text).slice(0, 10)}`,
          scale,
          cameraMove,
          durationSec,
          visualPrompt: text,
          dialogue: speech.dialogue,
          ...(dialogueTurns ? { dialogueTurns } : {}),
          speaker: speech.speaker,
          speakerAssetId: speech.speakerAssetId,
          speakerStatus: speech.speakerStatus,
          subtitle: speech.dialogue,
          sourceExcerpt: text.slice(0, 48),
          sourceSpan: { paragraphStart: pIdx, paragraphEnd: pIdx },
          keyBeat: beat.keyBeat,
          keyBeatReason: beat.reason,
          videoPlanMode,
          characters,
        };
      });

      return {
        title: scDraft.title,
        locationName: scDraft.locationName,
        summary: scDraft.summary || `按原文第 ${scDraft.paragraphStart + 1}–${scDraft.paragraphEnd + 1} 段生成 ${shots.length} 镜`,
        paragraphStart: scDraft.paragraphStart,
        paragraphEnd: scDraft.paragraphEnd,
        shots,
      };
    })
    .filter((s): s is NonNullable<typeof s> => Boolean(s));

  const safeScenes =
    scenes.length > 0
      ? scenes
      : [
          {
            title: `第 1 场 · ${episodeTitle}`,
            summary: "开场画面",
            paragraphStart: 0,
            paragraphEnd: 0,
            shots: [
              {
                title: `镜 01 · ${episodeTitle.slice(0, 10)}`,
                scale: "远景" as const,
                cameraMove: "缓推" as const,
                durationSec: 4,
                visualPrompt: `${episodeTitle} 开场画面`,
                dialogue: "",
                speaker: "",
                speakerAssetId: null,
                speakerStatus: "none" as const,
                subtitle: "",
                sourceExcerpt: "",
                sourceSpan: { paragraphStart: 0, paragraphEnd: 0 },
                keyBeat: false,
                keyBeatReason: "",
                videoPlanMode: "still_motion" as const,
                characters: [],
              },
            ],
          },
        ];

  const assets = extractedAssets.map((a) => ({
    kind: a.kind,
    name: a.name,
    description: a.description,
  }));

  // Apply the same source-level timing before either explicit comparison.
  const targetSec = screenplayTargetSeconds(scriptText);
  if (options?.offlineOption && targetSec) {
    const sequence: ProposedShotWithTurns[] = [];
    for (const scene of safeScenes) sequence.push(...scene.shots);
    const paced = paceScreenplayCuts(sequence, targetSec);
    sequence.forEach((shot, i) => { shot.durationSec = paced[i]!.durationSec; });
  }
  const scenesToParse =
    options?.offlineOption === "compact"
      ? suggestCompactDialogueScenes(safeScenes, existingAssets)
      : safeScenes;
  const parsedProposal = DirectorProposalSchema.parse({
    sourceMode: "offline_preview",
    providerSummary:
      options?.offlineOption === "compact"
        ? "本地规则合镜候选（非 AI，镜头位置与表演需作者确认）"
        : "本地逐句结构预览（未调用模型，未使用在线创作模板）",
    softTargetShotsPerScene: softTarget,
    assets,
    scenes: scenesToParse,
  });
  const rawProposal: DirectorProposal = {
    ...parsedProposal,
    scenes: parsedProposal.scenes.map((sc, scIdx) => ({
      ...sc,
      shots: sc.shots.map((sh, shIdx) => {
        const extra = (scenesToParse[scIdx]?.shots[shIdx] ?? {}) as ProposedShotWithTurns;
        return {
          ...sh,
          ...(extra.dialogueTurns ? { dialogueTurns: extra.dialogueTurns } : {}),
          ...(extra.creativeRationale ? { creativeRationale: extra.creativeRationale } : {}),
        };
      }),
    })),
  };

  const finalized = finalizeDirectorProposal(rawProposal, scriptText, softTarget, Boolean(options?.offlineOption));
  addOfflineShotOptionWarnings(finalized, options?.offlineOption);
  const allShots = finalized.scenes.flatMap((s) => s.shots);
  const paidCount = allShots.filter((s) => (s.videoPlanMode ?? "paid_video") === "paid_video").length;
  const directorTrace = {
    skillId: "director-split" as const,
    skillName: "导演分镜",
    skillVersion: DIRECTOR_SKILL_VERSION,
    sourceMode: "offline_preview" as const,
    providerSummary: finalized.providerSummary,
    inputRangeLabel: `${episodeTitle} · ${finalized.scenes.length} 场（共 ${paragraphs.length} 段）`,
    outputSummary: `剪辑 ${allShots.length} 镜（需付费视频 ${paidCount} 镜 · 静帧推拉 ${allShots.length - paidCount} 镜 · 软目标 ${softTarget} 镜/场）`,
    warnings: finalized.grounding?.warnings ?? [],
    executedAt: new Date().toISOString(),
  };

  const effectiveScreenwriterTrace =
    options?.sceneDrafts && options.sceneDrafts.length > 0
      ? {
          ...outline.skillTrace,
          outputSummary: `1 集 · ${sceneDrafts.length} 场（沿用已确认场次边界）`,
        }
      : outline.skillTrace;

  const withTraces: DirectorProposal = {
    ...finalized,
    screenwriterTrace: effectiveScreenwriterTrace,
    skillTrace: directorTrace,
  };
  const reviewReport = reviewProposalAgainstScript({
    proposal: withTraces,
    scriptText,
    existingAssets,
    episodeTitle,
    contentMode: options?.contentMode,
  });

  return {
    ...withTraces,
    reviewReport,
  };
}
