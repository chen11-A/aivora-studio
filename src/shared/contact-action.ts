import type { Shot } from "./types/domain";
import { performanceContractConflict } from "./performance-sheet-contract";
import { isSyntheticMetadataOnlyPerformanceSheet } from "./shot-seam-helpers";

export const contactLabels = {
  turn: "翻页", touch: "触纸", pinch: "夹紧", pull: "抽取", hold: "停留", release: "松手",
} as const;
export type ContactStep = {
  kind: keyof typeof contactLabels;
  startSec: number;
  endSec: number;
  text: string;
  distanceCm?: number;
};
export type ContactActionPlan = {
  source: "sheet" | "prompt";
  durationSec: number;
  steps: ContactStep[];
  gaps: string[];
  relevant: boolean;
  insert: boolean;
  direction: "right" | "up" | "left";
  initialExposureCm: number;
  sleeveColor: number;
  variations?: string[];
};
type Input = Pick<Shot, "durationSec" | "visualPrompt" | "performanceSheet"> & Partial<Pick<Shot, "negativePrompt">>;
const digits: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 半: 0.5 };
const value = (n: string) => digits[n] ?? Number(n);
const distance = (text: string): number | undefined => {
  const m = text.match(/(\d+(?:\.\d+)?|[一二两三四五六七八九十半])\s*(厘米|公分|cm|毫米|mm|张)/i);
  if (!m) return;
  return value(m[1]!) * (m[2] === "张" ? 12 : /毫米|mm/i.test(m[2]!) ? 0.1 : 1);
};
const verbs = /翻(?:开|动|过|到|起|书|页|一页|转)|(?:书页|纸页|页面)翻|(?:手指|指尖|食指)在(?:书页|页|纸面|纸)上|触碰|碰触|触到|触及|碰到|接触|轻触|触纸|碰纸|按住|压住|按在|贴住|落在|夹住|夹稳|夹紧|捏住|捏紧|夹起|捏起|夹持|捏合|重夹|夹(?=纸|信)|抽出(?:来)?|抽取|抽走|抽(?=信|纸)|滑出|拉出|取出|松开|松手|放开|滑脱|脱手|滑落|回落|落回|停(?:顿|留|住|下|一下|在|半拍)?|保持静止/g;
const current = (text: string) => text.split(/[。！？；;\n]/)
  .map(line => line.split(/下一镜|下个镜头|下一场/)[0]!)
  .flatMap(line => line.split(/[，,]/)).filter(c => !/前一镜|上一镜/.test(c));
const forbidden = /(?:不|未|没|别|勿|禁止|严禁|取消|避免|无需|不可|不得|拒绝)[^，。]{0,10}$/;
const loss=/滑脱|脱手|滑落|回落|落回/;
// Only explicit discretionary directions are left out of the required path.
// A scripted pause still takes its own time. "可见" is an observation.
const optional=/^(?:手指|指尖|她|他|中途|其间|这里)?(?:允许|可以|可选|酌情|自由发挥|视情况|可(?=稍|略|留|停|有|自然|短暂|犹豫))/;
function kindOf(word: string): ContactStep["kind"] {
  if (loss.test(word)) return "release";
  if (word.includes("翻")) return "turn";
  if (/夹|捏/.test(word)) return "pinch";
  if (/抽|拉|取|滑/.test(word)) return "pull";
  if (/松|放/.test(word)) return "release";
  if (/停|保持/.test(word)) return "hold";
  return "touch";
}

/** Local, read-only interpretation. A 12 cm sample sheet supplies the scale for fractions. */
export function compileContactAction(shot: Input): ContactActionPlan {
  const sheet = isSyntheticMetadataOnlyPerformanceSheet(shot.performanceSheet) ? null : shot.performanceSheet;
  const beats = sheet?.beats.length ? sheet.beats : null;
  const durationSec = shot.durationSec;
  const prompt = current(shot.visualPrompt).join("，");
  const clauses = beats?.flatMap(b => current(b.action)) ?? current(shot.visualPrompt);
  const actions = clauses.filter(c=>!optional.test(c.trim())).join("，");
  const text = prompt + "，" + actions;
  const plan: ContactActionPlan = {
    source: beats ? "sheet" : "prompt", durationSec, steps: [], gaps: [],
    variations: [...new Set(clauses.filter(c=>optional.test(c.trim())))],
    relevant: /书页|纸|翻书|翻页|夹页|信角|信件|信封|抽信/.test(text),
    insert: /夹页信|信纸|纸条|纸片|信角|旧纸|信笺|抽信|信件|纸张|夹页|纸边|纸角|便签/.test(text),
    direction: /向上|往上|朝上|上方抽/.test(actions) ? "up" :
      /(?:向|往|朝)(?:画面|画|屏幕)?左(?:侧|方|边)?[^，。]{0,16}(?:平移|滑|拉|抽|移动)|(?:抽出|滑出|拉出)[^，。]{0,10}(?:向|往|朝)(?:画面|画|屏幕)?左/.test(actions)
        ? "left" : "right",
    initialExposureCm: /纸角|信角|露出.{0,5}角|露.{0,3}角/.test(text) ? 1.4 : 1.8,
    sleeveColor: /(?:酒红|枣红|暗红|深红)(?:色)?袖/.test(text) ? 0x742d3b : 0x455e69,
  };
  const gap = (s: string) => { if (!plan.gaps.includes(s)) plan.gaps.push(s); };
  if (!plan.relevant || !/书页|纸|翻书|翻页|夹页|信角|信件|抽信|页上|半张/.test(text)) {
    gap("未识别书页或纸张动作。当前只支持翻页和手指夹纸。");
    return plan;
  }
  const conflict = performanceContractConflict(shot.visualPrompt, sheet ?? null, shot.negativePrompt);
  if (conflict) { gap(conflict); return plan; }
  if (!beats) gap("未使用分段表演单，按原描述中的动作顺序均分镜头时间。");
  let end = 0, gripped = false, turns = 0, total = 0, uncertainPosition=false;
  for (const beat of beats ?? [{ timeRange: "0-" + durationSec, action: prompt }]) {
    const range = beat.timeRange.trim().match(/^(\d+(?:\.\d+)?)\s*(?:s|秒)?\s*[-–—~～至到]\s*(\d+(?:\.\d+)?)\s*(?:s|秒)?$/i);
    const startSec = Number(range?.[1]), endSec = Number(range?.[2]);
    if (!range || startSec < end || endSec <= startSec || endSec > durationSec) {
      gap("节拍缺少时间、重叠、逆序或超出镜头，请先核对表演单。");
      plan.steps = [];
      return plan;
    }
    end = endSec;
    const parts: Pick<ContactStep, "kind" | "text" | "distanceCm">[] = [];
    const required=current(beat.action).filter(c=>!optional.test(c.trim()));
    const halfVisible = /(?:半张|一半|二分之一|50%)\s*(?:的)?(?:信纸|纸面|纸张)?(?:已|被)?露出|(?:露出|达到|抽出|滑出|拉出).{0,8}(?:半张|一半|二分之一|50%)/.test(required.join("，"));
    for (const clause of required) {
      for (const m of clause.matchAll(verbs)) {
        const prefix = clause.slice(0, m.index);
        if (forbidden.test(prefix) || /^(?:钥匙|门|书签|手机|杯子|剑)/.test(clause.slice(m.index! + m[0].length))) continue;
        const kind = kindOf(m[0]);
        if (kind === "turn") {
          if (/(?:已|已经|早已|早就)(?:被)?$/.test(prefix) && m[0] === "翻开") continue;
          if (parts.at(-1)?.kind === "turn") continue;
          if (turns >= 2 || gripped) { gap("仅支持夹纸前连续翻两页。"); continue; }
          turns++;
        }
        if (kind === "pinch") {
          if (gripped) continue;
          gripped = true;
          plan.insert = true;
        }
        if (kind === "release") {
          gripped = false;
          if (total>0 && loss.test(m[0])) {
            uncertainPosition=true;
            gap("滑脱或回落后的纸角位置未知。请按重新夹稳的实帧核对，不能累计两次抽取距离。");
          }
        }
        let distanceCm: number | undefined;
        if (kind === "pull") {
          plan.insert = true;
          if (parts.some(p => p.kind === "pull") && !distance(clause)) continue;
          distanceCm = halfVisible ? 6 - plan.initialExposureCm - total : distance(clause);
          if (!gripped) gap("抽取前没有明确夹紧动作，纸张保持原位。");
          if (!distanceCm || distanceCm<0 || distanceCm + total + plan.initialExposureCm > 12)
            gap("请明确抽取距离，示意纸长 12 厘米，支持厘米、毫米或半张。");
          if (/向下|往下|斜向/.test(clause)) { gap("当前仅支持水平或向上抽取。"); continue; }
          if (/(?:向|往|朝)(?:画面|画|屏幕)?左/.test(clause)) plan.direction = "left";
          if (uncertainPosition || !gripped || !distanceCm || distanceCm<0 || distanceCm + total + plan.initialExposureCm > 12) continue;
          total += distanceCm;
        }
        if (parts.at(-1)?.kind !== kind || kind === "pull") parts.push({ kind, text: clause, distanceCm });
      }
    }
    // A settled page describes a state. Do not add another turn or allocate
    // time to a pause when this beat also contains a real movement.
    if (!parts.length && /已(?:经)?(?:被)?翻开|保持(?:原位|平稳|不动|原状)|维持原状/.test(required.join("，"))) {
      parts.push({ kind: "hold", text: beat.action });
    }
    if (!parts.length) {
      if (beats && required.some(c=>c.trim())) gap(beat.timeRange + " 未识别可演动作，保持上一状态。");
      continue;
    }
    if (parts.length > 1 && beats) gap("同一节拍内的多个动作按出现顺序等分时间。");
    const span = (endSec - startSec) / parts.length;
    parts.forEach((part, i) => plan.steps.push({ ...part, startSec: startSec + i * span, endSec: startSec + (i + 1) * span }));
  }
  if (!plan.steps.length) gap("请在镜头描述或表演单中明确翻页、触纸、夹紧或抽取动作。");
  if (plan.steps.some(s => s.kind === "turn") && !plan.steps.some(s => s.kind === "pinch")) {
    gap("只演示书页绕书脊翻动，未识别手指夹纸动作。");
  }
  if (plan.insert && !plan.steps.some(s => s.kind === "pull" || s.kind === "pinch")) gap("未识别夹取，纸张不移动。");
  return plan;
}

/** Deterministic seek in seconds, including pauses and empty intervals between beats. */
export function sampleContactAction(plan: ContactActionPlan, timeSec: number) {
  const t = Math.max(0, Math.min(plan.durationSec, timeSec));
  let pageAngleDeg = 0, contact = 0, pinch = 0, pullCm = 0;
  const leafAngles: number[] = [];
  let pageContact = 0;
  let active: ContactStep | null = null;
  const ease = (x: number) => x >= 1 ? 1 : x * x * (3 - 2 * x);
  for (const step of plan.steps) {
    if (t < step.startSec) break;
    if (t < step.endSec || t === step.endSec && t === plan.durationSec) active = step;
    const u = (t - step.startSec) / (step.endSec - step.startSec);
    switch (step.kind) {
      case "turn": {
        // Seat the finger pad before lifting. The letter remains independent.
        pageContact = ease(Math.max(0, Math.min(u / 0.12, (1 - u) / 0.12)));
        pageAngleDeg = 180 * ease(Math.max(0, (u - 0.15) / 0.7));
        leafAngles.push(pageAngleDeg);
        break;
      }
      case "touch": contact += (1 - contact) * ease(u); break;
      case "pinch":
        contact += (1 - contact) * ease(u * 2);
        pinch += (1 - pinch) * ease(Math.max(0, 2 * u - 1));
        break;
      case "pull": pullCm += (step.distanceCm ?? 0) * ease(u); break;
      case "release": pinch *= 1 - ease(u * 2); contact *= 1 - ease(u); break;
    }
  }
  const offsetCm = plan.insert ? plan.initialExposureCm + pullCm : 0;
  const lastTurn = plan.steps.filter(s => s.kind === "turn").length;
  const covered = lastTurn > 0 && (leafAngles[lastTurn - 1] ?? 0) < 90;
  const exposureCm = covered ? 0 : offsetCm;
  return { pageAngleDeg, leafAngles, pageContact, contact, pinch, pullCm, offsetCm, exposureCm, active };
}
