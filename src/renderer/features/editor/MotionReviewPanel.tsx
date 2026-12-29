import { captureWorkspaceReply, studioSessionToken } from "../../store/studio-session";
import { motionReviewEvents } from "./useReviewedImpact";
import { hasActiveReframe } from "@shared/types/v24-cinematics";
import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, Film, ShieldAlert } from "lucide-react";
import { resolveActiveVisualTake, resolvePreviewVisualTake } from "@shared/media-selection";
import {
  MOTION_SOURCE_LABELS,
  MOTION_SOURCE_TYPES,
  hasRequestedPostCameraMotion,
  motionReviewBasis,
  resolveMotionOverlayDecision,
  type MotionOverlayStatus,
  type MotionSourceType,
  type ShotMotionReview,
} from "@shared/motion-review";
import type { Shot } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";

const STATUS_BADGE: Record<MotionOverlayStatus, { label: string; cls: string }> = {
  no_overlay: {
    label: "无后期叠加",
    cls: "bg-[var(--accent-success-soft)] text-[var(--accent-success-text)] border-[var(--accent-success-border)]",
  },
  allow_still: {
    label: "静帧单执行者",
    cls: "bg-[var(--accent-success-soft)] text-[var(--accent-success-text)] border-[var(--accent-success-border)]",
  },
  approved: {
    label: "已复核授权",
    cls: "bg-[var(--accent-success-soft)] text-[var(--accent-success-text)] border-[var(--accent-success-border)]",
  },
  blocked: {
    label: "未授权拦截",
    cls: "bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)] border-[var(--accent-amber-border)]",
  },
  stale: {
    label: "复核已失效",
    cls: "bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)] border-[var(--accent-amber-border)]",
  },
  needs_review: {
    label: "待看片复核",
    cls: "bg-[var(--bg-surface)] text-[var(--text-secondary)] border-[var(--border-subtle)]",
  },
};

export function MotionReviewPanel(props: { projectId: string; shot: Shot }) {
  return <MotionReviewSession key={JSON.stringify([studioSessionToken(), props.projectId, props.shot.id, props.shot.selectedVideoTakeId,
    props.shot.selectedImageTakeId])} {...props} />;
}

function MotionReviewSession(props: { projectId: string; shot: Shot }) {
  const { projectId, shot } = props;
  const reply = captureWorkspaceReply();
  const ws = useStudioStore((s) => s.workspace);
  const showToast = useStudioStore((s) => s.showToast);
  const client = useMemo(() => getDesktopClient(), [projectId, shot.id]);

  const take = useMemo(
    () => (ws ? resolveActiveVisualTake(shot, ws.takes) ?? resolvePreviewVisualTake(shot, ws.takes) : null),
    [ws, shot],
  );

  const [review, setReview] = useState<ShotMotionReview | null>(null);
  const [sourceMotionType, setSourceMotionType] = useState<MotionSourceType>("source_video_motion");
  const [primaryExecutor, setPrimaryExecutor] = useState<MotionSourceType>("source_video_motion");
  const [approvedBasis, setApprovedBasis] = useState<string | null>(null);
  const [approvalNote, setApprovalNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    setLoadError("");
    setReview(null);
    setApprovedBasis(null);
    void client
      .v33SpatialEvaluateMotionOverlay({ projectId, shotId: shot.id })
      .then(({review: loaded, decision: verified}) => {
        if (cancelled) return;
        setLoaded(true);
        setReview(verified.status === "stale" && loaded ? { ...loaded, basis: "" } : loaded);
        if (loaded) {
          setSourceMotionType(loaded.sourceMotionType);
          setPrimaryExecutor(loaded.primaryExecutor);
          setApprovedBasis(verified.status !== "stale" && loaded.overlayApproved ? loaded.basis : null);
          setApprovalNote(loaded.approvalNote);
        } else {
          const defaultType: MotionSourceType = take?.kind === "video" ? "source_video_motion" : "none";
          setSourceMotionType(defaultType);
          setPrimaryExecutor(defaultType);
          setApprovedBasis(null);
          setApprovalNote("");
        }
      })
      .catch(() => {
        if (!cancelled) {
          setReview(null);
          setLoadError("无法读取授权，暂不叠加运动。请重新打开本镜。");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, shot.id, take?.id, client]);

  const decision = useMemo(
    () => resolveMotionOverlayDecision(shot, take, review),
    [shot, take, review],
  );

  if (!ws || !take) return null;

  const basis = motionReviewBasis(shot, take);
  const canApprove = take.kind === "video" && take.id === shot.selectedVideoTakeId &&
    Boolean(take.mediaSha256) && hasRequestedPostCameraMotion(shot);
  const overlayApproved = canApprove && approvedBasis === basis;
  const badge = STATUS_BADGE[decision.status];

  async function handleSave() {
    if (saving || !take || !loaded) return;
    motionReviewEvents.dispatchEvent(new Event("pending"));
    setSaving(true);
    try {
      if (!(await flushPendingSaves())) {
        throw new Error("请先完成镜头参数保存后再记录运动复核。");
      }
      if (!reply.active()) throw new Error("作品已切换，请重新核对本镜。");
      const saved = await client.v33SpatialSaveMotionReview({
        projectId,
        shotId: shot.id,
        sourceMotionType,
        primaryExecutor,
        overlayApproved,
        approvalNote,
        expectedBasis: basis,
      });
      setReview(saved);
      showToast(
        saved.overlayApproved
          ? "已保存本版运动复核与授权"
          : "已保存运动复核（未授权叠加后期运镜）",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "保存运动复核失败", 4200);
    } finally {
      setSaving(false);
      motionReviewEvents.dispatchEvent(new Event("saved"));
    }
  }

  return (
    <div
      data-testid="motion-review-panel"
      className="rounded-xl p-2.5 bg-[var(--bg-inset)] border border-[var(--border-subtle)] flex flex-col gap-2 text-[11px]"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-[var(--text-secondary)] inline-flex items-center gap-1.5">
          <Film className="w-3.5 h-3.5 text-[var(--accent-primary-text)] shrink-0" />
          <span>运动执行者与叠加授权</span>
        </span>
        <span
          data-testid="motion-review-status-badge"
          className={`px-2 py-0.5 rounded-full border text-[10px] font-medium ${badge.cls}`}
        >
          {badge.label}
        </span>
      </div>

      {loadError && <p role="alert">{loadError}</p>}
      <div className="text-[10px] text-[var(--text-muted)] leading-relaxed" data-testid="motion-actual-executor">
        {take.kind === "video" ? <>
          <p>剪回保留视频本身的运动，{shot.cameraMove === "固定" ? "不另加推拉" : `「${shot.cameraMove}」只用于生成要求，剪回不再推拉`}。</p>
          <p>已有运动 · {decision.reviewValid && review ? MOTION_SOURCE_LABELS[review.sourceMotionType] : "未核对"}
            {" · "}后期震屏 · {shot.impactFx === "shake_light" || shot.impactFx === "shake_heavy"
              ? decision.allowDynamicShake ? "已授权，输出时复核文件" : "未启用，需明确授权" : "无"}</p>
        </> : <p>静帧 · {hasActiveReframe(shot.reframe)
          ? "已用手动裁窗，导出不再推拉" : `后期执行「${shot.cameraMove}」`}</p>}
        <p>切换版本、改剪点、运动参数或文件后须重核。授权随当前画面保存，不自动转给新回片。</p>
      </div>

      <div
        data-testid="motion-review-decision-box"
        className={`rounded-lg border px-2 py-1.5 text-[10px] leading-relaxed flex items-start gap-1.5 ${badge.cls}`}
      >
        {decision.allowOverlay ? (
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
        ) : decision.status === "stale" ? (
          <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
        ) : (
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
        )}
        <span>{decision.reason}</span>
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        <label className="flex flex-col gap-0.5 text-[10px] text-[var(--text-muted)]">
          <span>源运动类型</span>
          <select
            aria-label="源运动类型"
            data-testid="motion-source-type-select"
            value={sourceMotionType}
            onChange={(e) => { setSourceMotionType(e.target.value as MotionSourceType); setApprovedBasis(null); }}
            className="input-field h-7 px-1.5 text-[10px]"
          >
            {MOTION_SOURCE_TYPES.map((t) => (
              <option key={t} value={t}>
                {MOTION_SOURCE_LABELS[t]}
              </option>
            ))}
          </select>
        </label>

        <label className="flex flex-col gap-0.5 text-[10px] text-[var(--text-muted)]">
          <span>主运动执行者</span>
          <select
            aria-label="主运动执行者"
            data-testid="motion-primary-executor-select"
            value={primaryExecutor}
            onChange={(e) => { setPrimaryExecutor(e.target.value as MotionSourceType); setApprovedBasis(null); }}
            className="input-field h-7 px-1.5 text-[10px]"
          >
            {MOTION_SOURCE_TYPES.map((t) => (
              <option key={t} value={t}>
                {MOTION_SOURCE_LABELS[t]}
              </option>
            ))}
          </select>
        </label>
      </div>

      <label className="inline-flex items-center gap-1.5 text-[10px] text-[var(--text-secondary)] cursor-pointer">
        <input
          type="checkbox"
          data-testid="motion-overlay-approved-checkbox"
          checked={overlayApproved}
          disabled={!loaded || !canApprove || saving}
          onChange={(e) => setApprovedBasis(e.target.checked ? basis : null)}
        />
        <span>我已看片，确认本次运镜要求及所选震屏（若有）</span>
      </label>

      <input
        type="text"
        aria-label="运动复核说明"
        data-testid="motion-approval-note-input"
        placeholder="复核或授权说明（可选，例如：原视频仅微风晃动，授权叠轻微缓推）"
        value={approvalNote}
        onChange={(e) => setApprovalNote(e.target.value)}
        className="input-field h-7 px-2 text-[10px]"
      />

      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] text-[var(--text-muted)] truncate">
          {review
            ? `上次复核：${review.reviewedAt.slice(0, 19).replace("T", " ")} · ${review.takeId}`
            : `当前素材：${take.kind === "video" ? "视频" : "静帧"} v${take.versionNumber}`}
        </span>
        <button
          type="button"
          data-testid="save-motion-review-btn"
          disabled={!loaded || saving}
          onClick={() => void handleSave()}
          className="aivora-pressable h-7 px-2.5 rounded-md bg-[var(--accent-primary)] text-white text-[10px] font-medium cursor-pointer shrink-0 disabled:opacity-50"
        >
          {saving ? "保存中…" : "保存运动复核"}
        </button>
      </div>
    </div>
  );
}
