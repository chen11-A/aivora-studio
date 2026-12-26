import { SPEECH_STYLE_SKIPPED } from "@shared/speech-style";
import { useRef, useState } from "react";
import { AlertTriangle, Cpu, Lock, ShieldCheck, Sparkles, X } from "lucide-react";
import { PERFORMANCE_PROFILE_META } from "@shared/types/performance-sheet";
import type { GenerationPlan } from "@shared/types/jobs";
import { useAiGenerationStore } from "../store/useAiGenerationStore";
import { useStudioStore } from "../store/useStudioStore";
import { getDesktopClient } from "../lib/desktop-client";
import { ModalShell } from "./ui/OverlayShell";
import { PreprodCheckList } from "./PreprodCheckList";

/** Only request a locked project-relative image through the confined app media protocol. */
function LockedReferenceThumbnail({ projectId, relativePath }: { projectId: string; relativePath: string }) {
  const [failed, setFailed] = useState(false);
  const validPath = relativePath.startsWith("assets/") &&
    relativePath.split("/").every((segment) => segment && segment !== ".." && segment !== ".") &&
    !relativePath.includes("\\");
  const src = validPath && !failed ? getDesktopClient().mediaUrl(projectId, relativePath) : null;
  return src ? (
    <img src={src} onError={() => setFailed(true)} alt="实际锁定输入图预览" className="mt-1 h-14 w-24 self-end rounded object-contain" />
  ) : <span className="text-[10px] text-[var(--text-muted)]">预览不可用</span>;
}

function VisualInputSummary({ plan }: { plan: GenerationPlan }) {
  const inputs = plan.visualInputs;
  if (!inputs) return null;
  const { images, spatial, video } = inputs;
  const upstream = plan.lockedInput.upstreamAdoptedTake;
  const spatialInputs = spatial && [
    spatial.text && "机位与走位文字",
    spatial.image && "沙盘参考图",
    spatial.motion && "沙盘运镜视频",
  ].filter(Boolean);
  const textOnly = !images.length && !video;
  const chosen = new Set(images.map((image) => image.mediaPath));
  const omitted = (plan.lockedInput.referenceItems ?? []).filter((item) => !chosen.has(item.mediaPath));
  return (
    <section data-testid="planned-visual-inputs" className="rounded-xl border border-[var(--border-subtle)] p-3 text-[12px] text-[var(--text-secondary)] space-y-1.5">
      <div className="font-semibold text-[var(--text-primary)]">
        {plan.canRun ? "本次将发送" : "当前计划 · 已拦截"} · {textOnly ? "仅文字" : "文字"}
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

export function ConfirmJobModal() {
  const plan = useAiGenerationStore((s) => s.pendingPlan);
  const running = useAiGenerationStore((s) => s.runningJob);
  const close = useAiGenerationStore((s) => s.closePendingPlan);
  const confirmRun = useAiGenerationStore((s) => s.confirmRunPendingPlan);
  const setModelCenterOpen = useStudioStore((s) => s.setModelCenterOpen);
  const setStage = useStudioStore((s) => s.setStage);

  const lastPlanRef = useRef(plan);
  if (plan) lastPlanRef.current = plan;
  const activePlan = plan ?? lastPlanRef.current;

  const kindLabel =
    activePlan?.kind === "image"
      ? activePlan.targetRole === "end_frame"
        ? "生成目标尾帧图"
        : "生成首帧图"
      : activePlan?.kind === "video"
        ? "生成视频"
        : "生成配音";
  const perfProfileLabel = activePlan?.performanceProfile
    ? PERFORMANCE_PROFILE_META[activePlan.performanceProfile].label
    : "标准叙事";

  return (
    <ModalShell
      open={Boolean(plan)}
      onClose={close}
      ariaLabel="确认发起 AI 生成"
      testId="confirm-job-modal"
      maxWidthClass="max-w-[580px]"
      className="max-h-[90vh] flex flex-col"
    >
      {activePlan && (
        <>
          <div className="flex shrink-0 items-center justify-between px-5 py-3 border-b border-[var(--border-subtle)]">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-[var(--accent-primary-text)]" />
              <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
                确认发起 · {kindLabel}
              </h2>
            </div>
            <button
              type="button"
              aria-label="关闭"
              onClick={close}
              className="aivora-pressable p-1 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="panel-scroll min-h-0 overflow-y-auto px-5 py-3 space-y-3" key={activePlan.planId}>
          <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3.5 text-[12px] flex flex-col gap-1.5 text-[var(--text-secondary)]">
            <div className="flex justify-between gap-2">
              <span>目标镜头</span>
              <span className="text-[var(--text-primary)] font-medium truncate">{activePlan.shotTitle}</span>
            </div>
            <div className="flex justify-between gap-2">
              <span>使用模型</span>
              <span className="text-[var(--text-primary)] truncate">
                {activePlan.providerLabel} {activePlan.modelId ? `· ${activePlan.modelId}` : ""}
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span>预计耗时</span>
              <span className="text-[var(--text-primary)] tabular-nums">约 {activePlan.estimatedSec} 秒（后台运行不打断编辑）</span>
            </div>
            {activePlan.lockedInput.speechTurns && (
              <div data-testid="speech-turn-approval" className="space-y-1">
                <div>逐句配音 {activePlan.lockedInput.speechTurns.length} 次 · 预估 ${((activePlan.lockedInput.speechQuotedCents ?? 0) / 100).toFixed(2)}（实际费用以账单为准）</div>
                {activePlan.lockedInput.speechTurns.map((turn) => <div key={turn.id}>{turn.speaker} · {turn.voiceId}：{turn.text}</div>)}
              </div>
            )}
            {activePlan.kind === "video" && activePlan.videoGenMode && (
              <div className="flex justify-between gap-2">
                <span>生成模式</span>
                <span className="text-[var(--text-primary)]">
                  {activePlan.videoGenMode === "first_last"
                    ? "首尾帧桥接"
                    : activePlan.videoGenMode === "multimodal_ref"
                      ? "多模态参考"
                      : activePlan.lockedInput.referenceMediaPath ? "首帧图生" : "文生视频"}
                  {activePlan.nativeAudioEnabled ? " · 原生音画同出" : ""}
                </span>
              </div>
            )}
            {activePlan.kind === "video" && activePlan.usedPerformanceSheet && (
              <div className="flex justify-between gap-2" data-testid="confirm-plan-perf-sheet">
                <span>单镜表演单</span>
                <span className="text-[var(--accent-success-text)]">
                  已自动接入（{perfProfileLabel}）
                </span>
              </div>
            )}
            {activePlan.kind === "video" && activePlan.skippedStalePerformanceSheet && (
              <div className="flex justify-between gap-2" data-testid="confirm-plan-perf-stale">
                <span>单镜表演单</span>
                <span className="text-[var(--accent-amber-text)]">
                  旧单待复核 · 已回退原描述
                </span>
              </div>
            )}
            {activePlan.antiDriftTrack && activePlan.kind !== "speech" && (
              <div className="flex justify-between gap-2" data-testid="confirm-plan-antidrift-track">
                <span>防漂移编译</span>
                <span className="text-[var(--text-primary)]">
                  {activePlan.antiDriftTrack === "negative_channel"
                    ? "双轨 · 独立反向词通道"
                    : "精简正向守恒锁定"}
                </span>
              </div>
            )}
            {activePlan.kind === "video" && activePlan.videoGenMode !== "multimodal_ref" && (
              <div className="flex justify-between gap-2" data-testid="confirm-video-primary-reference">
                <span>实际输入图</span>
                {activePlan.lockedInput.referenceMediaPath ? (
                  <span className="flex flex-col break-all text-right">
                    <span>
                      {activePlan.firstFramePath === activePlan.lockedInput.referenceMediaPath ? "首帧构图" : "备用参考图"}
                      {" · "}{activePlan.lockedInput.referenceMediaPath.split(/[\\/]/).pop()}
                    </span>
                    <LockedReferenceThumbnail
                      key={`${activePlan.projectId}:${activePlan.lockedInput.referenceMediaPath}:${activePlan.lockedInput.referenceMediaSha256 ?? ""}`}
                      projectId={activePlan.projectId}
                      relativePath={activePlan.lockedInput.referenceMediaPath}
                    />
                  </span>
                ) : <span>无输入图</span>}
              </div>
            )}
            {activePlan.kind !== "video" && activePlan.firstFramePath && (
              <div className="flex justify-between gap-2">
                <span>首帧参考</span>
                <span className="text-[var(--accent-success-text)]">已锚定本镜首帧图</span>
              </div>
            )}
            {activePlan.lastFramePath && (
              <div className="flex justify-between gap-2">
                <span>尾帧参考</span>
                <span className="text-[var(--accent-success-text)]">已锚定目标尾帧图</span>
              </div>
            )}
            {activePlan.referenceVideoPath && (
              <div className="flex justify-between gap-2">
                <span>运镜/特效参考视频</span>
                {activePlan.visualInputs && !activePlan.visualInputs.video ?
                  <span className="text-[var(--accent-amber-text)]">已绑定，本次不发送</span> :
                  <span>已绑定参考视频</span>}
              </div>
            )}
            {activePlan.upstreamDurationNote && (
              <div className="pt-1.5 text-[11px] text-[var(--accent-primary-text)] border-t border-[var(--border-subtle)]">
                {activePlan.upstreamDurationNote}
              </div>
            )}
            {activePlan.speechStyleSkipped && <div className="text-[var(--accent-amber-ink)]">{SPEECH_STYLE_SKIPPED}</div>}
            {activePlan.lockedInput.speechStyle && (
              <div className="break-words">怎么说（不朗读）：{activePlan.lockedInput.speechStyle}</div>
            )}
            {activePlan.modelPolicyNotice && (
              <div className="pt-1.5 text-[11px] text-[var(--accent-amber-ink)] border-t border-[var(--border-subtle)]">
                {activePlan.modelPolicyNotice}
              </div>
            )}
            {activePlan.storyFactNotice && <p className="text-[11px] text-[var(--text-secondary)]">{activePlan.storyFactNotice}</p>}
          </div>

          {activePlan.visualInputs ? <VisualInputSummary plan={activePlan} /> : activePlan.kind !== "speech" && activePlan.injectedRefs.length > 0 && (
            <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3 flex flex-col gap-1.5">
              <div className="text-[11px] font-semibold text-[var(--text-secondary)] flex items-center gap-1.5 tabular-nums">
                <Lock className="w-3 h-3 text-[var(--accent-success-text)]" />
                <span>关联的角色、场景和道具（{activePlan.injectedRefs.length} 项）</span>
              </div>
                <div className="flex flex-wrap gap-1.5">
                  {activePlan.injectedRefs.map((ref) => (
                    <span
                      key={ref.assetId}
                      className="px-2 py-0.5 rounded-md bg-[var(--accent-success-soft)] border border-[var(--accent-success-border)] text-[11px] text-[var(--accent-success-ink)]"
                    >
                      {ref.kind === "character" ? "角色" : ref.kind === "scene" ? "场景" : "道具"}：{ref.name}
                    </span>
                  ))}
                </div>
            </div>
          )}

          <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3 text-[12px] text-[var(--text-secondary)]">
            <div className="mb-1 font-semibold text-[var(--text-primary)]">{activePlan.kind === "speech" ? "台词" : "本次生成指令"}</div>
            <div className="whitespace-pre-wrap [overflow-wrap:anywhere]" data-testid="locked-generation-prompt">{activePlan.lockedInput.finalPrompt}</div>
            {activePlan.antiDriftTrack === "negative_channel" && activePlan.compiledNegativePrompt && (
              <div className="mt-2 pt-2 border-t border-[var(--border-subtle)] text-[10px] text-[var(--text-muted)]">
                反向防漂移词：{activePlan.compiledNegativePrompt}
              </div>
            )}
          </div>

          <PreprodCheckList
            checks={activePlan.preprodChecks}
            onRepair={(stage) => {
              close();
              if (stage === "model_center") setModelCenterOpen(true);
              else void setStage(stage);
            }}
          />

          {!activePlan.canRun && (
            <div className="rounded-xl bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] p-3 text-[12px] text-[var(--accent-amber-ink)] flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-[var(--accent-amber-text)] shrink-0 mt-0.5" />
              <div className="flex-1">
                <div>{activePlan.blockingReason}</div>
                <div className="flex flex-wrap gap-3 mt-2">
                  {activePlan.blockingReason?.includes("模型中心") && (
                    <button
                      type="button"
                      onClick={() => {
                        close();
                        setModelCenterOpen(true);
                      }}
                      className="aivora-pressable inline-flex items-center gap-1 text-[var(--accent-primary-text)] hover:underline font-medium cursor-pointer"
                    >
                      <Cpu className="w-3.5 h-3.5" />
                      <span>前往模型中心配置</span>
                    </button>
                  )}
                  {(activePlan.missingRequiredRefs?.length ?? 0) > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        close();
                        void setStage("cast");
                      }}
                      className="aivora-pressable inline-flex items-center gap-1 text-[var(--accent-primary-text)] hover:underline font-medium cursor-pointer"
                    >
                      <Lock className="w-3.5 h-3.5" />
                      <span>前往角色与场景补齐参考</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          <div className="flex items-start gap-2 text-[11px] text-[var(--text-muted)]">
            <ShieldCheck className="w-4 h-4 text-[var(--accent-success-text)] shrink-0 mt-0.5" />
            <span>
              防重复扣费与保护定稿：断网时不会自动重发；新回片仅保存为候选版本，绝不自动覆盖或清空当前定稿。
            </span>
          </div>

          </div>
          <div className="flex shrink-0 justify-end gap-2 px-5 py-3 border-t border-[var(--border-subtle)]">
            <button type="button" className="btn-secondary" onClick={close}>
              取消
            </button>
            <button
              type="button"
              disabled={!activePlan.canRun || running}
              data-testid="confirm-run-job"
              onClick={() => void confirmRun()}
              className="btn-primary"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>确认开始生成</span>
            </button>
          </div>
        </>
      )}
    </ModalShell>
  );
}
