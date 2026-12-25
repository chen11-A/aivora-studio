import { SPEECH_STYLE_SKIPPED } from "@shared/speech-style";
import { AlertTriangle, CheckCircle2, Cpu, Layers, Loader2, Pause, ShieldCheck, Sparkles, X } from "lucide-react";
import type { BatchGenerationMode } from "@shared/types/jobs";
import { isOmniVideo, videoQualityLabel } from "@shared/video-quality";
import { useAiGenerationStore } from "../store/useAiGenerationStore";
import { useStudioStore } from "../store/useStudioStore";
import { ModalShell } from "./ui/OverlayShell";
import { SlidingSegmentedControl } from "./ui/SlidingSegmentedControl";

const MODES: Array<{ id: BatchGenerationMode; label: string; desc: string }> = [
  { id: "speech", label: "批量补配音", desc: "只处理有台词且待配音镜头" },
  { id: "image", label: "批量补首帧", desc: "只处理缺画面或待更新镜头" },
  { id: "video", label: "批量生视频", desc: "只处理待生成镜头并锚定首帧" },
];

export function BatchJobModal() {
  const open = useAiGenerationStore((s) => s.batchModalOpen);
  const mode = useAiGenerationStore((s) => s.batchMode);
  const qualityTier = useAiGenerationStore((s) => s.batchQualityTier);
  const onlyUpgradeDrafts = useAiGenerationStore((s) => s.batchOnlyUpgradeDrafts);
  const setBatchVideoOptions = useAiGenerationStore((s) => s.setBatchVideoOptions);
  const plan = useAiGenerationStore((s) => s.pendingBatchPlan);
  const progress = useAiGenerationStore((s) => s.batchProgress);
  const close = useAiGenerationStore((s) => s.closeBatchModal);
  const selectMode = useAiGenerationStore((s) => s.selectBatchMode);
  const startRun = useAiGenerationStore((s) => s.startBatchRun);
  const pauseRun = useAiGenerationStore((s) => s.pauseBatchRun);
  const setModelCenterOpen = useStudioStore((s) => s.setModelCenterOpen);
  const selectShot = useStudioStore((s) => s.selectShot);
  const setStage = useStudioStore((s) => s.setStage);

  // Root-level batch polling runs in StudioShell so closing this modal ("后台继续运行") never drops updates.

  const isRunning = Boolean(progress?.running);
  const activeModeMeta = MODES.find((m) => m.id === mode) ?? MODES[1]!;
  const pct =
    progress && progress.totalCount > 0
      ? Math.round((progress.completedCount / progress.totalCount) * 100)
      : 0;

  return (
    <ModalShell
      open={open}
      onClose={close}
      ariaLabel={plan?.selectedShotIds ? "所选镜头生成候选" : "整集增量批量补齐"}
      testId="batch-job-modal"
      maxWidthClass="max-w-[560px]"
      className="max-h-[84vh] flex flex-col"
    >
      <div className="h-12 px-5 border-b border-[var(--border-subtle)] flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2">
          <Layers className="w-4 h-4 text-[var(--accent-primary-text)]" />
          <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">{plan?.selectedShotIds ? "仅为所选镜头生成候选" : "整集批量补齐"}</h2>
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

      <div className="panel-scroll flex-1 p-5 flex flex-col gap-4">
        {!plan?.selectedShotIds && <div className="flex flex-col gap-1.5">
          <SlidingSegmentedControl<BatchGenerationMode>
            ariaLabel="批量补齐模式"
            tone="surface"
            fullWidth
            disabled={isRunning}
            value={mode}
            onChange={(nextMode) => void selectMode(nextMode)}
            options={MODES.map((m) => ({
              id: m.id,
              content: () => <span>{m.label}</span>,
            }))}
          />
          <div className="text-[11px] text-[var(--text-muted)] px-0.5">{activeModeMeta.desc}</div>
        </div>}
        {plan?.selectedShotIds && <p>仅处理已选 {plan.selectedShotIds.length} 镜，使用各镜当前绑定的造型；结果先入候选，已采用版本与已发布文件保持不变。</p>}

        {mode === "video" && (
          <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-2 text-[11px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[var(--text-secondary)] font-medium">出片画质档位</span>
              <div className="flex items-center gap-1">
                <button type="button" disabled={isRunning || onlyUpgradeDrafts}
                  onClick={() => void setBatchVideoOptions({ qualityTier: "shot", onlyUpgradeDrafts: false })}
                  aria-pressed={!onlyUpgradeDrafts && qualityTier === "shot"}
                  className={`px-2.5 py-1 rounded-md border cursor-pointer ${!onlyUpgradeDrafts && qualityTier === "shot"
                    ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] text-[var(--accent-primary-text)]"
                    : "border-[var(--border-subtle)] text-[var(--text-secondary)]"}`}>按分镜</button>
                <button
                  type="button"
                  disabled={isRunning || onlyUpgradeDrafts}
                  onClick={() => void setBatchVideoOptions({ qualityTier: "draft", onlyUpgradeDrafts: false })}
                  className={`px-2.5 py-1 rounded-md border cursor-pointer ${
                    !onlyUpgradeDrafts && qualityTier === "draft"
                      ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] text-[var(--accent-primary-text)] font-medium"
                      : "border-[var(--border-subtle)] text-[var(--text-secondary)]"
                  }`}
                >
                  全部草稿
                </button>
                <button
                  type="button"
                  disabled={isRunning || onlyUpgradeDrafts}
                  onClick={() => void setBatchVideoOptions({ qualityTier: "final", onlyUpgradeDrafts: false })}
                  className={`px-2.5 py-1 rounded-md border cursor-pointer ${
                    !onlyUpgradeDrafts && qualityTier === "final"
                      ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] text-[var(--accent-primary-text)] font-medium"
                      : "border-[var(--border-subtle)] text-[var(--text-secondary)]"
                  }`}
                >
                  全部成片
                </button>
              </div>
            </div>
            {plan?.mode === "video" && plan.plans.length > 0 && (
              <details data-testid="batch-quality-summary" className="text-[var(--text-secondary)]">
                <summary className="cursor-pointer">核对本批画质 · {Array.from(new Set(plan.plans.map((p) =>
                  videoQualityLabel(isOmniVideo(p.protocol, p.modelId), p.lockedInput.qualityTier)))).join("、")}</summary>
                <div className="max-h-28 panel-scroll">
                  {plan.plans.map((p) => <p key={p.shotId}>{p.shotTitle} · {p.modelId} · {p.upstreamDurationNote ||
                    videoQualityLabel(isOmniVideo(p.protocol, p.modelId), p.lockedInput.qualityTier)}</p>)}
                </div>
              </details>
            )}
            <label className="flex items-center justify-between gap-2 pt-1.5 border-t border-[var(--border-subtle)] cursor-pointer text-[var(--text-secondary)]">
              <span>
                仅将时间轴上已采用的低清样片升档重渲为高清成片
                {plan?.draftUpgradeCandidateCount !== undefined
                  ? `（当前已采用样片 ${plan.draftUpgradeCandidateCount} 镜）`
                  : ""}
              </span>
              <input
                type="checkbox"
                disabled={isRunning}
                checked={onlyUpgradeDrafts}
                onChange={(e) => void setBatchVideoOptions({ onlyUpgradeDrafts: e.target.checked })}
              />
            </label>
          </div>
        )}

        {plan && (
          <div
            key={plan.mode}
            className="aivora-panel-swap rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3.5 text-[12px] flex flex-col gap-1.5 text-[var(--text-secondary)] tabular-nums"
          >
            <div className="flex justify-between gap-2">
              <span>{mode === "video" ? "剪辑镜头 / 付费视频" : "本集镜头统计"}</span>
              <span className="text-[var(--text-primary)]">
                全集 {plan.totalShotsInEpisode} 镜
                {mode === "video" && plan.paidVideoShotsInEpisode !== undefined
                  ? `（需付费视频 ${plan.paidVideoShotsInEpisode} 镜）`
                  : ""}
                {" · "}待补齐{" "}
                <strong className="text-[var(--accent-primary-text)]">
                  {plan.pendingShotsCount ?? plan.plans.length}
                </strong>{" "}
                镜 · 已跳过{" "}
                <strong className="text-[var(--accent-success-text)]">{plan.skippedReadyCount}</strong> 镜
              </span>
            </div>
            {mode === "video" && (plan.stillMotionSkippedCount ?? 0) > 0 && (
              <div className="flex justify-between gap-2 text-[11px] text-[var(--accent-success-text)]">
                <span>静帧推拉自动省费</span>
                <span>已排除 {plan.stillMotionSkippedCount} 个静帧推拉镜头，不走付费视频生成</span>
              </div>
            )}
            <div className="flex justify-between gap-2">
              <span>使用模型</span>
              <span className="text-[var(--text-primary)] truncate">
                {plan.providerLabel} {plan.modelId ? `· ${plan.modelId}` : ""}
              </span>
            </div>
            {mode === "speech" && plan.plans.some((p) => p.lockedInput.speechTurns?.length) && (
              <div data-testid="batch-speech-turn-approval" className="space-y-1">
                <div>逐句配音预估 ${((plan.plans.reduce((sum, p) => sum + (p.lockedInput.speechQuotedCents ?? 0), 0)) / 100).toFixed(2)}（其余镜头费用另计，以账单为准）</div>
                {plan.plans.flatMap((p) => (p.lockedInput.speechTurns ?? []).map((turn) => <div key={`${p.shotId}-${turn.id}`}>{p.shotTitle} · {turn.speaker} · {turn.voiceId}：{turn.text}</div>))}
              </div>
            )}
            <div className="flex justify-between gap-2">
              <span>预计总耗时</span>
              <span className="text-[var(--text-primary)]">约 {plan.estimatedTotalSec} 秒</span>
            </div>
          </div>
        )}

        {plan && mode !== "speech" && plan.plans.some((item) => item.storyFactNotice) && (
          <details className="text-[11px] text-[var(--text-secondary)]"><summary>各镜作品事实检查与未知项</summary>{plan.plans.filter((item) => item.storyFactNotice).map((item) => <p key={item.shotId}>{item.shotTitle}：{item.storyFactNotice}</p>)}</details>
        )}
        {mode === "speech" &&
          plan?.blockedUnconfirmedSpeakerShots &&
          plan.blockedUnconfirmedSpeakerShots.length > 0 && (
            <div
              data-testid="batch-blocked-speakers"
              className="aivora-attention-in rounded-xl bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] p-3 text-[11px] text-[var(--accent-amber-ink)] flex flex-col gap-1.5"
            >
              <div className="flex items-center gap-1.5 font-semibold">
                <AlertTriangle className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0" />
                <span>
                  已拦截 {plan.blockedUnconfirmedSpeakerShots.length} 个「说话人待确认」镜头（防错配默认声线扣费）
                </span>
              </div>
              <div className="max-h-28 overflow-y-auto flex flex-col gap-1">
                {plan.blockedUnconfirmedSpeakerShots.map((item) => (
                  <div key={item.shotId} className="flex items-center justify-between gap-2">
                    <span className="truncate">{item.shotTitle}</span>
                    <button
                      type="button"
                      onClick={() => {
                        close();
                        selectShot(item.shotId);
                        void setStage("storyboard");
                      }}
                      className="aivora-pressable text-[var(--accent-primary-text)] hover:underline shrink-0 cursor-pointer font-medium"
                    >
                      去确认说话人
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

        {plan?.canRun && Boolean(plan.blockedVideoShots?.length) && !isRunning && (
          <details open className="text-xs text-[var(--accent-amber-text)]">
            <summary>本次跳过 {plan.blockedVideoShots?.length} 镜，调整后可重新预览</summary>
            {plan.blockedVideoShots?.map((s) => <p key={s.shotId}>{s.shotTitle} · {s.reason}</p>)}
          </details>
        )}
        {plan && !plan.canRun && !isRunning && (
          <div className="aivora-attention-in rounded-xl bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] p-3 text-[12px] text-[var(--accent-amber-ink)] flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-[var(--accent-amber-text)] shrink-0 mt-0.5" />
            <div className="flex-1">
              <div>{plan.blockingReason}</div>
              {plan.blockingReason?.includes("模型中心") && (
                <button
                  type="button"
                  onClick={() => {
                    close();
                    setModelCenterOpen(true);
                  }}
                  className="aivora-pressable mt-2 inline-flex items-center gap-1 text-[var(--accent-primary-text)] hover:underline font-medium cursor-pointer"
                >
                  <Cpu className="w-3.5 h-3.5" />
                  <span>前往模型中心配置</span>
                </button>
              )}
            </div>
          </div>
        )}

        {progress ? (
          <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3 flex flex-col gap-2">
            <div className="flex items-center justify-between text-[12px]">
              <span className="font-semibold text-[var(--text-primary)] tabular-nums">
                进度：已完成 {progress.completedCount}/{progress.totalCount}
                {(progress.pausedCount ?? 0) > 0 ? ` · 已暂停 ${progress.pausedCount}` : ""}
                {progress.failedCount > 0 ? ` · 失败 ${progress.failedCount}` : ""}
                {progress.unknownCount > 0 ? ` · 待查单 ${progress.unknownCount}` : ""}
              </span>
              {progress.running && <Loader2 className="w-3.5 h-3.5 text-[var(--accent-primary-text)] animate-spin" />}
            </div>
            <div className="h-1.5 rounded-full bg-[var(--bg-hover)] overflow-hidden">
              <div
                className="h-full w-full bg-[var(--accent-primary)] origin-left transition-transform duration-[var(--dur-base)] ease-[var(--ease-out)]"
                style={{ transform: `scaleX(${Math.max(0.03, pct / 100)})` }}
              />
            </div>
            <div className="max-h-44 overflow-y-auto divide-y divide-[var(--border-subtle)] text-[11px]">
              {progress.items.map((item) => (
                <div key={item.shotId} className="py-1.5 flex flex-col gap-0.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--text-primary)] truncate">{item.shotTitle}</span>
                    <span
                      className={`shrink-0 ${
                        item.status === "succeeded"
                          ? "text-[var(--accent-success-text)]"
                          : item.status === "running"
                            ? "text-[var(--accent-primary-text)]"
                            : item.status === "paused" || item.status === "unknown"
                              ? "text-[var(--accent-amber-text)]"
                              : item.status === "failed"
                                ? "text-[var(--accent-danger-text)]"
                                : "text-[var(--text-muted)]"
                      }`}
                    >
                      {item.status === "succeeded"
                        ? "已完成"
                        : item.status === "running"
                          ? "生成中…"
                          : item.status === "paused"
                            ? "已暂停"
                            : item.status === "unknown"
                              ? "待查单找回"
                              : item.status === "failed"
                                ? "失败"
                                : "排队中"}
                    </span>
                  </div>
                  {(item.status === "paused" || item.status === "failed" || item.status === "unknown") &&
                    item.message && (
                      <div className="text-[10px] text-[var(--text-muted)] leading-snug">
                        {item.message}
                      </div>
                    )}
                </div>
              ))}
            </div>
          </div>
        ) : plan && plan.plans.length > 0 ? (
          <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3 flex flex-col gap-1.5">
            <div className="text-[11px] font-semibold text-[var(--text-secondary)] tabular-nums">
              本次将补齐以下镜头（{plan.plans.length} 镜）
            </div>
            {plan.plans.some((p) => p.speechStyleSkipped) && (
              <div className="text-[11px] text-[var(--accent-amber-ink)]">{SPEECH_STYLE_SKIPPED}</div>
            )}
            <div className="max-h-40 overflow-y-auto divide-y divide-[var(--border-subtle)] text-[11px]">
              {plan.plans.map((p) => (
                <div key={p.shotId} className="py-1.5 flex items-center justify-between gap-2">
                  <span className="text-[var(--text-primary)] truncate">{p.shotTitle}</span>
                  <span className="text-[var(--text-muted)] shrink-0 tabular-nums">
                    {p.firstFramePath ? "已锚定首帧" : p.upstreamDurationNote ? "按平台档位" : `约 ${p.estimatedSec}s`}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <div className="flex items-start gap-2 text-[11px] text-[var(--text-muted)]">
          <ShieldCheck className="w-4 h-4 text-[var(--accent-success-text)] shrink-0 mt-0.5" />
          <span>
            可随时暂停后续派发；如遇网络中断，系统会保留任务编号供仅查进度找回，绝不重复扣费。
          </span>
        </div>
      </div>

      <div className="h-14 px-5 border-t border-[var(--border-subtle)] flex items-center justify-end gap-2 shrink-0">
        <button type="button" className="btn-secondary" onClick={close}>
          {isRunning ? "后台继续运行" : "关闭"}
        </button>
        {isRunning ? (
          <button
            type="button"
            onClick={() => void pauseRun()}
            className="btn-secondary text-[var(--accent-amber-text)]"
          >
            <Pause className="w-3.5 h-3.5" />
            <span>暂停后续派发</span>
          </button>
        ) : (
          <button
            type="button"
            data-testid="confirm-batch-run"
            disabled={!plan?.canRun}
            onClick={() => void startRun()}
            className="btn-primary"
          >
            {progress?.completedCount && progress.completedCount === progress.totalCount ? (
              <CheckCircle2 className="w-3.5 h-3.5" />
            ) : (
              <Sparkles className="w-3.5 h-3.5" />
            )}
            <span className="tabular-nums">
              开始批量补齐（{plan?.canRun ? plan.plans.length : (plan?.pendingShotsCount ?? plan?.plans.length ?? 0)} 镜）
            </span>
          </button>
        )}
      </div>
    </ModalShell>
  );
}
