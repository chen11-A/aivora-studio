import { computeEpisodeExportSnapshotDigest } from "@shared/studio-truth";
import { assertVideoAdoption } from "../../lib/candidate-review";
import { useState } from "react";
import { AlertTriangle, Check, CheckCircle2, Eye, FolderSearch, Loader2 } from "lucide-react";
import { EPISODE_SUBTITLE_CLOCK_FIXED } from "@shared/episode-subtitle-track";
import type { ProjectWorkspace } from "@shared/types/domain";
import type {
  PreviewSeamCandidateResult,
  SeamContinuationCandidate,
  SeamRepairPlacement,
  SeamTimelineImpact,
} from "@shared/types/seam-continuation";
import { flushPendingSaves, isCurrentStudioSession, studioSessionToken, useStudioStore } from "../../store/useStudioStore";
import { getDesktopClient } from "../../lib/desktop-client";
import { SeamSynchronizedCompare } from "./SeamSynchronizedCompare";

const STATUS_BADGE: Record<SeamContinuationCandidate["status"], { label: string; cls: string }> = {
  packed_awaiting_manual_flow: {
    label: "待你在 Flow 点击生成（未自动提交）",
    cls: "bg-[var(--accent-amber-soft)] border-[var(--accent-amber-border)] text-[var(--accent-amber-text)]",
  },
  api_submitted: {
    label: "已提交 API 生成中",
    cls: "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)]",
  },
  returned_candidate: {
    label: "候选已回流（未改原版）",
    cls: "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)]",
  },
  adopted: {
    label: "已局部采用",
    cls: "bg-[var(--accent-success-soft)] border-[var(--accent-success-border)] text-[var(--accent-success-text)]",
  },
  discarded: {
    label: "已弃用",
    cls: "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-muted)]",
  },
};

const PLACEMENT_LABEL: Record<SeamRepairPlacement, string> = {
  replace_next: "替换后镜候选",
  replace_prev: "替换前镜候选",
  insert_between: "插入中间过渡镜",
};

export function SeamCandidateComparePanel(props: {
  projectId: string;
  episodeId: string;
  prevShotId: string;
  nextShotId: string;
  candidates: SeamContinuationCandidate[];
  timelineImpactByPlacement: Record<SeamRepairPlacement, SeamTimelineImpact>;
  onWorkspaceUpdated: (ws: ProjectWorkspace, toastMsg: string) => void;
  onScanPackDropDir: (cand: SeamContinuationCandidate) => void;
}) {
  const {
    projectId,
    episodeId,
    prevShotId,
    nextShotId,
    candidates,
    timelineImpactByPlacement,
    onWorkspaceUpdated,
    onScanPackDropDir,
  } = props;
  const client = getDesktopClient();
  const subtitleCutMode = useStudioStore((s) =>
    s.workspace?.episodes.find((e) => e.id === episodeId)?.subtitleCutDigest,
  );

  const [comparingId, setComparingId] = useState<string | null>(null);
  const [adoptingId, setAdoptingId] = useState<string | null>(null);
  const [compareResultById, setCompareResultById] = useState<Record<string, PreviewSeamCandidateResult>>({});
  const [pendingInsertCandId, setPendingInsertCandId] = useState<string | null>(null);
  const [pendingImpact, setPendingImpact] = useState<SeamTimelineImpact | null>(null);
  const [shiftSubtitles, setShiftSubtitles] = useState(false);
  const [keepOriginalAudio, setKeepOriginalAudio] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const snapshot = useStudioStore(s => s.workspace && s.workspace.project.id === projectId
    ? computeEpisodeExportSnapshotDigest(s.workspace, episodeId) : "");
  const previewKey = (cand: SeamContinuationCandidate) =>
    JSON.stringify([projectId, episodeId, prevShotId, nextShotId, snapshot, keepOriginalAudio, cand]);
  if (candidates.length === 0) return null;

  async function handleCompare(cand: SeamContinuationCandidate) {
    const session = studioSessionToken();
    setErrorMsg(null);
    setComparingId(cand.id);
    try {
      const res = await client.previewSeamCandidate({
        projectId,
        episodeId,
        prevShotId,
        nextShotId,
        candidateId: cand.id,
        keepOriginalAudio,
      });
      if (!isCurrentStudioSession(session, projectId)) return;
      if (!res.ok) {
        setErrorMsg(res.message);
      } else {
        setCompareResultById((prev) => ({ ...prev, [previewKey(cand)]: res }));
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "双边对比预览失败");
    } finally {
      setComparingId(null);
    }
  }

  async function handleDecision(candidateId: string, reject = false) {
    if (reject && !window.confirm("拒绝此候选及作品内同内容版本？将保留文件和历史，拒绝后不能再采用。")) return;
    const session = studioSessionToken();
    setErrorMsg(null);
    setAdoptingId(candidateId);
    try {
      if (!await flushPendingSaves()) return setErrorMsg("请先保存未写入的修改");
      if (!isCurrentStudioSession(session, projectId)) return;
      const res = reject
        ? await client.rejectSeamCandidate({ projectId, episodeId, nextShotId, candidateId })
        : await client.undoSeamAdoption({ projectId, episodeId, candidateId });
      if (!isCurrentStudioSession(session, projectId)) return;
      if (!res.ok || !res.workspace) return setErrorMsg(res.message);
      setPendingInsertCandId(null);
      setPendingImpact(null);
      setCompareResultById({});
      onWorkspaceUpdated(res.workspace, res.message);
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : "更新接缝候选失败");
    } finally {
      setAdoptingId(null);
    }
  }

  async function handleAdopt(cand: SeamContinuationCandidate, confirmShift = false) {
    const session = studioSessionToken();
    setErrorMsg(null);
    if (cand.placement === "insert_between" && !confirmShift) {
      const impact = timelineImpactByPlacement.insert_between;
      setPendingInsertCandId(cand.id);
      setPendingImpact(impact);
      setShiftSubtitles(false);
      return;
    }
    setAdoptingId(cand.id);
    try {
      await flushPendingSaves();
      if (!isCurrentStudioSession(session, projectId)) return;
      const isReplace = cand.placement === "replace_next" || cand.placement === "replace_prev";
      if (isReplace) {
        const ws = useStudioStore.getState().workspace;
        const shotId = cand.placement === "replace_prev" ? cand.prevShotId : nextShotId;
        // Older seam records resolve to the newest matching video in the main process.
        const takeId = cand.candidateTakeId ?? (cand.mediaSha256 && ws?.takes
          .filter(t => t.shotId === shotId && t.kind === "video" &&
            (t.mediaSha256 === cand.mediaSha256 || t.mediaPath === cand.mediaPath))
          .sort((a, b) => b.versionNumber - a.versionNumber)[0]?.id);
        if (takeId) assertVideoAdoption(ws, projectId, shotId, takeId);
      }
      const res = await client.adoptSeamCandidate({
        projectId,
        episodeId,
        nextShotId,
        candidateId: cand.id,
        keepOriginalAudio: isReplace ? keepOriginalAudio : undefined,
        confirmTimelineShift: confirmShift,
        shiftEpisodeSubtitles: !subtitleCutMode && shiftSubtitles,
      });
      if (!isCurrentStudioSession(session, projectId)) return;
      if (res.requiresShiftConfirmation && res.impact) {
        setPendingInsertCandId(cand.id);
        setPendingImpact(res.impact);
        setShiftSubtitles(false);
        return;
      }
      if (!res.ok) {
        setErrorMsg(res.message);
        return;
      }
      setPendingInsertCandId(null);
      setPendingImpact(null);
      if (res.workspace) onWorkspaceUpdated(res.workspace, res.message);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "采用接缝候选失败");
    } finally {
      setAdoptingId(null);
    }
  }

  return (
    <div data-testid="seam-candidate-compare-panel" className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3 flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] font-semibold text-[var(--text-primary)]">
          接缝候选与双边对比（共 {candidates.length} 条）
        </span>
        <span className="text-[10px] text-[var(--text-muted)]">仅点「采用」才局部替换；播放一侧会暂停其他对比视频</span>
      </div>

      {errorMsg && (
        <div className="rounded-lg px-2.5 py-1.5 bg-[var(--accent-danger-soft)] border border-[var(--accent-danger-border)] text-[11px] text-[var(--accent-danger-text)]">
          {errorMsg}
        </div>
      )}

      <div className="flex flex-col gap-2">
        {candidates.map((cand) => {
          const badge = STATUS_BADGE[cand.status];
          const preview = compareResultById[previewKey(cand)];
          const hasVideo = Boolean(cand.mediaPath);
          const isPendingShift = pendingInsertCandId === cand.id;
          return (
            <div key={cand.id} data-testid={`seam-candidate-row-${cand.id}`} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span data-testid={`seam-candidate-status-${cand.id}`} className={`px-2 py-0.5 rounded-full border text-[10px] font-medium ${badge.cls}`}>
                    {badge.label}
                  </span>
                  <span className="text-[var(--text-secondary)] font-medium">{PLACEMENT_LABEL[cand.placement]}</span>
                  {cand.status === "packed_awaiting_manual_flow" && !cand.dropDir && (
                    <span className="text-[var(--text-muted)]">原接缝包目录未绑定，请重新导出接缝包或手动导入回片</span>
                  )}
                  {cand.durationSec && <span className="text-[var(--text-muted)] tabular-nums">{cand.durationSec.toFixed(1)}s</span>}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {cand.status === "packed_awaiting_manual_flow" && cand.dropDir && (
                    <button type="button" onClick={() => onScanPackDropDir(cand)} className="btn-secondary h-6 px-2 text-[10px]">
                      <FolderSearch className="w-3 h-3" />
                      <span>扫描该包回流</span>
                    </button>
                  )}
                  {hasVideo && (
                    <button
                      type="button"
                      data-testid={`btn-compare-seam-candidate-${cand.id}`}
                      disabled={comparingId === cand.id}
                      onClick={() => void handleCompare(cand)}
                      className="btn-secondary h-6 px-2 text-[10px]"
                    >
                      {comparingId === cand.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Eye className="w-3 h-3" />}
                      <span>双边连播对比</span>
                    </button>
                  )}
                  {hasVideo && (cand.placement === "replace_next" || cand.placement === "replace_prev") && (
                    <label
                      data-testid={`label-keep-original-audio-${cand.id}`}
                      title="开启后将自动剥离并锁定旧版画面的原声（或保留现有配音），同时静音新画面的杂音"
                      className="inline-flex items-center gap-1 px-2 h-6 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[10px] text-[var(--text-secondary)] cursor-pointer select-none"
                    >
                      <input
                        type="checkbox"
                        data-testid={`checkbox-keep-original-audio-${cand.id}`}
                        checked={keepOriginalAudio}
                        disabled={comparingId !== null}
                        onChange={(e) => {
                          setKeepOriginalAudio(e.target.checked);
                          setCompareResultById({});
                        }}
                        className="accent-[#10b981]"
                      />
                      <span>只换画面，保留原声</span>
                    </label>
                  )}
                  {hasVideo && cand.status === "returned_candidate" && (
                    <button
                      type="button"
                      data-testid={`btn-reject-seam-${cand.id}`}
                      disabled={adoptingId !== null}
                      onClick={() => void handleDecision(cand.id, true)}
                      className="btn-secondary h-6 px-2 text-[10px]"
                    >
                      拒绝候选
                    </button>
                  )}
                  {cand.status === "adopted" && (
                    <button
                      type="button"
                      data-testid={`btn-undo-seam-${cand.id}`}
                      disabled={adoptingId !== null}
                      onClick={() => void handleDecision(cand.id)}
                      className="btn-secondary h-6 px-2 text-[10px]"
                    >
                      撤销采用
                    </button>
                  )}
                  {hasVideo && cand.status === "returned_candidate" && (
                    <button
                      type="button"
                      data-testid={`btn-adopt-seam-candidate-${cand.id}`}
                      disabled={adoptingId !== null}
                      onClick={() => void handleAdopt(cand, false)}
                      className="btn-primary h-6 px-2.5 text-[10px]"
                    >
                      {adoptingId === cand.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <CheckCircle2 className="w-3 h-3" />}
                      <span>采用此候选</span>
                    </button>
                  )}
                </div>
              </div>

              {cand.actionBeat && (
                <div className="text-[11px] text-[var(--text-muted)] line-clamp-2">{cand.actionBeat}</div>
              )}

              {isPendingShift && pendingImpact && (
                <div data-testid="insert-shift-confirm-box" className="rounded-lg border border-[var(--accent-amber-border)] bg-[var(--accent-amber-soft)] p-2.5 flex flex-col gap-2 text-[11px]">
                  <div className="flex items-start gap-1.5 text-[var(--accent-amber-ink)] font-medium">
                    <AlertTriangle className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0 mt-0.5" />
                    <span>{pendingImpact.summary}</span>
                  </div>
                  {subtitleCutMode ? (
                    <span>{subtitleCutMode.startsWith(`${EPISODE_SUBTITLE_CLOCK_FIXED}:`)
                      ? "整集 SRT 固定原时钟；插镜后画面版本发生变化，需要重新核对。"
                      : "整集 SRT 保留原时间，插镜后需核对，不自动顺移。"}</span>
                  ) : <label className="flex items-center gap-2 text-[var(--text-primary)] cursor-pointer">
                    <input
                      type="checkbox"
                      data-testid="checkbox-shift-episode-subtitles"
                      checked={shiftSubtitles}
                      onChange={(e) => setShiftSubtitles(e.target.checked)}
                      className="accent-[#10b981]"
                    />
                    <span>同步顺移切点后受影响的 {pendingImpact.affectedSubtitleCueCount} 条整集 SRT 字幕</span>
                  </label>}
                  <div className="flex items-center justify-end gap-2">
                    <button type="button" onClick={() => setPendingInsertCandId(null)} className="btn-secondary h-6 px-2 text-[10px]">
                      取消
                    </button>
                    <button
                      type="button"
                      data-testid="btn-confirm-insert-shift"
                      disabled={adoptingId !== null}
                      onClick={() => void handleAdopt(cand, true)}
                      className="btn-primary h-6 px-2.5 text-[10px]"
                    >
                      <Check className="w-3 h-3" />
                      <span>确认顺移并插入采用</span>
                    </button>
                  </div>
                </div>
              )}

              {preview && <p className="text-xs">{cand.placement === "insert_between"
                ? "B 仅供看原速构图和调色，未叠加字幕、变速或混音。"
                : "局部剪点对照。"} 请另核整场导出的字幕、变速和最终混音。</p>}
              {preview && <SeamSynchronizedCompare key={`${cand.id}:${preview.candidateMediaPath}`} projectId={projectId} candidateId={cand.id} preview={preview} />}
            </div>
          );
        })}
      </div>
    </div>
  );
}
