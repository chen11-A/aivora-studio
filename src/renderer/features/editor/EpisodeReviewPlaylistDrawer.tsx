import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, ClipboardList, Crosshair, RotateCcw, X } from "lucide-react";
import { evaluateFirstLastFeasibility, formatFirstLastRecommendations } from "@shared/first-last-feasibility";
import type { SeamContinuityAudit } from "@shared/seam-continuity-audit";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import type { ShotFeedback } from "@shared/types/shot-feedback";
import { DrawerShell } from "../../components/ui/OverlayShell";
import { getDesktopClient } from "../../lib/desktop-client";
import type { TimelineSegment } from "./useTimelinePlayback";

type FilterTab = "all" | "feedback" | "first_last" | "seams";

export function EpisodeReviewPlaylistDrawer(props: {
  open: boolean;
  onClose: () => void;
  workspace: ProjectWorkspace;
  episodeId: string;
  shots: Shot[];
  segments: TimelineSegment[];
  seamAudits: SeamContinuityAudit[];
  frameIssue: (item: ShotFeedback) => string | null;
  onSeekTime: (sec: number, item?: ShotFeedback) => void;
  onPlaySeam: (cutTimeSec: number, seamIndex: number) => void;
}) {
  const { open, onClose, workspace, episodeId, shots, segments, seamAudits, onSeekTime, onPlaySeam } = props;
  const [tab, setTab] = useState<FilterTab>("all");
  const [feedbackItems, setFeedbackItems] = useState<ShotFeedback[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !episodeId) return;
    let cancelled = false;
    setError(""); setLoading(true);
    void getDesktopClient()
      .listEpisodeShotFeedback(workspace.project.id, episodeId)
      .then((rows) => {
        if (!cancelled) setFeedbackItems(rows.filter(row => row.projectId === workspace.project.id && row.episodeId === episodeId));
      })
      .catch(() => {
        if (!cancelled) { setError("审片意见读取失败，请重新打开。"); setFeedbackItems([]); }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, workspace.project.id, episodeId]);

  const shotMap = useMemo(() => new Map(shots.map((s, idx) => [s.id, { shot: s, index: idx }])), [shots]);
  const segmentByShot = useMemo(() => new Map(segments.map((seg) => [seg.shot.id, seg])), [segments]);

  const firstLastAlerts = useMemo(
    () =>
      shots
        .map((shot, idx) => ({ shot, index: idx, report: evaluateFirstLastFeasibility(workspace, shot) }))
        .filter((entry) => entry.report.applicable && entry.report.risk !== "low"),
    [workspace, shots],
  );

  const seamAlerts = useMemo(
    () => seamAudits.filter((seam) => seam.overallTone !== "success" || seam.visualStatus !== "verified"),
    [seamAudits],
  );

  const openFeedbackCount = feedbackItems.filter((item) => (item.status ?? "open") === "open").length;

  async function toggleFeedbackStatus(item: ShotFeedback) {
    if (busyId) return;
    const nextStatus = (item.status ?? "open") === "open" ? "resolved" : "open";
    setBusyId(item.id);
    try {
      const updated = await getDesktopClient().updateShotFeedbackStatus({
        projectId: workspace.project.id,
        feedbackId: item.id,
        status: nextStatus,
      });
      setFeedbackItems((prev) => prev.map((row) => (row.id === updated.id ? updated : row)));
    } catch { setError("未能更新审片状态，请重新核对。"); } finally {
      setBusyId(null);
    }
  }

  function jumpToShotTime(shotId: string, timeSec: number | null, item?: ShotFeedback) {
    const seg = segmentByShot.get(shotId);
    if (!seg) { setError("当前时间轴找不到该镜头，请重新核对。"); return; }
    const targetSec = typeof timeSec === "number" && Number.isFinite(timeSec) ? timeSec : seg.startSec;
    onSeekTime(targetSec, item);
    onClose();
  }

  return (
    <DrawerShell open={open} onClose={onClose} ariaLabel="本集审片播放清单" testId="episode-review-playlist-drawer" widthClass="max-w-[440px]">
      {error && <p role="alert">{error}</p>}
      <div className="h-full flex flex-col bg-[var(--bg-surface)] text-[var(--text-primary)]">
        <div className="px-4 py-3 border-b border-[var(--border-subtle)] flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <ClipboardList className="w-4 h-4 text-[var(--accent-primary-text)] shrink-0" />
            <div className="min-w-0">
              <h3 className="text-[13px] font-semibold truncate">本集审片清单（Kitsu 清单）</h3>
              <p className="text-[10px] text-[var(--text-muted)] tabular-nums">
                待处理意见 {openFeedbackCount} · 首尾帧风险 {firstLastAlerts.length} · 待复核接缝 {seamAlerts.length}
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="关闭审片清单" className="p-1 rounded hover:bg-[var(--bg-hover)] cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-3 py-2 border-b border-[var(--border-subtle)] flex items-center gap-1 shrink-0 text-[11px]">
          {(
            [
              ["all", "全部"],
              ["feedback", `意见 (${openFeedbackCount})`],
              ["first_last", `首尾帧 (${firstLastAlerts.length})`],
              ["seams", `接缝 (${seamAlerts.length})`],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`h-6 px-2 rounded-md border cursor-pointer ${
                tab === id
                  ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)] font-medium"
                  : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-3 text-[11px]">
          {(tab === "all" || tab === "feedback") && (
            <section className="flex flex-col gap-1.5">
              <div className="text-[11px] font-semibold text-[var(--text-secondary)]">逐帧审片意见</div>
              {loading && <div className="text-[var(--text-muted)]">正在读取本集意见…</div>}
              {!loading && feedbackItems.length === 0 && (
                <div className="rounded-lg border border-dashed border-[var(--border-subtle)] p-2.5 text-[var(--text-muted)]">
                  暂无镜头审片意见。暂停在问题帧后点击顶部「选镜反馈」即可拖框标注。
                </div>
              )}
              {feedbackItems.map((item) => {
                const entry = shotMap.get(item.shotId);
                const resolved = (item.status ?? "open") === "resolved";
                const frameIssue = props.frameIssue(item);
                return (
                  <div
                    key={item.id}
                    data-testid={`review-playlist-feedback-${item.id}`}
                    className={`rounded-lg border p-2.5 flex flex-col gap-1.5 ${
                      resolved
                        ? "border-[var(--border-subtle)] bg-[var(--bg-inset)]/60 opacity-70"
                        : "border-[var(--accent-amber-border)] bg-[var(--accent-amber-soft)]/35"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium truncate">
                        {entry ? `#${entry.index + 1} ${entry.shot.title}` : item.shotId}
                      </span>
                      <span className="text-[10px] text-[var(--text-muted)] tabular-nums shrink-0">
                        成片 {item.episodeTimeSec?.toFixed(2) ?? "-"}s · 源 {item.sourceTimeSec?.toFixed(2) ?? "-"}s
                      </span>
                    </div>
                    <p className="text-[var(--text-primary)] leading-snug whitespace-pre-wrap">{item.text}</p>
                    {item.annotations && item.annotations.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {item.annotations.map((ann) => (
                          <span
                            key={ann.id}
                            className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)]"
                          >
                            {ann.kind === "rect" ? "框" : "点"}·{ann.label}
                          </span>
                        ))}
                      </div>
                    )}
                    {frameIssue && <p className="text-[var(--accent-amber-text)]">{frameIssue}</p>}
                    <div className="flex items-center justify-end gap-1.5 pt-0.5">
                      <button
                        type="button"
                        data-testid={`review-locate-${item.id}`}
                        disabled={Boolean(frameIssue)}
                        onClick={() => jumpToShotTime(item.shotId, item.episodeTimeSec, item)}
                        className="btn-secondary h-6 px-2 text-[10px] inline-flex items-center gap-1"
                      >
                        <Crosshair className="w-3 h-3" />
                        <span>{item.episodeTimeSec == null ? "跳转本镜" : "定位该帧"}</span>
                      </button>
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        onClick={() => void toggleFeedbackStatus(item)}
                        className="btn-secondary h-6 px-2 text-[10px] inline-flex items-center gap-1"
                      >
                        {resolved ? <RotateCcw className="w-3 h-3" /> : <CheckCircle2 className="w-3 h-3" />}
                        <span>{resolved ? "重新打开" : "标记已解决"}</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </section>
          )}

          {(tab === "all" || tab === "first_last") && firstLastAlerts.length > 0 && (
            <section className="flex flex-col gap-1.5">
              <div className="text-[11px] font-semibold text-[var(--text-secondary)]">首尾帧跳变高危镜</div>
              {firstLastAlerts.map(({ shot, index, report }) => (
                <div
                  key={shot.id}
                  className="rounded-lg border border-[var(--accent-amber-border)] bg-[var(--bg-inset)] p-2.5 flex flex-col gap-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium inline-flex items-center gap-1">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                      #{index + 1} {shot.title}
                    </span>
                    <button
                      type="button"
                      onClick={() => jumpToShotTime(shot.id, null)}
                      className="btn-secondary h-6 px-2 text-[10px]"
                    >
                      跳转本镜
                    </button>
                  </div>
                  <div className="text-[10px] text-[var(--text-secondary)]">{report.reasons.join("；")}</div>
                  {report.recommendations.length > 0 && (
                    <div className="text-[10px] text-[var(--accent-amber-text)]">
                      建议：{formatFirstLastRecommendations(report.recommendations)}
                    </div>
                  )}
                </div>
              ))}
            </section>
          )}

          {(tab === "all" || tab === "seams") && seamAlerts.length > 0 && (
            <section className="flex flex-col gap-1.5">
              <div className="text-[11px] font-semibold text-[var(--text-secondary)]">待复核接缝</div>
              {seamAlerts.map((seam) => {
                const nextSeg = segmentByShot.get(seam.nextShotId);
                return (
                  <div
                    key={`${seam.prevShotId}-${seam.nextShotId}`}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5 flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="font-medium truncate">
                        #{seam.prevShotIndex + 1} {seam.prevShotTitle} → #{seam.nextShotIndex + 1} {seam.nextShotTitle}
                      </div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        {seam.visualLabel} · {seam.refCheck.label}
                      </div>
                    </div>
                    {nextSeg && (
                      <button
                        type="button"
                        onClick={() => {
                          onPlaySeam(nextSeg.startSec, seam.seamIndex);
                          onClose();
                        }}
                        className="btn-secondary h-6 px-2 text-[10px] shrink-0"
                      >
                        看接缝 ±1s
                      </button>
                    )}
                  </div>
                );
              })}
            </section>
          )}
        </div>
      </div>
    </DrawerShell>
  );
}
