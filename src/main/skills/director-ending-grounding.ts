import type { DirectorProposedShot } from "../../shared/types/jobs";

export type ScriptFinalBeat = {
  snippet: string;
  lastDialogue: string;
  visualPhrase: string;
  lastParagraphText: string;
  lastStoryParagraphIndex: number;
};

export function isStoryEndMarkerParagraph(raw: string): boolean {
  const clean = raw
    .trim()
    .replace(/^[\s\-—_*~·【［[（(《〈]+|[\s\-—_*~·】］\]）)》〉.。！!]+$/g, "")
    .trim();
  if (!clean) return true;
  return /^(?:全书完|全剧终|本集完|本章完|本场完|第一集完|第[零一二三四五六七八九十百0-9]+[集章场幕]完|未完待续|待续|剧终|完|终|end|the\s*end|fin)$/i.test(
    clean,
  );
}

const GRAMMAR_STOP_CHARS = new Set(
  Array.from("的了着过在是和与及把被将从于而但却就也还都又很更最之其这那你我他她它们个些只条盏艘片中里上下内外交"),
);

export function extractContentBigrams(normText: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const chars = Array.from(normText);
  for (let i = 0; i < chars.length - 1; i += 1) {
    const a = chars[i]!;
    const b = chars[i + 1]!;
    const isCjkPair = /[\u4e00-\u9fff]/.test(a) && /[\u4e00-\u9fff]/.test(b);
    if (!isCjkPair || GRAMMAR_STOP_CHARS.has(a) || GRAMMAR_STOP_CHARS.has(b)) continue;
    const bg = `${a}${b}`;
    if (!seen.has(bg)) {
      seen.add(bg);
      out.push(bg);
    }
  }
  return out;
}

export function countNonOverlappingBigramHits(
  bigrams: ReadonlyArray<string>,
  targetCorpusNorm: string,
): number {
  const matchedPositions: Array<[number, number]> = [];
  let hits = 0;
  for (const bg of bigrams) {
    const idx = targetCorpusNorm.indexOf(bg);
    if (idx < 0) continue;
    const end = idx + bg.length;
    const overlaps = matchedPositions.some(([s, e]) => idx < e && end > s);
    if (!overlaps) {
      matchedPositions.push([idx, end]);
      hits += 1;
    }
  }
  return hits;
}

export function buildScriptFinalBeat(
  scriptText: string,
  extractDialogues: (text: string) => string[],
  normalizeText: (text: string) => string,
): ScriptFinalBeat {
  const paragraphs = scriptText
    .split(/\r?\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  let lastStoryIdx = paragraphs.length - 1;
  while (lastStoryIdx >= 0) {
    const candidate = paragraphs[lastStoryIdx]!;
    const isHeading = /^第\s*[零一二三四五六七八九十百千万0-9]+\s*[章回卷节篇场幕集](?:\s|$|[：:·—-])/.test(
      candidate,
    );
    if (!isStoryEndMarkerParagraph(candidate) && !isHeading) {
      break;
    }
    lastStoryIdx -= 1;
  }
  const lastParagraph = (lastStoryIdx >= 0 ? paragraphs[lastStoryIdx] : paragraphs.at(-1)) ?? "";
  if (!lastParagraph) {
    return {
      snippet: "",
      lastDialogue: "",
      visualPhrase: "",
      lastParagraphText: "",
      lastStoryParagraphIndex: -1,
    };
  }

  const lastDialogues = extractDialogues(lastParagraph);
  let lastDialogue = lastDialogues.at(-1) ?? "";
  const quotes = Array.from(lastParagraph.matchAll(/“([^”]*)”|「([^」]*)」|『([^』]*)』|"([^"]*)"/g));
  let afterDialogue = "";
  if (lastDialogue) {
    const matchedQuote = [...quotes]
      .reverse()
      .find((m) => (m[1] ?? m[2] ?? m[3] ?? m[4] ?? "").trim() === lastDialogue);
    if (matchedQuote && matchedQuote.index !== undefined) {
      afterDialogue = lastParagraph.slice(matchedQuote.index + matchedQuote[0].length);
    } else {
      const rawIdx = lastParagraph.lastIndexOf(lastDialogue);
      afterDialogue = rawIdx >= 0 ? lastParagraph.slice(rawIdx + lastDialogue.length) : "";
    }
  } else if (quotes.length === 0) {
    const indirect =
      /^[^，,。！？!?]{0,12}?[\u4e00-\u9fa5]{1,6}(?:低声|轻声|沉声)?(?:说了声|道了声|答了声|说|道)[：:\s]*([^，,。！？!?；;“”「」]{1,12})[，,。；;]\s*(.+)$/.exec(
        lastParagraph,
      );
    const spoken = indirect?.[1]?.trim() ?? "";
    if (spoken && !/^(?:完|罢|着|过|道|话|的|得|不|出)/.test(spoken)) {
      lastDialogue = spoken;
      afterDialogue = indirect![2]!.trim();
    }
  }
  const cleanedAfter = afterDialogue.replace(/^[”」』"）)，,。！？!?；;：:\s]+/, "").trim();
  const visualText = lastDialogue ? cleanedAfter : lastParagraph;
  const sentences = visualText
    .split(/(?<=[。！？!?])/)
    .map((s) => s.trim())
    .filter((s) => normalizeText(s).length >= 3);
  const visualPhrase = sentences.at(-1) ?? visualText;
  const snippet = (visualPhrase || lastDialogue).slice(0, 36);

  return {
    snippet,
    lastDialogue,
    visualPhrase,
    lastParagraphText: lastParagraph,
    lastStoryParagraphIndex: Math.max(0, lastStoryIdx),
  };
}

const ACTION_NEGATION_RE =
  /(?:没有|并未|未曾|尚未|未能|没能|没来得及|不再|绝不|无法|并非|不是|没(?:驶|离|开|走|去|动|消失|隐没|远去)|未(?:驶|离|开|走|动|消失|隐没|远去)|不(?:驶|离|开|走|动))/;
const SCRIPT_DEPARTURE_RE =
  /(?:驶入|驶进|驶离|驶向|驶出|驶过|开进|开向|开离|开出|离开|离岸|开走|划向|划离|航向|远去|消失|隐没|没入|渐远|渐行渐远|越行越远|淡出|消逝|漂远|划走)/;
const OPPOSITE_STILL_RE =
  /(?:停在|停靠|留在|滞留|停泊|返航|折返|退回|倒回|原地不动|依然停|仍停|还在码头|没有离岸|未离岸)/;

function splitVisualClauses(text: string): string[] {
  return text.split(/[，,。！？!?；;\n]+/).map((c) => c.trim()).filter(Boolean);
}

function matchesAffirmativeEndingText(params: {
  affirmativeText: string;
  finalBeat: ScriptFinalBeat;
  norm: string;
  scriptIsDeparture: boolean;
  tailCoversLastSpan: boolean;
  normalizeText: (text: string) => string;
}): boolean {
  const { affirmativeText, finalBeat, norm, scriptIsDeparture, tailCoversLastSpan, normalizeText } = params;
  if (scriptIsDeparture && !SCRIPT_DEPARTURE_RE.test(affirmativeText)) return false;
  const corpusNorm = normalizeText(affirmativeText);
  if (!corpusNorm) return false;
  const tailSlice = norm.slice(-Math.min(6, norm.length));
  const headSlice = norm.slice(0, Math.min(6, norm.length));
  if (
    corpusNorm.includes(norm) ||
    (tailSlice.length >= 3 && corpusNorm.includes(tailSlice)) ||
    (headSlice.length >= 4 && corpusNorm.includes(headSlice))
  ) {
    return true;
  }
  const phraseBigrams = extractContentBigrams(norm);
  const paraBigrams = extractContentBigrams(
    normalizeText(finalBeat.lastDialogue ? finalBeat.visualPhrase : finalBeat.lastParagraphText || finalBeat.visualPhrase),
  );
  const phraseHits = countNonOverlappingBigramHits(phraseBigrams, corpusNorm);
  const paraHits = countNonOverlappingBigramHits(paraBigrams, corpusNorm);
  const requiredHits = phraseBigrams.length <= 2 ? Math.max(1, phraseBigrams.length) : 2;
  return (
    phraseHits >= requiredHits ||
    paraHits >= Math.max(2, requiredHits) ||
    (!finalBeat.lastDialogue && tailCoversLastSpan && (phraseHits >= 1 || paraHits >= 1))
  );
}

export function evaluateVisualEndingCovered(params: {
  finalBeat: ScriptFinalBeat;
  tailShots: ReadonlyArray<DirectorProposedShot>;
  normalizeText: (text: string) => string;
}): boolean {
  const { finalBeat, tailShots, normalizeText } = params;
  const norm = normalizeText(finalBeat.visualPhrase);
  if (!norm) return true;

  const scriptHasNegation = ACTION_NEGATION_RE.test(finalBeat.visualPhrase);
  const scriptIsDeparture = !scriptHasNegation && SCRIPT_DEPARTURE_RE.test(finalBeat.visualPhrase);
  const keepClause = (clause: string) =>
    scriptHasNegation || (!ACTION_NEGATION_RE.test(clause) && !(scriptIsDeparture && OPPOSITE_STILL_RE.test(clause)));

  const tailCoversLastSpan =
    finalBeat.lastStoryParagraphIndex >= 0 &&
    tailShots.some(
      (s) =>
        s.sourceSpan !== null &&
        s.sourceSpan !== undefined &&
        s.sourceSpan.paragraphEnd >= finalBeat.lastStoryParagraphIndex,
    );

  // Title/dialogue are NEVER visual action evidence; evaluate shot.visualPrompt clauses only.
  const lastShot = tailShots.at(-1);
  if (lastShot && !scriptHasNegation) {
    const lastClauses = splitVisualClauses(lastShot.visualPrompt);
    const hasNegatedOrOpposite = lastClauses.some((c) => !keepClause(c));
    if (hasNegatedOrOpposite) {
      const lastAffirmative = lastClauses.filter(keepClause).join(" ");
      return matchesAffirmativeEndingText({
        affirmativeText: lastAffirmative,
        finalBeat,
        norm,
        scriptIsDeparture,
        tailCoversLastSpan,
        normalizeText,
      });
    }
  }

  const affirmativeCorpus = tailShots
    .flatMap((s) => splitVisualClauses(s.visualPrompt).filter(keepClause))
    .join(" ");
  return matchesAffirmativeEndingText({
    affirmativeText: affirmativeCorpus,
    finalBeat,
    norm,
    scriptIsDeparture,
    tailCoversLastSpan,
    normalizeText,
  });
}
