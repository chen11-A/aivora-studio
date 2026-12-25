import { createHash } from "node:crypto";
import type {
  DirectorDialogueApprovalStatusItem,
  DirectorDialogueInspection,
  DirectorProposedShotExtra,
} from "../../shared/director-v33-types";
import {
  matchProposedScenesToExisting,
  matchProposedShotsToExisting,
  type FlatProposedShot,
} from "../../shared/shot-matcher";
import type { Asset, ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { DirectorProposal, DirectorProposedShot } from "../../shared/types/jobs";
import type { ScriptReviewIssue } from "../../shared/types/story-pipeline";
import { readWorkspaceFromDb } from "../storage/project-reader";
import type { SqliteDriver } from "../storage/sqlite-driver";
import {
  extractCanonicalCastAndScenes,
  extractDialogueTurnsFromParagraph,
  resolveParagraphSpeaker,
} from "./cast-extractor";
import { splitNovelParagraphs } from "./screenwriter-outline";
import { reviewProposalAgainstScript } from "./script-reviewer";

const normalizeDialogueText = (text: string) => text.replace(/[\s\p{P}\p{S}]/gu, "");

export type CrossShotDialogueFinding = {
  shotIndex: number;
  sceneIndex: number;
  paragraphIndex: number | null;
  severity: "error" | "warn";
  category: "wrong_speaker" | "ungrounded_dialogue";
  message: string;
  suggestion: string;
  isCrossShotSplit?: boolean;
  isRepeatedDialogue?: boolean;
};

export type RepeatedDialogueInfo = {
  shotIndex: number;
  paragraphIndex: number | null;
  dialogue: string;
  scriptOccurrenceCount: number;
  proposalOccurrenceCount: number;
};

export function dialogueAdaptationDigest(ws: ProjectWorkspace, shot: Shot): string {
  const script = ws.episodes.find((episode) => episode.id === shot.episodeId)?.scriptText ?? "";
  return createHash("sha256")
    .update(
      JSON.stringify({
        projectId: ws.project.id,
        episodeId: shot.episodeId,
        shotId: shot.id,
        script,
        dialogue: shot.dialogue,
        speaker: shot.speaker,
        speakerAssetId: shot.speakerAssetId,
        speakerStatus: shot.speakerStatus,
        sourceSpan: shot.sourceSpan,
        dialogueTurns: shot.dialogueTurns,
      }),
    )
    .digest("hex");
}

export function dialogueAdaptationDigestForProposedShot(
  ws: ProjectWorkspace,
  episodeId: string,
  shotId: string,
  proposed: DirectorProposedShot,
  resolvedSpeakerAssetId: string | null,
  resolvedSpeakerStatus: Shot["speakerStatus"],
): string {
  const script = ws.episodes.find((episode) => episode.id === episodeId)?.scriptText ?? "";
  const extra = proposed as DirectorProposedShotExtra;
  return createHash("sha256")
    .update(
      JSON.stringify({
        projectId: ws.project.id,
        episodeId,
        shotId,
        script,
        dialogue: proposed.dialogue,
        speaker: proposed.speaker.trim(),
        speakerAssetId: resolvedSpeakerAssetId,
        speakerStatus: resolvedSpeakerStatus,
        sourceSpan: proposed.sourceSpan ?? null,
        dialogueTurns: extra.dialogueTurns?.length ? extra.dialogueTurns : undefined,
      }),
    )
    .digest("hex");
}

export function computeSplitDialogueGroupDigest(
  scriptText: string,
  paragraphIndex: number,
  groupShots: ReadonlyArray<{ dialogue: string; speaker: string; dialogueTurns?: unknown }>,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        scriptText,
        paragraphIndex,
        shots: groupShots.map((s) => ({
          dialogue: s.dialogue,
          speaker: s.speaker.trim(),
          dialogueTurns: s.dialogueTurns ?? [],
        })),
      }),
    )
    .digest("hex");
}

export function saveDialogueAdaptationApproval(
  db: SqliteDriver,
  ws: ProjectWorkspace,
  shot: Shot,
  proposalId: string,
  now: string,
): void {
  db.run(
    `INSERT INTO dialogue_adaptation_approvals (shot_id, proposal_id, input_digest, approved_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(shot_id) DO UPDATE SET proposal_id = excluded.proposal_id, input_digest = excluded.input_digest, approved_at = excluded.approved_at`,
    shot.id,
    proposalId,
    dialogueAdaptationDigest(ws, shot),
    now,
  );
}

export function saveSplitDialogueApprovalsForEpisode(
  db: SqliteDriver,
  ws: ProjectWorkspace,
  episodeId: string,
  approvedShotIds: ReadonlySet<string>,
  proposalId: string,
  now: string,
): void {
  const hasTable = Boolean(
    db.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'director_split_dialogue_approvals'`,
    ),
  );
  if (!hasTable) return;
  const scriptText = ws.episodes.find((ep) => ep.id === episodeId)?.scriptText ?? "";
  const shots = ws.shots
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const byPara = new Map<number, Shot[]>();
  for (const shot of shots) {
    if (
      shot.dialogue.trim() &&
      shot.sourceSpan &&
      shot.sourceSpan.paragraphStart === shot.sourceSpan.paragraphEnd
    ) {
      const list = byPara.get(shot.sourceSpan.paragraphStart) ?? [];
      list.push(shot);
      byPara.set(shot.sourceSpan.paragraphStart, list);
    }
  }
  const activeSplitShotIds = new Set<string>();
  for (const [paragraphIndex, group] of byPara.entries()) {
    if (group.length < 2) continue;
    const anyApproved = group.some((shot) => approvedShotIds.has(shot.id));
    if (!anyApproved) continue;
    const groupDigest = computeSplitDialogueGroupDigest(scriptText, paragraphIndex, group);
    for (const shot of group) {
      activeSplitShotIds.add(shot.id);
      db.run(
        `INSERT INTO director_split_dialogue_approvals
           (shot_id, episode_id, paragraph_index, group_digest, proposal_id, approved_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(shot_id) DO UPDATE SET
           episode_id = excluded.episode_id,
           paragraph_index = excluded.paragraph_index,
           group_digest = excluded.group_digest,
           proposal_id = excluded.proposal_id,
           approved_at = excluded.approved_at`,
        shot.id,
        episodeId,
        paragraphIndex,
        groupDigest,
        proposalId,
        now,
      );
    }
  }
  for (const shot of shots) {
    if (approvedShotIds.has(shot.id) && !activeSplitShotIds.has(shot.id)) {
      db.run(`DELETE FROM director_split_dialogue_approvals WHERE shot_id = ?`, shot.id);
    }
  }
}

export function analyzeCrossShotAndRepeatedDialogue(
  proposal: DirectorProposal,
  scriptText: string,
  existingAssets: Asset[] = [],
): {
  findings: CrossShotDialogueFinding[];
  verifiedRepeated: RepeatedDialogueInfo[];
  crossShotSplitShotIndices: Set<number>;
} {
  const findings: CrossShotDialogueFinding[] = [];
  const verifiedRepeated: RepeatedDialogueInfo[] = [];
  const crossShotSplitShotIndices = new Set<number>();

  if (!scriptText.trim()) {
    return { findings, verifiedRepeated, crossShotSplitShotIndices };
  }

  const paragraphs = splitNovelParagraphs(scriptText);
  const { canonicalCharacterNames } = extractCanonicalCastAndScenes(paragraphs, existingAssets);
  const knownChars = [
    ...new Set([
      ...canonicalCharacterNames,
      ...existingAssets.filter((a) => a.kind === "character").map((a) => a.name.trim()),
    ]),
  ];

  // Count normalized dialogue occurrences in the original script
  const scriptLineCounts = new Map<string, number>();
  for (const para of paragraphs) {
    const turns = extractDialogueTurnsFromParagraph(para, knownChars);
    if (turns.length > 0) {
      for (const t of turns) {
        const norm = normalizeDialogueText(t.text);
        if (norm.length >= 2) {
          scriptLineCounts.set(norm, (scriptLineCounts.get(norm) ?? 0) + 1);
        }
      }
    } else {
      const single = resolveParagraphSpeaker(para, knownChars);
      if (single.dialogue) {
        const norm = normalizeDialogueText(single.dialogue);
        if (norm.length >= 2) {
          scriptLineCounts.set(norm, (scriptLineCounts.get(norm) ?? 0) + 1);
        }
      }
    }
  }

  type FlatEntry = {
    shotIndex: number;
    sceneIndex: number;
    shot: DirectorProposedShotExtra;
  };
  const flatShots: FlatEntry[] = [];
  proposal.scenes.forEach((sc, sceneIndex) => {
    sc.shots.forEach((sh) => {
      flatShots.push({
        shotIndex: flatShots.length,
        sceneIndex,
        shot: sh as DirectorProposedShotExtra,
      });
    });
  });

  // 1. Cross-shot split sentences sharing the same single-paragraph sourceSpan
  const bySingleParagraph = new Map<number, FlatEntry[]>();
  for (const entry of flatShots) {
    const span = entry.shot.sourceSpan;
    if (entry.shot.dialogue.trim() && span && span.paragraphStart === span.paragraphEnd) {
      const list = bySingleParagraph.get(span.paragraphStart) ?? [];
      list.push(entry);
      bySingleParagraph.set(span.paragraphStart, list);
    }
  }

  const flaggedShotParagraphs = new Set<string>();

  for (const [pIdx, group] of bySingleParagraph.entries()) {
    if (group.length < 2) continue;
    const para = paragraphs[pIdx];
    if (!para) continue;
    for (const entry of group) crossShotSplitShotIndices.add(entry.shotIndex);

    const extractedTurns = extractDialogueTurnsFromParagraph(para, knownChars);
    if (extractedTurns.length >= 2) {
      const expectedCombined = extractedTurns.map((t) => normalizeDialogueText(t.text)).join("");
      const actualCombined = group.map((g) => normalizeDialogueText(g.shot.dialogue)).join("");
      if (group.length === extractedTurns.length) {
        let speakerBad = false;
        for (let i = 0; i < group.length; i++) {
          const expectedSp = extractedTurns[i]!.speaker.trim();
          const actualSp = group[i]!.shot.speaker.trim();
          if (expectedSp && actualSp && expectedSp !== actualSp) {
            speakerBad = true;
            findings.push({
              shotIndex: group[i]!.shotIndex,
              sceneIndex: group[i]!.sceneIndex,
              paragraphIndex: pIdx,
              severity: "error",
              category: "wrong_speaker",
              message: `原文说话人为「${expectedSp}」，与跨镜拆句第 ${i + 1} 镜说话人「${actualSp}」不一致。`,
              suggestion: `请将说话人更正为「${expectedSp}」。`,
              isCrossShotSplit: true,
            });
          }
        }
        if (!speakerBad && actualCombined !== expectedCombined) {
          for (const entry of group) {
            flaggedShotParagraphs.add(`${entry.shotIndex}:${pIdx}`);
            findings.push({
              shotIndex: entry.shotIndex,
              sceneIndex: entry.sceneIndex,
              paragraphIndex: pIdx,
              severity: "error",
              category: "ungrounded_dialogue",
              message: `跨镜拆句与原文第 ${pIdx + 1} 段对白不一致，需核对改编及事实变化。`,
              suggestion: "请逐镜核对拆分后的对白是否遗漏原句关键词或否定词，并由作者确认改编。",
              isCrossShotSplit: true,
            });
          }
        }
      } else if (actualCombined !== expectedCombined) {
        for (const entry of group) {
          flaggedShotParagraphs.add(`${entry.shotIndex}:${pIdx}`);
          findings.push({
            shotIndex: entry.shotIndex,
            sceneIndex: entry.sceneIndex,
            paragraphIndex: pIdx,
            severity: "error",
            category: "ungrounded_dialogue",
            message: `跨镜拆句合并后与原文第 ${pIdx + 1} 段对白不一致，需核对改编。`,
            suggestion: "请核对拆句是否删改或重复原句内容，并由作者确认改编。",
            isCrossShotSplit: true,
          });
        }
      }
      continue;
    }

    const source = resolveParagraphSpeaker(para, knownChars);
    if (!source.dialogue || source.speakerStatus !== "confirmed") continue;
    const expectedNorm = normalizeDialogueText(source.dialogue);
    const actualNorm = group.map((g) => normalizeDialogueText(g.shot.dialogue)).join("");

    let hasWrongSpeaker = false;
    for (const entry of group) {
      if (source.speaker && entry.shot.speaker.trim() !== source.speaker) {
        hasWrongSpeaker = true;
        findings.push({
          shotIndex: entry.shotIndex,
          sceneIndex: entry.sceneIndex,
          paragraphIndex: pIdx,
          severity: "error",
          category: "wrong_speaker",
          message: `原文说话人为「${source.speaker}」，与跨镜拆句说话人「${entry.shot.speaker.trim() || "未指定"}」不一致。`,
          suggestion: `请将第 ${entry.shotIndex + 1} 镜说话人更正为「${source.speaker}」。`,
          isCrossShotSplit: true,
        });
      }
    }

    if (!hasWrongSpeaker && actualNorm !== expectedNorm) {
      const isRepeatedInSamePara = group.every(
        (g) => normalizeDialogueText(g.shot.dialogue) === expectedNorm,
      );
      for (const entry of group) {
        flaggedShotParagraphs.add(`${entry.shotIndex}:${pIdx}`);
        findings.push({
          shotIndex: entry.shotIndex,
          sceneIndex: entry.sceneIndex,
          paragraphIndex: pIdx,
          severity: "error",
          category: "ungrounded_dialogue",
          message: isRepeatedInSamePara
            ? `重复对白「${source.dialogue.slice(0, 20)}」在同一原文第 ${pIdx + 1} 段被拆入多镜（原文 1 次，提案 ${group.length} 次），需核对是否为故意重复改编。`
            : `跨镜拆句合并后与原文第 ${pIdx + 1} 段不一致（可能遗漏否定词或原句片段），需核对并由作者确认改编。`,
          suggestion: "对照原文核对跨镜拆分后的完整对白，如属故意改编请由作者勾选确认。",
          isCrossShotSplit: true,
          isRepeatedDialogue: isRepeatedInSamePara,
        });
      }
    }
  }

  // 2. Multi-paragraph span single-turn adaptation check
  for (const entry of flatShots) {
    const span = entry.shot.sourceSpan;
    if (
      !entry.shot.dialogue.trim() ||
      !span ||
      span.paragraphStart >= span.paragraphEnd ||
      (entry.shot.dialogueTurns?.length ?? 0) > 1
    ) {
      continue;
    }
    const spanLines: Array<{ speaker: string; dialogue: string }> = [];
    for (let p = span.paragraphStart; p <= Math.min(paragraphs.length - 1, span.paragraphEnd); p++) {
      const para = paragraphs[p];
      if (!para) continue;
      const single = resolveParagraphSpeaker(para, knownChars);
      if (single.speakerStatus === "confirmed" && single.dialogue) {
        spanLines.push({ speaker: single.speaker, dialogue: single.dialogue });
      }
    }
    if (spanLines.length === 0) continue;
    const expectedCombined = spanLines.map((l) => normalizeDialogueText(l.dialogue)).join("");
    const currentNorm = normalizeDialogueText(entry.shot.dialogue);
    const spanSpeakers = [...new Set(spanLines.map((l) => l.speaker).filter(Boolean))];
    if (
      spanSpeakers.length === 1 &&
      entry.shot.speaker.trim() &&
      entry.shot.speaker.trim() !== spanSpeakers[0]
    ) {
      findings.push({
        shotIndex: entry.shotIndex,
        sceneIndex: entry.sceneIndex,
        paragraphIndex: span.paragraphStart,
        severity: "error",
        category: "wrong_speaker",
        message: `原文说话人为「${spanSpeakers[0]}」，与镜头说话人「${entry.shot.speaker.trim()}」不一致。`,
        suggestion: `请将说话人更正为「${spanSpeakers[0]}」。`,
      });
    } else if (currentNorm && !expectedCombined.includes(currentNorm)) {
      findings.push({
        shotIndex: entry.shotIndex,
        sceneIndex: entry.sceneIndex,
        paragraphIndex: span.paragraphStart,
        severity: "error",
        category: "ungrounded_dialogue",
        message: `跨段镜头对白与原文第 ${span.paragraphStart + 1}–${span.paragraphEnd + 1} 段不一致，需核对改编及事实变化。`,
        suggestion: "对照原文核对改编差异，由作者决定修改或确认改编。",
      });
    }
  }

  // 3. Repeated dialogue occurrence audit across the whole proposal
  const proposalLineShots = new Map<string, FlatEntry[]>();
  for (const entry of flatShots) {
    const turns = entry.shot.dialogueTurns;
    if (turns && turns.length > 1) {
      for (const turn of turns) {
        const norm = normalizeDialogueText(turn.text);
        if (norm.length < 2) continue;
        const list = proposalLineShots.get(norm) ?? [];
        list.push(entry);
        proposalLineShots.set(norm, list);
      }
    } else if (entry.shot.dialogue.trim()) {
      const norm = normalizeDialogueText(entry.shot.dialogue);
      if (norm.length < 2) continue;
      const list = proposalLineShots.get(norm) ?? [];
      list.push(entry);
      proposalLineShots.set(norm, list);
    }
  }

  for (const [norm, entries] of proposalLineShots.entries()) {
    if (entries.length < 2) continue;
    const expectedCount = scriptLineCounts.get(norm) ?? 0;
    if (expectedCount >= entries.length) {
      for (const entry of entries) {
        verifiedRepeated.push({
          shotIndex: entry.shotIndex,
          paragraphIndex: entry.shot.sourceSpan?.paragraphStart ?? null,
          dialogue: entry.shot.dialogue.trim(),
          scriptOccurrenceCount: expectedCount,
          proposalOccurrenceCount: entries.length,
        });
      }
    } else if (expectedCount > 0) {
      // Only flag excess unanchored occurrences (anchored shots are already validated per paragraph in steps 1-2)
      const unanchored = entries.filter((entry) => !entry.shot.sourceSpan);
      const excessCount = entries.length - expectedCount;
      for (const entry of unanchored.slice(0, excessCount)) {
        findings.push({
          shotIndex: entry.shotIndex,
          sceneIndex: entry.sceneIndex,
          paragraphIndex: null,
          severity: "warn",
          category: "ungrounded_dialogue",
          message: `重复对白「${entry.shot.dialogue.trim().slice(0, 20)}」在提案中出现 ${entries.length} 次，超出原文出现次数（${expectedCount} 次），请核对是否故意重复。`,
          suggestion: "若属刻意重复强调，可保留或确认改编；否则请删去多余重复对白。",
          isRepeatedDialogue: true,
        });
      }
    }
  }

  return { findings, verifiedRepeated, crossShotSplitShotIndices };
}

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

  const charNameToId = new Map(
    ws.assets
      .filter((a) => a.kind === "character")
      .map((a) => [a.name.trim(), a.id] as const),
  );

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
          sh,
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
              dialogue: g.shot.dialogue,
              speaker: g.shot.speaker,
              dialogueTurns: (g.shot as DirectorProposedShotExtra).dialogueTurns,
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
        const singleDigestValid = prevApproval.input_digest === proposedDigest;
        const splitDigestValid =
          !proposedSplitDigest ||
          (Boolean(prevSplitApproval) && prevSplitApproval!.group_digest === proposedSplitDigest);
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
      const repInfo = crossAnalysis.verifiedRepeated.find((r) => r.shotIndex === shotIndex);
      items.push({
        shotIndex,
        shotId: existingShot?.id ?? null,
        shotTitle: sh.title,
        paragraphIndex: spanPara,
        status: "repeated_verified",
        message: `重复对白已按原文出处独立核验（原文出现 ${repInfo?.scriptOccurrenceCount ?? 2} 次，提案匹配 ${repInfo?.proposalOccurrenceCount ?? 2} 次）。`,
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
    if (shots[index]) {
      saveDialogueAdaptationApproval(db, ws, shots[index]!, proposalId, now);
      approvedShotIds.add(shots[index]!.id);
    }
  }
  saveSplitDialogueApprovalsForEpisode(db, ws, episodeId, approvedShotIds, proposalId, now);
}
