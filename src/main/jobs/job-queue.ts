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
import { resolveVideoQualityTierSpec } from "./animatic-timing";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import {
  authorizeAndReserveBudget,
  markBudgetEntryDispatched,
  quotePaidAction,
  settleBudgetEntry,
} from "./budget-ledger";
import {
  dispatchGenerationJob,
  downloadRecoveredVideo,
  queryRecoverableVideoTask,
  supportsAsyncRecovery,
} from "./job-dispatcher";
import {
  getJobRow,
  hasPendingJobForInputInDb,
  insertRunningJobRowInDb,
  listJobRows,
  reconcileOrphanRunningJobs,
  recordAssetPortraitCandidateInDb,
  recordSuccessfulTakeInDb,
  resolveTrustedLockedSecrets,
  settleBudgetByJobIdInDb,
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
  private readonly preparedPlans = new Map<string, GenerationPlan>();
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
    projectId: string;
    shotId: string;
    assetId?: string;
    kind: "image" | "video" | "speech";
    targetRole?: import("../../shared/types/jobs").ImageTargetRole;
    qualityTier?: import("./animatic-timing").VideoQualityTier;
  }, workspaceSnapshot?: { workspace: import("../../shared/types/domain").ProjectWorkspace; shotsById: ReadonlyMap<string, import("../../shared/types/domain").Shot>; pendingByHash: ReadonlyMap<string, string> }, extensions?: ReadonlyArray<PlanExtension>): GenerationPlan {
    const plan = buildGenerationPlan({
      projects: this.projects,
      globalConfig: this.globalConfig,
      activeInputHashes: this.activeInputHashes,
      extensions: this.resolveExtensions(extensions),
      workspaceSnapshot,
      input,
    });
    this.rememberPreparedPlan(plan);
    return plan;
  }

  private rememberPreparedPlan(plan: GenerationPlan): void {
    this.preparedPlans.set(plan.planId, structuredClone(plan));
    if (this.preparedPlans.size > MAX_PREPARED_PLAN_CACHE) {
      const oldestKey = this.preparedPlans.keys().next().value;
      if (oldestKey) this.preparedPlans.delete(oldestKey);
    }
  }

  private resolveAuthoritativePlan(plan: GenerationPlan): GenerationPlan {
    const cached = this.preparedPlans.get(plan.planId);
    if (
      cached &&
      cached.projectId === plan.projectId &&
      cached.shotId === plan.shotId &&
      (cached.assetId ?? null) === (plan.assetId ?? null) &&
      cached.kind === plan.kind &&
      (cached.targetRole ?? "first_frame") === (plan.targetRole ?? "first_frame") &&
      cached.providerSnapshotJson === plan.providerSnapshotJson &&
      cached.inputSha256 === plan.inputSha256
    ) {
      return structuredClone(cached);
    }
    return plan;
  }

  detectPlanDrift(rawPlan: GenerationPlan, extensions?: ReadonlyArray<PlanExtension>): { drifted: boolean; reasons: string[] } {
    const plan = this.resolveAuthoritativePlan(rawPlan);
    if (!plan.lockedInput) return { drifted: false, reasons: [] };
    const ws = this.projects.openProject(plan.projectId);
    const drift = detectGenerationPlanDrift(ws, plan, {
      extensions: plan.lockedInput.seamContinuationOverride ? extensions : this.resolveExtensions(extensions),
    });
    return { drifted: drift.reasons.length > 0, reasons: drift.reasons };
  }

  async confirmAndRunSeamPlan(plan: GenerationPlan): Promise<JobExecutionResult> {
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
    this.rememberPreparedPlan(plan);
    return this.confirmAndRun(plan);
  }

  async confirmAndRun(rawPlan: GenerationPlan): Promise<JobExecutionResult> {
    const plan = this.resolveAuthoritativePlan(rawPlan);
    if (!plan.canRun || !plan.providerSnapshotJson || !plan.lockedInput) {
      throw new Error(plan.blockingReason || "任务配置不完整，无法开始生成");
    }
    if (this.activeInputHashes.has(plan.inputSha256)) {
      throw new Error("相同参数的生成任务正在运行中，请勿重复提交");
    }
    const snapshot = JSON.parse(plan.providerSnapshotJson) as LockedProviderSnapshot;
    const policy = checkModelPolicy(snapshot.modelId);
    if (!policy.allowed) throw new Error(policy.reason);
    const jobId = `job_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

    const ws = this.projects.openProject(plan.projectId);
    const shotExists = plan.assetId ? true : ws.shots.some((s) => s.id === plan.shotId);
    if (!shotExists) throw new Error("镜头不存在");

    const drift = detectGenerationPlanDrift(ws, plan, {
      extensions: plan.lockedInput.seamContinuationOverride ? undefined : this.resolveExtensions(),
    });
    if (drift.drifted) {
      throw new PlanDriftError(drift.reasons);
    }

    const tierSpec = plan.kind === "video"
      ? resolveVideoQualityTierSpec({
          protocol: snapshot.protocol,
          modelId: snapshot.modelId,
          tier: plan.lockedInput.qualityTier ?? "final",
        })
      : null;

    // F16 / FIX-03: Single BEGIN IMMEDIATE transaction reserves budget AND inserts running job atomically
    const quote = quotePaidAction({
      kind: plan.kind,
      durationSec: plan.lockedInput.durationSec,
      modelId: snapshot.modelId,
      resolution: tierSpec?.pricingResolution,
    });
    const ledgerEntry = this.projects.withProjectDb(plan.projectId, (db) =>
      db.transaction(() => {
        const entry = authorizeAndReserveBudget(db, {
          projectId: plan.projectId,
          jobId,
          shotId: plan.assetId ? null : plan.shotId,
          kind: plan.kind,
          quotedCents: quote.quotedCents,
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
          providerSnapshotJson: plan.providerSnapshotJson,
          summaryText: `${plan.shotTitle} · ${snapshot.providerLabel} (${snapshot.modelId})`,
        });
        return entry;
      }),
    );

    const finish = trackPaidGeneration(plan.projectId, ledgerEntry.id, jobId);
    this.activeInputHashes.add(plan.inputSha256);
    const cancelState: InFlightCancelState = {
      projectId: plan.projectId,
      controller: new AbortController(),
      dispatched: false,
      cancelledByUser: false,
    };
    this.inFlightStates.set(jobId, cancelState);
    let releaseSlot: (() => void) | null = null;
    let remoteSucceeded = false;
    try {
      const rateKey = `${snapshot.protocol}:${snapshot.sourceId}`;
      const limit = resolveProviderConcurrencyLimit(snapshot.protocol, plan.kind, snapshot.baseUrl);
      releaseSlot = await this.rateLimiter.acquire(rateKey, limit, cancelState.controller.signal, { capability: plan.kind, globalLimit: resolveProviderGlobalConcurrencyLimit(snapshot.protocol, snapshot.baseUrl) });
      if (cancelState.controller.signal.aborted) {
        throw new Error("任务在发送前已取消（未发起扣费请求）");
      }

      const creds = await resolveTrustedLockedSecrets(snapshot, this.globalConfig, this.oauth, plan.kind);
      if (cancelState.controller.signal.aborted) {
        throw new Error("任务在发送前已取消（未发起扣费请求）");
      }
      const finalDrift = detectGenerationPlanDrift(this.projects.openProject(plan.projectId), plan, {
        extensions: plan.lockedInput.seamContinuationOverride ? undefined : this.resolveExtensions(),
      });
      if (finalDrift.drifted) throw new PlanDriftError(finalDrift.reasons);
      const unavailable = lockedModelAvailability(this.globalConfig, snapshot, plan.kind);
      if (unavailable) throw new Error(unavailable);
      if (plan.kind === "video" && snapshot.protocol === "comfy-worker") {
        const capabilityError = workerVideoCapabilityError(creds.trustedBaseUrl, creds.apiKey, snapshot.modelId, plan.lockedInput);
        if (capabilityError) throw new Error(capabilityError);
      }
      this.projects.withProjectDb(plan.projectId, (db) =>
        markBudgetEntryDispatched(db, ledgerEntry.id),
      );
      cancelState.dispatched = true;
      const outcome = await dispatchGenerationJob({
        plan,
        projectDir: ws.dirPath,
        snapshot,
        creds,
        fetcher: (url, init) => this.fetcher(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, cancelState.controller.signal]) : cancelState.controller.signal }),
        pollIntervalMs: this.pollIntervalMs,
        maxPollRounds: this.maxPollRounds,
        onRemoteImageUrl: (url) => {
          const encryptRecovery = (
            this.globalConfig as GlobalConfigStore & { encryptRecoveryReference?: (value: string) => string }
          ).encryptRecoveryReference;
          if (!encryptRecovery) return;
          const reference = `image-result:${encryptRecovery.call(this.globalConfig, JSON.stringify({ url, assetId: plan.assetId ?? null, targetRole: plan.targetRole ?? "first_frame", prompt: plan.lockedInput.finalPrompt }))}`;
          updateJobRow(this.projects, plan.projectId, jobId, { remoteTaskId: reference });
          this.projects.withProjectDb(plan.projectId, (db) => markBudgetEntryDispatched(db, ledgerEntry.id, reference));
        },
        onUpdateJob: (patch) => {
          updateJobRow(this.projects, plan.projectId, jobId, patch);
          if (patch.remoteTaskId) {
            this.projects.withProjectDb(plan.projectId, (db) =>
              markBudgetEntryDispatched(db, ledgerEntry.id, patch.remoteTaskId),
            );
          }
        },
      });
      remoteSucceeded = true;

      // Keep asynchronous media work outside SQLite. A crash must not leave a candidate
      // without the corresponding job completion and settlement (or vice versa).
      const durationSec =
        outcome.target === "shot-take" && (outcome.kind === "video" || outcome.kind === "speech")
          ? await probeFileDurationSec(path.join(ws.dirPath, outcome.media.mediaPath), outcome.kind)
          : null;
      const finalPrompt = plan.lockedInput.finalPrompt;
      const tierTag =
        outcome.target === "shot-take" && outcome.kind === "video" && plan.lockedInput.qualityTier === "draft"
          ? " [tier:draft]"
          : "";
      const done = this.projects.withProjectDb(plan.projectId, (db) =>
        db.transaction(() => {
          if (outcome.target === "asset-portrait" && plan.assetId) {
            recordAssetPortraitCandidateInDb(this.projects, {
              projectId: plan.projectId,
              assetId: plan.assetId,
              media: outcome.media,
            });
          } else if (outcome.target === "shot-end-frame") {
            this.projects.updateShot({
              projectId: plan.projectId,
              shotId: plan.shotId,
              endFrameMediaPath: outcome.media.mediaPath,
              videoGenMode: "first_last",
            });
          } else if (outcome.target === "shot-take") {
            recordSuccessfulTakeInDb(this.projects, {
              projectId: plan.projectId,
              shotId: plan.shotId,
              kind: outcome.kind,
              media: outcome.media,
              promptSnapshot: outcome.promptSnapshotOverride ?? finalPrompt,
              providerInfo: `${snapshot.providerLabel} · ${snapshot.modelId}${tierTag}`,
              durationSec,
            });
          } else {
            throw new Error("未知的生成结果类型");
          }
          const completed = updateJobRow(this.projects, plan.projectId, jobId, {
            status: "succeeded", progress: 100,
          });
          settleBudgetEntry(db, ledgerEntry.id, "succeeded");
          return completed;
        }),
      );
      return { ok: true, job: done, message: outcome.message };
    } catch (err) {
      const dispatched = cancelState.dispatched;
      const rawMsg = err instanceof Error ? err.message : String(err);
      const errName = err instanceof Error ? err.name : "";
      if (cancelState.cancelledByUser && !dispatched) {
        const cancelMsg = "任务已在发送前安全取消，预占预算已释放（0 扣费）";
        const updated = updateJobRow(this.projects, plan.projectId, jobId, {
          status: "cancelled",
          errorMessage: cancelMsg,
        });
        this.projects.withProjectDb(plan.projectId, (db) =>
          settleBudgetEntry(db, ledgerEntry.id, "failed", { note: cancelMsg }),
        );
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
          !(err instanceof AmbiguousRemoteError) &&
          !(err instanceof RemoteVideoTerminalError) &&
          !/下载|拉回|download/i.test(rawMsg) &&
          (/绝不静默降级/.test(rawMsg) ||
            /(?:HTTP|status)\s*(?:400|401|402|403|404|405|422|501)\b/i.test(rawMsg)));
      const isAmbiguous =
        remoteSucceeded ||
        err instanceof AmbiguousRemoteError ||
        (dispatched && !(err instanceof RemoteVideoTerminalError) && !isDefinitiveRejection);
      const msg = remoteSucceeded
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
        settleBudgetEntry(db, ledgerEntry.id, isAmbiguous ? "unknown" : "failed", {
          remoteTaskId,
          note: msg,
        }),
      );
      return { ok: false, job: updated, message: msg };
    } finally {
      releaseSlot?.();
      this.inFlightStates.delete(jobId);
      finish();
      this.activeInputHashes.delete(plan.inputSha256);
    }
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
    if (!job) throw new Error("找不到指定任务记录");
    if (job.status !== "unknown" && job.status !== "running") {
      return { ok: false, job, message: "仅状态未知（UNKNOWN）或运行中的任务需要手动查单找回。" };
    }
    const taskId = (input.remoteTaskId?.trim() || job.remoteTaskId || "").trim();
    if (!taskId) {
      return { ok: false, job, message: "缺少远端任务号（remote_task_id），请填入任务号后再查单。" };
    }

    const imageRecovery = await recoverImageResult(input, job, this.projects, this.globalConfig, this.oauth, this.fetcher, this.inFlightStates.has(job.id));
    if (imageRecovery) return imageRecovery;

    const snapshot = JSON.parse(job.providerSnapshot) as LockedProviderSnapshot;
    if (!supportsAsyncRecovery(snapshot.protocol)) {
      return {
        ok: false,
        job,
        message: "当前仅 Google Gemini、可灵、即梦 Seedance、Grok 与 ComfyUI 异步视频任务支持凭任务号查单找回。",
      };
    }

    let creds: { apiKey: string; secondaryKey: string | null; trustedBaseUrl: string };
    try {
      creds = await resolveTrustedLockedSecrets(snapshot, this.globalConfig, this.oauth, job.kind);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, job, message: msg };
    }

    const res = await queryRecoverableVideoTask(snapshot, creds, taskId, this.fetcher);

    if (res.status === "succeed" && (res.downloadUrl || res.inlineBase64) && job.shotId) {
      const dir = this.projects.resolveProjectDir(input.projectId)!;
      let media: { mediaPath: string; mediaSha256: string };
      try {
        media = await downloadRecoveredVideo(res, creds, dir, this.fetcher);
      } catch (err) {
        const dlErr = err instanceof Error ? err.message : String(err);
        const keepRecoverable = updateJobRow(this.projects, input.projectId, job.id, {
          status: "unknown",
          remoteTaskId: taskId,
          errorMessage: `远端已生成成功，但拉回本地失败（${dlErr}），任务号已保留，请稍后再次点击「查单找回」重新下载，切勿重发。`,
        });
        return { ok: false, job: keepRecoverable, message: keepRecoverable.errorMessage! };
      }
      const durationSec = await probeFileDurationSec(path.join(dir, media.mediaPath), "video");
      const shotId = job.shotId;
      const done = this.projects.withProjectDb(input.projectId, (db) =>
        db.transaction(() => {
          // Another window may already have finished this same lookup while we downloaded.
          const current = getJobRow(this.projects, input.projectId, job.id);
          if (current?.status === "succeeded") return current;
          if (!current || current.status !== "unknown" && current.status !== "running") {
            throw new Error("任务状态已变化，请刷新任务列表。");
          }
          recordSuccessfulTakeInDb(this.projects, {
            projectId: input.projectId,
            shotId,
            kind: "video",
            media,
            promptSnapshot: job.summaryText,
            providerInfo: `${snapshot.providerLabel} · 手动查单找回`,
            durationSec,
          });
          const completed = updateJobRow(this.projects, input.projectId, job.id, {
            status: "succeeded",
            remoteTaskId: taskId,
            progress: 100,
            errorMessage: null,
          });
          settleBudgetByJobIdInDb(this.projects, input.projectId, job.id, "succeeded", taskId);
          return completed;
        }),
      );
      return { ok: true, job: done, message: "查单成功！已找回视频并保存为候选版本，确认后可采用。" };
    }
    if (res.status === "failed") {
      const failed = updateJobRow(this.projects, input.projectId, job.id, {
        status: "failed",
        remoteTaskId: taskId,
        errorMessage: res.errorMessage || "远端任务执行失败",
      });
      settleBudgetByJobIdInDb(this.projects, input.projectId, job.id, "failed", taskId);
      return { ok: false, job: failed, message: failed.errorMessage || "远端任务已失败" };
    }
    const pending = updateJobRow(this.projects, input.projectId, job.id, {
      status: "unknown",
      remoteTaskId: taskId,
      errorMessage: res.status === "missing_media"
        ? `${res.errorMessage || "远端没有可用视频"}，已保留任务号，切勿重发。`
        : `远端仍在处理中（${res.rawStatusLabel}），请稍后再次点击查单，切勿重发。`,
    });
    return { ok: false, job: pending, message: pending.errorMessage! };
  }
}
