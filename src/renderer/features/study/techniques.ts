import { z } from "zod";
import { resolveShotTrimWindow } from "@shared/media-selection";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";

export const techniques = {
  prop: { label: "交代物件来处", hint: /拿|夹|掀|抽|取|书页|捏|递|接住/,
    condition: "需要看清物件从何处出现，并能看到夹持点",
    counterexample: "物件本就悬空，或画外接触是刻意藏起的悬念",
    technique: "先交代遮挡边，接触后物件才随手移动。保留能看见来源的一角，停稳后再切。" },
  reaction: { label: "落到反应", hint: /惊|愣|沉默|回头|反应|意识到/,
    condition: "观众需要跟人物同时意识到变化", counterexample: "观众应先于人物知道答案",
    technique: "让触发动作先落稳，保留短暂的视线或表情变化，再交给下一镜。" },
  glance: { label: "理清视线", hint: /望|盯|看|对视|目光|视线/,
    condition: "同场角色在稳定轴线两侧", counterexample: "镜中倒影或有意越轴表现失序",
    technique: "先建立双方站位，用视线落点连接反打。左右以当前机位为准，视线高度随站位变化。" },
  animation: { label: "有限动画", hint: /漫画|停格|凝视|静止|定格/,
    condition: "动作可由前后关键姿态读懂", counterexample: "必须连续看清手和物件的接触过程",
    technique: "用起势、受力和停留三个关键姿态传递变化，固定背景，保留主要运动的因果。" },
  sound: { label: "声音视点", hint: /听|响|耳|敲|声|铃/,
    condition: "已锁定的声音先于角色反应出现", counterexample: "声源必须先出画或原声尚未确定",
    technique: "让镜内人物对准既有声响时刻停顿或转头，稍后再交代声源。保持原音轨。" },
} as const;
export type Purpose = keyof typeof techniques;
export const purposes = Object.keys(techniques) as Purpose[];
const sentence = z.string().trim().min(1).max(360);
export const Lessons = z.object({
  actionRule: z.enum(["contact", "page", "exchange", "draw"]).optional(),
  kind: z.enum(["导演方法", "本剧偏好", "作品事实", "模型观察"]),
  scope: z.enum(["作品", "分集", "本镜"]),
  episode: z.string(), shot: z.string(), scene: z.string().optional(),
  reason: z.enum(["未归因", "动作", "接缝", "遮挡", "声音", "输入或交接", "预算妥协", "临时占位"]),
  scale: z.string(), move: z.string(), props: z.array(z.string()), people: z.array(z.string()),
  blocking: z.boolean(), minutes: z.number().min(0).max(60000).optional(),
  expires: z.string().datetime().optional(),
  use: z.object({ record: z.string(), from: z.number(), to: z.number(), rate: z.number(), start: z.number(),
    end: z.number(), freeze: z.number() }).optional(),
  task: z.object({ id: z.string(), model: z.string(), protocol: z.string(), input: z.string(),
    mode: z.string(), receipt: z.boolean() }).optional(),
}).strict();
export type Lesson = z.infer<typeof Lessons>;
const CardSchema = z.object({
  lesson: Lessons.optional(),
  id: z.string().uuid(), parent: z.string().uuid().optional(), created: z.string().datetime(),
  purpose: z.enum(["prop", "reaction", "glance", "animation", "sound"]),
  note: z.object({ id: z.string().uuid(), revision: z.string().uuid() }).optional(),
  candidate: z.object({ id: z.string(), hash: z.string(), revision: z.number().int(), failed: z.boolean(),
    excerpt: z.object({ attempt:z.string(), property:z.enum(["动作","停顿"]), from:z.number(), to:z.number(),
      releaseId:z.string().optional() }).optional(),
  }).optional(),
  source: z.enum(["本剧复盘", "公开复盘", "本机拉片", "原创练习"]),
  role: z.enum(["正例", "反例", "临时妥协", "尚待验证"]),
  evidence: sentence, observation: sentence, technique: sentence, condition: sentence, counterexample: sentence,
  enabled: z.boolean(), retiredAt: z.string().datetime().optional(),
}).strict();
const HoldoutRecord = z.object({
  cardId: z.string().uuid(), shotId: z.string(), sceneId: z.string(), episodeId: z.string(),
  at: z.string().datetime(), shotVersion: z.string(), baseCardId: z.string().optional(),
  result: z.enum(["原方案", "新方法", "均不适用", "证据不足"]), reason: sentence,
}).strict();
export type Holdout = z.infer<typeof HoldoutRecord>;
export const Notebook = z.object({
  holdouts: z.array(HoldoutRecord).max(250).optional(),
  cards: z.array(CardSchema).max(250),
  changes: z.array(z.object({ id: z.string(), at: z.string(), event: z.string().max(32) })).max(1000),
});
export type Book = z.infer<typeof Notebook>;
export type Card = z.infer<typeof CardSchema>;
export type Draft = Omit<Card, "enabled" | "id" | "created" | "retiredAt">;
export function draftFor(purpose: Purpose): Draft {
  const { technique, condition, counterexample } = techniques[purpose];
  return { purpose, source: "原创练习", role: "尚待验证", evidence: "本地原创方法 · " + techniques[purpose].label,
    observation: "", technique, condition, counterexample };
}

export function reusable(card: Pick<Card, "role" | "candidate" | "lesson" | "retiredAt">, now = Date.now()) {
  const l = card.lesson;
  return card.role === "正例" && !card.retiredAt && !card.candidate?.failed &&
    (!l || (l.kind === "导演方法" && l.reason !== "临时占位" && l.reason !== "预算妥协" &&
      (!l.expires || Date.parse(l.expires) > now)));
}

// Check all ancestors even when only the latest revision appears in recommendations.
// An old, expired or withdrawn source may not come back through its descendants.
export function lineageIssue(book: Book, card: Draft, now = Date.now()) {
  let cursor: Draft & {retiredAt?: string} = card;
  const seen = new Set<string>();
  while (true) {
    if (cursor.retiredAt) return "来源版本已撤回";
    if (cursor.lesson?.expires && Date.parse(cursor.lesson.expires) <= now) return "来源或本版已到期";
    if (card.role !== "临时妥协" && (cursor.role === "临时妥协" ||
      cursor.lesson?.reason === "临时占位" || cursor.lesson?.reason === "预算妥协")) return "临时或折中方案不得修订成偏好或正例";
    if (!cursor.parent) return;
    if (seen.has(cursor.parent)) return "修订来源重复";
    seen.add(cursor.parent);
    const parent = book.cards.find(b => b.id === cursor.parent);
    if (!parent || parent.source !== card.source || parent.purpose !== card.purpose ||
        parent.note?.id !== card.note?.id || parent.note?.revision !== card.note?.revision ||
        parent.candidate?.id !== card.candidate?.id || parent.candidate?.hash !== card.candidate?.hash ||
        parent.candidate?.revision !== card.candidate?.revision ||
        JSON.stringify(parent.candidate?.excerpt) !== JSON.stringify(card.candidate?.excerpt))
      return "原版本已删除或证据不一致";
    cursor = parent;
  }
}

export function nextBook(book: Book, card: Card, action: "保存" | "停用" | "启用" | "撤回" | "删除"): Book {
  if (action === "启用" || action === "保存") {
    const issue = lineageIssue(book, card);
    if (issue) throw new Error(issue);
  }
  if (action === "启用" && !reusable(card)) throw new Error("仅可启用已核对的正例。");
  const now = new Date().toISOString();
  const next = action === "保存" ? [{ ...card, enabled: false }, ...book.cards] :
    action === "删除" ? book.cards.filter(c => c.id !== card.id) :
    book.cards.map(c => c.id === card.id ? { ...c, enabled: action === "启用",
      retiredAt: action === "撤回" ? now : c.retiredAt } : c);
  const holdouts = action === "删除" ? book.holdouts?.filter(h => h.cardId !== card.id && h.baseCardId !== card.id) : book.holdouts;
  return Notebook.parse({ cards: next, holdouts, changes: [{id: card.id, event: action, at: now}, ...book.changes].slice(0, 1000) });
}

export function inspiration(book: Book, purpose: Purpose) {
  const matching = book.cards.filter(c => !lineageIssue(book, c) && c.purpose === purpose);
  return { example: matching.find(c => c.enabled && reusable(c)), warning: matching.find(c => c.role === "反例") };
}

export function lens(ws: ProjectWorkspace, shot: Shot) {
  const names = (ids: string[]) => ids.map(id => ws.assets.find(a => a.id === id)?.name).filter(Boolean).join("、");
  const block = shot.spatialBlocking;
  const win = resolveShotTrimWindow(shot);
  const people = names(shot.characterAssetIds);
  const props = names(shot.propAssetIds ?? []);
  const identity = [people && "主体为" + people, props && "物件为" + props, shot.scale + "，" + shot.cameraMove].filter(Boolean).join("。");
  return { identity, win, camera: block ?
    "本镜机位 " + block.cameraStart.position.join(" / ") + " → " + block.cameraEnd.position.join(" / ") +
      "，视场 " + block.cameraStart.fovDeg + "°，预演角色 " + block.actors.length + " 位。请在空间舞台复核遮挡。" :
    "未绑定三维调度。接触点和出画位置仍需核对。", people, props };
}

export function revisionStamp(ws: ProjectWorkspace, shot: Shot) {
  return JSON.stringify([ws.project.id, ws.dirPath, { ...shot, updatedAt: undefined }, lens(ws, shot).identity,
    ws.scenes.find(s => s.id === shot.sceneId), ws.episodes.find(e => e.id === shot.episodeId)?.subtitleCutDigest]);
}
