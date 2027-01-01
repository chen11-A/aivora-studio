import { z } from "zod/v4";
import type { WriterDraft, WriterShot } from "./writers-room";

const hand = z.enum(["", "左手", "右手", "双手", "左臂", "右臂"]);
export const propCue = z.strictObject({
  name: z.string(), key: z.string(),
  holderIn: z.string(), handIn: hand, stateIn: z.string(),
  holderOut: z.string(), handOut: hand, stateOut: z.string(),
});
export type PropCue = z.infer<typeof propCue>;
export const cueTiming = z.strictObject({
  nodes: z.array(z.strictObject({ action: z.string(), endMs: z.number() })),
  speech: z.enum(["none", "unknown", "before", "during", "after"]),
  node: z.number(), speechMs: z.number(),
});
export type CueTiming = z.infer<typeof cueTiming>;

/** On a legacy draft only the main holder was specified. A different label
 * is not proof of an alias. The caller must opt in to any identity bridge. */
export function propCues(shot: WriterShot): PropCue[] {
  return shot.propCues ?? shot.props.map((name, i) => ({
    name, key: name, holderIn: i ? "" : shot.holderIn, holderOut: i ? "" : shot.holderOut,
    handIn: "", handOut: "", stateIn: "", stateOut: "",
  }));
}

const clean = (s: string, max: number) => s === s.trim() && s.length <= max &&
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s);

/** Reject invalid references and times. Valid but unshootable timing goes
 * through the director's revision loop, not the corrupt-receipt path. */
export function checkCues(shot: WriterShot) {
  const t = shot.timing;
  if (t !== undefined) {
    cueTiming.parse(t);
    if (!t.nodes.length || t.nodes.length > 6) throw Error("请给出 1 至 6 个动作节点。");
    let prev = 0;
    for (const n of t.nodes) {
      if (!n.action || !clean(n.action, 64) || /[“”「」『』":：]/u.test(n.action) ||
          (shot.line && n.action.includes(shot.line)))
        throw Error("节点只写可见动作，不能重复台词或写发言格式。");
      if (!Number.isSafeInteger(n.endMs) || n.endMs <= prev || n.endMs > shot.seconds * 1000)
        throw Error("节点完成时间须为镜内严格递增的整数毫秒。");
      prev = n.endMs;
    }
    if (Boolean(shot.line) === (t.speech === "none")) throw Error("无对白镜的开口方式须为 none，有对白镜不得填 none。");
    if (t.speech === "none" || t.speech === "unknown") {
      if (t.node !== 0 || t.speechMs !== -1) throw Error("无对白或先后未定时不指定开口时刻和节点。");
    } else if (!Number.isSafeInteger(t.node) || t.node < 1 || t.node > t.nodes.length ||
        !Number.isSafeInteger(t.speechMs) || t.speechMs < 0 || t.speechMs >= shot.seconds * 1000) {
      throw Error("开口须选择本镜节点并填写镜内整数毫秒。");
    }
  }
  if (shot.propCues === undefined) return;
  const cues = z.array(propCue).parse(shot.propCues);
  if (cues.length !== shot.props.length || cues.some((c,i) => c.name !== shot.props[i]) ||
      new Set(cues.map(c => c.key)).size !== cues.length) throw Error("持物清单须按道具顺序逐件列出，不能漏项或重复实物。");
  for (const c of cues) {
    if (!clean(c.key,64) || !/[\p{L}\p{N}]/u.test(c.key) || /[=＝,，;；:：|｜]/u.test(c.key) ||
        shot.cast.includes(c.key) || c.key === shot.location) throw Error("请使用独立的实物名称，不可与角色或地点重名。");
    for (const [who,side,state] of [[c.holderIn,c.handIn,c.stateIn],[c.holderOut,c.handOut,c.stateOut]] as const) {
      if (who && who !== "桌面" && !shot.cast.includes(who)) throw Error("每件道具的持有人须在场。");
      if (side && (!who || who === "桌面")) throw Error("手别必须属于明确的持有人。");
      if (!clean(state,48)) throw Error("持物状态只写简短的单行标签。");
    }
  }
  if (cues[0] && (shot.holderIn !== cues[0].holderIn || shot.holderOut !== cues[0].holderOut))
    throw Error("首件持物和主道具起持、落持不一致。");
}

export function timingProblems(shot: WriterShot, estimatedMs: number): string[] {
  const t = shot.timing;
  if (!t || t.speech === "none" || t.speech === "unknown") return [];
  const prev = t.nodes[t.node-2]?.endMs ?? 0;
  const end = t.nodes[t.node-1]!.endMs;
  const problems: string[] = [];
  if (t.speech === "before" && t.speechMs + estimatedMs > prev)
    problems.push("第 " + t.node + " 个动作开始前无法说完台词。");
  if (t.speech === "after" && t.speechMs < end)
    problems.push("对白早于第 " + t.node + " 个动作完成，须先完成动作再开口。");
  if (t.speech === "during" && (t.speechMs < prev || t.speechMs >= end))
    problems.push("开口不在第 " + t.node + " 个动作内。");
  const remaining = shot.seconds * 1000 - t.speechMs;
  if (remaining < estimatedMs)
    problems.push("开口后仅余 " + remaining + " 毫秒，按围读估计需要 " + estimatedMs + " 毫秒。请拆句或调整节拍。");
  return problems;
}

/** Constraints for editing and review, never observations of delivered video. */
export function carryProblems(draft: WriterDraft): string[] {
  const issues: string[] = [];
  const reserved = new Set(draft.shots.flatMap(s => [s.location,...s.cast]));
  const identities = new Map<string,string>();
  const known = new Map<string,{number:number;cue:PropCue}>();
  for (const [i,s] of draft.shots.entries()) {
    const previous = draft.shots[i-1];
    if (!previous || previous.location !== s.location) known.clear();
    for (const cue of propCues(s)) {
      const {name,key,holderIn,handIn,stateIn} = cue;
      if (s.propCues && reserved.has(key))
        issues.push("第 " + (i+1) + " 镜，" + key + " 的实物名称与全稿的角色或地点重名。");
      if (identities.has(name) && identities.get(name) !== key ||
          identities.has(key) && identities.get(key) !== key) issues.push("第 " + (i+1) + " 镜，" + name + " 与此前的实物名称映射冲突。");
      identities.set(name,key);
      identities.set(key,key);
      const before = known.get(key);
      if (before && (s.propCues || draft.shots[before.number-1]?.propCues ||
          (before.number === i && previous?.props[0] === key && s.props[0] === key))) {
        const prior = before.cue;
        const title = "第 " + before.number + "→" + (i+1) + " 镜，" + key;
        if (prior.holderOut && holderIn && prior.holderOut !== holderIn)
          issues.push(title + "从" + prior.holderOut + "直接转到" + holderIn + "，需交代取放或易手。");
        else if (handIn && prior.handOut && prior.handOut !== handIn)
          issues.push(title + "从" + prior.handOut + "直接到" + handIn + "，需交代换手。");
        if (prior.stateOut && stateIn && prior.stateOut !== stateIn)
          issues.push(title + "由“" + prior.stateOut + "”跳到“" + stateIn + "”，核对状态变化。");
      }
      // Missing endpoints are unknown. Do not propagate a previous holder
      // through a new appearance with an undetermined exit.
      known.set(key,{number:i+1,cue});
    }
  }
  return [...new Set(issues)];
}

export function timingDirection(shot: WriterShot) {
  const t=shot.timing;
  if (!t) return shot.line ? "动作要求为" + shot.action : "";
  const schedule = t.nodes.map((n,i) => (i+1) + "、" + n.endMs + "毫秒完成" + n.action).join("，");
  const when = t.speech === "before" ? "开始前说完" : t.speech === "during" ? "进行中开口" : "完成后才开口";
  const voice = t.speech === "unknown" || t.speech === "none" ? "" :
    "。第" + t.node + "个动作" + when + "，开口时刻为镜内" + t.speechMs + "毫秒";
  return (shot.line ? "动作要求为" + shot.action.replace(/[。，；]+$/u,"") + "。" : "") +
    "镜内动作顺序为" + schedule + voice;
}

export function holdingDirection(shot: WriterShot) {
  return (shot.propCues ?? []).map(p => {
    const describe = (who:string, side:string, state:string) => [who+side,state].filter(Boolean).join("、");
    const start = describe(p.holderIn,p.handIn,p.stateIn), end = describe(p.holderOut,p.handOut,p.stateOut);
    return [p.name === p.key ? "" : p.name + "沿用同一件" + p.key,
      start && p.name+"起幅为"+start, end && p.name+"落幅为"+end].filter(Boolean).join("。");
  }).filter(Boolean).join("。");
}

export function writerDirection(shot: WriterShot, archive = false) {
  const main = shot.props[0];
  const legacy = archive && !shot.timing && !shot.propCues;
  return [
    "起幅 " + shot.start,
    !shot.propCues && main && shot.holderIn ? main + "起初在" + shot.holderIn : "",
    legacy && shot.line ? "说话时" + shot.action : timingDirection(shot),
    holdingDirection(shot),
    "落幅 " + shot.end,
    !shot.propCues && main && shot.holderOut ? main + "最后在" + shot.holderOut : "",
    shot.reveal,
  ].filter(Boolean).map(part => part.trim().replace(/[。，；]+$/u, "")).join("。");
}

/** Only remove the compiler's historical prefix from an exact original event.
 * A direction entered by the author or a literal utterance remains untouched. */
export function replaceLegacyTiming(text: string, shot: WriterShot) {
  if (!shot.line || shot.timing || shot.propCues) return text;
  const old = "本拍须展示 " + writerDirection(shot,true);
  const index = text.indexOf(old);
  if (index < 0 || (index && !"：；".includes(text[index-1]!))) return text;
  const rest = text.slice(index + old.length);
  if (rest && !rest.startsWith("；禁止提前揭示 ") && !rest.startsWith("\n")) return text;
  return text.slice(0,index) + "本拍须展示 " + writerDirection(shot) + rest;
}
