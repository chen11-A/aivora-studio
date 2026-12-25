import type { ShotPerformanceSheet } from "./types/performance-sheet";
import { hasNoVisiblePeople, resolveVisualFocus } from "./shot-focus";

type Sheet = Pick<ShotPerformanceSheet, "intent" | "openingState" | "beats" | "keepConstraints" | "endingState">;
const actions = [
  { label: "抽取", pattern: /抽出|抽走|抽离|抽取|抽(?=信|纸|卡)/g },
  { label: "打开", pattern: /打开|推开|开启|开(?=门|窗|盒)/g },
  { label: "关闭", pattern: /关上|关闭|合上|关(?=门|窗|盒)/g },
  { label: "放下", pattern: /放下|搁下|放置/g },
  { label: "拿起", pattern: /拿起|拾起|捡起/g },
];
const negate = /(?:不|不能|不可|不要|禁止|严禁|勿|别|未|没有|不得)(?:再|要|去|将|把|让|使)?$/;

/** Conservative, explainable checks; absence of a detected conflict is not semantic verification. */
export function performanceContractConflict(visualPrompt: string, sheet: Sheet | null, negativePrompt = "", compiledPrompt = ""): string | null {
  const sheetText = sheet ? [sheet.intent, sheet.openingState, ...sheet.beats.map(b => b.action), ...sheet.keepConstraints, sheet.endingState].join("。") : "";
  if ((resolveVisualFocus(visualPrompt) === "hand" || hasNoVisiblePeople(visualPrompt) || /不露脸|不露面部/.test(visualPrompt)) && sheetText) {
    const positive = sheetText.replace(/(?:不|不要|禁止|勿)(?:出现|露出|显示|拍摄)?(?:眼神|眼睛|双眼|面部|五官|肩颈|额发|双唇)/g, "");
    if (/眼神|眼睛|双眼|面部|五官|肩颈|额发|双唇/.test(positive)) return "画面限定手部或无人，但表演单要求眼神、面部或身体表演；请修改后重试。";
  }
  const combined = [visualPrompt, sheetText, compiledPrompt].filter(Boolean).join("。 ");
  const noFace = /不露脸|不露面部|只拍手|仅拍手/.test(visualPrompt);
  if (noFace && /(?:对焦|焦点)(?:.{0,8})(?:眼睛|双眼|眼眸)/.test(visualPrompt)) return "画面限制不露脸，却要求对焦眼睛；请明确画面主体。";
  if (/(?:没有|未|不曾)(?:碰到|接触|触碰).{0,20}(?:已经|已被).{0,12}(?:夹起|握住|抓住)/.test(combined)) return "接触状态同时为未接触和已经夹住，请明确动作时序。";
  for (const { label, pattern } of actions) {
    const temporal = /(?:先[^。；;]{0,15}(?:不|未)[^。；;]{0,25}(?:随后|然后|再)|前[^。；;]{0,8}(?:不|未)[^。；;]{0,25}后[^。；;]{0,8})/;
    const text = temporal.test(visualPrompt) ? combined.split(visualPrompt).join("") : combined;
    const events: Array<{ negative: boolean; object: string; all: boolean }> = [];
    for (const match of text.matchAll(pattern)) {
      const before = text.slice(Math.max(0, match.index! - 14), match.index!).split(/[，。；;\n]/).at(-1) ?? "";
      const after = text.slice(match.index! + match[0].length, match.index! + match[0].length + 12).split(/[，。；;\n]/)[0] ?? "";
      const nearby = `${before}${match[0]}${after}`, obj = nearby.match(/书签|信纸|信角|信|纸|门|窗|盒/)?.[0] ?? "";
      events.push({ negative: negate.test(before) || /(?:不|不能|不可|不要|禁止|严禁|勿|别|不得).{0,10}$/.test(before), object: /^(信纸|信角|信|纸)$/.test(obj) ? "信纸" : obj, all: /全部|完全|整张|整个/.test(nearby) });
    }
    if (negativePrompt && new RegExp(pattern.source).test(negativePrompt)) events.push({ negative: true, object: "", all: false });
    if (events.some(n => n.negative && events.some(p => !p.negative && (!n.object || !p.object || n.object === p.object) && (!n.all || p.all)))) return `「${label}」同时被要求和禁止；请核对对象与时间顺序后修改。`;
  }
  return null;
}
