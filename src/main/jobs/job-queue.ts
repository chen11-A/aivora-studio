import { retainEndFrame } from "../storage/end-frame-candidates";
import { recordGeneratedVisualSpec } from "../storage/visual-spec-store";
import { safeDiagnostic } from "../storage/private-diagnostics";
import { assertBillingIdentity, assertGenerationCurrent, bindGeneration, generationQuote } from "./generation-approval";
import { executeQueuedMultiSpeech, recoverMultiSpeechJob } from "./multi-speech-job";
import { checkVideoRepeat, priorVideoRequest, videoRequestKey } from "./video-repeat-review";
import { activeGenerationCount, activeJobIdsForProject, trackPaidGeneration } from "./in-flight-generation";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Job } from "../../shared/types/domain";
import type { GenerationPlan, JobExecutionResult } from "../../shared/types/jobs";
import type { OAuthManager } from "../auth/auth-manager";
import { probeFileDurationSec } from "../media/motion-filters";
import { RemoteVideoTerminalError } from "../providers/video-task-runtime";
import { RemoteRequestRejectedError } from "../providers/remote-rejection";
import { AmbiguousRemoteError } from "../providers/kling-adapter";
import { checkModelPolicy } from "../providers/model-registry";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import {
  authorizeAndReserveBudget,
  markBudgetEntryDispatched,
  attachBudgetRemoteTaskId,
  releaseUnsentBudget,
  settleBudgetEntry,
} from "./budget-ledger";
import { dispatchGenerationJob } from "./job-dispatcher";
import {
  getJobRow, hasPendingJobForInputInDb, insertRunningJobRowInDb,
  listJobRows,
  reconcileOrphanRunningJobs,
  recordAssetPortraitCandidateInDb,
  recordSuccessfulTakeInDb,
  resolveTrustedLockedSecrets,
  updateJobRow,
  type LockedProviderSnapshot,
} from "./job-persistence";
import { buildGenerationPlan } from "./plan-builder";
import { createPerformanceContractV2Extension } from "./performance-contract-v2";
import { createSpatialReferenceGuardExtension } from "../providers/spatial-reference-guard";
import { createV33ExportPlanExtensions } from "./v33-export-extensions";
import { createV33DirectorPlanExtensions } from "./v33-director-extensions";
import { createV33SpatialPlanExtensions } from "./v33-spatial-extensions";
import { createV33SafetyPlanExtensions } from "./v33-safety-extensions";
import { createV33StoryPlanExtensions } from "./v33-story-extensions";
import { recoverImageResult } from "./image-result-recovery";
import { recoveryConflict, recoverVideoResult } from "./job-recovery";
import { getConfiguredRoutingDisplay } from "./routing-display";
import { lockedModelAvailability } from "./locked-model-availability";
import { cancelQueuedJob, type InFlightCancelState } from "./cancel-job";
import { workerVideoCapabilityError } from "../providers/worker-capabilities";
import { detectGenerationPlanDrift, PlanDriftError } from "./plan-drift";
import type { PlanExtension } from "./plan-extension";
import {
  defaultProviderRateLimiter,
  ProviderRateLimiter,
  resolveProviderConcurrencyLimit,
  resolveProviderGlobalConcurrencyLimit,
} from "./provider-rate-limiter";

const MAX_PREPARED_PLAN_CACHE = 512;

/**
 * Anti-Duplicate-Charge & F16 Budget-Ledger Job Queue:
 * 1. `preparePlan` produces an explicit confirmation summary with locked config & input snapshot (0 network calls).
 * 2. `confirmAndRun` atomically authorizes & reserves budget in SQLite (`BEGIN IMMEDIATE`) BEFORE any network call,
 *    acquires provider concurrency slot (`comfy-worker`=1, video=2, image/tts=4), verifies zero post-confirm drift,
 *    saves new outputs strictly as candidates (F04), and never estimates UNKNOWN as paid.
 * 3. `cancelRunningJob` safely cancels pre-POST queued jobs (`cancelled` + budget released) while preserving `unknown` + `remoteTaskId` if `POST` already went out.
 */
export class GenerationJobQueue {
  private readonly activeInputHashes = new Set<string>();
  private readonly preparedPlans = new Map<string, { plan: GenerationPlan; batch: boolean; expiresAt: number }>();
  private readonly inFlightStates = new Map<string, InFlightCancelState>();

  constructor(
    private readonly projects: ProjectStore,
    private readonly globalConfig: GlobalConfigStore,
    private readonly oauth: OAuthManager,
    private readonly fetcher: typeof fetch = fetch,
    private readonly pollIntervalMs = 5000,
    private readonly maxPollRounds = 120,
    private readonly rateLimiter: ProviderRateLimiter = defaultProviderRateLimiter,
  ) {}

  hasActiveJobs(): boolean { return this.activeJobCount() > 0; }

  activeJobCount(): number { return activeGenerationCount(); }

  listJobs(projectId: string): Job[] {
    reconcileOrphanRunningJobs(this.projects, projectId, activeJobIdsForProject(projectId));
    return listJobRows(this.projects, projectId);
  }

  getConfiguredRoutingDisplay(kind: "image" | "video" | "speech"): { providerLabel: string; modelId: string } {
    return getConfiguredRoutingDisplay(this.globalConfig, kind);
  }

  private resolveExtensions(extra?: ReadonlyArray<PlanExtension>): PlanExtension[] {
    const base: PlanExtension[] = [
      createPerformanceContractV2Extension(),
      createSpatialReferenceGuardExtension(),
      ...createV33StoryPlanExtensions(),
      ...createV33SpatialPlanExtensions(),
      ...createV33SafetyPlanExtensions(),
      ...createV33ExportPlanExtensions(),
      ...createV33DirectorPlanExtensions(),
    ];
    if (!extra || extra.length === 0) return base;
    const extraIds = new Set(extra.map((ext) => ext.id));
    return [...base.filter((ext) => !extraIds.has(ext.id)), ...extra];
  }

  preparePlan(input: {
    flowExportOnly?: boolean;
    projectId: string;
    shotId: string;
    assetId?: string;
    kind: "image" | "video" | "speech";
    targetRole?: import("../../shared/types/jobs").ImageTargetRole;
    qualityTier?: import("./animatic-timing").VideoQualityTier;
  }, workspaceSnapshot?: import("./batch-workspace").BatchWorkspace, extensions?: ReadonlyArray<PlanExtension>): GenerationPlan {
    if (workspaceSnapshot) workspaceSnapshot.catalog ??= this.globalConfig.getSnapshot();
    const plan = buildGenerationPlan({
      projects: this.projects,
      globalConfig: this.globalConfig,
      activeInputHashes: this.activeInputHashes,
      extensions: this.resolveExtensions(extensions),
      workspaceSnapshot,
      input,
    });
    const key = plan.canRun && videoRequestKey(plan);
    if (key) {
      const prior = this.projects.withProjectDb(plan.projectId, db => priorVideoRequest(db, plan, key));
      if (prior.blocked) {
        plan.canRun = false;
        plan.blockingReason = prior.blocked;
      } else if (prior.succeeded) {
        plan.priorSucceededJobId = prior.succeeded;
      }
    }
    try {
      bindGeneration(plan, this.projects, this.globalConfig);
    } catch (error) {
      plan.canRun = false;
      plan.blockingReason = error instanceof Error ? error.message : "外发授权无法核实";
    }
    if (!workspaceSnapshot?.inspectOnly) this.rememberPreparedPlan(plan, Boolean(workspaceSnapshot));
    return plan;
  }

  private rememberPreparedPlan(plan: GenerationPlan, batch = false): void {
    this.preparedPlans.set(plan.planId, { plan: structuredClone(plan), batch, expiresAt: Date.now() + 15 * 60_000 });
    if (this.preparedPlans.size > MAX_PREPARED_PLAN_CACHE) {
      const oldestKey = this.preparedPlans.keys().next().value;
      if (oldestKey) this.preparedPlans.delete(oldestKey);
    }
  }

  private resolveAuthoritativePlan(plan: GenerationPlan, batch?: boolean) {
    const cached = this.preparedPlans.get(plan.planId);
    const submitted = { ...plan };
    delete submitted.regenerateForJobId;
    if (!cached || Date.now() >= cached.expiresAt || (batch !== undefined && cached.batch !== batch) ||
        JSON.stringify(cached.plan) !== JSON.stringify(submitted)) {
      throw new PlanDriftError(["计划不存在、已过期或内容不符，请重新预览并确认。"]);
    }
    return structuredClone(cached);
  }

  detectPlanDrift(rawPlan: GenerationPlan, extensions?: ReadonlyArray<PlanExtension>): { drifted: boolean; reasons: string[] } {
    let plan: GenerationPlan;
    try { plan = this.resolveAuthoritativePlan(rawPlan).plan; }
    catch { return { drifted: true, reasons: ["计划已过期或内容变化，请重新准备。"] }; }
    if (!plan.lockedInput) return { drifted: false, reasons: [] };
    const ws = this.projects.openProject(plan.projectId);
    const drift = detectGenerationPlanDrift(ws, plan, {
      extensions: plan.lockedInput.seamContinuationOverride ? extensions : this.resolveExtensions(extensions),
    });
    return { drifted: drift.reasons.length > 0, reasons: drift.reasons };
  }

  async confirmAndRunSeamPlan(plan: GenerationPlan, approve: (review: GenerationPlan) => Promise<boolean>): Promise<JobExecutionResult> {
    if (!plan.lockedInput?.seamContinuationOverride) {
      throw new Error("仅接缝续拍覆盖计划可调用 confirmAndRunSeamPlan");
    }
    if (this.activeInputHashes.has(plan.inputSha256)) {
      throw new Error("相同参数的接缝生成任务正在运行中，请勿重复提交");
    }
    const dbPending = hasPendingJobForInputInDb(this.projects, plan.projectId, plan.inputSha256);
    if (dbPending.pending) {
      throw new Error(
        dbPending.status === "unknown"
          ? "存在相同参数的待核实（UNKNOWN）接缝任务，请先在任务抽屉查单找回。"
          : "相同参数的接缝生成任务正在数据库中运行，请勿重复提交。",
      );
    }
    bindGeneration(plan, this.projects, this.globalConfig);
    this.rememberPreparedPlan(plan);
    try {
      if (!await approve(structuredClone(plan))) throw new Error("已取消接缝补拍");
      return await this.confirmAndRun(plan);
    } finally { this.preparedPlans.delete(plan.planId); }
  }

  async confirmAndRun(rawPlan: GenerationPlan, origin: "single" | "batch" = "single", paused?: () => boolean): Promise<JobExecutionResult> {
    if (rawPlan.flowExportOnly || rawPlan.planId?.startsWith("flow_") || this.preparedPlans.get(rawPlan.planId)?.plan.flowExportOnly) {
      throw new Error("Flow 导出计划只用于本地素材包，不可提交 API。请重新准备 API 计划。");
    }
    const { plan, expiresAt } = this.resolveAuthoritativePlan(rawPlan, origin === "batch");
    this.preparedPlans.delete(plan.planId);
    if (!plan.canRun || !plan.providerSnapshotJson || !plan.lockedInput) {
      throw new Error(plan.blockingReason || "任务配置不完整，无法开始生成");
    }
    if (this.activeInputHashes.has(plan.inputSha256)) {
      throw new Error("相同参数的生成任务正在运行中，请勿重复提交");
    }
    const key = videoRequestKey(plan);
    const approvedJobId = plan.priorSucceededJobId === rawPlan.regenerateForJobId ? rawPlan.regenerateForJobId : undefined;
    const snapshot = JSON.parse(plan.providerSnapshotJson) as LockedProviderSnapshot;
    const assertApproved = () => assertGenerationCurrent(plan, snapshot, this.projects, this.globalConfig, expiresAt, paused, origin === "batch");
    assertApproved();
    const policy = checkModelPolicy(snapshot.modelId);
    if (!policy.allowed) throw new Error(policy.reason);
    const jobId = `job_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

    const ws = this.projects.openProject(plan.projectId);
    const shotExists = plan.assetId ? true : ws.shots.some((s) => s.id === plan.shotId);
    if (!shotExists) throw new Error("镜头不存在");

    const drift = this.detectCurrentInputs(plan);
    if (drift.drifted) throw new PlanDriftError(drift.reasons);

    if (plan.kind === "speech" && plan.lockedInput.speechTurns?.length) {
      return executeQueuedMultiSpeech({
        projects: this.projects, globalConfig: this.globalConfig, oauth: this.oauth, fetcher: this.fetcher,
        plan, snapshot, jobId, rateLimiter: this.rateLimiter, activeInputHashes: this.activeInputHashes,
        inFlightStates: this.inFlightStates, assertApproved,
      });
    }
    const ledgerEntry = this.projects.withProjectDb(plan.projectId, (db) =>
      db.transaction(() => {
        if (key) checkVideoRepeat(db, plan, key, origin === "batch", approvedJobId);
        if (db.get("SELECT 1 FROM budget_ledger WHERE dispatch_id = ?", plan.idempotencyKey)) {
          throw new Error(lockedModelAvailability(this.globalConfig, snapshot, plan.kind) ??
            "这份计划已提交过，请核对任务记录并重新准备。");
        }
        const entry = authorizeAndReserveBudget(db, {
          projectId: plan.projectId,
          jobId,
          shotId: plan.assetId ? null : plan.shotId,
          kind: plan.kind,
          quotedCents: generationQuote(plan, snapshot),
          approvalId: plan.planId,
          dispatchId: plan.idempotencyKey,
          inputSha256: plan.inputSha256,
          providerLabel: snapshot.providerLabel,
          modelId: snapshot.modelId,
          note: plan.shotTitle,
        });
        insertRunningJobRowInDb(db, {
          jobId,
          projectId: plan.projectId,
          shotId: plan.assetId ? null : plan.shotId,
          kind: plan.kind,
          idempotencyKey: plan.idempotencyKey,
          inputSha256: plan.inputSha256,
          providerSnapshotJson: key ? JSON.stringify({ ...snapshot, videoRequestKey: key }) : plan.providerSnapshotJson,
          summaryText: `${plan.shotTitle} · ${snapshot.providerLabel} (${snapshot.modelId})`,
        });
        return entry;
      }),
    );

    const finish = trackPaidGeneration(plan.projectId, ledgerEntry.id, jobId);
    this.activeInputHashes.add(plan.inputSha256);
    const cancelState: InFlightCancelState = {
      projectId: plan.projectId, controller: new AbortController(), dispatched: false, cancelledByUser: false,
    };
    this.inFlightStates.set(jobId, cancelState);
    let releaseSlot: (() => void) | null = null;
    let remoteSucceeded = false;
    try {
      const rateKey = `${snapshot.protocol}:${snapshot.sourceId}`;
      const send = this.rateLimiter.monitor(rateKey, plan.kind, this.fetcher);
      const limit = resolveProviderConcurrencyLimit(snapshot.protocol, plan.kind, snapshot.baseUrl);
      releaseSlot = await this.rateLimiter.acquire(rateKey, limit, cancelState.controller.signal, { capability: plan.kind, globalLimit: resolveProviderGlobalConcurrencyLimit(snapshot.protocol, snapshot.baseUrl) });
      if (cancelState.controller.signal.aborted) {
        throw new Error("任务在发送前已取消（未发起扣费请求）");
      }

      // Reject approvals revoked while queued before adapters can report a network failure.
      assertApproved();
      const creds = await resolveTrustedLockedSecrets(snapshot, this.globalConfig, this.oauth, plan.kind);
      if (cancelState.controller.signal.aborted) {
        throw new Error("任务在发送前已取消（未发起扣费请求）");
      }
      if (plan.kind === "video" && snapshot.protocol === "comfy-worker") {
        const capabilityError = workerVideoCapabilityError(creds.trustedBaseUrl, creds.apiKey, snapshot.modelId, plan.lockedInput);
        if (capabilityError) throw new Error(capabilityError);
      }
      const outcome = await dispatchGenerationJob({
        plan,
        projectDir: ws.dirPath,
        snapshot,
        creds,
        fetcher: (url, init) => {
          if (cancelState.dispatched && snapshot.protocol === "xai-official")
            assertBillingIdentity(this.globalConfig, snapshot, plan.projectId);
          if (!cancelState.dispatched) {
            if (cancelState.controller.signal.aborted || init?.signal?.aborted) throw new Error("发送前已取消");
            const drift = this.detectCurrentInputs(plan);
            if (drift.drifted) throw new PlanDriftError(drift.reasons);
            assertApproved();
            this.projects.withProjectDb(plan.projectId, db => markBudgetEntryDispatched(db, ledgerEntry));
            cancelState.dispatched = true;
          }
          return send(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, cancelState.controller.signal]) : cancelState.controller.signal });
        },
        pollIntervalMs: this.pollIntervalMs,
        maxPollRounds: this.maxPollRounds,
        onRemoteImageUrl: (url) => {
          const encryptRecovery = (
            this.globalConfig as GlobalConfigStore & { encryptRecoveryReference?: (value: string) => string }
          ).encryptRecoveryReference;
          if (!encryptRecovery) return;
          const reference = `image-result:${encryptRecovery.call(this.globalConfig, JSON.stringify({ url, assetId: plan.assetId ?? null, targetRole: plan.targetRole ?? plan.lockedInput.targetRole ?? "first_frame", prompt: plan.lockedInput.finalPrompt }))}`;
          updateJobRow(this.projects, plan.projectId, jobId, { remoteTaskId: reference });
          this.projects.withProjectDb(plan.projectId, (db) => attachBudgetRemoteTaskId(db, ledgerEntry.id, reference));
        },
        onUpdateJob: (patch) => {
          const persisted = key && patch.providerSnapshot
            ? { ...patch, providerSnapshot: JSON.stringify({ ...JSON.parse(patch.providerSnapshot), videoRequestKey: key }) }
            : patch;
          updateJobRow(this.projects, plan.projectId, jobId, persisted);
          if (patch.remoteTaskId) {
            this.projects.withProjectDb(plan.projectId, (db) =>
              attachBudgetRemoteTaskId(db, ledgerEntry.id, patch.remoteTaskId!),
            );
          }
        },
      });
      remoteSucceeded = true;
      let takeId: string | undefined;
      // Keep asynchronous media work outside SQLite. A crash must not leave a candidate
      // without the corresponding job completion and settlement (or vice versa).
      const durationSec =
        outcome.target === "shot-take" && (outcome.kind === "video" || outcome.kind === "speech")
          ? await probeFileDurationSec(path.join(ws.dirPath, outcome.media.mediaPath), outcome.kind)
          : null;
      const finalPrompt = plan.lockedInput.finalPrompt;
      const tierTag = outcome.target === "shot-take" && outcome.kind === "video" && snapshot.requestedVideoTier ? ` [tier:${snapshot.requestedVideoTier}]` : "";
      const done = this.projects.withProjectDb(plan.projectId, (db) =>
        db.transaction(() => {
          if (outcome.target === "asset-portrait" && plan.assetId) {
            recordAssetPortraitCandidateInDb(this.projects, {
              projectId: plan.projectId,
              assetId: plan.assetId,
              media: outcome.media,
            });
          } else if (outcome.target === "shot-end-frame") {
            retainEndFrame(db, plan.shotId, outcome.media);
          } else if (outcome.target === "shot-take") {
            takeId = recordSuccessfulTakeInDb(this.projects, {
              projectId: plan.projectId,
              shotId: plan.shotId,
              kind: outcome.kind, candidateOnly: true, jobId,
              media: outcome.media,
              promptSnapshot: outcome.promptSnapshotOverride ?? finalPrompt,
              providerInfo: `${snapshot.providerLabel} · ${snapshot.modelId}${tierTag}`,
              durationSec,
            }).takeId;
            if (plan.visualSpec) recordGeneratedVisualSpec(db, plan, takeId);
          } else {
            throw new Error("未知的生成结果类型");
          }
          const completed = updateJobRow(this.projects, plan.projectId, jobId, {
            status: "succeeded", progress: 100,
          });
          const unpriced = snapshot.protocol === "xai-official" && !outcome.receipt;
          settleBudgetEntry(db, ledgerEntry.id, unpriced ? "unknown" : "succeeded", outcome.receipt ?? (unpriced ? { note: "xAI 媒体已返回，缺少费用回执，请核账。" } : undefined));
          return completed;
        }),
      );
      return { ok: true, job: done, message: outcome.message, takeId };
    } catch (err) {
      const dispatched = cancelState.dispatched;
      const rawMsg = safeDiagnostic(err instanceof Error ? err.message : String(err));
      const errName = err instanceof Error ? err.name : "";
      if (cancelState.cancelledByUser && !dispatched) {
        const cancelMsg = "任务已在发送前取消，本次未发起远端请求。";
        const updated = this.projects.withProjectDb(plan.projectId, db => db.transaction(() => {
          releaseUnsentBudget(db, ledgerEntry.id, cancelMsg);
          return updateJobRow(this.projects, plan.projectId, jobId, { status: "cancelled", errorMessage: cancelMsg });
        }));
        return { ok: false, job: updated, message: cancelMsg };
      }
      const isPostDispatchTransportAmbiguity =
        dispatched && !(err instanceof RemoteVideoTerminalError) &&
        (/AbortError|TimeoutError/i.test(errName) ||
          /ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR_|fetch failed|socket hang up|aborted|timed? ?out|超时|已停止本地/i.test(
            rawMsg,
          ));
      // Once dispatched, an adapter may have received a result and failed while downloading
      // or persisting it. Unless a remote terminal failure or definitive rejection is proven, do not release the hold.
      const isDefinitiveRejection =
        err instanceof RemoteRequestRejectedError ||
        (dispatched &&
          !cancelState.cancelledByUser && !(err instanceof AmbiguousRemoteError) &&
          !(err instanceof RemoteVideoTerminalError) &&
          !/下载|拉回|download/i.test(rawMsg) &&
          (/绝不静默降级/.test(rawMsg) ||
            /(?:HTTP|status)\s*(?:400|401|402|403|404|405|422|501)\b/i.test(rawMsg)));
      const isAmbiguous =
        remoteSucceeded ||
        err instanceof AmbiguousRemoteError ||
        (dispatched && !(err instanceof RemoteVideoTerminalError) && !isDefinitiveRejection);
      const msg = cancelState.cancelledByUser && isAmbiguous && !remoteSucceeded
        ? "已停止本地等待。未确认远端取消，结果和费用待核实（UNKNOWN）。请先查原单。"
        : remoteSucceeded
        ? `远端生成已成功，但本地保存/入库失败，已转入 UNKNOWN 防重复扣费：${rawMsg}`
        : isPostDispatchTransportAmbiguity && !(err instanceof AmbiguousRemoteError)
          ? `请求已发出但网络中断/超时，结果未知（UNKNOWN），为防重复扣费已暂停自动重试：${rawMsg}`
          : rawMsg;
      const remoteTaskId =
        err instanceof AmbiguousRemoteError && err.remoteTaskId ? err.remoteTaskId : undefined;
      const updated = updateJobRow(this.projects, plan.projectId, jobId, {
        status: isAmbiguous ? "unknown" : "failed",
        errorMessage: msg,
        remoteTaskId,
      });
      this.projects.withProjectDb(plan.projectId, (db) =>
        dispatched
          ? settleBudgetEntry(db, ledgerEntry.id, isAmbiguous ? "unknown" : "failed", { remoteTaskId, note: msg })
          : releaseUnsentBudget(db, ledgerEntry.id, msg),
      );
      return { ok: false, job: updated, message: msg };
    } finally {
      releaseSlot?.();
      this.inFlightStates.delete(jobId);
      finish();
      this.activeInputHashes.delete(plan.inputSha256);
    }
  }

  private detectCurrentInputs(plan: GenerationPlan) {
    return detectGenerationPlanDrift(this.projects.openProject(plan.projectId), plan, {
      extensions: plan.lockedInput.seamContinuationOverride ? undefined : this.resolveExtensions(),
    });
  }

  cancelRunningJob(projectId: string, jobId: string): { ok: boolean; message: string } {
    return cancelQueuedJob(this.inFlightStates, projectId, jobId);
  }

  async recoverUnknownJob(input: {
    projectId: string;
    jobId: string;
    remoteTaskId?: string;
  }): Promise<JobExecutionResult> {
    const job = getJobRow(this.projects, input.projectId, input.jobId);
    if (!job || job.projectId !== input.projectId) throw new Error("找不到指定任务记录");
    if (job.status === "running" || this.inFlightStates.has(job.id) || activeJobIdsForProject(input.projectId).has(job.id)) {
      return { ok: false, job, message: "原任务仍在运行，请等待完成或刷新任务列表后再找回。" };
    }
    if (job.status !== "unknown") {
      return { ok: false, job, message: "仅状态未知（UNKNOWN）的任务需要手动查单找回。" };
    }
    try {
      assertBillingIdentity(this.globalConfig, JSON.parse(job.providerSnapshot), job.projectId);
    } catch {
      return { ok: false, job, message: "无法核实原单付费身份，请在原账号查单，不会重新生成。" };
    }
    const query: typeof fetch = (url, init) => {
      assertBillingIdentity(this.globalConfig, JSON.parse(job.providerSnapshot), job.projectId);
      return this.fetcher(url, init);
    };
    const suppliedId = input.remoteTaskId?.trim();
    const storedId = job.remoteTaskId?.trim();
    if (storedId && suppliedId && suppliedId !== storedId) {
      return { ok: false, job, message: "远端任务号与原任务记录不匹配，请使用原记录找回。" };
    }
    if (job.kind === "speech") {
      return await recoverMultiSpeechJob({ ...input, job, projects: this.projects, globalConfig: this.globalConfig, oauth: this.oauth, fetcher: this.fetcher }) ??
        { ok: false, job, message: "该配音无可恢复的逐句记录，请先人工查单。" };
    }
    const taskId = storedId;
    if (!taskId) {
      return { ok: false, job, message: "缺少远端任务号（remote_task_id），请到原账号核账，不能手填关联。" };
    }

    if (this.projects.withProjectDb(job.projectId, db => recoveryConflict(db, job, taskId)))
      return { ok: false, job, message: "订单记录冲突，请人工核账，未查询或写回。" };
    const imageRecovery = await recoverImageResult(input, job, this.projects, this.globalConfig, this.oauth, query, this.inFlightStates.has(job.id));
    if (imageRecovery) return imageRecovery;

    return recoverVideoResult(job, taskId, this.projects, this.globalConfig, this.oauth, query);
  }
}
