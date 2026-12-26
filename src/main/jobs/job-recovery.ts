import path from "node:path";
import type { Job } from "../../shared/types/domain";
import type { JobExecutionResult } from "../../shared/types/jobs";
import type { OAuthManager } from "../auth/auth-manager";
import { probeFileDurationSec } from "../media/motion-filters";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { activeJobIdsForProject } from "./in-flight-generation";
import {
  downloadRecoveredVideo,
  queryRecoverableVideoTask,
  supportsAsyncRecovery,
} from "./job-dispatcher";
import {
  getJobRow,
  recordSuccessfulTakeInDb,
  resolveTrustedLockedSecrets,
  settleBudgetByJobIdInDb,
  updateJobRow,
  type LockedProviderSnapshot,
} from "./job-persistence";

/** Refuse a contradictory ledger or ambiguous same-account ID. Older jobs
 * may have a persisted ID but no ledger, so absence alone is not a mismatch. */
export function recoveryConflict(db: import("../storage/sqlite-driver").SqliteDriver, job: Job, taskId: string) {
  const ledgers = db.all<{remote_task_id: string | null; shot_id: string | null; input_sha256: string; dispatch_id: string}>(
    "SELECT remote_task_id,shot_id,input_sha256,dispatch_id FROM budget_ledger WHERE project_id=? AND job_id=?",
    job.projectId, job.id);
  if (ledgers.length > 1 || ledgers.some(row => row.shot_id !== job.shotId ||
      row.input_sha256 !== job.inputSha256 || row.dispatch_id !== job.idempotencyKey ||
      (row.remote_task_id && row.remote_task_id.trim() !== taskId))) return true;
  const source = JSON.parse(job.providerSnapshot) as LockedProviderSnapshot;
  const other = db.all<{provider_snapshot: string}>(
    "SELECT provider_snapshot FROM jobs WHERE project_id=? AND id<>? AND trim(remote_task_id)=?",
    job.projectId, job.id, taskId);
  return other.some(row => {
    try {
      const account = JSON.parse(row.provider_snapshot) as LockedProviderSnapshot;
      return account.source === source.source && account.sourceId === source.sourceId;
    } catch { return true; }
  });
}

/** Re-read the job inside the same write transaction as the candidate and ledger.
 * A concurrent GET may have completed or the requested remote ID may have changed. */
export function commitRecoveryIfCurrent(
  projects: ProjectStore,
  original: Job,
  taskId: string,
  commit: () => JobExecutionResult,
): JobExecutionResult {
  return projects.withProjectDb(original.projectId, (db) => db.transaction(() => {
    const current = getJobRow(projects, original.projectId, original.id);
    if (!current) throw new Error("任务已不存在，请刷新任务列表。");
    if (current.projectId !== original.projectId || current.shotId !== original.shotId ||
        current.kind !== original.kind || current.inputSha256 !== original.inputSha256 ||
        current.providerSnapshot !== original.providerSnapshot ||
        current.remoteTaskId !== original.remoteTaskId || !taskId.trim() || current.remoteTaskId?.trim() !== taskId.trim()) {
      return { ok: false, job: current, message: "任务或远端任务号已变化，请刷新任务列表。" };
    }
    if (current.status === "succeeded") {
      return { ok: true, job: current, message: "该任务已成功，保留已保存的结果。" };
    }
    if (current.status !== "unknown" || activeJobIdsForProject(original.projectId).has(original.id)) {
      return { ok: false, job: current, message: "任务状态已变化，请刷新任务列表。" };
    }
    if (recoveryConflict(db, current, taskId))
      return { ok: false, job: current, message: "原单号冲突，请人工核账，未写回结果。" };
    return commit();
  }));
}

export async function recoverVideoResult(
  job: Job,
  taskId: string,
  projects: ProjectStore,
  globalConfig: GlobalConfigStore,
  oauth: OAuthManager,
  fetcher: typeof fetch,
): Promise<JobExecutionResult> {
  const snapshot = JSON.parse(job.providerSnapshot) as LockedProviderSnapshot;
  if (!taskId.trim() || job.remoteTaskId?.trim() !== taskId.trim())
    return { ok: false, job, message: "缺少已落盘的原单号，请在原账号查账。不能用手填编号关联其他回片。" };
  if (job.kind !== "video" || !supportsAsyncRecovery(snapshot.protocol)) {
    return {
      ok: false,
      job,
      message: "当前仅 Google Gemini、可灵、即梦 Seedance、Grok 与 ComfyUI 异步视频任务支持凭任务号查单找回。",
    };
  }

  let creds: { apiKey: string; secondaryKey: string | null; trustedBaseUrl: string };
  try {
    creds = await resolveTrustedLockedSecrets(snapshot, globalConfig, oauth, job.kind, Boolean(taskId.trim() && job.remoteTaskId?.trim() === taskId.trim()));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, job, message: msg };
  }

  const res = await queryRecoverableVideoTask(snapshot, creds, taskId, fetcher);

  if (res.status === "succeed" && (res.downloadUrl || res.inlineBase64) && job.shotId) {
    const dir = projects.resolveProjectDir(job.projectId)!;
    let media: { mediaPath: string; mediaSha256: string };
    try {
      media = await downloadRecoveredVideo(res, creds, dir, fetcher);
    } catch (err) {
      const dlErr = err instanceof Error ? err.message : String(err);
      return commitRecoveryIfCurrent(projects, job, taskId, () => {
        const keepRecoverable = updateJobRow(projects, job.projectId, job.id, {
          status: "unknown",
          remoteTaskId: taskId,
          errorMessage: `远端已生成成功，但拉回本地失败（${dlErr}），任务号已保留，请稍后再次点击「查单找回」重新下载，切勿重发。`,
        });
        return { ok: false, job: keepRecoverable, message: keepRecoverable.errorMessage! };
      });
    }
    const durationSec = await probeFileDurationSec(path.join(dir, media.mediaPath), "video");
    const shotId = job.shotId;
    return commitRecoveryIfCurrent(projects, job, taskId, () => {
      recordSuccessfulTakeInDb(projects, {
        projectId: job.projectId,
        shotId,
        kind: "video", candidateOnly: true, jobId: job.id,
        media,
        promptSnapshot: job.summaryText,
        providerInfo: `${snapshot.providerLabel} · 手动查单找回${snapshot.requestedVideoTier ? ` [tier:${snapshot.requestedVideoTier}]` : ""}`,
        durationSec,
      });
      const completed = updateJobRow(projects, job.projectId, job.id, {
        status: "succeeded",
        remoteTaskId: taskId,
        progress: 100,
        errorMessage: null,
      });
      const unpriced = snapshot.protocol === "xai-official" && !res.receipt;
      settleBudgetByJobIdInDb(projects, job.projectId, job.id, unpriced ? "unknown" : "succeeded", taskId,
        res.receipt ?? (unpriced ? { note: "xAI 查单已找回视频，缺少费用回执，请核账。" } : undefined));
      return { ok: true, job: completed, message: "查单成功！已找回视频并保存为候选版本，确认后可采用。" };
    });
  }
  return commitRecoveryIfCurrent(projects, job, taskId, () => {
    if (res.status === "failed") {
      const failed = updateJobRow(projects, job.projectId, job.id, {
        status: "failed",
        remoteTaskId: taskId,
        errorMessage: res.errorMessage || "远端任务执行失败",
      });
      settleBudgetByJobIdInDb(projects, job.projectId, job.id, "failed", taskId);
      return { ok: false, job: failed, message: failed.errorMessage || "远端任务已失败" };
    }
    const pending = updateJobRow(projects, job.projectId, job.id, {
      status: "unknown",
      remoteTaskId: taskId,
      errorMessage: res.status === "missing_media"
        ? `${res.errorMessage || "远端没有可用视频"}，已保留任务号，切勿重发。`
        : `远端仍在处理中（${res.rawStatusLabel}），请稍后再次点击查单，切勿重发。`,
    });
    return { ok: false, job: pending, message: pending.errorMessage! };
  });
}
