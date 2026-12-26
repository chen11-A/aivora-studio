import { partialSpeech, type speechReuse } from "./speech-partial";
import { safeDiagnostic } from "../storage/private-diagnostics";
import { releaseUnsentBudget, settleBudgetEntry } from "./budget-ledger";
import { isActiveReservation } from "./in-flight-generation";
import { randomUUID } from "node:crypto";
import type { UpstreamAdoptedTakeSnapshot } from "../../shared/types/continuity";
import type { Job, TakeKind } from "../../shared/types/domain";
import type { LockedReferenceMediaItem } from "../../shared/types/jobs";
import { CHATGPT_MEDIA_UNSUPPORTED, type CustomProviderProtocol } from "../../shared/types/provider";
import type { OAuthManager } from "../auth/auth-manager";
import { GROK_API } from "../auth/grok-oauth";
import type { KlingVideoMode } from "../providers/kling-adapter";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";

export type LockedProviderSnapshot = {
  billingProject?: string;
  credentialGeneration?: string;
  gptCatalogEvidence?: string;
  providerCatalogRevision?: string;
  rightsRevision?: number;
  approvedCents?: number;
  source: "oauth" | "provider";
  sourceId: string;
  providerLabel: string;
  protocol: CustomProviderProtocol | "oauth-grok" | "oauth-chatgpt";
  baseUrl: string;
  modelId: string;
  klingMode?: KlingVideoMode;
  multiSpeechTurns?: import("./speech-turn-plan").LockedSpeechTurn[];
  speechQuoteCents?: number;
  speechRetry?: ReturnType<typeof speechReuse>;
  requestedVideoTier?: "draft" | "final";
  requestSnapshot?: {
    referenceItems: LockedReferenceMediaItem[];
    sentReferenceItems: LockedReferenceMediaItem[];
    upstreamAdoptedTake: UpstreamAdoptedTakeSnapshot | null;
    continuityDirectives?: string[];
  };
};

/**
 * Verifies that the snapshot stored inside `project.db` matches a trusted local account
 * or provider configuration in `global.db` BEFORE releasing any local token or API key.
 */
export async function resolveTrustedLockedSecrets(
  snapshot: LockedProviderSnapshot,
  globalConfig: GlobalConfigStore,
  oauth: OAuthManager,
  kind?: Job["kind"],
  acceptedQuery = false,
): Promise<{ apiKey: string; secondaryKey: string | null; trustedBaseUrl: string }> {
  const cleanUrl = (u: string) => u.trim().replace(/\/+$/, "");

  // ChatGPT login is only consumed by the text Responses client, never as a media API key.
  if (snapshot.protocol === "oauth-chatgpt" || (snapshot.source === "oauth" && snapshot.sourceId === "chatgpt-web")) {
    throw new Error(CHATGPT_MEDIA_UNSUPPORTED);
  }
  if (snapshot.source === "oauth") {
    const canonicalBaseUrl = cleanUrl(GROK_API);
    if (
      snapshot.sourceId !== "grok-web" ||
      snapshot.protocol !== "oauth-grok" ||
      cleanUrl(snapshot.baseUrl) !== canonicalBaseUrl
    ) {
      throw new Error(
        "安全拦截：工程内记录的账号或接口地址与本机官方授权配置不匹配，已拒绝携带本机凭据发起请求。",
      );
    }
    if (!acceptedQuery) throw new Error("旧 Grok 授权仅可查询已受理任务。");
    const token = oauth.getAcceptedGrokQueryToken();
    return { apiKey: token, secondaryKey: null, trustedBaseUrl: canonicalBaseUrl };
  }

  const creds = (
    globalConfig.getProviderCredentials as (
      providerId: string,
      use?: "catalog" | { kind: "video"; modelId: string },
    ) => ReturnType<GlobalConfigStore["getProviderCredentials"]>
  )(snapshot.sourceId, kind === "video" ? { kind, modelId: snapshot.modelId } : undefined);
  if (!creds || !creds.apiKey) {
    throw new Error(`已锁定的厂家「${snapshot.providerLabel}」在本机未配置或凭据不可用`);
  }
  const trustedBaseUrl = cleanUrl(creds.view.baseUrl);
  if (creds.view.protocol !== snapshot.protocol || trustedBaseUrl !== cleanUrl(snapshot.baseUrl)) {
    throw new Error(
      `安全拦截：工程内记录的服务商地址（${snapshot.baseUrl}）与本机可信配置（${creds.view.baseUrl}）不匹配，已拒绝发送本机密钥。`,
    );
  }
  return { apiKey: creds.apiKey, secondaryKey: creds.secondaryKey, trustedBaseUrl };
}

export function rowToJob(row: Record<string, unknown>): Job {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    shotId: row.shot_id ? String(row.shot_id) : null,
    kind: row.kind as Job["kind"],
    status: row.status as Job["status"],
    idempotencyKey: String(row.idempotency_key),
    inputSha256: String(row.input_sha256),
    providerSnapshot: String(row.provider_snapshot ?? ""),
    remoteTaskId: row.remote_task_id ? String(row.remote_task_id) : null,
    summaryText: String(row.summary_text ?? ""),
    errorMessage: row.error_message ? safeDiagnostic(String(row.error_message)) : null,
    progress: Number(row.progress ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function reconcileOrphanRunningJobs(
  projects: ProjectStore,
  projectId: string,
  activeJobIds: ReadonlySet<string>,
): number {
  const now = new Date().toISOString();
  return projects.withProjectDb(projectId, (db) =>
    db.transaction(() => {
      const running = db.all<{ id: string; provider_snapshot: string; kind: string }>(
        `SELECT id, provider_snapshot, kind FROM jobs WHERE status = 'running'`,
      );
      let reconciled = 0;
      for (const row of running) {
        if (activeJobIds.has(row.id)) continue;
        // Turn reservations belong to the approval, not the parent job. Crash recovery
        // must release only proven unsent turns, never reissue an interrupted POST.
        if (row.kind === "speech") {
          let approval: unknown;
          try { approval = JSON.parse(row.provider_snapshot)?.multiSpeechPlan?.planId; }
          catch { /* Legacy jobs without a valid plan remain subject to the generic hold. */ }
          if (typeof approval === "string" && approval) {
            const turns = db.all<{ ledger_id: string; status: string; dispatched_to_network: number }>(
              `SELECT t.ledger_id, t.status, l.dispatched_to_network
               FROM speech_turn_jobs t JOIN budget_ledger l ON l.id=t.ledger_id
               WHERE t.approval_id=? AND t.project_id=? AND l.approval_id=t.approval_id`, approval, projectId,
            );
            for (const turn of turns) {
              if (turn.status === "reserved" && !turn.dispatched_to_network) {
                releaseUnsentBudget(db, turn.ledger_id, "中断前此句未发送，已释放预留");
                db.run("UPDATE speech_turn_jobs SET status='released' WHERE ledger_id=? AND status='reserved'", turn.ledger_id);
              } else if (turn.status === "dispatched") {
                db.run("UPDATE speech_turn_jobs SET status='unknown' WHERE ledger_id=? AND status='dispatched'", turn.ledger_id);
              }
            }
            const original = JSON.parse(row.provider_snapshot)?.multiSpeechPlan;
            if (original?.shotId && partialSpeech(db, projectId, original.shotId, approval, original.lockedInput?.speechTurns?.length)) {
              db.run("UPDATE jobs SET status='failed', error_message=?, updated_at=? WHERE id=? AND status='running'",
                "已保留完成句，请重新确认仅补未发或明确拒绝的对白。", now, row.id);
              reconciled++;
              continue;
            }
            if (turns.every(t => !t.dispatched_to_network && (t.status === "reserved" || t.status === "released"))) {
              db.run("UPDATE jobs SET status='cancelled', error_message=?, updated_at=? WHERE id=? AND status='running'",
                "中断前未发送任何对白，已释放预留，请重新确认。", now, row.id);
              reconciled++;
              continue;
            }
          }
        }
        const unsentLedger = db.get<{ id: string }>(
          `SELECT id FROM budget_ledger WHERE job_id = ? AND status = 'reserved' AND dispatched_to_network = 0 LIMIT 1`,
          row.id,
        );
        if (unsentLedger) {
          db.run(
            `UPDATE jobs
             SET status = 'cancelled',
                 error_message = COALESCE(error_message, '检测到崩溃前尚未发送网络请求，可在任务抽屉释放预占，再重新确认。'),
                 updated_at = ?
             WHERE id = ? AND status = 'running'`,
            now,
            row.id,
          );
        } else {
          db.run(
            `UPDATE jobs
             SET status = 'unknown',
                 error_message = COALESCE(error_message, '检测到上次运行中断，为防重复扣费已暂停自动重试；请凭任务号点击「查单找回」。'),
                 updated_at = ?
             WHERE id = ? AND status = 'running'`,
            now,
            row.id,
          );
          db.run(
            `UPDATE budget_ledger
             SET status = 'unknown_hold',
                 settled_cents = NULL,
                 note = '检测到上次运行中断，已同步转入 UNKNOWN 待核实防止重复扣费',
                 updated_at = ?
             WHERE job_id = ? AND status = 'reserved' AND dispatched_to_network = 1`,
            now,
            row.id,
          );
        }
        reconciled += 1;
      }
      // Transition dispatched orphan ledger entries (e.g. non-queue paid calls interrupted mid-flight)
      // while preserving unsent (dispatched_to_network = 0) entries as Case C for zero-drift resume in JobDrawer.
      const orphanDispatched = db.all<{ id: string; job_id: string | null }>(
        `SELECT id, job_id FROM budget_ledger
         WHERE project_id = ? AND status = 'reserved' AND dispatched_to_network = 1`,
        projectId,
      );
      for (const led of orphanDispatched) {
        if (isActiveReservation(projectId, led.id)) continue;
        if (led.job_id) {
          const jobStillActive = db.get<{ status: string }>(`SELECT status FROM jobs WHERE id = ?`, led.job_id);
          if (jobStillActive?.status === "running") continue;
        }
        db.run(
          `UPDATE budget_ledger
           SET status = 'unknown_hold',
               settled_cents = NULL,
               note = '检测到发包后中断的孤儿预占，已转入 UNKNOWN 待核实',
               updated_at = ?
           WHERE id = ? AND status = 'reserved' AND dispatched_to_network = 1`,
          now,
          led.id,
        );
      }
      return reconciled;
    }),
  );
}

export function listJobRows(projects: ProjectStore, projectId: string): Job[] {
  return projects.withProjectDb(projectId, (db) =>
    db.all<Record<string, unknown>>(`SELECT * FROM jobs ORDER BY created_at DESC LIMIT 200`).map(rowToJob),
  );
}

/**
 * Full-DB pending lookup (removes the old LIMIT 50 blindspot when >50 historical jobs exist).
 */
export function hasPendingJobForInputInDb(
  projects: ProjectStore,
  projectId: string,
  inputSha256: string,
): { pending: boolean; status: string | null } {
  return projects.withProjectDb(projectId, (db) => {
    const row = db.get<{ status: string }>(
      `SELECT status FROM jobs WHERE project_id = ? AND input_sha256 = ? AND status IN ('running', 'unknown') LIMIT 1`,
      projectId,
      inputSha256,
    );
    return row ? { pending: true, status: row.status } : { pending: false, status: null };
  });
}

export function getJobRow(projects: ProjectStore, projectId: string, jobId: string): Job | null {
  return projects.withProjectDb(projectId, (db) => {
    const row = db.get<Record<string, unknown>>(`SELECT * FROM jobs WHERE id = ?`, jobId);
    return row ? rowToJob(row) : null;
  });
}

export function insertRunningJobRowInDb(
  db: import("../storage/sqlite-driver").SqliteDriver,
  input: {
    jobId: string;
    projectId: string;
    shotId: string | null;
    kind: Job["kind"];
    idempotencyKey: string;
    inputSha256: string;
    providerSnapshotJson: string;
    summaryText: string;
  },
): void {
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO jobs (id, project_id, shot_id, kind, status, idempotency_key, input_sha256, provider_snapshot, summary_text, progress, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, 10, ?, ?)`,
    input.jobId,
    input.projectId,
    input.shotId,
    input.kind,
    input.idempotencyKey,
    input.inputSha256,
    input.providerSnapshotJson,
    input.summaryText,
    now,
    now,
  );
}

export function insertRunningJobRow(
  projects: ProjectStore,
  input: Parameters<typeof insertRunningJobRowInDb>[1],
): void {
  projects.withProjectDb(input.projectId, (db) => insertRunningJobRowInDb(db, input));
}

export function recordAssetPortraitCandidateInDb(
  projects: ProjectStore,
  input: {
    projectId: string;
    assetId: string;
    media: { mediaPath: string; mediaSha256: string };
  },
): void {
  const now = new Date().toISOString();
  projects.withProjectDb(input.projectId, (db) => {
    const cur = db.get<{
      media_path: string | null;
      candidate_paths_json: string | null;
      locked_ref: number;
    }>(
      `SELECT media_path, candidate_paths_json, locked_ref FROM assets WHERE id = ?`,
      input.assetId,
    );
    let prevList: string[] = [];
    try {
      const parsed = JSON.parse(String(cur?.candidate_paths_json ?? "[]")) as unknown;
      if (Array.isArray(parsed)) {
        prevList = parsed.filter((v): v is string => typeof v === "string" && v.length > 0);
      }
    } catch {
      prevList = [];
    }
    if (cur?.media_path && !prevList.includes(cur.media_path)) {
      prevList = [cur.media_path, ...prevList];
    }
    const nextCandidates = [
      input.media.mediaPath,
      ...prevList.filter((p) => p !== input.media.mediaPath),
    ].slice(0, 8);
    const isAlreadyConfirmed = Number(cur?.locked_ref ?? 0) === 1;
    db.transaction(() => {
      if (isAlreadyConfirmed) {
        // Keep the confirmed reference image & lock intact until the user explicitly confirms the candidate!
        db.run(
          `UPDATE assets SET candidate_paths_json = ?, updated_at = ? WHERE id = ?`,
          JSON.stringify(nextCandidates),
          now,
          input.assetId,
        );
      } else {
        // Asset is not yet confirmed: preview the new candidate as media_path while leaving locked_ref = 0.
        db.run(
          `UPDATE assets SET media_path = ?, media_sha256 = ?, candidate_paths_json = ?, locked_ref = 0, updated_at = ? WHERE id = ?`,
          input.media.mediaPath,
          input.media.mediaSha256,
          JSON.stringify(nextCandidates),
          now,
          input.assetId,
        );
      }
      db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
    });
  });
}

export function updateJobRow(
  projects: ProjectStore,
  projectId: string,
  jobId: string,
  patch: {
    status?: Job["status"];
    progress?: number;
    remoteTaskId?: string;
    providerSnapshot?: string;
    errorMessage?: string | null;
  },
): Job {
  const now = new Date().toISOString();
  return projects.withProjectDb(projectId, (db) => {
    const cur = db.get<Record<string, unknown>>(`SELECT * FROM jobs WHERE id = ?`, jobId);
    if (!cur) throw new Error("任务不存在");
    db.run(
      `UPDATE jobs SET status = ?, progress = ?, remote_task_id = ?, provider_snapshot = ?, error_message = ?, updated_at = ? WHERE id = ?`,
      patch.status ?? String(cur.status),
      patch.progress ?? Number(cur.progress ?? 0),
      patch.remoteTaskId !== undefined ? patch.remoteTaskId : (cur.remote_task_id as string | null),
      patch.providerSnapshot ?? String(cur.provider_snapshot ?? ""),
      patch.errorMessage !== undefined ? (patch.errorMessage === null ? null : safeDiagnostic(patch.errorMessage)) : (cur.error_message as string | null),
      now,
      jobId,
    );
    return rowToJob(db.get<Record<string, unknown>>(`SELECT * FROM jobs WHERE id = ?`, jobId)!);
  });
}

/**
 * F04: Any generated, retried, or late-arriving take is strictly saved as a candidate (`is_selected = 0`).
 * Never overwrites existing confirmed image/video/speech selections and NEVER clears `selected_video_take_id`.
 */
export function recordSuccessfulTakeInDb(
  projects: ProjectStore,
  input: {
    projectId: string;
    shotId: string;
    kind: TakeKind;
    media: { mediaPath: string; mediaSha256: string };
    promptSnapshot: string;
    providerInfo: string;
    durationSec?: number | null;
    candidateOnly?: boolean;
    jobId?: string;
  },
): { takeId: string; versionNumber: number } {
  const now = new Date().toISOString();
  const takeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const dur =
    typeof input.durationSec === "number" && Number.isFinite(input.durationSec) && input.durationSec > 0
      ? Number(input.durationSec.toFixed(2))
      : null;
  let nextVer = 1;
  projects.withProjectDb(input.projectId, (db) => {
    const maxVer =
      db.get<{ v: number | null }>(
        input.kind === "speech"
          ? `SELECT MAX(version_number) AS v FROM takes WHERE shot_id = ? AND kind = 'speech'`
          : `SELECT MAX(version_number) AS v FROM takes WHERE shot_id = ? AND kind IN ('image', 'video')`,
        input.shotId,
      )?.v ?? 0;
    const shotRow = db.get<{ selected_speech_take_id: string | null }>(
      `SELECT selected_speech_take_id FROM shots WHERE id = ?`,
      input.shotId,
    );
    const autoSelectFirstSpeech =
      !input.candidateOnly && input.kind === "speech" && !shotRow?.selected_speech_take_id;
    nextVer = Number(maxVer) + 1;
    db.transaction(() => {
      if (autoSelectFirstSpeech) {
        db.run(`UPDATE takes SET is_selected = 0 WHERE shot_id = ? AND kind = 'speech'`, input.shotId);
      }
      db.run(
        `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, duration_sec, created_at, job_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        takeId,
        input.shotId,
        input.kind,
        nextVer,
        input.media.mediaPath,
        input.media.mediaSha256,
        input.promptSnapshot,
        input.providerInfo,
        autoSelectFirstSpeech ? 1 : 0,
        dur,
        now,
        input.jobId ?? null,
      );
      if (autoSelectFirstSpeech) {
        db.run(
          `UPDATE shots
           SET selected_speech_take_id = ?,
               speech_offset_sec = 0,
               speech_trim_end_sec = NULL,
               updated_at = ?
           WHERE id = ?`,
          takeId,
          now,
          input.shotId,
        );
      }
      db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
    });
  });
  return { takeId, versionNumber: nextVer };
}

export function settleBudgetByJobIdInDb(
  projects: ProjectStore,
  projectId: string,
  jobId: string,
  outcome: "succeeded" | "failed" | "unknown",
  remoteTaskId?: string | null,
  receipt?: import("../providers/xai-http").XaiReceipt,
): void {
  projects.withProjectDb(projectId, (db) => {
    const row = db.get<{ id: string }>(
      `SELECT id FROM budget_ledger WHERE project_id = ? AND job_id = ? AND status IN ('reserved', 'unknown_hold') LIMIT 1`,
      projectId,
      jobId,
    );
    // Generic status is not an invoice. Only use explicit metering fields.
    if (row) settleBudgetEntry(db, row.id, outcome, { ...receipt, remoteTaskId: remoteTaskId ?? undefined });
  });
}
