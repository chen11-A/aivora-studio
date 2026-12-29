import { readSampleCoverage } from "../storage/creative-decisions";
import { batchSampleProblem } from "./sample-approval";
import { evaluateEpisodeScriptSyncStatus } from "../../shared/script-sync";
import { loadLatestVisualSpecs } from "../storage/visual-spec-store";
import { getProjectBudgetSummary } from "./budget-policy";
import { productionSheet } from "./production-sheet";
import { randomUUID } from "node:crypto";
import {
  evaluateShotSpeechStatus,
  evaluateShotVisualStatus,
  isSvgPlaceholderPath,
  isVideoMediaPath,
  resolveActiveVisualTake,
} from "../../shared/media-selection";
import type {
  BatchGenerationMode,
  BatchGenerationPlan,
  BatchProgressSnapshot,
  GenerationPlan,
} from "../../shared/types/jobs";
import { isDraftVideoTake } from "./animatic-timing";
import { buildBatchVideoTopologicalGraph } from "./batch-dag";
import type { ProjectStore } from "../storage/project-store";
import type { GenerationJobQueue } from "./job-queue";
import { formatPlanDriftPauseMessage, PlanDriftError } from "./plan-drift";

const BATCH_CONCURRENCY = 2;

/**
 * Incremental episode batch scheduler:
 * - Only queues missing or stale ("待更新") shots, skipping already-ready shots (or when `onlyUpgradeDrafts` is set, only queues adopted draft shots to upgrade to final HD!).
 * - Executes through `GenerationJobQueue.confirmAndRun` with max concurrency = 2 to avoid 429s.
 * - `pause(projectId)` immediately halts dispatching queued shots while allowing already-sent
 *   in-flight requests to finish safely without risking duplicate charges.
 * - If a queued shot's prompt/first-frame/duration/voice changed after confirmation, pauses ONLY
 *   that shot with an explicit explanation and lets unaffected shots continue uninterrupted.
 */
export class BatchJobScheduler {
  private readonly snapshots = new Map<string, BatchProgressSnapshot>();
  private readonly pausedProjects = new Set<string>();
  private readonly preparedPlans = new Map<string, { plan: BatchGenerationPlan; expiresAt: number }>();

  constructor(
    private readonly projects: ProjectStore,
    private readonly jobQueue: GenerationJobQueue,
  ) {}

  getProgress(projectId: string): BatchProgressSnapshot | null {
    return this.snapshots.get(projectId) ?? null;
  }

  pause(projectId: string): { ok: boolean; message: string } {
    const snap = this.snapshots.get(projectId);
    if (!snap || !snap.running) {
      return { ok: false, message: "当前没有正在派发的批量任务" };
    }
    this.pausedProjects.add(projectId);
    snap.paused = true;
    for (const item of snap.items) {
      if (item.status === "queued") {
        item.status = "paused";
        item.message = "已暂停派发（未发送外部请求）";
        snap.pausedCount = (snap.pausedCount ?? 0) + 1;
      }
    }
    return {
      ok: true,
      message: "已停止派发后续未发请求；已发出的请求可能产生费用，请按原单核对结果。",
    };
  }

  prepareBatchPlan(input: {
    projectId: string;
    episodeId: string;
    mode: BatchGenerationMode;
    qualityTier?: "draft" | "final";
    onlyUpgradeDrafts?: boolean;
    shotIds?: string[];
    forceCandidates?: boolean;
  }): BatchGenerationPlan {
    if (!["speech", "image", "video"].includes(input.mode) ||
        (input.qualityTier !== undefined && !["draft", "final"].includes(input.qualityTier)) ||
        (input.onlyUpgradeDrafts !== undefined && typeof input.onlyUpgradeDrafts !== "boolean") ||
        (input.forceCandidates !== undefined && typeof input.forceCandidates !== "boolean"))
      throw new Error("批量生成范围或画质无效");
    const inspectOnly = input.shotIds === undefined;
    const ws = this.projects.openProject(input.projectId);
    if (!ws.episodes.some(ep => ep.id === input.episodeId)) throw new Error("分集已失效，请重新选择");
    const budget = this.projects.withProjectDb(input.projectId, db => getProjectBudgetSummary(db, input.projectId));
    const skipped = new Map<string, string>();
    const tiers = new Map<string, "draft" | "final">();
    if (ws.takes.some(t => t.kind === "video" && t.jobId)) this.projects.withProjectDb(input.projectId, db => {
      const rows = db.all<{ id: string; provider_snapshot: string }>(
        `SELECT t.id, j.provider_snapshot FROM shots s JOIN takes t ON t.id=s.selected_video_take_id AND t.shot_id=s.id
         JOIN jobs j ON j.id=t.job_id AND j.shot_id=t.shot_id AND j.kind=t.kind
         WHERE j.project_id=? AND s.episode_id=? AND t.kind='video' AND j.status='succeeded'`,
        input.projectId, input.episodeId);
      for (const row of rows) {
        try {
          const tier = JSON.parse(row.provider_snapshot)?.requestedVideoTier;
          if (tier === "draft" || tier === "final") tiers.set(row.id, tier);
        } catch { /* Missing evidence cannot authorize an upgrade. */ }
      }
    });
    const pendingRows = this.projects.withProjectDb(input.projectId, (db) => db.all<{ input_sha256: string; status: string }>("SELECT input_sha256, status FROM jobs WHERE project_id = ? AND status IN ('running', 'unknown')", input.projectId));
    const pendingByHash = new Map<string, string>();
    for (const row of pendingRows) if (!pendingByHash.has(row.input_sha256) || row.status === "unknown") pendingByHash.set(row.input_sha256, row.status);
    const allEpisodeShots = ws.shots
      .filter((s) => s.episodeId === input.episodeId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    const shotsById = new Map(allEpisodeShots.map(shot => [shot.id, shot]));
    const previous = new Map(allEpisodeShots.slice(1).map((shot, i) => [shot.id, allEpisodeShots[i]!]));
    const workspaceSnapshot: import("./batch-workspace").BatchWorkspace = {
      workspace: ws, shotsById, pendingByHash, previous, inspectOnly,
      scriptSync: evaluateEpisodeScriptSyncStatus(ws, input.episodeId),
      assetNames: new Map(ws.assets.map(a => [a.id, a.name])),
      visualSpecs: input.mode === "speech" ? undefined :
        this.projects.withProjectDb(input.projectId, db => loadLatestVisualSpecs(db, input.projectId)),
    };
    if (input.shotIds !== undefined && (!Array.isArray(input.shotIds) || !input.shotIds.length || new Set(input.shotIds).size !== input.shotIds.length || input.shotIds.some((id) => typeof id !== "string" || !shotsById.has(id)))) throw new Error("所选镜头为空、重复或不属于当前分集");
    if (input.forceCandidates && (!input.shotIds || input.mode === "speech")) throw new Error("生成新候选必须明确选择目标画面镜头");
    const selection = input.shotIds && new Set(input.shotIds);
    const epShots = selection ? allEpisodeShots.filter(shot => selection.has(shot.id)) : allEpisodeShots;

    const effectiveTier: "draft" | "final" | undefined =
      input.mode === "video" ? (input.onlyUpgradeDrafts ? "final" : input.qualityTier) : undefined;

    const plans: GenerationPlan[] = [];
    const blockedUnconfirmedSpeakerShots: Array<{ shotId: string; shotTitle: string; reason: string }> = [];
    let skippedReadyCount = 0;
    let skippedLockedCount = 0;
    let stillMotionSkippedCount = 0;
    let draftUpgradeCandidateCount = 0;
    const paidVideoShotsInEpisode = allEpisodeShots.filter((s) => s.videoPlanMode === "paid_video").length;

    for (const shot of epShots) {
      if (shot.locked) {
        skippedLockedCount += 1;
        continue;
      }
      if (input.mode === "speech") {
        if (shot.audioMode === "native_dialogue" || !shot.dialogue.trim()) {
          skippedReadyCount += 1;
          continue;
        }
        const speechStatus = evaluateShotSpeechStatus(shot, ws.takes, ws.assets);
        if (speechStatus.state === "none" || speechStatus.state === "ready") {
          skippedReadyCount += 1;
          continue;
        }
        if (!shot.dialogueTurns?.length && (shot.speakerStatus === "unconfirmed" || !shot.speaker.trim())) {
          blockedUnconfirmedSpeakerShots.push({
            shotId: shot.id,
            shotTitle: shot.title,
            reason:
              shot.speakerStatus === "unconfirmed"
                ? "说话人待确认（严禁错声线扣费）"
                : "有台词但未指定说话人",
          });
          continue;
        }
      } else if (input.mode === "image") {
        const active = resolveActiveVisualTake(shot, ws.takes);
        const freshness = evaluateShotVisualStatus(shot, ws.takes, ws.assets);
        const isPlaceholder = active ? isSvgPlaceholderPath(active.mediaPath) : true;
        if (!input.forceCandidates && active && !isPlaceholder && freshness.state === "ready") {
          skippedReadyCount += 1;
          continue;
        }
      } else {
        if (shot.videoPlanMode !== "paid_video") {
          stillMotionSkippedCount += 1;
          continue;
        }
        const active = resolveActiveVisualTake(shot, ws.takes);
        const freshness = evaluateShotVisualStatus(shot, ws.takes, ws.assets);
        const hasRealVideo = Boolean(active && isVideoMediaPath(active.mediaPath));
        const activeIsDraft = hasRealVideo && isDraftVideoTake(active, active ? tiers.get(active.id) : undefined);
        if (activeIsDraft) draftUpgradeCandidateCount += 1;

        if (input.onlyUpgradeDrafts) {
          if (!activeIsDraft) {
            skippedReadyCount += 1;
            continue;
          }
        } else if (!input.forceCandidates && hasRealVideo && freshness.state === "ready") {
          skippedReadyCount += 1;
          continue;
        }
      }

      try {
        const plan = this.jobQueue.preparePlan({
          projectId: input.projectId,
          shotId: shot.id,
          kind: input.mode,
          qualityTier: effectiveTier,
        }, workspaceSnapshot);
        const problem = batchSampleProblem(ws, shot, workspaceSnapshot.decisions?.samples ?? []);
        if (problem) {
          skipped.set(shot.id, problem);
          continue;
        }
        if (plan.priorSucceededJobId) {
          const old = ws.takes.find(t => t.shotId === shot.id && t.jobId === plan.priorSucceededJobId);
          skipped.set(shot.id, "已有相同视频成功记录 " + (old ? "V" + old.versionNumber : plan.priorSucceededJobId) +
            "，请查看候选。确需重做时请单镜确认费用。");
          continue;
        }
        plans.push(plan);
      } catch (error) {
        skipped.set(shot.id, error instanceof Error ? error.message : "缺少制作依据，请检查本镜。");
      }
    }

    for (const item of blockedUnconfirmedSpeakerShots) skipped.set(item.shotId, item.reason);
    const sheet = productionSheet(ws, epShots, input.mode, plans, skipped, budget, !!input.onlyUpgradeDrafts, tiers,
      workspaceSnapshot.decisions?.samples ?? (inspectOnly ? this.projects.withProjectDb(input.projectId,
        db => readSampleCoverage(db, ws, input.episodeId)) : []));
    const staleSheets = plans.filter(p => p.skippedStalePerformanceSheet);
    const firstBlocking = plans.find((p) => !p.canRun)?.blockingReason ?? null;
    const runnable = plans.filter((p) => p.canRun);
    const firstPlan = plans[0];
    const mixed = plans.some(p => p.modelId !== firstPlan?.modelId || p.providerLabel !== firstPlan?.providerLabel);
    const configuredDisplay = mixed ? { providerLabel: "逐镜指定，见下方", modelId: "" } : firstPlan
      ? { providerLabel: firstPlan.providerLabel, modelId: firstPlan.modelId }
      : this.jobQueue.getConfiguredRoutingDisplay(input.mode);

    const allLocked = skippedLockedCount > 0 && skippedLockedCount === epShots.length;
    let blockingReason: string | null = null;
    if (staleSheets.length) {
      blockingReason = `表演单待复核：${staleSheets.map(p => p.shotTitle).join("、")}。请先在分镜确认沿用、清除旧单，或仅选择其他镜头。`;
    } else if (plans.length === 0) {
      if (allLocked) {
        blockingReason = `所选 ${skippedLockedCount} 个镜头均已单镜锁定，批量任务已自动跳过；如需重拍请先解锁。`;
      } else if (input.mode === "speech" && blockedUnconfirmedSpeakerShots.length > 0) {
        blockingReason = `已拦截 ${blockedUnconfirmedSpeakerShots.length} 个「待确认说话人」镜头，严禁拿错声线扣费；请先在分镜右侧确认说话人后再批量配音。`;
      } else if (skipped.size) {
        blockingReason = [...skipped.values()][0]!;
      } else if (input.mode === "video" && input.onlyUpgradeDrafts) {
        blockingReason = "当前分集时间轴上没有已采用的低清样片（draft）镜头，无需升档重渲。";
      } else if (input.mode === "video" && stillMotionSkippedCount > 0 && paidVideoShotsInEpisode === 0) {
        blockingReason = `本集 ${epShots.length} 个剪辑镜头均标记为静帧推拉/跳过，无需发起付费视频生成。`;
      } else {
        const lockedSuffix = skippedLockedCount > 0 ? `（另有 ${skippedLockedCount} 镜已锁定跳过）` : "";
        blockingReason =
          input.mode === "speech"
            ? `当前分集所有已确认说话人的台词镜头均已有最新配音，无需补齐。${lockedSuffix}`
            : input.mode === "image"
              ? `当前分集所有镜头均已有最新首帧图，无需补齐。${lockedSuffix}`
              : `当前分集所有需付费动态镜头均已有最新视频，无需补齐。${lockedSuffix}`;
      }
    } else if (input.forceCandidates && epShots.some((shot) => !shot.locked && (input.mode === "image" ? !shot.selectedImageTakeId : !shot.selectedVideoTakeId))) {
      blockingReason = "所选镜头需已有采用版本，才能保证生成结果只作为候选；请先检查镜头。";
    } else if (input.shotIds && runnable.length !== input.shotIds.length) {
      blockingReason = firstBlocking ?? "所选镜头中有未满足条件项，请调整选择后重新确认。";
    } else if (runnable.length === 0) {
      blockingReason = firstBlocking ?? "请先在「模型中心」配置对应环节的模型路由与密钥。";
    }

    const cost = runnable.reduce((sum, p) => sum + (p.outbound?.quotedCents ?? 0), 0);
    if (!inspectOnly && !allLocked) {
      if (skipped.size) blockingReason = [...skipped.values()][0]!;
      else if (skippedLockedCount) blockingReason = "所选镜头中有锁镜，请重新选镜。";
      else if (budget.hardFreeze) blockingReason = "已暂停付费，未发送。";
      else if (budget.remainingCents !== null && cost > budget.remainingCents)
        blockingReason = "所选镜头的预估合计超过可用预算，请减少选择。";
    }
    const estimatedTotalSec = Math.ceil(
      runnable.reduce((sum, p) => sum + p.estimatedSec, 0) / BATCH_CONCURRENCY,
    );

    const batchPlan: BatchGenerationPlan = {
      sheet, inspectOnly,
      batchId: `bat_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
      projectId: input.projectId,
      episodeId: input.episodeId,
      mode: input.mode,
      qualityTier: effectiveTier,
      onlyUpgradeDrafts: Boolean(input.onlyUpgradeDrafts),
      draftUpgradeCandidateCount,
      totalShotsInEpisode: allEpisodeShots.length,
      paidVideoShotsInEpisode,
      stillMotionSkippedCount,
      blockedUnconfirmedSpeakerShots,
      skippedReadyCount,
      pendingShotsCount: plans.length,
      plans: runnable,
      providerLabel: configuredDisplay.providerLabel,
      modelId: configuredDisplay.modelId,
      estimatedTotalSec,
      canRun: !inspectOnly && blockingReason === null && runnable.length > 0,
      blockingReason,
      ...(input.shotIds ? { selectedShotIds: [...input.shotIds], forceCandidates: Boolean(input.forceCandidates) } : {}),
    };
    if (inspectOnly) return batchPlan;
    this.preparedPlans.set(batchPlan.batchId, { plan: structuredClone(batchPlan), expiresAt: Date.now() + 15 * 60_000 });
    if (this.preparedPlans.size > 100) this.preparedPlans.delete(this.preparedPlans.keys().next().value!);
    return batchPlan;
  }

  startBatchRun(batchPlan: BatchGenerationPlan): BatchProgressSnapshot {
    const prepared = this.preparedPlans.get(batchPlan.batchId);
    if (!prepared || prepared.expiresAt <= Date.now() || JSON.stringify(prepared.plan) !== JSON.stringify(batchPlan)) throw new Error("批量计划已过期或内容变化，请重新准备并确认。");
    if (!batchPlan.canRun || batchPlan.plans.length === 0) {
      throw new Error(batchPlan.blockingReason || "当前没有可提交的批量镜头");
    }
    const existing = this.snapshots.get(batchPlan.projectId);
    if (existing?.running) {
      throw new Error("当前作品已有批量生成正在运行中，请先等待完成或暂停。");
    }
    this.preparedPlans.delete(batchPlan.batchId);
    batchPlan = prepared.plan;

    this.pausedProjects.delete(batchPlan.projectId);
    const snapshot: BatchProgressSnapshot = {
      batchId: batchPlan.batchId,
      projectId: batchPlan.projectId,
      mode: batchPlan.mode,
      running: true,
      paused: false,
      completedCount: 0,
      failedCount: 0,
      unknownCount: 0,
      pausedCount: 0,
      totalCount: batchPlan.plans.length,
      items: batchPlan.plans.map((p) => ({
        shotId: p.shotId,
        shotTitle: p.shotTitle,
        status: "queued",
        message: "排队等待派发",
      })),
    };
    this.snapshots.set(batchPlan.projectId, snapshot);

    void this.runWorkers(batchPlan, snapshot);
    return structuredClone(snapshot);
  }

  private async runWorkers(
    batchPlan: BatchGenerationPlan,
    snapshot: BatchProgressSnapshot,
  ): Promise<void> {
    const planByShotId = new Map(batchPlan.plans.map((p) => [p.shotId, p]));
    const itemByShotId = new Map(snapshot.items.map((it) => [it.shotId, it]));
    const ws0 = this.projects.openProject(batchPlan.projectId);
    const dag =
      batchPlan.mode === "video"
        ? buildBatchVideoTopologicalGraph(ws0, batchPlan.plans)
        : {
            predecessorByShotId: new Map<string, string>(),
            dependentsByShotId: new Map<string, string[]>(),
            rootShotIds: batchPlan.plans.map((p) => p.shotId),
          };

    for (const [depId, predId] of dag.predecessorByShotId.entries()) {
      const depItem = itemByShotId.get(depId);
      const predPlan = planByShotId.get(predId);
      if (depItem && depItem.status === "queued") {
        depItem.message = `等待上镜「${predPlan?.shotTitle ?? predId}」完成，沿用已确认的本镜输入`;
      }
    }

    const readyQueue: string[] = [...dag.rootShotIds];
    let inFlightCount = 0;
    let settledNodes = 0;
    const totalNodes = batchPlan.plans.length;
    const wakeWaiters: Array<() => void> = [];
    const notifyWake = () => {
      while (wakeWaiters.length > 0) wakeWaiters.shift()!();
    };

    const cascadePauseDependents = (failedShotId: string, upstreamTitle: string) => {
      const stack = [...(dag.dependentsByShotId.get(failedShotId) ?? [])];
      while (stack.length > 0) {
        const childId = stack.shift()!;
        const childItem = itemByShotId.get(childId);
        if (childItem && childItem.status === "queued") {
          childItem.status = "paused";
          childItem.message = `上游尾帧接龙镜头「${upstreamTitle}」未完成出片，已自动暂停本镜以免错帧扣费`;
          snapshot.pausedCount = (snapshot.pausedCount ?? 0) + 1;
          settledNodes += 1;
        }
        for (const grand of dag.dependentsByShotId.get(childId) ?? []) {
          stack.push(grand);
        }
      }
    };

    const executeShotNode = async (shotId: string) => {
      const plan = planByShotId.get(shotId)!;
      const item = itemByShotId.get(shotId)!;
      // Never replace approved media with a new, unselected take from another shot.
      if (this.pausedProjects.has(batchPlan.projectId)) {
        item.status = "paused";
        item.message = "批量任务已暂停，未发送本镜";
        snapshot.pausedCount = (snapshot.pausedCount ?? 0) + 1;
        settledNodes += 1;
        cascadePauseDependents(shotId, plan.shotTitle);
        return;
      }

      if (!plan.canRun) {
        item.status = "paused";
        item.message = plan.blockingReason || "尾帧接龙准备后不满足派发条件，已安全暂停";
        snapshot.pausedCount = (snapshot.pausedCount ?? 0) + 1;
        settledNodes += 1;
        cascadePauseDependents(shotId, plan.shotTitle);
        return;
      }

      const drift = this.jobQueue.detectPlanDrift(plan);
      if (drift.drifted) {
        item.status = "paused";
        item.message = formatPlanDriftPauseMessage(drift.reasons);
        snapshot.pausedCount = (snapshot.pausedCount ?? 0) + 1;
        settledNodes += 1;
        cascadePauseDependents(shotId, plan.shotTitle);
        return;
      }

      item.status = "running";
      item.message = plan.visualInputs?.verifiedTailFrame ? "已承接上镜末帧，正在生成…" : "正在生成…";
      try {
        const res = await this.jobQueue.confirmAndRun(plan, "batch", () => this.pausedProjects.has(batchPlan.projectId));
        settledNodes += 1;
        if (res.ok) {
          item.status = "succeeded";
          item.message = res.message;
          snapshot.completedCount += 1;
          for (const childId of dag.dependentsByShotId.get(shotId) ?? []) {
            if (!this.pausedProjects.has(batchPlan.projectId)) {
              readyQueue.push(childId);
            }
          }
        } else if (res.job.status === "unknown") {
          item.status = "unknown";
          item.message = res.message;
          snapshot.unknownCount += 1;
          cascadePauseDependents(shotId, plan.shotTitle);
        } else {
          item.status = "failed";
          item.message = res.message;
          snapshot.failedCount += 1;
          cascadePauseDependents(shotId, plan.shotTitle);
        }
      } catch (err) {
        settledNodes += 1;
        if (err instanceof PlanDriftError) {
          item.status = "paused";
          item.message = err.message;
          snapshot.pausedCount = (snapshot.pausedCount ?? 0) + 1;
        } else {
          item.status = "failed";
          item.message = err instanceof Error ? err.message : "任务执行失败";
          snapshot.failedCount += 1;
        }
        cascadePauseDependents(shotId, plan.shotTitle);
      }
    };

    const worker = async () => {
      while (true) {
        if (this.pausedProjects.has(batchPlan.projectId)) return;
        const nextShotId = readyQueue.shift();
        if (nextShotId) {
          inFlightCount += 1;
          try {
            await executeShotNode(nextShotId);
          } finally {
            inFlightCount -= 1;
            notifyWake();
          }
          continue;
        }
        if (settledNodes >= totalNodes || (inFlightCount === 0 && readyQueue.length === 0)) {
          return;
        }
        await new Promise<void>((resolve) => wakeWaiters.push(resolve));
      }
    };

    const workerCount = Math.min(BATCH_CONCURRENCY, Math.max(1, batchPlan.plans.length));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    snapshot.running = false;
  }
}
