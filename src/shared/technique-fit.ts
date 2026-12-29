import type { Shot } from "./types/domain";

/** Suggest review from explicit text only. No inference about the footage or a character's identity. */
export const propRules = {
  contact: "一般接触取物",
  page: "书页夹层取物",
  exchange: "换手或递接",
  draw: "出鞘或抽刀",
} as const;
export type PropRule = keyof typeof propRules;
export type FitSource = {
  purpose: string; condition?: string; technique?: string;
  lesson?: { actionRule?: PropRule; episode: string; props: string[]; scope?: string; shot?: string;
    expires?: string; kind?: string; reason?: string };
};

export function sourceIssue(card: FitSource, shot: Shot, now = Date.now()) {
  const l = card.lesson;
  if (!l) return;
  if (l.expires && !(Date.parse(l.expires) > now)) return "这条技法已过期，请重新复盘。";
  if (l.kind && l.kind !== "导演方法" || l.reason === "临时占位" || l.reason === "预算妥协")
    return "仅可迁移有效的导演方法。";
  if (l.scope === "本镜" && (shot.id !== l.shot || shot.episodeId !== l.episode) ||
      l.scope === "分集" && shot.episodeId !== l.episode) return "此镜不在原技法适用范围内。";
}

function mentions(text: string, pattern: RegExp) {
  return text.split(/[。，、；！？,.!\n]/u).some(part => {
    for (const hit of part.matchAll(new RegExp(pattern.source, "gu"))) {
      if (!/(?:禁止|不许|不要|不得|避免|无须|不能|不可|不|未|没有|并非)(?:再|继续|发生|出现|让|做|在|使|其|将)?$/u.test(part.slice(0, hit.index).trim())) return true;
    }
    return false;
  });
}
const exchange = /换手|倒手|转交|递给|递到|接过|交给|交到|递接|左手.{0,5}[递换交转].{0,3}右手|右手.{0,5}[递换交转].{0,3}左手/u;
const draw = /拔[出起]?刀|抽[出起]?刀|出鞘|刀鞘|剑鞘|拔剑/u;
const page = /夹页|书页|书缝|页缝|书脊|从书.{0,5}抽|纸角|书中夹/u;
export function inferredRule(method: string): PropRule {
  if (mentions(method, exchange)) return "exchange";
  if (mentions(method, draw)) return "draw";
  if (mentions(method, page)) return "page";
  return "contact";
}

export function mismatch(card: FitSource, shot: Shot, addition = ""): string | undefined {
  if (card.purpose !== "prop") return;
  const sheet = shot.performanceSheet;
  const required = [shot.title, shot.visualPrompt, sheet?.intent, sheet?.openingState, sheet?.endingState,
    ...sheet?.beats.map(b => b.action) ?? [], addition].filter(Boolean).join("。");
  if (mentions(required, /悬浮|浮空|悬空自|凌空飞|自行飘|魔法.{0,5}浮|隔空取物|无需触碰|不接触就/u))
    return "出现悬浮或无接触动作，不能套用必须夹持的取物技法。";
  const rule = card.lesson?.actionRule ?? inferredRule([card.condition, card.technique].join("。"));
  const target = inferredRule(required);
  if (rule !== target) return "当前文字更接近“" + propRules[target] + "”，请核对“" + propRules[rule] + "”是否适用并单独修订。";
  const origin = card.lesson;
  if (/玉佩|信物|吊坠/u.test(required) && origin?.episode !== shot.episodeId &&
      (!origin || origin.props.length !== 1 || shot.propAssetIds?.length !== 1 || origin.props[0] !== shot.propAssetIds[0])) {
    return "跨集信物缺少唯一相同的道具编号，先核对持有人和具体版本，不能只按名称套用。";
  }
  return;
}

export function repeatsEvidence(
  card: { source?: string; observation?: string; evidence?: string; technique?: string; condition?: string; counterexample?: string },
  instruction: string,
  privateNotes: string[] = [],
) {
  if (card.source !== "本机拉片" && card.source !== "公开复盘") return false;
  const plain = (value: string) => value.normalize("NFKC").replace(/[\p{P}\s]/gu, "").toLowerCase();
  const target = plain(instruction);
  return [card.observation, card.evidence, card.technique, card.condition, card.counterexample, ...privateNotes].some(line => {
    const src = plain(line ?? "");
    return !!src && (src === target || (src.length >= 8 && target.includes(src)));
  });
}
