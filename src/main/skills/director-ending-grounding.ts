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
  const visualPhrase = (sentences.at(-1) ?? visualText).replace(/^[”」』]+/, "");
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
const SCRIPT_DEPARTURE_GLOBAL_RE = new RegExp(SCRIPT_DEPARTURE_RE.source, "g");
const OPPOSITE_STILL_RE =
  /(?:停在|停靠|留在|滞留|停泊|返航|折返|退回|倒回|原地不动|依然停|仍停|还在码头|没有离岸|未离岸)/;
const BARE_DEPARTURE_MODIFIERS_RE =
  /(?:缓缓|慢慢|渐渐|逐渐|终于|悄然|静静|轻轻|默默|径直|独自|一直|已经|彻底|最终|向远处|朝远处|向远方|往远处|地|着|了|过|起来|下去|出去|进去|过来|过去)/g;
const SUBCLAUSE_BOUNDARY_RE =
  /[，,。！？!?；;\n]+|(?=(?:踏入|步入|走入|走进|进入|来到|回到|看见|听见|传来|照亮|目送))/;

function splitVisualClauses(text: string): string[] {
  return text.split(SUBCLAUSE_BOUNDARY_RE).map((c) => c.trim()).filter(Boolean);
}

/**
 * Extracts non-departure subject/target bigrams from the script's final visual beat so an
 * unrelated departure clause (e.g. "离开老钟表铺内室" in a penultimate shot) cannot satisfy
 * a departure ending about another subject (e.g. "末班电车缓缓驶过木牌隐没雨幕").
 */
function buildDepartureTargetBigrams(
  finalBeat: ScriptFinalBeat,
  normalizeText: (text: string) => string,
): string[] {
  const phraseNoDep = normalizeText(finalBeat.visualPhrase.replace(SCRIPT_DEPARTURE_GLOBAL_RE, ""));
  // A short object split by 着 can lose every usable pair (e.g. 带着书离开).
  // Require the complete carrying action in the same affirmative departure clause.
  const carried = splitVisualClauses(finalBeat.visualPhrase).findLast(c => SCRIPT_DEPARTURE_RE.test(c));
  if (carried && /(?:带着|抱着|拿着|捧着|背着).+/.test(carried)) {
    const phrase = normalizeText(carried.replace(SCRIPT_DEPARTURE_GLOBAL_RE, ""));
    if (phrase.length >= 3 && !extractContentBigrams(phrase).length) return [phrase];
  }
  const phraseBigrams = extractContentBigrams(phraseNoDep);
  if (phraseBigrams.length > 0) return phraseBigrams;
  const paraNoDep = normalizeText(finalBeat.lastParagraphText.replace(SCRIPT_DEPARTURE_GLOBAL_RE, ""));
  return extractContentBigrams(paraNoDep);
}

function hasEndingRelevantDepartureClause(params: {
  clauses: ReadonlyArray<string>;
  targetBigrams: ReadonlyArray<string>;
  normalizeText: (text: string) => string;
}): boolean {
  const { clauses, targetBigrams, normalizeText } = params;
  for (let i = 0; i < clauses.length; i += 1) {
    const clause = clauses[i]!;
    if (!SCRIPT_DEPARTURE_RE.test(clause)) continue;
    if (targetBigrams.length === 0) return true;
    const residualNorm = normalizeText(
      clause.replace(SCRIPT_DEPARTURE_GLOBAL_RE, "").replace(BARE_DEPARTURE_MODIFIERS_RE, ""),
    );
    const clauseOwnBigrams = extractContentBigrams(residualNorm);
    if (clauseOwnBigrams.length > 0) {
      // Self-contained departure clause (has its own subject/location): MUST share target context in-clause.
      if (countNonOverlappingBigramHits(targetBigrams, normalizeText(clause)) >= 1) return true;
    } else {
      // Bare motion clause (e.g. "渐行渐远" / "缓缓远去"): bind to the immediately preceding affirmative clause in the SAME shot.
      const prevClause = i > 0 ? clauses[i - 1]! : "";
      if (countNonOverlappingBigramHits(targetBigrams, normalizeText(`${prevClause} ${clause}`)) >= 1) return true;
    }
  }
  return false;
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
  const departureTargetBigrams = scriptIsDeparture ? buildDepartureTargetBigrams(finalBeat, normalizeText) : [];
  const keepClause = (clause: string) =>
    scriptHasNegation || (!ACTION_NEGATION_RE.test(clause) && !(scriptIsDeparture && OPPOSITE_STILL_RE.test(clause)));

  const coversLastSpan = (shots: ReadonlyArray<DirectorProposedShot>) =>
    finalBeat.lastStoryParagraphIndex >= 0 &&
    shots.some(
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
      const lastAffirmativeClauses = lastClauses.filter(keepClause);
      if (
        scriptIsDeparture &&
        !hasEndingRelevantDepartureClause({
          clauses: lastAffirmativeClauses,
          targetBigrams: departureTargetBigrams,
          normalizeText,
        })
      ) {
        return false;
      }
      return matchesAffirmativeEndingText({
        affirmativeText: lastAffirmativeClauses.join(" "),
        finalBeat,
        norm,
        scriptIsDeparture,
        tailCoversLastSpan: coversLastSpan([lastShot]),
        normalizeText,
      });
    }
  }

  const shotClauseEntries = tailShots.map((shot) => ({
    shot,
    clauses: splitVisualClauses(shot.visualPrompt).filter(keepClause),
  }));

  const activeEntries = scriptIsDeparture
    ? shotClauseEntries.filter((entry) =>
        hasEndingRelevantDepartureClause({
          clauses: entry.clauses,
          targetBigrams: departureTargetBigrams,
          normalizeText,
        }),
      )
    : shotClauseEntries;

  if (scriptIsDeparture && activeEntries.length === 0) {
    return false;
  }

  const affirmativeCorpus = activeEntries.flatMap((entry) => entry.clauses).join(" ");
  return matchesAffirmativeEndingText({
    affirmativeText: affirmativeCorpus,
    finalBeat,
    norm,
    scriptIsDeparture,
    tailCoversLastSpan: coversLastSpan(activeEntries.map((entry) => entry.shot)),
    normalizeText,
  });
}
