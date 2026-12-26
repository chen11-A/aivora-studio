import { publishedUses } from "@shared/delivery-learning";
import { performanceUse } from "@shared/performance-use";
import type { ProjectWorkspace, Take } from "@shared/types/domain";
import type { Draft } from "./techniques";

export function performanceLessonIssue(ws:ProjectWorkspace, take:Take, card:Draft,
  current?:ReturnType<typeof performanceUse>) {
  const review = take.candidateReview?.verdict;
  const reason = review?.viewing?.reason;
  const preference = card.lesson?.kind === "本剧偏好";
  if (reason === "本次表演例外" && (card.role === "正例" || preference || card.lesson?.kind === "模型观察"))
    return "本次例外仅记在原版本，不推荐或迁移为模型与偏好结论。";
  if ((reason === "预算妥协" || reason === "临时占位") &&
      (card.role !== "临时妥协" || card.lesson?.kind !== "导演方法"))
    return "占位和预算折中仅能记录本次临时妥协。";
  const order = review?.viewing?.order ?? [];
  if (preference && (reason !== "主动比选" || order.length !== 2 ||
      new Set(order.map(t => t.hash.toLowerCase())).size !== 2 || !order.some(o => o.takeId === take.id) ||
      !order.every(o => ws.takes.some(t => t.shotId === take.shotId && t.id === o.takeId &&
        t.mediaSha256 === o.hash && !t.rejected))))
    return "记录偏好需作者确认实际比选顺序，且两版仍可核对。";
  const scope = card.candidate?.excerpt;
  const source = card.lesson?.use;
  if (source && (card.role === "正例" || preference)) {
    const release = publishedUses(ws).get(take.shotId);
    if (!release || release.record !== source.record || release.item.takeId !== take.id ||
        release.item.hash !== take.mediaSha256 || release.item.from !== source.from || release.item.to !== source.to)
      return "正式版本已更新，原版观察仅存历史。";
  }
  if (!scope) {
    if (preference || (card.role === "正例" && review?.attempts?.length))
      return "请从已入片的具体动作或停顿起草，不能把整条视频推断为作者偏好。";
    return;
  }
  const row = (current ?? performanceUse(ws)).find(r => r.take === take.id)?.attempts
    .find(e => e.a.id === scope.attempt);
  const a = row?.a;
  if (!row || !a || (scope.property === "停顿" ? a.pauseFrom !== scope.from || a.start !== scope.to :
      a.start !== scope.from || a.end !== scope.to)) return "原动作时窗已变化。";
  if (card.role === "正例" || preference) {
    if (!scope.releaseId || scope.releaseId !== publishedUses(ws).get(take.shotId)?.record)
      return "本次动作缺少匹配的原交付记录，请按最新剪辑重新复盘。";
    if (scope.property === "停顿" ? row.status !== "动作和停顿均入片" :
        !["连续动作入片", "动作和停顿均入片", "动作入片，停顿未完整保留"].includes(row.status))
      return "当前交付未能证明这次完整动作或停顿，请保留为观察。";
    if (card.lesson?.kind === "模型观察" || card.lesson?.reason === "声音")
      return "画面选段只用于本次表演复盘，不能证明模型或混音表现。";
  }
}
