import { computeScriptSha256 } from "./proposal-snapshot";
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

  // Allocate each occurrence to one source turn. Identical words by different speakers are not interchangeable.
  type Source = { paragraphIndex: number; speaker: string; range?: RepeatedDialogueInfo["source"] };
  const originals = new Map<string, Source[]>();
  const scriptSha256 = computeScriptSha256(scriptText);
  // Use exact UTF-16 offsets into the persisted draft, including CRLF and beat markers.
  const starts: number[] = [];
  for (const raw of scriptText.matchAll(/[^\r\n]+/g)) {
    const paragraph = splitNovelParagraphs(raw[0])[0];
    if (!paragraph) continue;
    const index = raw[0].lastIndexOf(paragraph);
    starts.push(index < 0 ? -1 : raw.index! + index);
  }
  paragraphs.forEach((para, paragraphIndex) => {
    const base = starts[paragraphIndex] ?? -1;
    const ranges: Array<[number, number]> = [];
    const turns = extractDialogueTurnsFromParagraph(para, knownChars, undefined,
      (start, end) => ranges.push([start, end]));
    const single = resolveParagraphSpeaker(para, knownChars);
    const lines = turns.length ? turns : [{ speaker: single.speaker, text: single.dialogue }];
    for (const [ordinal, line] of lines.entries()) {
      const norm = normalizeDialogueText(line.text);
      if (!norm) continue;
      const list = originals.get(norm) ?? [];
      const speaker = line.speaker.trim();
      const at = para.lastIndexOf(line.text);
      const [start, end] = ranges[ordinal] ?? [at, at + line.text.length];
      const range = base >= 0 && start >= 0 && scriptText.slice(base + start, base + end) === line.text
        ? { start: base + start, end: base + end, scriptSha256, speaker } : undefined;
      list.push({ paragraphIndex, speaker, range });
      originals.set(norm, list);
    }
  });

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

  for (const [pIdx, group] of bySingleParagraph.entries()) {
    const para = paragraphs[pIdx];
    if (!para) continue;
    const extractedTurns = extractDialogueTurnsFromParagraph(para, knownChars);
    if (group.length === 1) {
      const entry = group[0]!;
      const source = resolveParagraphSpeaker(para, knownChars);
      if (extractedTurns.length <= 1 && source.speakerStatus === "confirmed" && source.dialogue &&
          normalizeDialogueText(source.dialogue) !== normalizeDialogueText(entry.shot.dialogue)) {
        findings.push({
          shotIndex: entry.shotIndex, sceneIndex: entry.sceneIndex, paragraphIndex: pIdx,
          severity: "error", category: "ungrounded_dialogue",
          message: `第 ${pIdx + 1} 段原句「${source.dialogue}」与本镜「${entry.shot.dialogue}」不同，截取片段也需核对改编。`,
          suggestion: "请核对原句，尤其是否遗漏了否定词，或明确确认本次改编。",
        });
      }
      continue;
    }
    for (const entry of group) crossShotSplitShotIndices.add(entry.shotIndex);

    if (extractedTurns.length >= 2) {
      const expectedCombined = extractedTurns.map((t) => normalizeDialogueText(t.text)).join("");
      const actualCombined = group.map((g) => normalizeDialogueText(g.shot.dialogue)).join("");
      if (group.length === extractedTurns.length) {
        let speakerBad = false;
        for (let i = 0; i < group.length; i++) {
          const expectedSp = extractedTurns[i]!.speaker.trim();
          const actualSp = group[i]!.shot.speaker.trim();
          if (expectedSp && expectedSp !== actualSp) {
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
        const turnChanged = group.some((entry, i) =>
          normalizeDialogueText(entry.shot.dialogue) !== normalizeDialogueText(extractedTurns[i]!.text));
        if (!speakerBad && turnChanged) {
          for (const entry of group) {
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
      } else if (new Set(extractedTurns.map((turn) => turn.speaker).filter(Boolean)).size > 1) {
        for (const entry of group) findings.push({
          shotIndex: entry.shotIndex, sceneIndex: entry.sceneIndex, paragraphIndex: pIdx,
          severity: "error", category: "wrong_speaker", isCrossShotSplit: true,
          message: `第 ${pIdx + 1} 段多人对白与跨镜数量不符，无法确认逐句说话人。`,
          suggestion: "请逐句标明原文说话人后再拆分。",
        });
      } else if (actualCombined !== expectedCombined) {
        for (const entry of group) {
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
    } else if (currentNorm && currentNorm !== expectedCombined &&
        !spanLines.some((line) => line.speaker === entry.shot.speaker.trim() && normalizeDialogueText(line.dialogue) === currentNorm)) {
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
  const proposalLines = new Map<string, Array<{ entry: FlatEntry; speaker: string; text: string }>>();
  for (const entry of flatShots) {
    const lines = entry.shot.dialogueTurns?.length ? entry.shot.dialogueTurns :
      [{ text: entry.shot.dialogue, speaker: entry.shot.speaker }];
    for (const line of lines) {
      const norm = normalizeDialogueText(line.text);
      if (!norm) continue;
      const existing = proposalLines.get(norm) ?? [];
      existing.push({ entry, speaker: line.speaker.trim(), text: line.text });
      proposalLines.set(norm, existing);
    }
  }
  for (const [norm, lines] of proposalLines) {
    const source = originals.get(norm);
    if (!source?.length) {
      for (const { entry, speaker } of lines) {
        const span = entry.shot.sourceSpan;
        if (!speaker || crossShotSplitShotIndices.has(entry.shotIndex)) continue;
        const omitted = [...originals].find(([original, owners]) =>
          owners.some(owner => owner.speaker === speaker && (!span ||
            (owner.paragraphIndex >= span.paragraphStart && owner.paragraphIndex <= span.paragraphEnd))) &&
          (original.includes(norm) && /[不没无非未别莫]/.test(original.replace(norm, "")) ||
           original.replace(/[不没无非未别莫]/g, "") === norm));
        if (omitted) findings.push({
          shotIndex: entry.shotIndex, sceneIndex: entry.sceneIndex, paragraphIndex: null, severity: "error",
          category: "ungrounded_dialogue", message: "该句与原文不同，疑似截掉了原句的否定词。",
          suggestion: "请补全出处或明确确认改编。",
        });
      }
      continue;
    }
    const remaining = [...source];
    // Specific ranges first, so an unanchored line cannot consume another line's exact source.
    const width = (entry: FlatEntry) => entry.shot.sourceSpan
      ? entry.shot.sourceSpan.paragraphEnd - entry.shot.sourceSpan.paragraphStart : Number.MAX_SAFE_INTEGER;
    lines.sort((a, b) => width(a.entry) - width(b.entry));
    for (const { entry, speaker, text } of lines) {
      const span = entry.shot.sourceSpan;
      if (span && crossShotSplitShotIndices.has(entry.shotIndex)) {
        // Fragments can coincide with a complete sentence elsewhere. Only count full source turns here.
        if (!source.some((item) => item.paragraphIndex === span.paragraphStart)) continue;
      }
      const inRange = (item: { paragraphIndex: number }) =>
        !span || (item.paragraphIndex >= span.paragraphStart && item.paragraphIndex <= span.paragraphEnd);
      const index = remaining.findIndex((item) => inRange(item) && item.speaker === speaker);
      if (lines.length > 1 && (!speaker || (index < 0 && remaining.some(item => inRange(item) && !item.speaker)))) {
        findings.push({
          shotIndex: entry.shotIndex, sceneIndex: entry.sceneIndex, paragraphIndex: span?.paragraphStart ?? null,
          severity: "error", category: "wrong_speaker", isRepeatedDialogue: true,
          message: "重复对白的说话人尚未明确，不能自动分配同句。", suggestion: "请逐句确认原稿和分镜中的说话人。",
        });
        continue;
      }
      if (index >= 0) {
        const matched = remaining.splice(index, 1)[0]!;
        if (lines.length > 1 && speaker) verifiedRepeated.push({
          shotIndex: entry.shotIndex, paragraphIndex: matched.paragraphIndex, dialogue: text,
          source: matched.range, scriptOccurrenceCount: source.length, proposalOccurrenceCount: lines.length,
        });
        continue;
      }
      const choices = source.filter(inRange);
      if (!choices.length || !speaker || choices.some((item) => !item.speaker)) continue;
      const wrong = !choices.some((item) => item.speaker === speaker) ||
        remaining.some((item) => inRange(item) && item.speaker !== speaker);
      findings.push({
        shotIndex: entry.shotIndex, sceneIndex: entry.sceneIndex,
        paragraphIndex: span?.paragraphStart ?? null, severity: "error",
        category: wrong ? "wrong_speaker" : "ungrounded_dialogue",
        message: wrong ? `原文说话人与「${speaker}」不一致，不能挪用他人的同句「${text}」。`
          : `重复对白「${text}」超出「${speaker}」在该出处的原句次数，需核对改编。`,
        suggestion: "请逐句核对出处、顺序和说话人。", isRepeatedDialogue: lines.length > 1,
      });
    }
  }

  return { findings, verifiedRepeated, crossShotSplitShotIndices };
}
