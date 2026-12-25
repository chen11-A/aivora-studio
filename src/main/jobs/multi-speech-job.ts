import { randomUUID } from "node:crypto";
import type { GenerationPlan, JobExecutionResult } from "../../shared/types/jobs";
import { buildMultiSpeechSnapshot } from "../../shared/speech-selection";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import type { OAuthManager } from "../auth/auth-manager";
import { assembleSpeechTurns } from "../media/speech-turn-assembly";
import { probeFileDurationSec } from "../media/motion-filters";
import path from "node:path";
import { trackPaidGeneration } from "./in-flight-generation";
import { executeSpeechTurns } from "./speech-turn-executor";
import { quotePaidAction } from "./budget-pricing";
import { settleBudgetEntry } from "./budget-ledger";
import { lockedModelAvailability } from "./locked-model-availability";
import { insertRunningJobRowInDb, recordSuccessfulTakeInDb, resolveTrustedLockedSecrets, updateJobRow, type LockedProviderSnapshot } from "./job-persistence";
import { detectGenerationPlanDrift, PlanDriftError } from "./plan-drift";
import { resolveProviderConcurrencyLimit, resolveProviderGlobalConcurrencyLimit, type ProviderRateLimiter } from "./provider-rate-limiter";
import type { Job } from "../../shared/types/domain";
import { activeJobIdsForProject } from "./in-flight-generation";

export async function recoverMultiSpeechJob(input: { projectId: string; job: Job; projects: ProjectStore; globalConfig: GlobalConfigStore; oauth: OAuthManager; fetcher: typeof fetch }): Promise<JobExecutionResult | null> {
  const { job, projectId } = input;
  const snapshot = JSON.parse(job.providerSnapshot) as LockedProviderSnapshot & { multiSpeechPlan?: GenerationPlan };
  if (!snapshot.multiSpeechPlan) return null;
  if (activeJobIdsForProject(projectId).has(job.id)) return { ok: false, job, message: "原任务仍在运行，请等待完成。" };
  const plan = snapshot.multiSpeechPlan;
  if (plan.projectId !== projectId || plan.shotId !== job.shotId || plan.inputSha256 !== job.inputSha256) return { ok: false, job, message: "逐句任务记录不一致，禁止找回。" };
  try {
    const creds = await resolveTrustedLockedSecrets(snapshot, input.globalConfig, input.oauth);
    return await runMultiSpeechJob({ ...input, plan, snapshot, creds, existingJobId: job.id, recoverOnly: true });
  } catch (error) { return { ok: false, job, message: error instanceof Error ? error.message : String(error) }; }
}

export async function executeQueuedMultiSpeech(input: {
  projects: ProjectStore; globalConfig: GlobalConfigStore; oauth: OAuthManager; fetcher: typeof fetch;
  plan: GenerationPlan; snapshot: LockedProviderSnapshot; jobId: string; rateLimiter: ProviderRateLimiter;
  activeInputHashes: Set<string>; inFlightStates: Map<string, { projectId: string; controller: AbortController; dispatched: boolean; cancelledByUser: boolean }>;
}): Promise<JobExecutionResult> {
  const { plan, snapshot, jobId } = input;
  input.activeInputHashes.add(plan.inputSha256);
  const cancel = { projectId: plan.projectId, controller: new AbortController(), dispatched: false, cancelledByUser: false };
  input.inFlightStates.set(jobId, cancel);
  let release: (() => void) | null = null;
  try {
    release = await input.rateLimiter.acquire(`${snapshot.protocol}:${snapshot.sourceId}`, resolveProviderConcurrencyLimit(snapshot.protocol, plan.kind, snapshot.baseUrl), cancel.controller.signal, { capability: "speech", globalLimit: resolveProviderGlobalConcurrencyLimit(snapshot.protocol, snapshot.baseUrl) });
    const creds = await resolveTrustedLockedSecrets(snapshot, input.globalConfig, input.oauth);
    return await runMultiSpeechJob({ ...input, creds, fetcher: (url, init) => input.fetcher(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, cancel.controller.signal]) : cancel.controller.signal }), newJobId: jobId, assertNotCancelled: () => { if (cancel.controller.signal.aborted) throw new Error("任务已停止，未发送后续对白"); }, onDispatch: () => { cancel.dispatched = true; } });
  } finally { release?.(); input.inFlightStates.delete(jobId); input.activeInputHashes.delete(plan.inputSha256); }
}

export async function runMultiSpeechJob(input: {
  projects: ProjectStore; globalConfig: GlobalConfigStore; plan: GenerationPlan; snapshot: LockedProviderSnapshot;
  creds: { apiKey: string; secondaryKey: string | null; trustedBaseUrl: string }; fetcher: typeof fetch;
  existingJobId?: string; recoverOnly?: boolean;
  newJobId?: string; assertNotCancelled?: () => void; onDispatch?: () => void;
}): Promise<JobExecutionResult> {
  const { projects, globalConfig, plan, snapshot, creds } = input;
  const turns = plan.lockedInput.speechTurns;
  if (!turns?.length || (snapshot.protocol !== "openai-tts" && snapshot.protocol !== "gemini-official" && snapshot.protocol !== "fish-tts" && snapshot.protocol !== "elevenlabs-tts")) throw new Error("逐句配音计划或协议无效");
  if (plan.lockedInput.speechQuotedCents !== turns.length * quotePaidAction({ kind: "speech", modelId: snapshot.modelId }).quotedCents) throw new Error("逐句报价已变化，请重新确认");
  const jobId = input.existingJobId ?? input.newJobId ?? `job_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  if (!input.existingJobId) projects.withProjectDb(plan.projectId, (db) => db.transaction(() => {
    insertRunningJobRowInDb(db, { jobId, projectId: plan.projectId, shotId: plan.shotId, kind: "speech", idempotencyKey: plan.idempotencyKey, inputSha256: plan.inputSha256, providerSnapshotJson: JSON.stringify({ ...snapshot, multiSpeechPlan: plan }), summaryText: `${plan.shotTitle} · 逐句配音` });
  }));
  const finish = trackPaidGeneration(plan.projectId, `multi:${jobId}`, jobId);
  const assertCurrent = () => {
    input.assertNotCancelled?.();
    if (!input.recoverOnly) {
      const unavailable = lockedModelAvailability(globalConfig, snapshot);
      if (unavailable) throw new Error(unavailable);
    }
    const drift = detectGenerationPlanDrift(projects.openProject(plan.projectId), plan, { multiTurnDispatch: true });
    if (drift.drifted) throw new PlanDriftError(drift.reasons);
    const current = globalConfig.getProviderCredentials(snapshot.sourceId);
    if (!current || !current.view.enabled || current.view.baseUrl !== snapshot.baseUrl || current.view.protocol !== snapshot.protocol || current.apiKey !== creds.apiKey || current.secondaryKey !== creds.secondaryKey) throw new Error("配音服务或授权已变更，请重新确认");
  };
  try {
    assertCurrent();
    const generated = await executeSpeechTurns({ projects, projectId: plan.projectId, shotId: plan.shotId, approvalId: plan.planId, turns, protocol: snapshot.protocol, baseUrl: creds.trustedBaseUrl, apiKey: creds.apiKey, modelId: snapshot.modelId, providerLabel: snapshot.providerLabel, fetcher: input.fetcher, assertCurrent, recoverOnly: input.recoverOnly, onDispatch: input.onDispatch });
    const dir = projects.resolveProjectDir(plan.projectId)!;
    const assembled = await assembleSpeechTurns(dir, generated);
    const durationSec = await probeFileDurationSec(path.join(dir, assembled.mediaPath), "speech");
    assertCurrent();
    const done = projects.withProjectDb(plan.projectId, (db) => db.transaction(() => {
      recordSuccessfulTakeInDb(projects, { projectId: plan.projectId, shotId: plan.shotId, kind: "speech", media: assembled, promptSnapshot: buildMultiSpeechSnapshot(turns, assembled.cues), providerInfo: `${snapshot.providerLabel} · 逐句配音`, durationSec });
      return updateJobRow(projects, plan.projectId, jobId, { status: "succeeded", progress: 100, errorMessage: null });
    }));
    return { ok: true, job: done, message: "逐句配音已生成并合成为候选，请试听后采用。" };
  } catch (error) {
    if (!input.recoverOnly) projects.withProjectDb(plan.projectId, (db) => db.transaction(() => {
      const unsent = db.all<{ turn_id: string; ledger_id: string }>("SELECT turn_id, ledger_id FROM speech_turn_jobs WHERE approval_id = ? AND status = 'reserved'", plan.planId);
      for (const row of unsent) {
        settleBudgetEntry(db, row.ledger_id, "failed", { note: "逐句任务未发送，预留已释放" });
        db.run("UPDATE speech_turn_jobs SET status = 'released' WHERE approval_id = ? AND turn_id = ?", plan.planId, row.turn_id);
      }
    }));
    const count = projects.withProjectDb(plan.projectId, (db) => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM speech_turn_jobs WHERE approval_id = ? AND status IN ('dispatched', 'succeeded', 'unknown')", plan.planId)?.n ?? 0);
    const message = `逐句配音未完成：${error instanceof Error ? error.message : String(error)}${count ? "；已发送或完成的轮次会保留，禁止重复提交。" : ""}`;
    const job = updateJobRow(projects, plan.projectId, jobId, { status: count ? "unknown" : "failed", errorMessage: message });
    return { ok: false, job, message };
  } finally { finish(); }
}
