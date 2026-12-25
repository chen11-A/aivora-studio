import { useState } from "react";
import { isVideoMediaPath, resolveActiveVisualTake } from "@shared/media-selection";
import { hasDynamicPostMotion, isMotionReviewCurrent, motionReviewBasis, type MotionReview } from "@shared/motion-review";
import type { Shot } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";

export function MotionReviewPanel({ projectId, shot }: { projectId: string; shot: Shot }) {
  const ws = useStudioStore(s => s.workspace), [sourceMotion, setSourceMotion] = useState<MotionReview["sourceMotion"]>("unknown"), [primary, setPrimary] = useState<MotionReview["primary"]>("source"), [checked, setChecked] = useState(false), [saving, setSaving] = useState(false);
  const take = ws && resolveActiveVisualTake(shot, ws.takes);
  if (!ws || !take || !isVideoMediaPath(take.mediaPath)) return null;
  const review = ws.motionReviews?.[shot.id], current = isMotionReviewCurrent(shot, take, review), active = hasDynamicPostMotion(shot), basis = motionReviewBasis(shot, take);
  async function approve() {
    setSaving(true);
    try {
      if (!(await flushPendingSaves())) throw new Error("请先保存镜头参数。");
      const fresh = await getDesktopClient().approveMotionReview({ projectId, shotId: shot.id, expectedBasis: basis, sourceMotion, primary, overlayApproved: true });
      if (useStudioStore.getState().workspace?.project.id === projectId) useStudioStore.getState().applyIncomingWorkspace(fresh);
      setChecked(false); useStudioStore.getState().showToast("已记录本版运动叠加确认");
    } catch (error) { useStudioStore.getState().showToast(error instanceof Error ? error.message : "运动确认失败"); }
    finally { setSaving(false); }
  }
  return <div data-testid="motion-review-panel" className="rounded border border-[var(--border-subtle)] p-2 text-[11px]">
    <p>视频素材本身的运动需看片确认；提示词不证明实际运动。固定构图裁切与动态震屏不同；视频不会自动套用静图的推拉镜头。监视器效果为近似预览，成片仍需复看。</p>
    {active ? <>
      <p className="mt-1">{current ? "当前视频和震屏参数已确认；更换素材、裁点、速度或效果后需重审。" : "动态震屏将叠加在素材运动上，尚未确认，导出前请看片并确认。"}</p>
      {current && review && <p>已记录：素材运动{review.sourceMotion === "unknown" ? "未知" : review.sourceMotion === "still" ? "作者观察为静止" : "作者观察到运动"}；主运动由{review.primary === "source" ? "素材" : "后期"}执行；确认时间 {review.reviewedAt}。</p>}
      <label className="block mt-1">素材实际运动 <select aria-label="素材实际运动" value={sourceMotion} onChange={e => setSourceMotion(e.target.value as MotionReview["sourceMotion"])}><option value="unknown">未知</option><option value="still">作者观察为静止</option><option value="moving">作者观察到运动</option></select></label>
      <label className="block mt-1">主运动执行者 <select aria-label="主运动执行者" value={primary} onChange={e => setPrimary(e.target.value as MotionReview["primary"])}><option value="source">素材本身</option><option value="post">后期效果</option></select></label>
      <label className="block mt-1"><input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)} /> 我已看片并有意批准当前动态叠加</label>
      <button type="button" data-testid="approve-motion-overlay" disabled={!checked || saving} onClick={() => void approve()} className="btn-secondary mt-1">记录确认</button>
    </> : <p className="mt-1">当前未启用动态震屏；素材原运动未知，不自动判为静止。</p>}
  </div>;
}
