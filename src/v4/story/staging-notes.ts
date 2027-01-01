import type { WriterDraft, WriterShot } from "./writers-room";
import { editCues, noteProp } from "./staging-cues";
import { checkCues, carryProblems } from "./shot-cues";
import { writerTimingProblems } from "./writers-film";

export const stagingExample = [
  "1|道具|未拆礼盒",
  "1|焦点|未拆礼盒",
  "1|造型|未拆礼盒=哑光蓝纸包裹，细白绳打结",
].join("\n");

export const cueExample = [
  "7|持物|手中礼物=礼盒,德拉,双手,系绳,德拉,左手,已打开",
  "7|节点|400=松绳；900=取梳；1600=举到耳侧",
  "7|开口|之后,2,1000",
].join("\n");

const fields = ["站位", "道具", "起持", "落持", "起幅", "落幅", "机位", "焦点", "景别", "表演", "造型",
  "节点", "开口", "持物"] as const;
type Field = typeof fields[number];
export interface StagingNote {
  line: number;
  shot: number; // One-based throughout the editor.
  field: Field;
  value: string;
}

const frames = new Map<string, WriterShot["framing"]>([
  ["全景", "wide"], ["中景", "medium"], ["近景", "close"], ["特写", "insert"],
]);
const invisible = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const key = (name: string) => name.normalize("NFKC").replace(/\s+/gu, "").toLowerCase();
function fail(line: number, reason: string): never {
  throw Error("第 " + line + " 行，" + reason);
}

function appearance({ value, line }: StagingNote) {
  const pair = value.split(/[=＝]/u).map(v => v.trim());
  const [name, look] = pair;
  if (pair.length !== 2 || !name || name.length > 64 || !look || look.length > 240)
    fail(line, "造型请填写「名称=外观」，名称最多 64 字，外观最多 240 字。");
  return { name, look };
}

function names({ value, line, field }: StagingNote) {
  if (field === "道具" && value === "无") return [];
  const items = value.split(/[、,，]/u).map(s => s.trim());
  if (items.length > 40 || items.some(n => !n || n.length > 64) || new Set(items).size !== items.length)
    fail(line, field + "请用顿号分隔，名称不能重复、为空或超过 64 字，总数最多 40。");
  if (field === "道具" && (items.some(n => n === "无" || !/[\p{L}\p{N}]/u.test(n) ||
    /[=＝:：;；。！？“”「」『』"<>]/u.test(n)) || new Set(items.map(key)).size !== items.length))
    fail(line, "请逐项填写不同的实物名称。清空道具时只填「无」。");
  return items;
}

/** Blank rows are ignored. A repeated instruction never silently replaces an earlier row. */
export function parseStagingNotes(notes: string): StagingNote[] {
  if (typeof notes !== "string" || notes.length > 32000) throw Error("调度文字最多 32000 字。");
  const rows: StagingNote[] = [];
  const used = new Map<string, number>();
  for (const [index, raw] of notes.split(/\r?\n/u).entries()) {
    const line = index + 1;
    if (invisible.test(raw)) fail(line, "不能包含控制符或不可见分隔符。");
    if (!raw.trim()) continue;
    const parts = raw.split(/[|｜]/u).map(s => s.trim());
    const [id, label, value] = parts;
    if (parts.length !== 3 || !id || !label || !value) fail(line, "请按「镜号|字段|内容」填写，每行一项。");
    if (!/^\d{1,2}$/u.test(id) || Number(id) < 1 || Number(id) > 48) fail(line, "镜号须为 1 至 48 的整数。");
    const field = fields.find(f => f === label);
    if (!field) fail(line, "可调整的字段为" + fields.join("、") + "。");
    const row = { line, shot: Number(id), field, value };
    if (field === "道具" || field === "站位") names(row);
    else if (value.length > 480) fail(line, field + "最多 480 字。");
    if (field === "景别" && !frames.has(value)) fail(line, "景别仅支持全景、中景、近景、特写。");
    const target = row.shot + "|" + field + (field === "造型" ? "|" + appearance(row).name :
      field === "持物" ? "|" + noteProp(value).name : "");
    const prior = used.get(target);
    if (prior !== undefined) fail(line, "与第 " + prior + " 行重复，请合并同一镜的同一项。");
    used.set(target, line);
    rows.push(row);
  }
  return rows;
}

function apply(shot: WriterShot, row: StagingNote, reserved: Set<string>) {
  const { field, line, value } = row;
  const optional = value === "无" ? "" : value;
  switch (field) {
    case "站位": {
      const cast = names(row);
      if (cast.length !== shot.cast.length || cast.some(n => !shot.cast.includes(n)))
        fail(line, "站位只能按画面从左到右重排本镜原有演员，不能增减或更名。");
      shot.cast = cast;
      break;
    }
    case "道具": {
      const props = names(row);
      if (props.some(n => reserved.has(key(n)))) fail(line, "不能把角色名或场景名用作道具。");
      if (props.length + shot.cast.length > 40) fail(line, "本镜人物和道具合计不能超过 40 项。");
      shot.props = props;
      break;
    }
    case "起持": shot.holderIn = optional; break;
    case "落持": shot.holderOut = optional; break;
    case "焦点": shot.focus = optional; break;
    case "起幅": shot.start = value; break;
    case "落幅": shot.end = value; break;
    case "机位": shot.camera = value; break;
    case "景别": shot.framing = frames.get(value)!; break;
    case "表演":
      if (!shot.speaker || !shot.line || !shot.cast.includes(shot.speaker))
        fail(line, "表演只调整已有对白镜的动作，无对白镜的动作属于剧本文字。");
      if (/[“”「」『』":：]/u.test(value) || value.includes(shot.line))
        fail(line, "表演只填可见动作，不能重复对白或添加发言格式。");
      shot.action = value;
      break;
    case "造型": break; // Resolve against the resulting prop lists below.
  }
}

/** Local preview only. Keep the paid draft immutable and validate the whole
 * change, so a focus or look can precede its replacement prop in the editor. */
export function stagedDraft(draft: WriterDraft, notes: string): WriterDraft {
  const rows = parseStagingNotes(notes);
  const next: WriterDraft = {
    ...draft, analysis: [...draft.analysis],
    shots: draft.shots.map(s => ({ ...s, cast: [...s.cast], props: [...s.props] })),
    ...(draft.art ? { art: draft.art.map(a => ({ ...a })) } : {}),
  };
  const reserved = new Set(next.shots.flatMap(s => [s.location, ...s.cast]).map(key));
  const touched = new Set<number>();
  for (const row of rows) {
    const shot = next.shots[row.shot - 1];
    if (!shot) fail(row.line, "稿中没有第 " + row.shot + " 镜。");
    apply(shot, row, reserved);
    touched.add(row.shot);
  }
  for (const number of touched) {
    const shot = next.shots[number - 1]!;
    try {
      editCues(shot, rows.filter(r => r.shot === number));
      checkCues(shot);
    } catch (error) {
      throw Error("第 " + number + " 镜，" + (error instanceof Error ? error.message : "请复核动作与持物。"));
    }
    if (shot.focus && ![shot.location, ...shot.cast, ...shot.props].includes(shot.focus))
      throw Error("第 " + number + " 镜焦点不在画面清单内，请同步修改焦点。");
    for (const [field, holder] of [["起持", shot.holderIn], ["落持", shot.holderOut]] as const) {
      if (holder && (!shot.props.length || (holder !== "桌面" && !shot.cast.includes(holder))))
        throw Error("第 " + number + " 镜" + field + "须对应首项道具及本镜人物或桌面，清空请填「无」。");
    }
  }
  if (next.shots.some(shot => shot.timing || shot.propCues)) {
    const issues = [...carryProblems(next), ...writerTimingProblems(next)];
    if (issues.length) throw Error(issues.join(" "));
  }
  // The shot authorizes the named entity; WriterDraft has one look per
  // identity across the film. Temporary differences belong in 起幅/落幅.
  const updates = new Map<string, string>();
  for (const row of rows) {
    if (row.field !== "造型") continue;
    const { name, look } = appearance(row);
    const shot = next.shots[row.shot - 1]!;
    if (!shot.cast.includes(name) && !shot.props.includes(name))
      fail(row.line, "只能调整该镜出场人物或可见道具的造型。");
    if (updates.has(name) && updates.get(name) !== look)
      fail(row.line, "同名造型全稿共用，不能冲突。阶段差异请写起幅和落幅。");
    updates.set(name, look);
  }
  for (const [name, look] of updates) {
    const art = next.art ??= [];
    const entry = art.find(a => a.name === name);
    if (entry) entry.look = look;
    else art.push({ name, look });
  }
  return next;
}
