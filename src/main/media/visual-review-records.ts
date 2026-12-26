import { resolveShotTrimWindow } from "../../shared/media-selection";
import { resolveShotSeamState } from "../../shared/shot-seam-helpers";
import type { ModelCenterSnapshot } from "../../shared/types/provider";
import type { ShotVisualQcReport } from "../../shared/types/v3-production";
import type {
  GetShotVisualReviewResult,
  ShotVisualReviewRecordView,
} from "../../shared/types/v33-export-ipc";
import { visualReviewSpec } from "../skills/visual-spec-snapshot";
import { computeVisualReviewInputDigest } from "../../shared/visual-review-digest";
import type { ProjectStore } from "../storage/project-store";

export function persistShotVisualReview(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
  report: ShotVisualQcReport,
  record: ShotVisualReviewRecordView,
): void {
  const ws = projects.openProject(projectId);
  const cur = ws.shots.find((s) => s.id === shotId);
  if (!cur) return;
  const nextSeamState = {
    ...(resolveShotSeamState(cur) ?? {}),
    visualQcReport: report,
  };
  projects.withProjectDb(projectId, (db) => {
    db.transaction(() => {
      // Update seam_state_json directly so persisting a QC note never mutates shot.durationSec/trims.
      db.run(
        `UPDATE shots SET seam_state_json = ? WHERE id = ?`,
        JSON.stringify(nextSeamState),
        shotId,
      );
      db.run(
        `INSERT INTO shot_visual_review_records
          (project_id, shot_id, input_digest, sample_times_json, trim_in_sec, trim_out_sec,
           local_only, provider_label, score, issues_json, summary, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, shot_id) DO UPDATE SET
           input_digest = excluded.input_digest,
           sample_times_json = excluded.sample_times_json,
           trim_in_sec = excluded.trim_in_sec,
           trim_out_sec = excluded.trim_out_sec,
           local_only = excluded.local_only,
           provider_label = excluded.provider_label,
           score = excluded.score,
           issues_json = excluded.issues_json,
           summary = excluded.summary,
           checked_at = excluded.checked_at`,
        projectId,
        shotId,
        record.inputDigest,
        JSON.stringify(record.sampleTimesSec),
        record.trimInSec,
        record.trimOutSec,
        record.localOnly ? 1 : 0,
        record.providerLabel,
        record.score,
        JSON.stringify(record.issues),
        record.summary,
        record.checkedAt,
      );
    });
  });
}

export function readShotVisualReviewStatus(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
  models?: ModelCenterSnapshot | null,
): GetShotVisualReviewResult {
  const ws = projects.openProject(projectId);
  const shot = ws.shots.find((s) => s.id === shotId);
  if (!shot) {
    return {
      ok: false,
      record: null,
      currentDigest: "",
      isStale: false,
      staleReason: "镜头不存在",
    };
  }
  const currentDigest = computeVisualReviewInputDigest(ws, shotId, models) + visualReviewSpec(ws, shotId, projects).digestSuffix;
  const row = projects.withProjectDb(projectId, (db) =>
    db.get<Record<string, unknown>>(
      `SELECT * FROM shot_visual_review_records WHERE project_id = ? AND shot_id = ?`,
      projectId,
      shotId,
    ),
  );
  if (!row) {
    const legacy = resolveShotSeamState(shot)?.visualQcReport;
    if (legacy) {
      return {
        ok: true,
        record: {
          projectId,
          shotId,
          inputDigest: "",
          sampleTimesSec: [],
          trimInSec: resolveShotTrimWindow(shot).trimInSec,
          trimOutSec: resolveShotTrimWindow(shot).trimOutSec,
          localOnly: true,
          providerLabel: null,
          score: null,
          issues: legacy.issues ?? [],
          summary: legacy.summary ?? "",
          checkedAt: legacy.checkedAt,
        },
        currentDigest,
        isStale: true,
        staleReason: "旧版审片记录缺少版本摘要绑定，请重新审片以确认当前裁点与素材。",
      };
    }
    return { ok: true, record: null, currentDigest, isStale: false, staleReason: null };
  }

  let sampleTimesSec: number[] = [];
  let issues: string[] = [];
  try {
    const parsedTimes = JSON.parse(String(row.sample_times_json ?? "[]"));
    if (Array.isArray(parsedTimes)) {
      sampleTimesSec = parsedTimes.filter((n): n is number => typeof n === "number" && Number.isFinite(n));
    }
  } catch {
    sampleTimesSec = [];
  }
  try {
    const parsedIssues = JSON.parse(String(row.issues_json ?? "[]"));
    if (Array.isArray(parsedIssues)) {
      issues = parsedIssues.filter((s): s is string => typeof s === "string");
    }
  } catch {
    issues = [];
  }

  const record: ShotVisualReviewRecordView = {
    projectId: String(row.project_id),
    shotId: String(row.shot_id),
    inputDigest: String(row.input_digest ?? ""),
    sampleTimesSec,
    trimInSec: Number(row.trim_in_sec ?? 0),
    trimOutSec: Number(row.trim_out_sec ?? 0),
    localOnly: Number(row.local_only ?? 1) === 1,
    providerLabel: row.provider_label ? String(row.provider_label) : null,
    score: row.score === null || row.score === undefined ? null : Number(row.score),
    issues,
    summary: String(row.summary ?? ""),
    checkedAt: String(row.checked_at ?? ""),
  };
  const isStale = record.inputDigest !== currentDigest;
  return {
    ok: true,
    record,
    currentDigest,
    isStale,
    staleReason: isStale
      ? "视觉审片已过期：镜头内容、生效规范、选中素材、裁点或模型配置已变更，请重新审片。"
      : null,
  };
}
