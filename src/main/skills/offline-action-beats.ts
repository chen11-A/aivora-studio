import type { ShotPerformanceBeat } from "../../shared/types/performance-sheet";

// Quoted text is evidence, never a direction to act. Mask by UTF-16 offset
// so every cut can be made on the original source, including punctuation.
function maskQuoted(text: string): string {
  const close: Record<string, string> = { "“": "”", "‘": "’", "「": "」", "『": "』", "《": "》", '"': '"', "'": "'" };
  const stack: string[] = [];
  return text.split("").map((ch) => {
    if (ch === stack.at(-1)) { stack.pop(); return "·"; }
    if (close[ch]) stack.push(close[ch]!);
    return stack.length ? "·" : ch;
  }).join("");
}

// Generic contact, movement and release verbs. Unsupported prose stays intact.
const VISIBLE = new RegExp([
  "靠近|接近|移到|移向|移动|挪动|伸入|探入|伸向|伸出|进入|入画|轻触|触碰|碰触|触到|触及|接触|碰到|贴上|贴住",
  "压下|压住|按下|按住|按压|捏住|捏紧|夹住|夹起|夹紧|夹稳|夹牢|抓住|扶住|扶稳|托起|托住|握紧|握住|扣住|扣上|握稳|攥紧",
  "抬起|提起|拿起|拾起|捡起|拔出|取出|掏出|抽出|拉出|拉开|滑出|划过|滑过|滑动|滑到|滑向|上移|下移|滑入|推入|推进|抽离",
  "转动|拧动|扭动|旋转|翻转|揭开|翻开|翻过|翻到|翻至|翻动|掀起|掀开|翻页|展开|打开|推开|合上|关上|关闭|递出|递给|放下|放回|放在|放置",
  "松开|松手|松脱|收回|收手|撤回|撤出|离开|退出|落下|落回|回落|落稳|停在|停住|停留|停顿|停半拍|停一下|停一停|停片刻|顿一下|顿住|定格",
].join("|"));
const NEGATIVE = /不要|禁止|避免|不许|不能|不得|不可|没有|尚未|未曾|未|不|别|勿|取消|撤销|作废/;
const STILL = /停住|停在|停留|停顿|停一下|停一停|定格|落稳|静止|保持不动|就停/;
const ENDING = /收镜|结束时|末态|末帧|尾帧|最后|最终/;
const OCCLUSION = /遮挡|遮住|挡住|覆盖|不露出|只露出|仍被|露出一角/;
const CONTACT = /贴在|贴着|压在|靠在|紧贴|平贴|保持接触/;
const CONTINUITY = /^(?:保留|保持|维持|延续|沿用)|(?:动作|状态|姿势|位置|机位)(?:连续|始终)?(?:保留|保持|不变)/;
const EDITORIAL = /字幕|字卡|画外音|旁白|后期|音效|配乐/;
const SENTENCE_END = /[。！？!?；;\n]/;
const GLOBAL = /全程|整镜|始终|从头到尾|一直/;
const FUTURE = /下一镜|下个镜头|下一场|下镜|下个画面|之后那镜/;

export function hasExplicitHandAction(text: string) {
  const plain = maskQuoted(text);
  return /手指|指尖|指腹|右手|左手|双手|拇指|食指|手掌|指节/.test(plain) &&
    VISIBLE.test(plain) && !/眼神|抬眼|面部|转身|转头|抬头|回头|走进|跑向/.test(plain);
}

type Span = { from: number; to: number };
type Cut = { index: number; span?: Span; hold?: number };

function seconds(value: string): number {
  if (value === "半") return 0.5;
  const digit = "零一二三四五六七八九十".indexOf(value.replace("两", "二"));
  return digit < 0 ? Number(value) : digit;
}

function explicitSpan(clause: string, duration: number): Span | undefined {
  const range = /^(?:\[|【)?\s*(\d+(?:\.\d+)?)\s*(?:s|秒)?\s*[-–—~～至到]\s*(\d+(?:\.\d+)?)\s*(?:s|秒)/i.exec(clause);
  if (range) return { from: Number(range[1]), to: Number(range[2]) };
  const relative = /^(前|后|最后)\s*(\d+(?:\.\d+)?|[半一二两三四五六七八九十])\s*秒/.exec(clause);
  if (!relative) return;
  const length = seconds(relative[2]!);
  return relative[1] === "前" ? { from: 0, to: length } : { from: duration - length, to: duration };
}

// Interpolate only between known boundaries. Conflicting ranges remain in
// the verbatim text with no second, invented timeline next to them.
function schedule(cuts: Cut[], duration: number): string[] | null {
  const edges = new Map<number, number>();
  const anchor = (i: number, value: number) => {
    const rounded = Math.round(value * 1000);
    if (edges.has(i) && edges.get(i) !== rounded) return false;
    edges.set(i, rounded);
    return true;
  };
  anchor(0, 0);
  anchor(cuts.length, duration);
  for (const [i, { span }] of cuts.entries()) {
    if (span && (!anchor(i, span.from) || !anchor(i + 1, span.to))) return null;
  }
  // A stated pause consumes its own duration. Divide the remaining time only
  // among untimed actions, including when the pause occurs mid-shot.
  for (let first = 0, end = 1; end <= cuts.length; end++) {
    if (!edges.has(end)) continue;
    const left = edges.get(first)!;
    const right = edges.get(end)!;
    const group = cuts.slice(first, end);
    const reserved = group.reduce((sum, cut) => sum + Math.round((cut.hold ?? 0) * 1000), 0);
    const unassigned = group.filter((cut) => cut.hold === undefined).length;
    if ((!unassigned && right - left !== reserved) || right - left - reserved < unassigned) return null;
    const average = unassigned ? (right - left - reserved) / unassigned : 0;
    let cursor = left;
    for (let i = first; i < end; i++) {
      const pause = cuts[i]!.hold;
      cursor += pause === undefined ? average : Math.round(pause * 1000);
      edges.set(i + 1, Math.round(cursor));
    }
    first = end;
  }
  const sec = (i: number) => {
    const value = edges.get(i)! / 1000;
    return Number.isInteger(value) ? value.toFixed(1) : String(value);
  };
  return cuts.map((_, i) => sec(i) + "-" + sec(i + 1) + "s");
}

function clauseOffsets(masked: string) {
  const starts = [0];
  const boundaries = /[，,。！？!?；;\n]+[ \t]*|然后|接着|随后|继而|最后|再(?!次|度|也|三)/g;
  for (const match of masked.matchAll(boundaries)) {
    const at = match.index;
    const prev = starts.at(-1)!;
    const punct = /^[，,。！？!?；;\n]/.test(match[0]);
    if (punct) starts.push(at + match[0].length);
    else {
      const left = masked.slice(prev, at);
      // Do not turn “不要再…” into an affirmative action, or split a quoted instruction.
      if (VISIBLE.test(left) && !NEGATIVE.test(left) && !FUTURE.test(left)) starts.push(at);
    }
  }
  return starts.filter((start) => start < masked.length);
}

export function buildOfflineActionBeats(text: string, duration: number) {
  if (text.length > 2400) throw new Error("手部动作描述过长，请先分镜，避免遗漏原文。");
  const masked = maskQuoted(text);
  const starts = clauseOffsets(masked);
  const cuts: Cut[] = [];
  const constraints = new Set<string>();
  let endingState = "";
  let endingIndex = -1;
  let future = false;
  let captionStart: number | undefined;
  for (const [i, index] of starts.entries()) {
    const end = starts[i + 1] ?? text.length;
    const clause = masked.slice(index, end).trim();
    const raw = text.slice(index, end).trim();
    if (FUTURE.test(clause)) future = true;
    if (future) {
      if (/[。！？!?；;\n]/.test(masked.slice(index, end))) future = false;
      continue;
    }
    // Production notes stay verbatim in the source span. They are not new
    // movements, even if an unquoted caption contains imperative verbs.
    const editorial = EDITORIAL.test(clause);
    const caption = captionStart !== undefined;
    const continuity = CONTINUITY.test(clause);
    const span = editorial || caption ? undefined : explicitSpan(clause, duration);
    const verb = clause.search(VISIBLE);
    const negated = NEGATIVE.test(verb < 0 ? clause : clause.slice(0, verb));
    const otherHand = /^(?:右手|左手|另一只手)/.test(clause) && !/(?:先|再|之后|才)/.test(clause) &&
      /(?:右手|左手|另一只手)/.test(masked.slice(starts[i - 1] ?? 0, index));
    const concurrent = otherHand || /同时|一边|一起|依旧|依然|仍|继续保持/.test(clause);
    const global = GLOBAL.test(clause);
    const camera = /^(?:镜头|机位|焦点|对焦|构图|景别)/.test(clause);
    const action = verb >= 0 && !negated && !concurrent && !global && !camera && !continuity && !editorial && !caption;
    const description = raw.replace(/[，,。！？!?；;]+$/, "");

    if (editorial || caption) {
      // Keep the scope of "字幕写着先…，再…" through the sentence boundary.
      if (caption || /(?:字幕|字卡|画外音|旁白)(?:中|上)?(?:写|显示|内容|为|是|[：:])/.test(clause)) {
        captionStart ??= index;
        if (end === text.length || SENTENCE_END.test(masked.slice(index, end))) {
          constraints.add(text.slice(captionStart, end).trim());
          captionStart = undefined;
        }
      } else if (description) constraints.add(description);
      continue;
    }
    const scopedVisibility = OCCLUSION.test(clause) && (!action || /时|之后|以后/.test(clause));
    if (!span && !/(?:起初|一开始|先|随后|接着|最后|不再|才|之后)/.test(clause) &&
      (negated || scopedVisibility || CONTACT.test(clause) || global || continuity)) constraints.add(description);
    if (action || span) {
      const pause = /(?:停住|停顿|停留|定格|静止|停)\s*(\d+(?:\.\d+)?|[半一二两三四五六七八九十])\s*秒/.exec(clause);
      cuts.push({ index: cuts.length ? index : 0, span, hold: pause ? seconds(pause[1]!) : undefined });
      endingState = "";
    }
    if (!camera && (ENDING.test(clause) || (!negated && STILL.test(clause)))) {
      endingState = description;
      endingIndex = index;
    } else if (endingState && (OCCLUSION.test(clause) || negated) &&
        !SENTENCE_END.test(masked.slice(endingIndex, index))) {
      endingState = text.slice(endingIndex, index) + description;
    }
  }
  if (!cuts.length) cuts.push({ index: 0 });

  // The schema caps a beat at 600 units. Preserve full clauses, quoted inserts
  // and surrogate pairs, and reject a single indivisible clause that cannot fit.
  for (let i = 0; i < cuts.length; i++) {
    const start = cuts[i]!.index;
    if ((cuts[i + 1]?.index ?? text.length) - start <= 600) continue;
    const split = starts.filter((n) => n > start && n <= start + 600).at(-1);
    if (split === undefined) throw new Error("单句动作描述超过 600 字，请先分句，避免截断引文或动作。");
    cuts.splice(i + 1, 0, { index: split });
  }
  const times = schedule(cuts, duration);
  const beats: ShotPerformanceBeat[] = cuts.map(({ index }, i) => ({
    order: i + 1, action: text.slice(index, cuts[i + 1]?.index), timeRange: times?.[i] ?? "",
  }));
  return { beats, constraints: [...constraints], endingState, needsTimingReview: !times };
}
