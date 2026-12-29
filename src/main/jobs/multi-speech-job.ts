import { partialSpeech, speechReuse } from "./speech-partial";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Job } from "../../shared/types/domain";
import type { GenerationPlan, JobExecutionResult } from "../../shared/types/jobs";
import { buildMultiSpeechSnapshot } from "../../shared/speech-selection";
import type { OAuthManager } from "../auth/auth-manager";
import { probeFileDurationSec } from "../media/motion-filters";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { settleBudgetEntry } from "./budget-ledger";
import { quotePaidAction } from "./budget-pricing";
import { activeJobIdsForProject, trackPaidGeneration } from "./in-flight-generation";
import {
  getJobRow,
  hasPendingJobForInputInDb,
  insertRunningJobRowInDb,
  recordSuccessfulTakeInDb,
  resolveTrustedLockedSecrets,
  updateJobRow,
  type LockedProviderSnapshot,
} from "./job-persistence";
import { lockedModelAvailability } from "./locked-model-availability";
import { createPerformanceContractV2Extension } from "./performance-contract-v2";
import { detectGenerationPlanDrift, PlanDriftError } from "./plan-drift";
import {
  resolveProviderConcurrencyLimit,
  resolveProviderGlobalConcurrencyLimit,
  type ProviderRateLimiter,
} from "./provider-rate-limiter";
import { assembleSpeechTurns } from "./speech-turn-assembly";
import { executeSpeechTurns } from "./speech-turn-executor";
import { prepareSpeechTurns, type LockedSpeechTurn } from "./speech-turn-plan";

function resolveLockedSpeechTurnsForJob(
  projects: ProjectStore,
  plan: GenerationPlan,
  snapshot: LockedProviderSnapshot & { multiSpeechTurns?: LockedSpeechTurn[] },
): LockedSpeechTurn[] {
  const lockedTurns = plan.lockedInput.speechTurns;
  if (!lockedTurns?.length) {
    throw new Error("逐句配音计划无效");
  }
  if (snapshot.multiSpeechTurns?.length === lockedTurns.length) {
    const matches = snapshot.multiSpeechTurns.every((turn, idx) => {
      const locked = lockedTurns[idx]!;
      return (
        turn.id === locked.turnId &&
        turn.speaker === locked.speaker &&
        turn.text === locked.text &&
        turn.voiceId === locked.voiceId
      );
    });
    if (matches) return snapshot.multiSpeechTurns;
  }
  const ws = projects.openProject(plan.projectId);
  const shot = ws.shots.find((s) => s.id === plan.shotId);
  if (!shot) throw new Error("镜头不存在");
  const prepared = prepareSpeechTurns(shot, ws.assets);
  const matches =
    prepared.length === lockedTurns.length &&
    prepared.every((turn, idx) => {
      const locked = lockedTurns[idx]!;
      return (
        turn.id === locked.turnId &&
        turn.speaker === locked.speaker &&
        turn.text === locked.text &&
        turn.voiceId === locked.voiceId
      );
    });
  if (!matches) throw new Error("逐句角色、台词或声线已变化，请重新确认");
  return prepared;
}

export async function recoverMultiSpeechJob(input: {
  projectId: string;
  job: Job;
  projects: ProjectStore;
  globalConfig: GlobalConfigStore;
  oauth: OAuthManager;
  fetcher: typeof fetch;
}): Promise<JobExecutionResult | null> {
  const { job, projectId } = input;
  const snapshot = JSON.parse(job.providerSnapshot) as LockedProviderSnapshot & {
    multiSpeechPlan?: GenerationPlan;
    multiSpeechTurns?: LockedSpeechTurn[];
  };
  if (!snapshot.multiSpeechPlan) return null;
  if (activeJobIdsForProject(projectId).has(job.id)) {
    return { ok: false, job, message: "原任务仍在运行，请等待完成。" };
  }
  const plan = snapshot.multiSpeechPlan;
  if (
    plan.projectId !== projectId ||
    plan.shotId !== job.shotId || plan.idempotencyKey !== job.idempotencyKey ||
    plan.inputSha256 !== job.inputSha256
  ) {
    return { ok: false, job, message: "逐句任务记录不一致，禁止找回。" };
  }
  try {
    const creds = await resolveTrustedLockedSecrets(snapshot, input.globalConfig, input.oauth);
    if (activeJobIdsForProject(projectId).has(job.id) || getJobRow(input.projects, projectId, job.id)?.status !== "unknown") {
      throw new Error("任务已恢复或正在处理");
    }
    return await runMultiSpeechJob({
      ...input,
      plan,
      snapshot,
      creds,
      existingJobId: job.id,
      recoverySnapshot: job.providerSnapshot,
      recoverOnly: true,
    });
  } catch (error) {
    return {
      ok: false,
      job,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function executeQueuedMultiSpeech(input: {
  assertApproved: () => void;
  projects: ProjectStore;
  globalConfig: GlobalConfigStore;
  oauth: OAuthManager;
  fetcher: typeof fetch;
  plan: GenerationPlan;
  snapshot: LockedProviderSnapshot;
  jobId: string;
  rateLimiter: ProviderRateLimiter;
  activeInputHashes: Set<string>;
  inFlightStates: Map<
    string,
    {
      projectId: string;
      controller: AbortController;
      dispatched: boolean;
      cancelledByUser: boolean;
    }
  >;
}): Promise<JobExecutionResult> {
  const { plan, snapshot, jobId } = input;
  input.activeInputHashes.add(plan.inputSha256);
  const cancel = {
    projectId: plan.projectId,
    controller: new AbortController(),
    dispatched: false,
    cancelledByUser: false,
  };
  input.inFlightStates.set(jobId, cancel);
  let release: (() => void) | null = null;
  try {
    release = await input.rateLimiter.acquire(
      `${snapshot.protocol}:${snapshot.sourceId}`,
      resolveProviderConcurrencyLimit(snapshot.protocol, plan.kind, snapshot.baseUrl),
      cancel.controller.signal,
      {
        capability: "speech",
        globalLimit: resolveProviderGlobalConcurrencyLimit(snapshot.protocol, snapshot.baseUrl),
      },
    );
    if (cancel.controller.signal.aborted) throw new Error("取消排队，本次未发送。");
    const send = input.rateLimiter.monitor(`${snapshot.protocol}:${snapshot.sourceId}`, "speech", input.fetcher);
    const creds = await resolveTrustedLockedSecrets(snapshot, input.globalConfig, input.oauth);
    if (cancel.controller.signal.aborted) throw new Error("取消排队，本次未发送。");
    return await runMultiSpeechJob({
      ...input,
      creds,
      fetcher: (url, init) =>
        send(url, {
          ...init,
          signal: init?.signal
            ? AbortSignal.any([init.signal, cancel.controller.signal])
            : cancel.controller.signal,
        }),
      cancelled: () => cancel.cancelledByUser,
      newJobId: jobId,
      expectedTotalQuotedCents: snapshot.speechQuoteCents,
      assertApproved: input.assertApproved,
      assertNotCancelled: () => {
        if (cancel.controller.signal.aborted) throw new Error("任务已停止，未发送后续对白");
      },
      onDispatch: () => {
        cancel.dispatched = true;
      },
    });
  } finally {
    release?.();
    input.inFlightStates.delete(jobId);
    input.activeInputHashes.delete(plan.inputSha256);
  }
}

export async function runMultiSpeechJob(input: {
  projects: ProjectStore;
  globalConfig: GlobalConfigStore;
  plan: GenerationPlan;
  snapshot: LockedProviderSnapshot & { multiSpeechTurns?: LockedSpeechTurn[] };
  creds: { apiKey: string; secondaryKey: string | null; trustedBaseUrl: string };
  fetcher: typeof fetch;
  existingJobId?: string;
  recoverOnly?: boolean;
  recoverySnapshot?: string;
  newJobId?: string;
  cancelled?: () => boolean;
  assertNotCancelled?: () => void;
  assertApproved?: () => void;
  onDispatch?: () => void;
  expectedTotalQuotedCents?: number;
}): Promise<JobExecutionResult> {
  const { projects, globalConfig, plan, snapshot, creds } = input;
  if (
    !plan.lockedInput.speechTurns?.length ||
    (snapshot.protocol !== "openai-tts" &&
      snapshot.protocol !== "gemini-official" &&
      snapshot.protocol !== "fish-tts" &&
      snapshot.protocol !== "elevenlabs-tts")
  ) {
    throw new Error("逐句配音计划或协议无效");
  }
  const turns = resolveLockedSpeechTurnsForJob(projects, plan, snapshot);
  const currentTotalCents =
    (turns.length - (snapshot.speechRetry?.reuse.length ?? 0)) * quotePaidAction({ kind: "speech", modelId: snapshot.modelId }).quotedCents;
  if (
    input.expectedTotalQuotedCents !== undefined &&
    input.expectedTotalQuotedCents !== currentTotalCents
  ) {
    throw new Error("逐句报价已变化，请重新确认");
  }

  const jobId =
    input.existingJobId ??
    input.newJobId ??
    `job_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

  if (!input.existingJobId) {
    projects.withProjectDb(plan.projectId, (db) =>
      db.transaction(() => {
        if (hasPendingJobForInputInDb(projects, plan.projectId, plan.inputSha256).pending) {
          throw new Error("相同配音已在执行或等待查单，禁止重复提交");
        }
        const retry = speechReuse(db, projects.resolveProjectDir(plan.projectId)!, plan, snapshot);
        if (JSON.stringify(retry) !== JSON.stringify(snapshot.speechRetry)) throw new Error("已完成的对白记录变化，请重新确认。");
        insertRunningJobRowInDb(db, {
          jobId,
          projectId: plan.projectId,
          shotId: plan.shotId,
          kind: "speech",
          idempotencyKey: plan.idempotencyKey,
          inputSha256: plan.inputSha256,
          providerSnapshotJson: JSON.stringify({
            ...snapshot,
            multiSpeechPlan: plan,
            multiSpeechTurns: turns,
          }),
          summaryText: `${plan.shotTitle} · 逐句配音`,
        });
      }),
    );
  }

  const finish = trackPaidGeneration(plan.projectId, `multi:${jobId}`, jobId);
  const perfV2Ext = createPerformanceContractV2Extension();

  const assertCurrent = () => {
    input.assertNotCancelled?.();
    if (!input.recoverOnly) {
      const unavailable = lockedModelAvailability(globalConfig, snapshot);
      if (unavailable) throw new Error(unavailable);
    }
    const workspace = projects.openProject(plan.projectId);
    const shot = workspace.shots.find((s) => s.id === plan.shotId);
    if (!shot || JSON.stringify(prepareSpeechTurns(shot, workspace.assets)) !== JSON.stringify(turns)) {
      throw new Error("逐句角色、台词、声线或时间已变化，请重新确认");
    }
    const drift = detectGenerationPlanDrift(workspace, plan, {
      extensions: [perfV2Ext],
    });
    if (drift.drifted) throw new PlanDriftError(drift.reasons);
    const current = globalConfig.getProviderCredentials(snapshot.sourceId);
    if (
      !current ||
      !current.view.enabled ||
      current.view.baseUrl !== snapshot.baseUrl ||
      current.view.protocol !== snapshot.protocol ||
      current.apiKey !== creds.apiKey ||
      current.secondaryKey !== creds.secondaryKey
    ) {
      throw new Error("配音服务或授权已变更，请重新确认");
    }
  };

  try {
    assertCurrent();
    input.assertApproved?.();
    const generated = await executeSpeechTurns({
      projects,
      projectId: plan.projectId,
      shotId: plan.shotId,
      approvalId: plan.planId,
      retry: snapshot.speechRetry,
      turns,
      protocol: snapshot.protocol,
      baseUrl: creds.trustedBaseUrl,
      apiKey: creds.apiKey,
      modelId: snapshot.modelId,
      providerLabel: snapshot.providerLabel,
      fetcher: input.fetcher,
      assertCurrent: () => { assertCurrent(); input.assertApproved?.(); },
      recoverOnly: input.recoverOnly,
      onDispatch: input.onDispatch,
    });
    const dir = projects.resolveProjectDir(plan.projectId)!;
    const assembled = await assembleSpeechTurns(dir, generated);
    const durationSec = await probeFileDurationSec(path.join(dir, assembled.mediaPath), "speech");
    assertCurrent();
    const done = projects.withProjectDb(plan.projectId, (db) =>
      db.transaction(() => {
        const active = getJobRow(projects, plan.projectId, jobId);
        if (!active || active.status !== (input.recoverOnly ? "unknown" : "running") ||
            active.shotId !== plan.shotId || active.idempotencyKey !== plan.idempotencyKey ||
            active.inputSha256 !== plan.inputSha256 ||
            (input.recoverOnly && active.providerSnapshot !== input.recoverySnapshot)) {
          throw new Error("任务状态已变化，请刷新");
        }
        recordSuccessfulTakeInDb(projects, {
          candidateOnly: true, jobId,
          projectId: plan.projectId,
          shotId: plan.shotId,
          kind: "speech",
          media: assembled,
          promptSnapshot: buildMultiSpeechSnapshot(turns, assembled.cues),
          providerInfo: `${snapshot.providerLabel} · 逐句配音`,
          durationSec,
        });
        return updateJobRow(projects, plan.projectId, jobId, {
          status: "succeeded",
          progress: 100,
          errorMessage: null,
        });
      }),
    );
    return {
      ok: true,
      job: done,
      message: "逐句配音已生成并合成为候选，请试听后采用。",
    };
  } catch (error) {
    if (!input.recoverOnly) {
      projects.withProjectDb(plan.projectId, (db) =>
        db.transaction(() => {
          const unsent = db.all<{ turn_id: string; ledger_id: string }>(
            "SELECT turn_id, ledger_id FROM speech_turn_jobs WHERE approval_id = ? AND status = 'reserved'",
            plan.planId,
          );
          for (const row of unsent) {
            settleBudgetEntry(db, row.ledger_id, "failed", {
              note: "逐句任务未发送，预留已释放",
            });
            db.run(
              "UPDATE speech_turn_jobs SET status = 'released' WHERE approval_id = ? AND turn_id = ?",
              plan.planId,
              row.turn_id,
            );
          }
        }),
      );
    }
    const count = projects.withProjectDb(
      plan.projectId,
      (db) =>
        db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM speech_turn_jobs WHERE approval_id = ? AND status IN ('dispatched', 'succeeded', 'unknown')",
          plan.planId,
        )?.n ?? 0,
    );
    const partial = !input.recoverOnly && projects.withProjectDb(plan.projectId, db =>
      partialSpeech(db, plan.projectId, plan.shotId, plan.planId, turns.length));
    const userStopped = input.cancelled?.() ?? false;
    const message = userStopped && !count
      ? "已停止本地配音，请核对逐句任务记录。"
      : userStopped && !partial
        ? "已停止本地等待。已发送的对白可能仍在计费，请核对原任务。"
        : partial ? "配音中断，重新准备计划后只补未发送或明确拒绝的句子。" : `逐句配音未完成：${error instanceof Error ? error.message : String(error)}${count ? "；已发送或完成的轮次会保留，禁止重复提交。" : ""}`;
    const current = getJobRow(projects, plan.projectId, jobId);
    if (current && current.status !== (input.recoverOnly ? "unknown" : "running")) {
      return { ok: false, job: current, message };
    }
    const job = updateJobRow(projects, plan.projectId, jobId, {
      status: count && !partial ? "unknown" : userStopped && !count ? "cancelled" : "failed",
      errorMessage: message,
    });
    return { ok: false, job, message };
  } finally {
    finish();
  }
}
