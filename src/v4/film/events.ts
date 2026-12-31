import type { DirectorShot, FilmBeat, FilmOutline, Grip } from "./types";
import { labelFor } from "./dialogue";

type Entry<T> = { beatId: string; value: T };
type Knowledge = NonNullable<FilmBeat["knowledge"]>;
export type StoryState = {
  states: Map<string, Entry<string>>;
  hands: Map<string, Entry<Grip | null>>;
  known: Map<string, Entry<Knowledge>>;
  scene?: string;
};
const copy = (s?: StoryState): StoryState => ({
  states: new Map(s?.states), hands: new Map(s?.hands), known: new Map(s?.known), scene: s?.scene,
});
const same = (a: Grip | null, b: Grip | null) => a?.holderId === b?.holderId && a?.hand === b?.hand;
const assertText = (s: string) => {
  if (typeof s !== "string" || !s.trim() || s.length > 1000) throw Error("事件描述为空或超过 1000 字。");
};
export function validateBeatAction(beat: FilmBeat) {
  if (beat.mustShowAction === undefined && !beat.actionSource) return;
  if (beat.kind !== "action" || !beat.mustShowAction?.trim() ||
      (beat.actionSource && beat.actionForText !== beat.text) ||
      (beat.actionSource !== "author" && beat.mustShowAction !== beat.text &&
        !beat.mustShowAction.startsWith("建立空间："))) {
    throw Error("必演动作与本稿不一致，请改用本拍文字或明确确认保留作者动作。");
  }
}

function writeGrip(state: StoryState, beat: FilmBeat, characters: Set<string>) {
  const h = beat.handoff!;
  if (!beat.props?.includes(h.propId)) throw Error("交接须先勾选对应道具 ID。");
  for (const g of [h.before, h.after]) {
    if (g !== null && (!g || !["left", "right", "both"].includes(g.hand) || !characters.has(g.holderId)
      || (!beat.characterIds?.includes(g.holderId) && beat.speakerId !== g.holderId)))
      throw Error("交接双方须是本拍明确的角色和实际手别。");
  }
  const old = state.hands.get(h.propId);
  if (old && !same(old.value, h.before)) throw Error("道具入态与上次持有不连续，请核对角色、手别及交接事件。");
  const expected = same(h.before, h.after) ? "hold"
    : !h.before ? "take" : !h.after ? "leave"
    : h.before.holderId === h.after.holderId ? "change-hand" : "transfer";
  if (h.event !== expected) throw Error("交接事件与持有人、手别的变化不一致。");
  state.hands.set(h.propId, { beatId: beat.id, value: h.after });
}

/** Only authored events create knowledge. Looking at a corner does not imply reading a letter.
 * Each recall has its own cut-off and cannot leak back into the chronological line. */
export function visitStory(outline: FilmOutline, visit?: (beat: FilmBeat, state: StoryState, index: number) => void) {
  const live = copy();
  const records = new Map<string, StoryState>();
  const needed = new Set(outline.beats.map(b => b.recallAfter).filter(Boolean));
  const characters = new Set(outline.entities.filter(e => e.kind === "character").map(e => e.id));
  const portable = new Set(outline.entities.filter(e => e.kind !== "location").map(e => e.id));
  for (const [index, beat] of outline.beats.entries()) {
    if (beat.recallAfter !== undefined && !records.has(beat.recallAfter)) throw Error("回忆只能引用此前明确的剧情时点。");
    const state = beat.recallAfter ? copy(records.get(beat.recallAfter)) : live;
    if (state.scene !== beat.sceneId) {
      for (const id of state.states.keys()) if (!portable.has(id)) state.states.delete(id);
      state.scene = beat.sceneId;
    }
    visit?.(beat, state, index);
    for (const [id, value] of Object.entries(beat.stateBefore ?? {})) {
      const prior = state.states.get(id);
      if (prior && prior.value !== value) throw Error("角色或道具入态不连续，请补上换场前后的变化依据：" + id);
      state.states.set(id, { beatId: beat.id, value });
    }
    for (const [id, value] of Object.entries(beat.stateAfter ?? {}))
      state.states.set(id, { beatId: beat.id, value });
    if (beat.handoff) writeGrip(state, beat, characters);
    const k = beat.knowledge;
    if (k) {
      if (!characters.has(k.characterId) || !["saw", "heard", "believes", "retract"].includes(k.channel))
        throw Error("知情记录需要明确的角色与来源。");
      assertText(k.fact);
      const key = JSON.stringify([k.characterId, k.fact.trim()]);
      if (k.channel === "retract") {
        if (!state.known.delete(key)) throw Error("不能撤回该时点尚未建立的角色知情记录。");
      } else state.known.set(key, { beatId: beat.id, value: k });
    }
    if (beat.reveal) {
      for (const v of [beat.reveal.show, beat.reveal.withhold]) if (v !== undefined) assertText(v);
      if (beat.reveal.show && beat.reveal.show.trim() === beat.reveal.withhold?.trim()) throw Error("同一条信息不能同时要求展示与暂缓。");
    }
    if (needed.has(beat.id)) records.set(beat.id, copy(state));
  }
}

export function stateDescriptions(outline: FilmOutline, state: StoryState, ids?: ReadonlySet<string>,
  explicitBefore?: Readonly<Record<string,string>>) {
  const catalog = new Map(outline.entities.map(e => [e.id, labelFor(e)]));
  const who = (id: string) => catalog.get(id) ?? id;
  const relevant = (id: string) => !ids || ids.has(id);
  return [
    ...Array.from(state.states, ([id, entry]) => relevant(id) && explicitBefore?.[id] !== entry.value
      ? who(id) + " · " + entry.value + "（" + entry.beatId + "）" : ""),
    ...Array.from(state.hands, ([id, entry]) => relevant(id) ? who(id) + " · " + gripText(entry.value, who) + "（" + entry.beatId + "）" : ""),
    ...Array.from(state.known.values(), ({ value, beatId }) => relevant(value.characterId) ?
      who(value.characterId) + knowledgeText(value) + "（" + beatId + "）" : ""),
  ].filter(Boolean);
}
function gripText(grip: Grip | null, who: (id: string) => string) {
  return grip ? who(grip.holderId) + ({ left: "左手", right: "右手", both: "双手" })[grip.hand] : "无人持有";
}
function knowledgeText(k: Knowledge) {
  return ({ saw: "目击", heard: "听说", believes: "以为", retract: "撤回认知" })[k.channel] + "「" + k.fact + "」";
}
export function eventPrompt(outline: FilmOutline, shot: DirectorShot): string {
  const lines: string[] = [];
  const ids = new Set(shot.beatIds);
  const who = (id: string) => {
    const entity = outline.entities.find(e => e.id === id);
    return entity ? labelFor(entity) : id;
  };
  visitStory(outline, (beat, state) => {
    if (!ids.has(beat.id)) return;
    validateBeatAction(beat);
    const parts = stateDescriptions(outline, state, new Set(shot.referenceEntityIds));
    if (beat.recallAfter) parts.unshift("回忆取至 " + beat.recallAfter);
    const h = beat.handoff;
    if (h) parts.push(who(h.propId) + "：" + gripText(h.before, who) + " → " + gripText(h.after, who) + "（人物自身手别）");
    for (const [id, value] of Object.entries(beat.stateBefore ?? {})) parts.push(who(id) + "入态 " + value);
    for (const [id, value] of Object.entries(beat.stateAfter ?? {})) parts.push(who(id) + "出态 " + value);
    if (beat.knowledge) parts.push(who(beat.knowledge.characterId) + knowledgeText(beat.knowledge));
    if (beat.reveal?.show) parts.push("本拍须展示 " + beat.reveal.show);
    if (beat.reveal?.withhold) parts.push("禁止提前揭示 " + beat.reveal.withhold);
    if (parts.length) lines.push("事件 " + beat.id + "（角色所知不代表画面文字）：" + parts.join("；"));
  });
  return lines.join("\n");
}
