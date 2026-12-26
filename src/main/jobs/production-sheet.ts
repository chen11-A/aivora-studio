import { audienceReview } from "../../shared/audience-cues";
import { readingHint } from "../../shared/reading-plan";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { BatchGenerationMode, GenerationPlan } from "../../shared/types/jobs";
import type { ProductionSheet, ProductionRow } from "../../shared/types/production-sheet";
import { isSvgPlaceholderPath, isVideoMediaPath, resolveActivePreservedNativeAudio, resolveActiveVisualTake } from "../../shared/media-selection";
import { resolveEffectiveSpeechTake } from "../../shared/speech-selection";
import { describeVideoTier } from "./animatic-timing";
import type { BudgetSummary } from "./budget-policy";

const roles = { first_frame: "首帧", last_frame: "尾帧", character: "角色", scene: "场景", prop: "道具" };

export function productionSheet(
  ws: ProjectWorkspace, shots: Shot[], mode: BatchGenerationMode, plans: GenerationPlan[],
  skipped: Map<string, string>, budget: BudgetSummary, upgrade: boolean, tiers: ReadonlyMap<string, "draft" | "final">,
): ProductionSheet {
  const byShot = new Map(plans.map(plan => [plan.shotId, plan]));
  const names = new Map(ws.assets.map(a => [a.id, a.name]));
  const style = ws.project.stylePreset;
  const film = /电影|写实|实拍/.test(style);
  const comic = /漫画|漫剧|动态漫|插画/.test(style);
  const direction = film ? "电影感视频，先核表演与机位" : comic ? "动态漫，优先沿用造型和本地运镜" : "叙事短剧，先核台词时长和连戏";
  const rows = shots.map((shot): ProductionRow => {
    const plan = byShot.get(shot.id);
    const visual = resolveActiveVisualTake(shot, ws.takes);
    const usable = visual && !isSvgPlaceholderPath(visual.mediaPath) && !visual.rejected ? visual : null;
    const movie = usable && isVideoMediaPath(usable.mediaPath) ? usable : null;
    const { take, status } = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets);
    const native = shot.audioMode === "native_dialogue";
    const original = resolveActivePreservedNativeAudio(shot, !!take);
    const sound = original?.capturedDialogue ? "已保留原声，随锁定裁窗" : native ? movie?.hasAudio ? "原片有音轨，待听审" : "原声待核"
      : take && status.state === "ready" ? "采用配音 v" + take.versionNumber
      : shot.dialogue.trim() ? "需补声或复核，仅预演" : "无对白";
    const sec = !native && take?.durationSec ? Math.max(0, Math.min(take.durationSec, shot.speechTrimEndSec ?? take.durationSec)
      - (shot.speechOffsetSec ?? 0)) : null;
    const audio = shot.durationSec + " 秒 · " + sound + (sec === null ? "" : " · 有效对白 " + sec.toFixed(2) +
      " 秒" + (sec > shot.durationSec ? "，超出镜长，需调整" : ""));
    const deps = [ws.scenes.find(scene => scene.id === shot.sceneId)?.title ?? "场次待核"];
    if (shot.visibleTextConstraint) deps.push(readingHint(shot));
    deps.push(...audienceReview(shot));
    const upstream = plan?.upstreamAdoptedTake;
    if (upstream) deps.push("上镜 " + upstream.shotTitle + (upstream.usedTailAnchor ? " · 尾帧衔接" : " · 连戏参考"));
    for (const id of new Set([...shot.characterAssetIds, ...shot.propAssetIds ?? [], ...shot.requiredRefAssetIds ?? []]))
      deps.push("关联 " + (names.get(id) ?? "缺失素材 " + id));
    plan?.visualInputs?.images.forEach((ref, index) => deps.push(
      "拟传 " + (index + 1) + " · " + roles[ref.role] + " " + ref.label + " " + ref.mediaSha256.slice(0, 10)));
    if (plan?.visualInputs?.video) deps.push("拟传运动参考 " + (plan.lockedInput.referenceVideoMediaSha256 ?? "").slice(0, 10));
    if (shot.spatialBlocking && !plan?.visualInputs?.video) deps.push("沙盘运动仅作本地参照，未传视频");
    if (plan?.kind === "video" && plan.upstreamDurationNote) deps.push(plan.upstreamDurationNote);
    deps.push(...plan?.creativeNotes ?? []);
    if (plan?.outbound?.notice) deps.push(plan.outbound.notice);
    const local = mode === "video" && shot.videoPlanMode !== "paid_video";
    const price = plan?.outbound?.quotedCents;
    const blocked = skipped.get(shot.id) || (plan && (!plan.canRun || plan.skippedStalePerformanceSheet)
      ? plan.blockingReason || "输入需复核" : "") || (plan && budget.hardFreeze ? "付费已暂停" :
      price !== undefined && budget.remainingCents !== null && price > budget.remainingCents ? "超出可用预算" : "");
    const state = shot.locked ? "locked" : blocked ? "blocked" : local ? "local" : plan ? "available" : "reuse";
    const reason = shot.locked ? "锁镜，不改动" : blocked || (local ? shot.videoPlanMode === "skip" ? "已跳过视频生成"
      : usable ? "沿用本机素材" : "先导入或补图，仅预演" : plan ? "可选，尚未批准"
      : upgrade ? "不在升档范围" : mode === "speech" && !shot.dialogue.trim() ? "无对白" : "无需补齐");
    const source = usable ? (movie ? "视频" : "图片") + " v" + usable.versionNumber +
      (movie ? " · " + describeVideoTier(movie, tiers.get(movie.id)).label : "") : "缺正式画面，仅预演";
    const performance = !!shot.performanceSheet || !!shot.dialogue.trim() || !!upstream?.usedTailAnchor;
    const method = shot.locked ? "保留锁定方案" : movie ? "复用实片，先看接缝与原声"
      : usable && (comic || budget.hardFreeze || budget.remainingCents === 0 || !performance)
        ? "本机静帧运镜，保留已有造型" : performance ? "动作或对白镜，先排声画再做表演"
        : film ? "先做机位样片，再决定是否生成视频" : "先用图卡排节奏，确认后补画面";
    const alternative = shot.locked ? "改选需先解锁" : movie ? "可另做候选，不覆盖已采用版"
      : usable ? "表演需要真实运动时改选视频" : "可导入授权素材，网页交接积分待核";
    const executor = plan ? [plan.providerLabel, plan.modelId, mode === "video" ? "按视频时长估算" :
      mode === "speech" ? "按待发请求估算" : "按图估算"].filter(Boolean).join(" · ") : "无外发";
    return { shotId: shot.id, title: shot.title, locked: !!shot.locked, mode: shot.videoPlanMode, state,
      reason, method, alternative, source, audio, executor, dependencies: deps, estimatedCents: price };
  });
  return { direction: style + " · " + direction, rows, remainingCents: budget.remainingCents, frozen: budget.hardFreeze };
}
