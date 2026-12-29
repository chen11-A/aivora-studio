import { GEMINI_OMNI_VIDEO_MODEL } from "../../shared/types/provider";
import { requestedSeconds } from "./plan-duration-note";
import { sampleRisksForShot } from "../../shared/creative-risks";
import { returnedRanges, suggestSample, type SampleOrder } from "../../shared/director-sample";
import type { SampleCoverage } from "../../shared/types/creative-decision";
import { chooseMethod } from "./director-method";
import { performanceBrief } from "./production-performance";
import { audienceReview } from "../../shared/audience-cues";
import { readingHint } from "../../shared/reading-plan";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { BatchGenerationMode, GenerationPlan } from "../../shared/types/jobs";
import type { ProductionSheet, ProductionRow } from "../../shared/types/production-sheet";
import { isSvgPlaceholderPath, isVideoMediaPath, resolveActivePreservedNativeAudio, resolveActiveVisualTake, resolveShotTrimWindow } from "../../shared/media-selection";
import { resolveEffectiveSpeechTake } from "../../shared/speech-selection";
import { describeVideoTier } from "./animatic-timing";
import type { BudgetSummary } from "./budget-policy";

const roles = { first_frame: "首帧", last_frame: "尾帧", character: "角色", scene: "场景", prop: "道具" };

export function productionSheet(
  ws: ProjectWorkspace, shots: Shot[], mode: BatchGenerationMode, plans: GenerationPlan[],
  skipped: Map<string, string>, budget: BudgetSummary, upgrade: boolean, tiers: ReadonlyMap<string, "draft" | "final">,
  coverage: SampleCoverage[] = [],
): ProductionSheet {
  const byShot = new Map(plans.map(plan => [plan.shotId, plan]));
  const names = new Map(ws.assets.map(a => [a.id, a.name]));
  const reviewed = new Map<string, typeof ws.takes>();
  for (const t of ws.takes) {
    if (!t.candidateReview?.verdict) continue;
    const items = reviewed.get(t.shotId) ?? [];
    items.push(t);
    reviewed.set(t.shotId,items);
  }
  const style = ws.project.stylePreset;
  const film = /电影|写实|实拍/.test(style);
  const comic = /漫画|漫剧|动态漫|插画/.test(style);
  const direction = film ? "电影感视频，先核表演与机位" : comic ? "动态漫，优先沿用造型和本地运镜" : "叙事短剧，先核台词时长和连戏";
  const rows = shots.map((shot, index): ProductionRow => {
    const plan = byShot.get(shot.id);
    const visual = resolveActiveVisualTake(shot, ws.takes);
    const usable = visual?.mediaSha256 && !isSvgPlaceholderPath(visual.mediaPath) && !visual.rejected ? visual : null;
    const movie = usable && isVideoMediaPath(usable.mediaPath) ? usable : null;
    const { take, status } = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets);
    const native = shot.audioMode === "native_dialogue";
    const original = resolveActivePreservedNativeAudio(shot, !!take);
    const sound = original?.capturedDialogue ? "已保留原声，随锁定裁窗" : native ? movie?.hasAudio && shot.nativeAudioEnabled !== false ? "原片有音轨，待听审" : "原声待核"
      : take && status.state === "ready" ? "采用配音 v" + take.versionNumber
      : shot.dialogue.trim() || shot.dialogueTurns?.length ? "需补声或复核，仅预演" : "无对白";
    const sec = !native && take?.durationSec ? Math.max(0, Math.min(take.durationSec, shot.speechTrimEndSec ?? take.durationSec)
      - (shot.speechOffsetSec ?? 0)) : null;
    const win = resolveShotTrimWindow(shot);
    const request = plan?.kind === "video" && !plan.flowExportOnly
      ? requestedSeconds(plan.protocol, plan.modelId, plan.lockedInput.durationSec) : null;
    const preserved = original && original.trimOutSec > original.trimInSec
      ? (original.trimOutSec - original.trimInSec) / original.playbackRate : null;
    const audio = "剧情计划 " + shot.durationSec + " 秒 · 画面裁后 " + win.effectiveDurationSec.toFixed(2) +
      " 秒" + (win.freezeTailSec ? "（含定格 " + win.freezeTailSec + " 秒）" : "") +
      " · 声音 " + sound + (sec === null ? "" : " · 有效对白 " + sec.toFixed(2) +
      " 秒" + (sec > win.effectiveDurationSec ? "，超出镜长，需调整" : "")) +
      (preserved !== null ? " · 保声片段 " + preserved.toFixed(2) + " 秒" :
        native && movie?.hasAudio && shot.nativeAudioEnabled !== false ? " · 原声裁窗 " + win.activePlaybackSec.toFixed(2) + " 秒" : "") +
      (request !== null ? " · 视频拟请求 " + request + " 秒" : " · 本轮无视频请求");
    const deps = [ws.scenes.find(scene => scene.id === shot.sceneId)?.title ?? "场次待核"];
    const hint = readingHint(shot);
    if (hint) deps.push(hint);
    deps.push(...audienceReview(shot));
    const technique = shot.performanceSheet?.technique;
    if (technique) deps.push("本镜技法 · " + technique.instruction, "空间复核 · " + technique.spatialCheck);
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
      ? plan.blockingReason || "输入需复核" : "") || (plan && budget.creditsOnly ? "仅赠金模式无法核实实付隔离" : plan && budget.hardFreeze ? "付费已暂停" :
      price !== undefined && budget.remainingCents !== null && price > budget.remainingCents ? "超出可用预算" : "");
    const state = shot.locked ? "locked" : blocked ? "blocked" : local ? "local" : plan ? "available" : "reuse";
    const reason = shot.locked ? "锁镜，不改动" : blocked || (local ? shot.videoPlanMode === "skip" ? "已跳过视频生成"
      : usable ? "沿用本机素材" : "先导入或补图，仅预演" : plan ? "可选，尚未批准"
      : upgrade ? "不在升档范围" : mode === "speech" && !shot.dialogue.trim() ? "无对白" : "无需补齐");
    const source = usable ? (movie ? "视频" : "图片") + " v" + usable.versionNumber +
      (movie ? " · " + describeVideoTier(movie, tiers.get(movie.id)).label : "") : "缺正式画面，仅预演";
    const restricted = !!budget.creditsOnly || budget.hardFreeze || budget.remainingCents === 0 ||
      price !== undefined && budget.remainingCents !== null && price > budget.remainingCents;
    const director = chooseMethod(ws, shot, mode, restricted, upgrade, sec, state === "available");
    if (request !== null && request + 1 / 60 < win.trimOutSec)
      director.conflicts.push("拟请求时长不足以覆盖源片裁出点，请核对裁窗和供应商时长档");
    const performance = performanceBrief(ws.project.id,shot,reviewed.get(shot.id) ?? [],visual);
    if (mode === "video" && !upgrade && performance.sources.length) director.order = false;
    const acknowledged = coverage.filter(c => c.status === "accepted" && c.shotIds.includes(shot.id));
    const risks = sampleRisksForShot(shot, shots[index - 1]);
    director.uncovered = risks.filter(r => !acknowledged.some(c => c.risks.includes(r)));
    if (shot.lipsyncRequired && director.conflicts.some(c => c.includes("口型"))) director.uncovered.push("口型");
    if (director.conflicts.some(c => c.includes("对白") || c.includes("声线"))) director.uncovered.push("声音");
    const { method, alternative } = director;
    const executor = plan ? [plan.providerLabel, plan.modelId, mode === "video" ? "按视频时长估算" :
      mode === "speech" ? "按待发请求估算" : "按图估算"].filter(Boolean).join(" · ") : "无外发";
    return { shotId: shot.id, title: shot.title, locked: !!shot.locked, mode: shot.videoPlanMode, state,
      reason, method, alternative, director, performance, source, audio, executor, dependencies: deps, estimatedCents: price };
  });
  const orders = new Map<string, SampleOrder>();
  for (const row of rows) {
    const order = !!row.director?.order;
    const incomplete = byShot.get(row.shotId)?.modelId === GEMINI_OMNI_VIDEO_MODEL;
    const cents = incomplete || !order ? undefined : row.estimatedCents;
    const skip = row.state === "blocked" ? row.reason :
      order && mode === "video" && row.director?.conflicts.length ? "先处理本镜冲突，再重新选择" :
      order && cents === undefined ? "完整报价未确定，先核单镜费用" :
      row.director?.path === "import" ? "先核本地素材和预算" :
      row.director?.path === "generate" && mode === "video" && row.mode !== "paid_video" ?
        "先确认本镜工艺，再查视频报价" : undefined;
    orders.set(row.shotId, { order, cents, skip });
  }
  const pick = suggestSample(shots, ws, coverage, orders);
  const center = pick && rows[pick.i];
  const sample = pick && center ? {
    shotId: center.shotId, context: pick.context.map(s => s.shot.id), risks: pick.risks, uncovered: pick.unseen,
    order: !pick.order?.skip && !!pick.order?.order,
    reason: pick.order?.skip ||
      (pick.order?.order ? "仅建议准备中心镜，前后镜不随选" : "本轮不新增订单，优先复用、预演和核对来源"),
    estimatedCents: pick.order?.skip ? undefined : pick.cost,
  } : undefined;
  return { returns: returnedRanges(shots, coverage), sample, direction: style + " · " + direction, rows, remainingCents: budget.remainingCents, frozen: budget.hardFreeze || !!budget.creditsOnly };
}
