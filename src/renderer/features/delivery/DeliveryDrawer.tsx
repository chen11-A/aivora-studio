import { deliverySelectionIssue } from "@shared/delivery-selection";
import { isEpisodeSubtitleTrackStale } from "@shared/episode-subtitle-track";
import { DialogueListeningReview } from "./DialogueListeningReview";
import type { EpisodeReviewInput } from "@shared/dialogue-listening";
import { FolderOpen, RefreshCw, ShieldCheck, X } from "lucide-react";
import {
  estimateEpisodeNominalDurationSec,
  hasUnresolvedSeamIssue,
  isSvgPlaceholderPath,
  isRhythmPath,
  resolveActiveVisualTake,
  resolveEffectiveSpeechTake,
  resolvePreviewVisualTake,
} from "@shared/media-selection";
import { evaluateEpisodeScriptSyncStatus, SCRIPT_STALE_ISSUE_SHOT_ID } from "@shared/script-sync";
import { deriveEpisodeDeliveryEligibility, type EpisodeDeliveryTruth } from "@shared/studio-truth";
import type { Episode, ProjectWorkspace, Shot } from "@shared/types/domain";
import type { DeliveryQueueView, EpisodeContentQcResult } from "@shared/types/delivery";
import { DeliveryOutputOptions } from "./DeliveryOutputOptions";

export type DeliveryIssueRow = {
  id: string;
  episodeId: string;
  episodeNumber: number;
  episodeTitle: string;
  shotId: string;
  shotIndex: number;
  shotTitle: string;
  severity: "error" | "warn";
  label: string;
};

export type DeliveryEpisodeCard = {
  ep: Episode;
  orderNum: number;
  truth: EpisodeDeliveryTruth;
  shots: Shot[];
  totalSec: number;
  issues: DeliveryIssueRow[];
};

export function buildDeliveryEpisodeCards(
  workspace: ProjectWorkspace | null,
  orderedEpisodeIds: string[],
  finalizedDurationByEpisodeId?: ReadonlyMap<string, number>,
): DeliveryEpisodeCard[] {
  if (!workspace) return [];
  const epById = new Map(workspace.episodes.map((e) => [e.id, e]));
  return orderedEpisodeIds
    .map((epId, idx) => {
      const ep = epById.get(epId);
      if (!ep) return null;
      const truth = deriveEpisodeDeliveryEligibility({ workspace, episodeId: epId });
      const shots = workspace.shots.filter((s) => s.episodeId === epId).sort((a, b) => a.orderIndex - b.orderIndex);
      const totalSec = finalizedDurationByEpisodeId?.get(epId) ?? estimateEpisodeNominalDurationSec(shots);
      const issues: DeliveryIssueRow[] = [];
      const scriptSync = evaluateEpisodeScriptSyncStatus(workspace, epId);
      if (scriptSync.isStale && shots.length > 0) {
        issues.push({
          id: `${epId}-script-stale`,
          episodeId: epId,
          episodeNumber: idx + 1,
          episodeTitle: ep.title,
          shotId: SCRIPT_STALE_ISSUE_SHOT_ID,
          shotIndex: 0,
          shotTitle: "剧本改稿同步",
          severity: "error",
          label: `第 ${idx + 1} 集剧本已改稿，旧分镜与旧签核已失效（需重拆）`,
        });
      }
      if (isEpisodeSubtitleTrackStale(workspace, ep)) issues.push({
        id: epId + "-srt-stale", episodeId: epId, episodeNumber: idx + 1, episodeTitle: ep.title,
        shotId: "__episode_srt_stale__", shotIndex: 0, shotTitle: "整集字幕", severity: "error",
        label: "第 " + (idx + 1) + " 集 · 整集字幕已过期，请核对剪点。",
      });
      shots.forEach((sh, sIdx) => {
        const vis = resolveActiveVisualTake(sh, workspace.takes);
        const previewVis = vis ?? resolvePreviewVisualTake(sh, workspace.takes);
        const sp = resolveEffectiveSpeechTake(sh, workspace.takes, workspace.assets);
        const base = { episodeId: epId, episodeNumber: idx + 1, episodeTitle: ep.title, shotId: sh.id, shotIndex: sIdx + 1, shotTitle: sh.title };
        if (hasUnresolvedSeamIssue(shots[sIdx - 1], sh)) {
          issues.push({
            ...base,
            id: `${epId}-${sh.id}-seam-issue`,
            severity: "error",
            label: `第 ${idx + 1} 集 · 镜 ${String(sIdx).padStart(2, "0")}→${String(sIdx + 1).padStart(2, "0")} 已标为「画面穿帮待修」`,
          });
        }
        if (!vis && !isRhythmPath(previewVis?.mediaPath)) {
          issues.push({
            ...base,
            id: `${epId}-${sh.id}-novis`,
            severity: "error",
            label: previewVis
              ? `第 ${idx + 1} 集 · 第 ${sIdx + 1} 镜未选定正式画面（仅有候选）`
              : `第 ${idx + 1} 集 · 第 ${sIdx + 1} 镜缺少画面`,
          });
        } else if (isSvgPlaceholderPath(previewVis?.mediaPath)) {
          issues.push({ ...base, id: `${epId}-${sh.id}-svg`, severity: "warn", label: `第 ${idx + 1} 集 · 第 ${sIdx + 1} 镜为画板占位（仅可试片）` });
        }
        const issue = vis && !isSvgPlaceholderPath(vis.mediaPath) && deliverySelectionIssue(workspace, sh, true);
        if (issue) issues.push({ ...base, id: epId + sh.id + "-delivery", severity: "error", label: sh.title + " · " + issue });
        if (sh.audioMode === "native_dialogue" && vis?.kind === "video" && vis.hasAudio !== false && sh.nativeAudioEnabled !== false) return;
        if (sh.dialogue.trim() && sp.status.state === "stale") {
          issues.push({ ...base, id: `${epId}-${sh.id}-stalespeech`, severity: "error", label: `第 ${idx + 1} 集 · 第 ${sIdx + 1} 镜${sp.status.label}` });
        } else if (sh.dialogue.trim() && sp.status.state !== "ready") {
          issues.push({ ...base, id: `${epId}-${sh.id}-nospeech`, severity: "warn", label: `第 ${idx + 1} 集 · 第 ${sIdx + 1} 镜缺配音` });
        }
      });
      return { ep, orderNum: idx + 1, truth, shots, totalSec: Number(totalSec.toFixed(1)), issues };
    })
    .filter((x): x is DeliveryEpisodeCard => x !== null);
}

type Props = {
  projectId: string;
  settingsOpen: boolean;
  mergeAll: boolean;
  allIssues: DeliveryIssueRow[];
  contentQc: EpisodeContentQcResult | null;
  pendingContinuitySeams?: number;
  humanReviewed: boolean;
  queue: DeliveryQueueView | null;
  onClose: () => void;
  onToggleMergeAll: (checked: boolean) => void;
  onRevealPath: (p: string) => void;
  onJumpToIssue: (issue: DeliveryIssueRow) => void;
  onRunContentQc: () => void;
  workspace: ProjectWorkspace;
  reviewEpisodeId?: string;
  onSignOffEpisode: (input: EpisodeReviewInput) => void;
};

export function DeliveryDrawer({
  projectId,
  settingsOpen,
  mergeAll,
  allIssues,
  contentQc,
  pendingContinuitySeams = 0,
  humanReviewed,
  queue,
  onClose,
  onToggleMergeAll,
  onRevealPath,
  onJumpToIssue,
  onRunContentQc,
  onSignOffEpisode,
  workspace,
  reviewEpisodeId,
}: Props) {
  return (
    <aside className="w-full lg:w-[300px] xl:w-[320px] shrink-0 border-t lg:border-t-0 lg:border-l border-[var(--border-subtle)] bg-[var(--bg-surface)] flex flex-col min-h-0 max-h-[38vh] lg:max-h-none">
      <div className="px-3.5 py-2.5 border-b border-[var(--border-subtle)] flex items-center justify-between shrink-0">
        <span className="text-[12px] font-semibold text-[var(--text-primary)]">
          {settingsOpen ? "多集导出设置与队列状态" : `跨集问题清单（${allIssues.length}）`}
        </span>
        <button
          type="button"
          aria-label="收起侧栏"
          onClick={onClose}
          className="p-1 rounded hover:bg-[var(--bg-hover)] cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto p-3 flex flex-col gap-2.5 text-[12px]">
        {settingsOpen ? (
          <>
            <DeliveryOutputOptions projectId={projectId} />
            <label className="flex items-start gap-2 rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 cursor-pointer">
              <input
                type="checkbox"
                data-testid="delivery-merge-all-checkbox"
                checked={mergeAll}
                onChange={(e) => onToggleMergeAll(e.target.checked)}
                className="mt-0.5 accent-[#3b82f6]"
              />
              <div>
                <div className="font-medium text-[var(--text-primary)]">按左侧排片顺序合并成片</div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  SQLite 持久化队列，失败重启后已校验通过的分集零重复渲染。
                </div>
              </div>
            </label>

            {queue && (
              <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3 flex flex-col gap-1.5">
                <div className="font-medium text-[var(--text-primary)]">最近多集任务记录</div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  状态：{queue.status === "completed" ? "全部完成" : queue.status === "partial_failed" ? "部分失败（支持续跑）" : "处理中"} · {queue.items.filter((i) => i.status === "completed").length}/{queue.items.length} 集已完成
                </div>
                {(() => {
                  const ext = queue as DeliveryQueueView & {
                    optionsRevision?: number;
                    optionsContentSha256?: string;
                    mergedFrameJumpCheck?: { status: "checked" | "issues" | "unchecked"; summary: string } | null;
                  };
                  return (
                    <>
                      {(ext.optionsRevision !== undefined || ext.optionsContentSha256) && (
                        <div className="text-[10px] text-[var(--text-muted)] tabular-nums">
                          记录方案版本：v{ext.optionsRevision ?? 0}
                          {ext.optionsContentSha256 ? ` · ${ext.optionsContentSha256.slice(0, 8)}` : ""}
                        </div>
                      )}
                      {ext.mergedFrameJumpCheck && (
                        <div
                          data-testid="delivery-merged-frame-jump-status"
                          className={`text-[10px] rounded px-2 py-1 border ${
                            ext.mergedFrameJumpCheck.status === "unchecked"
                              ? "bg-[var(--accent-danger-soft)] border-[var(--accent-danger-border)] text-[var(--accent-danger-ink)]"
                              : ext.mergedFrameJumpCheck.status === "issues"
                                ? "bg-[var(--accent-amber-soft)] border-[var(--accent-amber-border)] text-[var(--accent-amber-ink)]"
                                : "bg-[var(--accent-success-soft)] border-[var(--accent-success-border)] text-[var(--accent-success-ink)]"
                          }`}
                        >
                          {ext.mergedFrameJumpCheck.status === "unchecked" ? "【未检查】" : ""}
                          {ext.mergedFrameJumpCheck.summary}
                        </div>
                      )}
                    </>
                  );
                })()}
                {queue.mergedOutputPath && (
                  <button
                    type="button"
                    data-testid="delivery-reveal-merged"
                    onClick={() => onRevealPath(queue.mergedOutputPath!)}
                    className="btn-secondary h-7 px-2 text-[11px] justify-center"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    <span>打开合片成片所在目录</span>
                  </button>
                )}
              </div>
            )}
          </>
        ) : (
          <>
            <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-[var(--text-primary)] flex items-center gap-1">
                  <ShieldCheck className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
                  <span>当前集内容与字幕质检（F14）</span>
                </span>
                <button
                  type="button"
                  data-testid="delivery-run-content-qc"
                  onClick={onRunContentQc}
                  className="text-[11px] text-[var(--accent-primary-text)] hover:underline flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>复查</span>
                </button>
              </div>
              {contentQc ? (
                <div className="text-[11px] text-[var(--text-muted)]" data-testid="delivery-content-qc-summary">
                  {contentQc.summary}（阻塞 {contentQc.errorCount} / 提示 {contentQc.warnCount}）
                </div>
              ) : (
                <div className="text-[11px] text-[var(--text-muted)]">点击复查核验当前集台词、说话人与字幕折行安全区</div>
              )}
              {pendingContinuitySeams > 0 && (
                <div
                  data-testid="delivery-seam-pending-notice"
                  className="text-[11px] text-[var(--accent-amber-text)] bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] rounded-lg px-2 py-1"
                >
                  画面连戏：{pendingContinuitySeams} 处接缝「待看片」（不以 FFmpeg 技术绿灯替代）
                </div>
              )}
              {humanReviewed ? <span>当前版本已完成人工审片确认</span> : reviewEpisodeId && (
                <DialogueListeningReview workspace={workspace} episodeId={reviewEpisodeId}
                  disabled={Boolean(contentQc && !contentQc.ok)} testId="delivery-sign-off-episode"
                  label="确认本集当前版本审片通过" onConfirm={onSignOffEpisode} />
              )}
            </div>

            {allIssues.length === 0 ? (
              <div className="text-[12px] text-[var(--accent-success-text)] py-6 text-center">
                所有分集未发现缺失画面或配音问题
              </div>
            ) : (
              allIssues.map((issue) => (
                <button
                  key={issue.id}
                  type="button"
                  data-testid={`delivery-issue-${issue.shotId}`}
                  onClick={() => onJumpToIssue(issue)}
                  className="text-left rounded-xl bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-1 cursor-pointer"
                >
                  <div className="font-medium text-[var(--text-primary)]">{issue.label}</div>
                  <div className="text-[10px] text-[var(--accent-primary-text)]">点击定位修复，返回保留当前排片与进度</div>
                </button>
              ))
            )}
          </>
        )}
      </div>
    </aside>
  );
}
