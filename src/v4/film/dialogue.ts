import type { FilmBeat, FilmEntity, FilmOutline } from "./types";

type Turn = { name: string; start: number; end: number; text: string };
const heading = /^(?:场次\s*[^：:]*|第[零一二三四五六七八九十百千万0-9]+[章节场幕]|【场景】|\[场景\])/u;
const label = /(?:^|(?<=[\s。！？!?；;，,、”」』"…]))(?:[-*]\s*)?([\p{L}][\p{L}\d·_]{0,15})[：:]\s*/gu;

/** Absolute UTF-16 offsets. A quoted label and a clock time are not a new speaker. */
export function dialogueTurns(raw: string, offset = 0): Turn[] {
  if (heading.test(raw.trim())) return [];
  const visible = raw.replace(/[“「『"][^”」』"]*[”」』"]/gu, value => "□".repeat(value.length - 1) + "”");
  const labels = [...visible.matchAll(label)];
  if (!labels.length || raw.slice(0, labels[0]!.index).trim()) return [];
  return labels.map((item, index) => {
    const start = index === 0 ? 0 : item.index!;
    const end = labels[index + 1]?.index ?? raw.length;
    const quoted = raw.slice(item.index! + item[0].length, end).trim();
    return { start: start + offset, end: end + offset, name: item[1]!,
      text: quoted.replace(/^[“"「『]|[”"」』]$/gu, "").trim() || quoted };
  });
}

export function sourceTurns(source: string): Turn[] {
  return Array.from(source.matchAll(/[^\r\n]+/gu)).flatMap(row => dialogueTurns(row[0], row.index!));
}

export function lineApproval(outline: FilmOutline, beat: FilmBeat, source: string): NonNullable<FilmBeat["lineApproval"]> {
  return {
    scriptRevision: outline.scriptRevision, beatId: beat.id, sourceStart: beat.sourceStart, sourceEnd: beat.sourceEnd,
    original: source.slice(beat.sourceStart, beat.sourceEnd), speakerId: beat.speakerId ?? "", text: beat.text,
  };
}

export function approveMatches(outline: FilmOutline, beat: FilmBeat, source: string): boolean {
  const approved = beat.lineApproval;
  const expected = lineApproval(outline, beat, source);
  return !!approved && beat.kind === "dialogue" && !!beat.speakerId &&
    (Object.keys(expected) as (keyof typeof expected)[]).every(k => approved[k] === expected[k]);
}

export function labelFor(entity: FilmEntity) {
  return ({ character: "角色", location: "场景", prop: "道具" })[entity.kind] + " · " + entity.name + " · " + entity.id.slice(-6);
}

/** Run against the whole source, not only a model-selected substring such as “走”. */
export function checkDialogue(outline: FilmOutline, source: string) {
  const roles = new Map(outline.entities.filter(e => e.kind === "character").map(e => [e.id, e.name]));
  const names = new Set(roles.values());
  const turns = sourceTurns(source).filter(turn => names.has(turn.name) ||
    !/(?:说|道|问|答|开口|回答)$|^(?:内景|外景|时间|地点|场景|音效|字幕|镜头|画面|时长|动作|说明|旁白说明)$/u.test(turn.name));
  const seen = new Set<number>();
  const problems = new Map<string, string>();
  let index = 0;
  for (const beat of outline.beats) {
    const range = source.slice(beat.sourceStart, beat.sourceEnd);
    const start = beat.sourceStart + range.length - range.trimStart().length;
    const end = beat.sourceEnd - (range.length - range.trimEnd().length);
    while (index < turns.length && turns[index]!.end <= start) index++;
    const turn = turns[index];
    const approved = approveMatches(outline, beat, source);
    if (beat.lineApproval && !approved) problems.set(beat.id, "本句批准已失效，请重新核对。");
    if (!turn || turn.start >= end) {
      if (beat.kind !== "dialogue") continue;
      const quotes = [...range.matchAll(/[“「『"]([^”」』"]+)[”」』"]/gu)];
      const verbatim = quotes.length === 1 ? quotes[0]![1]!.trim() : range.trim();
      if (beat.text !== verbatim && !approved) problems.set(beat.id, "对白摘录与原文不同，需逐句批准。");
      continue;
    }
    if (beat.kind === "action" && !names.has(turn.name)) continue;
    if (beat.kind !== "dialogue" || seen.has(turn.start) || source.slice(turn.start, start).trim() ||
      source.slice(end, turn.end).trim() || source.slice(start, turn.start).trim() || source.slice(turn.end, end).trim()) {
      problems.set(beat.id, "显式原文台词须按说话人逐句完整覆盖，不能并句、重复或改成动作。");
      continue;
    }
    seen.add(turn.start);
    if ((roles.get(beat.speakerId!) !== turn.name || beat.text !== turn.text) && !approved)
      problems.set(beat.id, "说话人或台词与原文不同，请逐句批准改编。");
  }
  return problems;
}

/** Preserve deliberate author locks, refresh derived labels and invalidate decisions on edit. */
export function editBeat(beat: FilmBeat, change: Partial<FilmBeat>): FilmBeat {
  const next = { ...beat, ...change };
  if (next.text !== beat.text || next.kind !== beat.kind || next.speakerId !== beat.speakerId) {
    delete next.lineApproval;
    if (next.speakerId !== beat.speakerId && beat.speakerId && beat.characterIds?.length === 1 &&
        beat.characterIds[0] === beat.speakerId) next.characterIds = next.speakerId ? [next.speakerId] : [];
    if (next.kind !== "action" || beat.actionSource === "derived" || !beat.mustShowAction ||
        (!beat.actionSource && (beat.mustShowAction === beat.text || beat.mustShowAction.startsWith("建立空间：")))) {
      delete next.mustShowAction;
      delete next.actionForText;
      delete next.actionSource;
    } else if (!beat.actionSource) {
      next.actionSource = "author";
      next.actionForText = beat.text;
    }
    delete next.cause;
    delete next.consequence;
  }
  return next;
}
