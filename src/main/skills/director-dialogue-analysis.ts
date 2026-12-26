import type { DirectorProposedShotExtra } from "../../shared/director-v33-types";

import type { Asset } from "../../shared/types/domain";
import type { DirectorProposal } from "../../shared/types/jobs";

import { extractCanonicalCastAndScenes, extractDialogueTurnsFromParagraph, resolveParagraphSpeaker } from "./cast-extractor";
import { splitNovelParagraphs } from "./screenwriter-outline";

import { normalizeDialogueText, type CrossShotDialogueFinding, type RepeatedDialogueInfo } from "./director-dialogue-digest";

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
