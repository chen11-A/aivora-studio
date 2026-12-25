import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import {
  extractCanonicalCastAndScenes,
  extractDialogueTurnsFromParagraph,
  resolveParagraphSpeaker,
} from "../skills/cast-extractor";
import {
  computeSplitDialogueGroupDigest,
  dialogueAdaptationDigest,
} from "../skills/director-dialogue-gate";
import { splitNovelParagraphs } from "../skills/screenwriter-outline";
import type { ProjectStore } from "../storage/project-store";
import type { PlanExtension } from "./plan-extension";

const normalizeText = (text: string) => text.replace(/[\s\p{P}\p{S}]/gu, "");

function evaluateCrossShotSplitSpeechGuard(
  projects: ProjectStore | undefined,
  workspace: ProjectWorkspace,
  shot: Shot,
): { blockingReason: string | null; groupDigest: string | null } {
  const span = shot.sourceSpan;
  if (!span || span.paragraphStart !== span.paragraphEnd || !shot.dialogue.trim()) {
    return { blockingReason: null, groupDigest: null };
  }
  const episode = workspace.episodes.find((ep) => ep.id === shot.episodeId);
  const scriptText = episode?.scriptText ?? "";
  if (!scriptText.trim()) return { blockingReason: null, groupDigest: null };

  const epShots = workspace.shots
    .filter((s) => s.episodeId === shot.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const group = epShots.filter(
    (s) =>
      s.dialogue.trim() &&
      s.sourceSpan &&
      s.sourceSpan.paragraphStart === span.paragraphStart &&
      s.sourceSpan.paragraphEnd === span.paragraphEnd,
  );
  if (group.length < 2) return { blockingReason: null, groupDigest: null };

  const paragraphs = splitNovelParagraphs(scriptText);
  const para = paragraphs[span.paragraphStart];
  if (!para) return { blockingReason: null, groupDigest: null };

  const { canonicalCharacterNames } = extractCanonicalCastAndScenes(paragraphs, workspace.assets);
  const knownChars = [
    ...new Set([
      ...canonicalCharacterNames,
      ...workspace.assets.filter((a) => a.kind === "character").map((a) => a.name.trim()),
    ]),
  ];

  const extractedTurns = extractDialogueTurnsFromParagraph(para, knownChars);
  let expectedNorm = "";
  if (extractedTurns.length >= 2) {
    expectedNorm = extractedTurns.map((t) => normalizeText(t.text)).join("");
  } else {
    const single = resolveParagraphSpeaker(para, knownChars);
    if (!single.dialogue || single.speakerStatus !== "confirmed") {
      return { blockingReason: null, groupDigest: null };
    }
    expectedNorm = normalizeText(single.dialogue);
  }

  const actualNorm = group.map((s) => normalizeText(s.dialogue)).join("");
  const groupDigest = computeSplitDialogueGroupDigest(scriptText, span.paragraphStart, group);
  if (actualNorm === expectedNorm) {
    return { blockingReason: null, groupDigest };
  }

  // Split group diverges from source sentence: require valid single + split group approvals in DB
  if (!projects) {
    return {
      blockingReason: "跨镜拆句合并后与原文不一致，需重新确认改编批准后再发起配音。",
      groupDigest,
    };
  }

  const singleDigest = dialogueAdaptationDigest(workspace, shot);
  const approved = projects.withProjectDb(workspace.project.id, (db) => {
    const hasApproval = Boolean(
      db.get<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dialogue_adaptation_approvals'`,
      ),
    );
    const hasSplit = Boolean(
      db.get<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'director_split_dialogue_approvals'`,
      ),
    );
    if (!hasApproval || !hasSplit) return false;
    const singleRow = db.get<{ input_digest: string }>(
      `SELECT input_digest FROM dialogue_adaptation_approvals WHERE shot_id = ?`,
      shot.id,
    );
    const splitRow = db.get<{ group_digest: string }>(
      `SELECT group_digest FROM director_split_dialogue_approvals WHERE shot_id = ?`,
      shot.id,
    );
    return Boolean(
      singleRow &&
        singleRow.input_digest === singleDigest &&
        splitRow &&
        splitRow.group_digest === groupDigest,
    );
  });

  if (!approved) {
    return {
      blockingReason:
        "跨镜拆句与原文不一致且改编批准缺失或已失效，请在导演审片中重新确认改编后再发起配音。",
      groupDigest,
    };
  }
  return { blockingReason: null, groupDigest };
}

/** v3.3 Director area PlanExtensions, mounted by default in GenerationJobQueue.resolveExtensions(). */
export function createV33DirectorPlanExtensions(): PlanExtension[] {
  return [
    {
      id: "v33-director-split-dialogue-guard",
      afterBuild(ctx) {
        if (ctx.kind !== "speech" || !ctx.shot || ctx.isPortrait) return null;
        const result = evaluateCrossShotSplitSpeechGuard(ctx.projects, ctx.workspace, ctx.shot);
        if (!result.blockingReason && !result.groupDigest) return null;
        return {
          ...(result.blockingReason ? { blockingReason: result.blockingReason } : {}),
          ...(result.groupDigest
            ? { extraInputHashParts: { splitDialogueGroupDigest: result.groupDigest } }
            : {}),
        };
      },
      detectDrift({ workspace, plan, shot }) {
        if (plan.kind !== "speech" || !shot || plan.assetId) return [];
        const span = shot.sourceSpan;
        if (!span || span.paragraphStart !== span.paragraphEnd || !shot.dialogue.trim()) return [];
        const epShots = workspace.shots
          .filter((s) => s.episodeId === shot.episodeId)
          .sort((a, b) => a.orderIndex - b.orderIndex);
        const group = epShots.filter(
          (s) =>
            s.dialogue.trim() &&
            s.sourceSpan &&
            s.sourceSpan.paragraphStart === span.paragraphStart &&
            s.sourceSpan.paragraphEnd === span.paragraphEnd,
        );
        if (group.length < 2) return [];
        const episode = workspace.episodes.find((ep) => ep.id === shot.episodeId);
        const scriptText = episode?.scriptText ?? "";
        const paragraphs = splitNovelParagraphs(scriptText);
        const para = paragraphs[span.paragraphStart];
        if (!para) return [];
        const { canonicalCharacterNames } = extractCanonicalCastAndScenes(paragraphs, workspace.assets);
        const knownChars = [
          ...new Set([
            ...canonicalCharacterNames,
            ...workspace.assets.filter((a) => a.kind === "character").map((a) => a.name.trim()),
          ]),
        ];
        const single = resolveParagraphSpeaker(para, knownChars);
        if (single.dialogue && single.speakerStatus === "confirmed") {
          const actualNorm = group.map((s) => normalizeText(s.dialogue)).join("");
          if (actualNorm !== normalizeText(single.dialogue)) {
            return ["跨镜拆句对白组合已变化"];
          }
        }
        return [];
      },
    },
  ];
}
