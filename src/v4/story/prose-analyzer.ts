import type { ProjectScene } from "../core/types";
import { dialogueTurns } from "../film/dialogue";
import { estimateBeatSeconds } from "../director";
import { validateFilmOutline, type DirectorProposal, type FilmBeat, type FilmEntity, type FilmOutline } from "../film";

type IdGen = () => string;

const SCENE_HEADING_RE = /^(?:第[零一二三四五六七八九十百千万0-9]+[章节场幕]|场次\s*[^：:]*|【场景】|\[场景\])[：:\s]*(.+)$/u;
const QUOTE_PAIR_RE = /[“「『]([^”」』]+)[”」』]/gu;
const PREFIX_SPEAKER_RE = /([\p{Script=Han}]{2,6}?)(?:轻声|平静|沉声|冷声|低声|缓缓|忽然|微微笑|叹气|转身|抬头|皱眉)?(?:说道|道|说|问|答道|回答|叹道|喝道|开口)[：:，,\s]*$/u;
const SUFFIX_SPEAKER_RE = /^[，,\s]*([\p{Script=Han}]{2,6}?)(?:轻声|平静|沉声|冷声|低声|缓缓|微微笑|叹气)?(?:说道|道|说|问|答道|回答|叹道|喝道)/u;

const KNOWN_LOCATIONS = [
  "晚照书店", "书店", "葬魂洞", "仙魔洞", "古洞", "山洞", "洞穴", "洞底",
  "街道", "长街", "巷口", "窗边", "柜台", "大殿", "庭院", "客栈", "茶馆", "房间",
];
const KNOWN_PROPS = [
  "仙魔洞天古籍", "古籍", "残碑", "石碑", "钥匙", "旧书", "书信", "信件",
  "油灯", "木盒", "茶杯", "雨伞", "长剑", "玉佩", "账本",
];
const SPEAKER_STOPWORDS = new Set([
  "然而", "随后", "接着", "此时", "忽然", "突然", "只是", "因为", "为了",
  "直到", "片刻", "良久", "众人", "声音", "里头", "外面", "室内", "场次",
]);

const SPEECH_VERB_SUFFIX_RE = /(?:说道|答道|叹道|喝道|问道|笑道|冷道|开口|道|说|问|答)$/u;

function isValidCharacterName(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (trimmed.length < 2 || trimmed.length > 6) return false;
  if (SPEAKER_STOPWORDS.has(trimmed)) return false;
  if (SPEECH_VERB_SUFFIX_RE.test(trimmed)) return false;
  if (KNOWN_LOCATIONS.includes(trimmed) || KNOWN_PROPS.includes(trimmed)) return false;
  return /^[\p{Script=Han}A-Za-z]+$/u.test(trimmed);
}

function splitSpanIntoClauses(source: string, start: number, end: number, maxSeconds: number): { start: number; end: number }[] {
  const slice = source.slice(start, end);
  if (!slice.trim()) return [];
  // Split at full sentence endings first so causal steps stay distinct.
  const sentences: { start: number; end: number }[] = [];
  let cursor = 0;
  for (const match of slice.matchAll(/[。！？；!?;]+(?:[”」』])?/gu)) {
    const cut = match.index! + match[0].length;
    if (slice.slice(cursor, cut).trim()) {
      sentences.push({ start: start + cursor, end: start + cut });
      cursor = cut;
    }
  }
  if (cursor < slice.length) {
    if (slice.slice(cursor).trim()) {
      sentences.push({ start: start + cursor, end });
    } else if (sentences.length > 0) {
      sentences[sentences.length - 1]!.end = end;
    }
  }
  if (!sentences.length) return [{ start, end }];

  // Further split any overlong sentence at natural comma/pause points when exceeding maxSeconds.
  const refined: { start: number; end: number }[] = [];
  for (const seg of sentences) {
    const text = source.slice(seg.start, seg.end).trim();
    const est = Math.max(2, text.length / 4.2);
    if (est <= maxSeconds) {
      refined.push(seg);
      continue;
    }
    const inner = source.slice(seg.start, seg.end);
    let localStart = 0;
    for (const pause of inner.matchAll(/[，、,]+/gu)) {
      const cut = pause.index! + pause[0].length;
      const chunkLen = inner.slice(localStart, cut).trim().length;
      if (chunkLen >= Math.floor(maxSeconds * 2.5) && inner.slice(cut).trim().length >= 4) {
        refined.push({ start: seg.start + localStart, end: seg.start + cut });
        localStart = cut;
      }
    }
    if (localStart < inner.length) {
      if (inner.slice(localStart).trim()) refined.push({ start: seg.start + localStart, end: seg.end });
      else if (refined.length) refined[refined.length - 1]!.end = seg.end;
    }
  }
  return refined;
}

function extractCausalTags(text: string): Pick<FilmBeat, "cause" | "consequence" | "mustShowAction" | "actionSource" | "actionForText"> {
  let cause: string | undefined;
  let consequence: string | undefined;
  const causeMatch = /(?:为(?:了)?|因(?:为)?|由于|奉命)([^，。！？；]{2,28})/u.exec(text);
  if (causeMatch) cause = causeMatch[0].trim();
  const consMatch = /(?:导致|使得|将[^，。！？；]{1,18}震离|才生出[^，。！？；]{2,20}|于是[^，。！？；]{2,20}|方才[^，。！？；]{2,20})/u.exec(text);
  if (consMatch) consequence = consMatch[0].trim();
  return {
    ...(cause ? { cause } : {}),
    ...(consequence ? { consequence } : {}),
    mustShowAction: text.trim(),
    actionSource: "derived", actionForText: text.trim(),
  };
}

export interface ProseOutlineResult {
  readonly outline: FilmOutline;
  readonly ambiguousBeatIds: string[];
}

/**
 * Lossless source-grounded prose & screenplay narrative beat analyzer.
 * Preserves 100% half-open UTF-16 ranges (`validateFilmOutline`), attributes speakers in prose quotes,
 * extracts causal chains (cause / consequence / mustShowAction), and splits overlong actions naturally.
 */
export function prepareProseOutline(
  source: string,
  scriptRevision: string,
  episodeId: string,
  id: IdGen,
  options: { maximumShotSeconds?: number } = {},
): ProseOutlineResult {
  const maxShotSec = options.maximumShotSeconds ?? 8;
  const entities: FilmEntity[] = [];
  const scenes: ProjectScene[] = [];
  const beats: FilmBeat[] = [];
  const ambiguousBeatIds: string[] = [];

  const ensureEntity = (kind: FilmEntity["kind"], name: string): FilmEntity => {
    const clean = name.trim();
    let found = entities.find((item) => item.kind === kind && item.name === clean);
    if (!found) {
      found = { id: id(), kind, name: clean };
      entities.push(found);
    }
    return found;
  };

  let currentScene: ProjectScene | undefined;
  let lastSpeakerId: string | undefined;

  const ensureScene = (title: string, locationName?: string): ProjectScene => {
    const locEntity = locationName ? ensureEntity("location", locationName) : undefined;
    currentScene = {
      id: id(),
      episodeId,
      title: title.trim() || `场次 ${scenes.length + 1}`,
      ...(locEntity ? { locationId: locEntity.id } : {}),
    };
    scenes.push(currentScene);
    return currentScene;
  };

  // Walk line blocks while keeping exact covering intervals across the full source string.
  const lineBlocks: { start: number; end: number }[] = [];
  let pos = 0;
  for (const match of source.matchAll(/[^\r\n]+/g)) {
    const lineStart = match.index!;
    const lineEnd = lineStart + match[0].length;
    if (match[0].trim()) {
      lineBlocks.push({ start: pos === 0 ? lineStart : lineStart, end: lineEnd });
    }
    pos = lineEnd;
  }

  if (!lineBlocks.length) {
    const emptyScene = ensureScene("场次 1");
    return {
      outline: { id: id(), scriptRevision, scenes: [emptyScene], entities, beats: [] },
      ambiguousBeatIds,
    };
  }

  // Pre-scan explicit character names (`姓名：` and `姓名道：“`) so action lines can bind known characters.
  for (const block of lineBlocks) {
    const line = source.slice(block.start, block.end).trim();
    if (SCENE_HEADING_RE.test(line)) continue;
    for (const turn of dialogueTurns(line)) {
      if (!SPEECH_VERB_SUFFIX_RE.test(turn.name)) ensureEntity("character", turn.name);
    }
    for (const q of line.matchAll(QUOTE_PAIR_RE)) {
      const before = line.slice(Math.max(0, q.index! - 18), q.index!);
      const after = line.slice(q.index! + q[0].length, q.index! + q[0].length + 18);
      const pm = PREFIX_SPEAKER_RE.exec(before);
      const sm = SUFFIX_SPEAKER_RE.exec(after);
      if (pm && isValidCharacterName(pm[1]!)) ensureEntity("character", pm[1]!);
      if (sm && isValidCharacterName(sm[1]!)) ensureEntity("character", sm[1]!);
    }
    for (const prop of KNOWN_PROPS) {
      if (line.includes(prop)) ensureEntity("prop", prop);
    }
  }

  for (const block of lineBlocks) {
    const raw = source.slice(block.start, block.end);
    const trimmed = raw.trim();
    const heading = SCENE_HEADING_RE.exec(trimmed);
    if (heading) {
      const headingTitle = heading[1]!.trim();
      const matchedLoc = KNOWN_LOCATIONS.find((loc) => headingTitle.includes(loc)) ?? headingTitle;
      const scene = ensureScene(headingTitle, matchedLoc);
      beats.push({
        id: id(),
        sceneId: scene.id,
        kind: "action",
        text: trimmed,
        sourceStart: block.start,
        sourceEnd: block.end,
        mustShowAction: `建立空间：${headingTitle}`,
        actionSource: "derived", actionForText: trimmed,
      });
      continue;
    }

    const detectedLoc = KNOWN_LOCATIONS.find((loc) => trimmed.includes(loc));
    if (!currentScene) {
      ensureScene(detectedLoc ?? "场次 1", detectedLoc);
    } else if (!currentScene.locationId && detectedLoc) {
      const locEntity = ensureEntity("location", detectedLoc);
      currentScene.locationId = locEntity.id;
    }
    const scene = currentScene!;

    // Case A: Explicit screenplay line `角色：台词`
    const screenplay = dialogueTurns(raw, block.start);
    if (screenplay.length && screenplay.every(turn => !SPEECH_VERB_SUFFIX_RE.test(turn.name))) {
      for (const turn of screenplay) {
        const speaker = ensureEntity("character", turn.name);
        const direction = source.slice(turn.start, turn.labelStart).trim();
        if (direction) beats.push({id:id(),sceneId:scene.id,kind:"action",text:direction,
          sourceStart:turn.start,sourceEnd:turn.labelStart,...extractCausalTags(direction)});
        lastSpeakerId = speaker.id;
        beats.push({ id: id(), sceneId: scene.id, kind: "dialogue", text: turn.text,
          sourceStart: turn.start, sourceEnd: turn.end, speakerId: speaker.id, characterIds: [speaker.id] });
      }
      continue;
    }

    // Case B: Prose paragraph containing quoted dialogue or multi-sentence narrative causal actions.
    const quotes = [...raw.matchAll(QUOTE_PAIR_RE)];
    if (quotes.length === 1 && quotes[0]![1]?.trim()) {
      const q = quotes[0]!;
      const before = raw.slice(0, q.index!);
      const after = raw.slice(q.index! + q[0].length);
      const pm = PREFIX_SPEAKER_RE.exec(before);
      const sm = SUFFIX_SPEAKER_RE.exec(after);
      let speaker: FilmEntity | undefined;
      if (pm && isValidCharacterName(pm[1]!)) speaker = ensureEntity("character", pm[1]!);
      else if (sm && isValidCharacterName(sm[1]!)) speaker = ensureEntity("character", sm[1]!);
      else {
        const mentioned = entities.filter((e) => e.kind === "character" && (before.includes(e.name) || after.includes(e.name)));
        if (mentioned.length === 1) speaker = mentioned[0]!;
      }

      // If narrative action before the quote is substantial (> 12 chars and ends a clause), keep it as its own action beat!
      if (before.trim().length > 12 && /[，。！？；]$/u.test(before.trim())) {
        const actionEnd = block.start + q.index!;
        const charsInAction = entities.filter((e) => e.kind === "character" && before.includes(e.name)).map((e) => e.id);
        const propsInAction = entities.filter((e) => e.kind === "prop" && before.includes(e.name)).map((e) => e.id);
        beats.push({
          id: id(),
          sceneId: scene.id,
          kind: "action",
          text: before.trim(),
          sourceStart: block.start,
          sourceEnd: actionEnd,
          ...(charsInAction.length ? { characterIds: charsInAction } : {}),
          ...(propsInAction.length ? { props: propsInAction } : {}),
          ...extractCausalTags(before),
        });
        const beatId = id();
        const resolvedSpeakerId = speaker?.id;
        if (!speaker) ambiguousBeatIds.push(beatId);
        if (speaker) lastSpeakerId = speaker.id;
        beats.push({
          id: beatId,
          sceneId: scene.id,
          kind: resolvedSpeakerId ? "dialogue" : "action",
          text: resolvedSpeakerId ? q[1]!.trim() : raw.slice(q.index!).trim(),
          sourceStart: actionEnd,
          sourceEnd: block.end,
          ...(resolvedSpeakerId ? { speakerId: resolvedSpeakerId, characterIds: [resolvedSpeakerId] } : {}),
        });
        continue;
      }

      const beatId = id();
      const resolvedSpeakerId = speaker?.id;
      if (!resolvedSpeakerId) {
        ambiguousBeatIds.push(beatId);
      } else {
        lastSpeakerId = resolvedSpeakerId;
      }
      beats.push({
        id: beatId,
        sceneId: scene.id,
        kind: resolvedSpeakerId ? "dialogue" : "action",
        text: resolvedSpeakerId ? q[1]!.trim() : trimmed,
        sourceStart: block.start,
        sourceEnd: block.end,
        ...(resolvedSpeakerId ? { speakerId: resolvedSpeakerId, characterIds: [resolvedSpeakerId] } : {}),
      });
      continue;
    }

    // Pure narrative/action block (or multi-sentence causal chain): split cleanly into ordered beats!
    const spans = splitSpanIntoClauses(source, block.start, block.end, maxShotSec);
    for (const span of spans) {
      const segText = source.slice(span.start, span.end).trim();
      if (!segText) continue;
      // Check if an individual sentence inside a multi-sentence paragraph has a single quoted line.
      const subQuotes = [...segText.matchAll(QUOTE_PAIR_RE)];
      if (subQuotes.length === 1 && subQuotes[0]![1]?.trim()) {
        const sq = subQuotes[0]!;
        const before = segText.slice(0, sq.index!);
        const after = segText.slice(sq.index! + sq[0].length);
        const pm = PREFIX_SPEAKER_RE.exec(before);
        const sm = SUFFIX_SPEAKER_RE.exec(after);
        const speaker = pm && isValidCharacterName(pm[1]!)
          ? ensureEntity("character", pm[1]!)
          : sm && isValidCharacterName(sm[1]!)
            ? ensureEntity("character", sm[1]!)
            : undefined;
        if (speaker) {
          lastSpeakerId = speaker.id;
          beats.push({
            id: id(),
            sceneId: scene.id,
            kind: "dialogue",
            text: sq[1]!.trim(),
            sourceStart: span.start,
            sourceEnd: span.end,
            speakerId: speaker.id,
            characterIds: [speaker.id],
          });
          continue;
        }
      }
      const chars = entities.filter((e) => e.kind === "character" && segText.includes(e.name)).map((e) => e.id);
      const props = entities.filter((e) => e.kind === "prop" && segText.includes(e.name)).map((e) => e.id);
      const beat: FilmBeat = {
        id: id(),
        sceneId: scene.id,
        kind: "action",
        text: segText,
        sourceStart: span.start,
        sourceEnd: span.end,
        ...(chars.length ? { characterIds: chars } : lastSpeakerId ? { characterIds: [lastSpeakerId] } : {}),
        ...(props.length ? { props } : {}),
        ...extractCausalTags(segText),
      };
      if (estimateBeatSeconds(beat) > maxShotSec) {
        // Keep full text intact without truncation; director compiler marks long beats if atomic.
      }
      beats.push(beat);
    }
  }

  const outline: FilmOutline = {
    id: id(),
    scriptRevision,
    scenes,
    entities,
    beats,
  };
  if (beats.length > 0) {
    validateFilmOutline(outline, source);
  }
  return { outline, ambiguousBeatIds };
}

export interface SpokenBeatGateInput {
  readonly outline: FilmOutline;
  readonly proposal: DirectorProposal;
  /** Actual verified audio placements: beatId -> speakerId + audibleText. Subtitle-only cues MUST NOT be passed here! */
  readonly audibleLines: readonly { beatId: string; speakerId: string; text: string }[];
  /** Subtitle text present on screen without verified speech audio. */
  readonly subtitleOnlyBeatIds?: readonly string[];
}

/**
 * F02 Spoken-Beat Gate Verifier:
 * Rejects swapped speakers, reversed dialogue order, omitted lines, and subtitle-only claims
 * pretending dialogue was actually spoken.
 */
export function verifySpokenBeatGate(input: SpokenBeatGateInput): { passed: boolean; violations: string[] } {
  const violations: string[] = [];
  const dialogueBeats = input.outline.beats.filter((b) => b.kind === "dialogue");
  const plannedLines = input.proposal.shots.flatMap((s) => s.lines);

  if (plannedLines.length !== dialogueBeats.length) {
    violations.push(`计划对白数量（${plannedLines.length}）与原文对白节拍数量（${dialogueBeats.length}）不一致。`);
  }
  for (let i = 0; i < Math.min(dialogueBeats.length, plannedLines.length); i++) {
    const expected = dialogueBeats[i]!;
    const planned = plannedLines[i]!;
    if (planned.beatId !== expected.id || planned.speakerId !== expected.speakerId || planned.text !== expected.text) {
      violations.push(`第 ${i + 1} 句计划对白说话人、顺序或台词与原文不符。`);
    }
  }

  const subtitleOnly = new Set(input.subtitleOnlyBeatIds ?? []);
  for (const beat of dialogueBeats) {
    if (subtitleOnly.has(beat.id)) {
      violations.push(`节拍 ${beat.id} 仅有画面字幕，不能冒充角色已实际发声说出对白。`);
    }
  }

  if (input.audibleLines.length !== dialogueBeats.length) {
    violations.push(`实测有声对白句数（${input.audibleLines.length}）与原文必说对白（${dialogueBeats.length}）不一致。`);
  } else {
    for (let i = 0; i < dialogueBeats.length; i++) {
      const expected = dialogueBeats[i]!;
      const actual = input.audibleLines[i]!;
      if (actual.beatId !== expected.id) {
        violations.push(`第 ${i + 1} 句实测发声顺序颠倒（期望节拍 ${expected.id}，实际 ${actual.beatId}）。`);
      }
      if (actual.speakerId !== expected.speakerId) {
        violations.push(`节拍 ${expected.id} 说话人被交换（期望 ${expected.speakerId}，实际 ${actual.speakerId}）。`);
      }
      if (actual.text !== expected.text) {
        violations.push(`节拍 ${expected.id} 发声台词与原文不符。`);
      }
    }
  }

  return { passed: violations.length === 0, violations };
}
