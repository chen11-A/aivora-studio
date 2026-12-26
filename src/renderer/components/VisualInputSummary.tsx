import { useState } from "react";
import type { GenerationPlan } from "@shared/types/jobs";
import { getDesktopClient } from "../lib/desktop-client";

/** Only request a locked project-relative image through the confined app media protocol. */
export function LockedReferenceThumbnail({ projectId, relativePath }: { projectId: string; relativePath: string }) {
  const [failed, setFailed] = useState(false);
  const validPath = relativePath.startsWith("assets/") &&
    relativePath.split("/").every((segment) => segment && segment !== ".." && segment !== ".") &&
    !relativePath.includes("\\");
  const src = validPath && !failed ? getDesktopClient().mediaUrl(projectId, relativePath) : null;
  return src ? (
    <img src={src} onError={() => setFailed(true)} alt="实际锁定输入图预览" className="mt-1 h-14 w-24 self-end rounded object-contain" />
  ) : <span className="text-[10px] text-[var(--text-muted)]">预览不可用</span>;
}

export function VisualInputSummary({ plan }: { plan: GenerationPlan }) {
  const inputs = plan.visualInputs;
  if (!inputs) return null;
  const { images, spatial, video } = inputs;
  const upstream = plan.lockedInput.upstreamAdoptedTake;
  const spatialInputs = spatial && [
    spatial.text && (spatial.cameraOnly ? "仅运镜、光向和轴线文字，无人物走位或手部动作示范" : "机位与走位文字"),
    spatial.image && "沙盘参考图",
    spatial.motion && "沙盘运镜视频",
  ].filter(Boolean);
  const textOnly = !images.length && !video;
  const chosen = new Set(images.map((image) => image.mediaPath));
  const omitted = (plan.lockedInput.referenceItems ?? []).filter((item) => !chosen.has(item.mediaPath));
  return (
    <section data-testid="planned-visual-inputs" className="rounded-xl border border-[var(--border-subtle)] p-3 text-[12px] text-[var(--text-secondary)] space-y-1.5">
      <div className="font-semibold text-[var(--text-primary)]">
        {plan.flowExportOnly ? "本地文件内容" : plan.canRun ? "本次将发送" : "当前计划 · 已拦截"} · {textOnly ? "仅文字" : "文字"}
        {images.length > 0 && <>、{images.length} 张图片</>}{video && "、1 段参考视频"}
      </div>
      {images.length > 0 && <div className="flex gap-2 flex-wrap">
        {images.map((item, index) => <div key={index} className="max-w-full break-words">
          <span>{index + 1}. {item.label}</span>
          {(plan.kind !== "video" || plan.videoGenMode === "multimodal_ref" ||
            item.mediaPath !== plan.lockedInput.referenceMediaPath) &&
            <LockedReferenceThumbnail projectId={plan.projectId} relativePath={item.mediaPath} />}
        </div>)}
      </div>}
      {omitted.length > 0 && <p className="text-[var(--accent-amber-text)]">本次不发送的图片 · {omitted.map((item) => item.label).join("、")}</p>}
      {plan.kind === "video" && upstream?.usedTailAnchor && upstream.takeId && (
        inputs.verifiedTailFrame
          ? <p>首帧来自上一镜「{upstream.shotTitle}」v{upstream.takeVersion}，取自 {upstream.trimInSec.toFixed(2)}–{upstream.trimOutSec.toFixed(2)} 秒采用区间的最后一帧。只带入静帧，不含上一镜的动作。</p>
          : <p>上一镜「{upstream.shotTitle}」的末帧未确认为本次输入。请核对下方参考图。</p>)}
      {plan.kind === "video" && textOnly &&
        <p className="text-[var(--accent-amber-text)]">没有上传上一镜画面。需要连拍效果时，请先核对上一镜末帧，再设为本镜首帧。</p>}
      {spatialInputs && <p data-testid="spatial-input-summary">
        3D 预演 · {spatialInputs.length ? spatialInputs.join("、") : "未带入"}
        {!spatial?.motion && "。不发送沙盘视频"}{!spatial?.image && "。不发送沙盘图片"}
      </p>}
    </section>
  );
}
