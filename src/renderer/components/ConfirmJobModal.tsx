import { isPerformanceSheetDraftDirty } from "../features/storyboard/performance-sheet-draft-state";
import { SPEECH_STYLE_SKIPPED } from "@shared/speech-style";
import { useRef, useState } from "react";
import { AlertTriangle, Cpu, Lock, ShieldCheck, Sparkles, X } from "lucide-react";
import { PERFORMANCE_PROFILE_META } from "@shared/types/performance-sheet";
import { contactSide } from "../features/spatial-stage/contact-tail-direction";
import { TailReceiptReview } from "./TailReceiptReview";
import type { TailReceipt } from "@shared/types/external-pack";
import type { GenerationPlan } from "@shared/types/jobs";
import { useAiGenerationStore } from "../store/useAiGenerationStore";
import { useStudioStore } from "../store/useStudioStore";
import { isCurrentStudioSession, studioSessionToken } from "../store/studio-session";
import { getDesktopClient } from "../lib/desktop-client";
import { PreprodCheckList } from "./PreprodCheckList";
import { ModalShell } from "./ui/OverlayShell";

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

function flowAction(plan: GenerationPlan | null) {
  if (!plan || plan.kind !== "video" || plan.capability !== "video" || plan.assetId || plan.skippedStalePerformanceSheet) return null;
  const { lockedInput: locked, visualInputs: inputs } = plan;
  if (locked.seamContinuationOverride || locked.seamSource || locked.referenceVideoMediaPath ||
      !plan.videoGenMode || locked.videoGenMode !== plan.videoGenMode) return null;
  if (!plan.flowExportOnly && !plan.canRun && plan.blockingReason?.includes("模型中心")) return "prepare";
  if (plan.protocol !== "gemini-official" || plan.blockingReason !== null || !locked.finalPrompt.trim() ||
      (plan.flowExportOnly ? plan.canRun !== false || plan.providerSnapshotJson !== "" : plan.canRun !== true) ||
      !inputs || inputs.video) return null;
  const refs = locked.videoGenMode === "multimodal_ref" && locked.referenceItems?.length
    ? locked.referenceItems.slice(0, 6)
    : [
        ...(locked.referenceMediaPath ? [{ role: "first_frame", mediaPath: locked.referenceMediaPath, mediaSha256: locked.referenceMediaSha256 }] : []),
        ...(locked.videoGenMode === "first_last" && locked.lastFrameMediaPath
          ? [{ role: "last_frame", mediaPath: locked.lastFrameMediaPath, mediaSha256: locked.lastFrameMediaSha256 }] : []),
      ];
  if (refs.length !== inputs.images.length || inputs.images.some((item, i) => item.role !== refs[i]?.role ||
      item.mediaPath !== refs[i]?.mediaPath || item.mediaSha256 !== refs[i]?.mediaSha256)) return null;
  if (locked.firstFrameMediaPath && !inputs.images.some(item => item.role === "first_frame" &&
      item.mediaPath === locked.firstFrameMediaPath && item.mediaSha256 === locked.firstFrameMediaSha256)) return null;
  return "export";
}

function shotEpisode(plan: GenerationPlan | null, { workspace, activeEpisodeId, activeShotId, saveState }: ReturnType<typeof useStudioStore.getState>) {
  if (!plan || workspace?.project.id !== plan.projectId || !activeEpisodeId) return null;
  const shots = workspace.shots.filter(shot => shot.episodeId === activeEpisodeId);
  const selected = shots.find(shot => shot.id === activeShotId) ?? (activeShotId ? null : shots[0]);
  return selected?.id === plan.shotId && saveState !== "saving" && saveState !== "error" ? activeEpisodeId : null;
}

export function ConfirmJobModal() {
  const plan = useAiGenerationStore((s) => s.pendingPlan);
  const running = useAiGenerationStore((s) => s.runningJob);
  const close = useAiGenerationStore((s) => s.closePendingPlan);
  const confirmRun = useAiGenerationStore((s) => s.confirmRunPendingPlan);
  const setModelCenterOpen = useStudioStore((s) => s.setModelCenterOpen);
  const setStage = useStudioStore((s) => s.setStage);

  const [repeatPlanId, setRepeatPlanId] = useState<string | null>(null);
  const lastPlanRef = useRef(plan);
  if (plan) lastPlanRef.current = plan;
  const activePlan = plan ?? lastPlanRef.current;

  const episodeId = useStudioStore((state) => shotEpisode(plan, state));
  const action = episodeId && flowAction(plan);
  const exporting = useRef(false);
  const [handoff, setHandoff] = useState<{ plan: GenerationPlan; message: string; busy: boolean; directory?: string; receipt?: TailReceipt } | null>(null);
  const current = handoff?.plan === plan ? handoff : null;

  const [flowSec, setFlowSec] = useState<3 | 4>(3);
  const [base, setBase] = useState<{ plan: GenerationPlan; id: string } | null>(null);
  const workspace = useStudioStore(s => s.workspace);
  const tailShot = plan?.flowExportOnly && plan.usedPerformanceSheet && workspace?.project.id === plan.projectId
    ? workspace.shots.find(row => row.id === plan.shotId) : undefined;
  const side = tailShot ? contactSide(tailShot) : undefined;
  const versions = (workspace?.takes ?? []).filter(t => tailShot && t.shotId === tailShot.id &&
    t.kind === "video" && !t.rejected && !!t.mediaSha256);
  const canRepairTail = versions.length > 0 && (tailShot?.performanceSheet?.beats.length ?? 0) >= 3;
  const takeId = base && base.plan === plan ? base.id : tailShot?.selectedVideoTakeId;
  const source = versions.find(t => t.id === takeId);
  const locked = (tailShot?.performanceSheet?.beats.length ?? 2) - 2;

  async function handleFlow(openWebsite = false, tail = false) {
    if (!plan || !episodeId || !action || running || exporting.current || useAiGenerationStore.getState().pendingPlan !== plan ||
        shotEpisode(plan, useStudioStore.getState()) !== episodeId) return;
    if (isPerformanceSheetDraftDirty(plan.shotId)) {
      setHandoff({ plan, busy: false, message: "表演单有未保存修改。请先保存，再核对本镜。" });
      return;
    }
    const session = studioSessionToken();
    let directory: string | undefined;
    let receipt: TailReceipt | undefined;
    if (tail && (!source?.mediaSha256 || !canRepairTail || openWebsite)) return;
    const stillCurrent = () => isCurrentStudioSession(session, plan.projectId) &&
      !isPerformanceSheetDraftDirty(plan.shotId) && useAiGenerationStore.getState().pendingPlan === plan &&
      shotEpisode(plan, useStudioStore.getState()) === episodeId;
    exporting.current = true;
    setHandoff({ plan, message: "", busy: true });
    let message = "导出失败，请重新打开本镜确认页后再试。";
    try {
      if (action === "prepare") {
        const next = await getDesktopClient().prepareGenerationPlan({
          projectId: plan.projectId, shotId: plan.shotId, kind: "video", flowExportOnly: true,
        });
        if (!stillCurrent()) return;
        if (next.flowExportOnly === true && next.canRun === false && next.providerSnapshotJson === "" &&
            next.projectId === plan.projectId && next.shotId === plan.shotId && next.kind === "video" &&
            (next.blockingReason || flowAction(next) === "export")) {
          useAiGenerationStore.setState({ pendingPlan: next });
        } else {
          message = "未取得本镜的免密导出计划，请重新准备。";
        }
        return;
      }
      const result = await getDesktopClient().exportExternalShotPack({
        projectId: plan.projectId, episodeId, confirmedVideoPlan: plan,
        ...(tail ? { tailRepair: { side, flowSec, takeId:source!.id, sourceSha:source!.mediaSha256! } } : {}),
      });
      const pack = result.nativeVideo;
      if (result.ok && result.outputDir && pack) {
        const direction = plan.visualInputs?.spatial?.cameraOnly ? "运镜、光向和轴线文字" : "机位与走位文字";
        const spatial = { none: "未带入", text: direction, image: "沙盘参考图", "text+image": direction + "、沙盘参考图" };
        const count = plan.visualInputs!.images.length;
        const images = count ? `${count} 张（见 ${pack.manifestFile}）` : "无";
        message = `已保存到 ${result.outputDir}。原文：${pack.promptFile}。参考图：${images}。3D 预演：${spatial[pack.spatialUse]}。`;
        directory = result.outputDir;
        if (tail) {
          receipt = result.tailReceipt;
          message = "已导出末两拍至 " + directory + "。只用包内新原文、02 首帧和 03 尾帧。关联回片后自动锁定原片前段。";
          return;
        }
        if (!openWebsite || !stillCurrent()) return;
        try {
          await navigator.clipboard.writeText(plan.lockedInput.finalPrompt);
        } catch {
          message += " 剪贴板写入失败，未打开网页。请使用包内原文。";
          return;
        }
        if (!stillCurrent()) return;
        const launched = await getDesktopClient().openExternalUrl("https://flow.google.com/").catch(() => null);
        message += launched?.ok
          ? " 已复制本镜原文并请求打开 Flow。请粘贴原文，核对图片、时长、份数与点数后自行提交。"
          : " 已复制原文，未能打开 Flow。";
      } else if (!result.ok) {
        message = result.message || "未导出本镜。";
      }
    } catch {
      // Do not echo raw IPC exceptions containing local paths.
    } finally {
      exporting.current = false;
      if (stillCurrent()) setHandoff({ plan, message, busy: false, directory, receipt });
      else setHandoff(null);
    }
  }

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
                {activePlan.flowExportOnly ? "Flow 手动转交 · 仅导出" : `确认发起 · ${kindLabel}`}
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
              <span>{activePlan.flowExportOnly ? "本地编排" : "使用模型"}</span>
              <span className="text-[var(--text-primary)] truncate">
                {activePlan.flowExportOnly ? "按 Gemini Omni 格式准备，不可下单" :
                  [activePlan.providerLabel, activePlan.modelId].filter(Boolean).join(" · ")}
              </span>
            </div>
            {!activePlan.flowExportOnly && <div className="flex justify-between gap-2">
              <span>预计耗时</span>
              <span className="text-[var(--text-primary)] tabular-nums">约 {activePlan.estimatedSec} 秒（后台运行不打断编辑）</span>
            </div>}
            {activePlan.kind === "video" && activePlan.videoGenMode && (
              <div className="flex justify-between gap-2">
                <span>生成模式</span>
                <span className="text-[var(--text-primary)]">
                  {activePlan.videoGenMode === "first_last"
                    ? "首尾帧桥接"
                    : activePlan.videoGenMode === "multimodal_ref"
                      ? "多模态参考"
                      : activePlan.lockedInput.referenceMediaPath ? "首帧图生" : "文生视频"}
                  {!activePlan.flowExportOnly && activePlan.nativeAudioEnabled ? " · 原生音画同出" : ""}
                </span>
              </div>
            )}
            {activePlan.editOnlyNotes?.map((note) => (
              <p key={note} data-testid="post-production-note" className="text-[var(--accent-amber-text)]">
                仅供后期，未发给视频模型，尚需核对字幕轨 · {note}
              </p>
            ))}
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
                  旧单待复核，已暂停提交。下列内容未进入本次指令
                  <span className="block whitespace-pre-wrap">{activePlan.omittedPerformanceBlock}</span>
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
            {!activePlan.flowExportOnly && activePlan.upstreamDurationNote && (
              <div className="pt-1.5 text-[11px] text-[var(--accent-primary-text)] border-t border-[var(--border-subtle)]">
                {activePlan.upstreamDurationNote}
              </div>
            )}
            {activePlan.speechStyleSkipped && <div className="text-[var(--accent-amber-ink)]">{SPEECH_STYLE_SKIPPED}</div>}
            {activePlan.lockedInput.speechStyle && (
              <div className="break-words">怎么说（不朗读）：{activePlan.lockedInput.speechStyle}</div>
            )}
            {!activePlan.flowExportOnly && activePlan.modelPolicyNotice && (
              <div className="pt-1.5 text-[11px] text-[var(--accent-amber-ink)] border-t border-[var(--border-subtle)]">
                {activePlan.modelPolicyNotice}
              </div>
            )}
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

          {action === "export" && (
            <section className="rounded-xl border border-[var(--border-subtle)] p-3 space-y-2 text-[12px] text-[var(--text-secondary)]">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <span className="font-medium text-[var(--text-primary)]">手动转交 · 本地导出免费</span>
                <button type="button" className="btn-secondary" data-testid="open-flow-shot"
                  disabled={running || handoff?.busy} onClick={() => void handleFlow(true)}>
                  导出、复制原文并打开 Flow
                </button>
                <button type="button" className="btn-secondary" data-testid="export-flow-shot"
                  disabled={running || handoff?.busy} onClick={() => void handleFlow()}>
                  {current?.busy ? "正在导出…" : "只导出本镜文件"}
                </button>
              </div>
              {canRepairTail && <details data-testid="tail-repair-options" className="rounded-lg bg-[var(--bg-inset)] p-2">
                <summary className="cursor-pointer font-medium">保留前段，只补拍末两拍</summary>
                <p className="my-2">只保留基底视频前 {locked} 拍。用保留段最后一帧接目标尾图，替换整镜稿和原参考图。支持 24 帧原速整镜。关联后按剩余时长适配，作为静音候选加入。</p>
                {side && <p>沿用 3D 局部预演方向，向画{side === "left" ? "左" : "右"}抽取。</p>}
                <select aria-label="保留前段的基底视频" className="mr-2 bg-[var(--bg-inset)]" value={source?.id ?? ""}
                  disabled={handoff?.busy} onChange={e => { if (plan) setBase({plan, id:e.target.value}); setHandoff(null); }}>
                  <option value="" disabled>请选择视频</option>
                  {versions.map(t => <option key={t.id} value={t.id}>v{t.versionNumber} · {t.isSelected ? "当前" : "候选"}</option>)}
                </select>
                <select className="bg-[var(--bg-inset)]" value={flowSec} aria-label="末段生成时长"
                  disabled={handoff?.busy} onChange={e => { setFlowSec(e.target.value === "4" ? 4 : 3); setHandoff(null); }}>
                  <option value="3">生成 3 秒</option><option value="4">生成 4 秒</option>
                </select>
                <button type="button" className="btn-secondary ml-2" data-testid="export-flow-tail"
                  disabled={!source || running || handoff?.busy} onClick={() => void handleFlow(false, true)}>选尾图，导出末两拍</button>
              </details>}
              {current?.receipt && <TailReceiptReview key={current.directory} receipt={current.receipt} />}
              {!current?.receipt && <p>打开网页不会上传或生成。请在 Flow 粘贴本镜原文{activePlan.visualInputs?.images.length ? "并按清单上传包内参考图" : "（无参考图）"}，提交前核对费用。</p>}
              {!current?.receipt && !activePlan.visualInputs?.spatial && <p>3D 预演未带入。</p>}
              {current?.directory && <button type="button" className="btn-secondary" data-testid="locate-flow-files"
                onClick={() => void getDesktopClient().revealPathInFolder(current.directory!).catch(() => undefined)}>定位本镜文件</button>}
              <p>下载回片后，回到本镜选择「导入视频候选」。</p>
              {current?.message && <p role="status" className="[overflow-wrap:anywhere]">{current.message}</p>}
            </section>
          )}

          {action === "prepare" && (
            <section className="space-y-2 text-[12px] text-[var(--text-secondary)]">
              <button type="button" className="btn-secondary" data-testid="prepare-flow-shot"
                disabled={running || handoff?.busy} onClick={() => void handleFlow()}>
                {current?.busy ? "正在准备…" : "免密准备 Flow 文件"}
              </button>
              <p>无需配置视频 API。仅在本机准备本镜指令和参考图，核对后再导出。需自行在 Flow 提交并下载回片。</p>
              {current?.message && <p role="status">{current.message}</p>}
            </section>
          )}

          <PreprodCheckList
            checks={activePlan.preprodChecks}
            onRepair={(stage) => {
              close();
              if (stage === "model_center") setModelCenterOpen(true);
              else void setStage(stage);
            }}
          />
          {!activePlan.canRun && activePlan.blockingReason && (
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

          {!activePlan.flowExportOnly && <div className="flex items-start gap-2 text-[11px] text-[var(--text-muted)]">
            <ShieldCheck className="w-4 h-4 text-[var(--accent-success-text)] shrink-0 mt-0.5" />
            <span>
              防重复扣费与保护定稿：断网时不会自动重发；新回片仅保存为候选版本，绝不自动覆盖或清空当前定稿。
            </span>
          </div>}

          </div>
          {!activePlan.flowExportOnly && activePlan.priorSucceededJobId && (
            <label className="flex items-start gap-2 px-5 py-2 text-xs text-[var(--accent-amber-text)]">
              <input type="checkbox" data-testid="confirm-video-regenerate"
                checked={repeatPlanId === activePlan.planId}
                onChange={e => setRepeatPlanId(e.target.checked ? activePlan.planId : null)} />
              相同请求已成功（{activePlan.priorSucceededJobId}）。可取消并查看原候选。我仍要重新生成，可能再次收费。
            </label>
          )}
          <div className="flex shrink-0 justify-end gap-2 px-5 py-3 border-t border-[var(--border-subtle)]">
            <button type="button" className="btn-secondary" onClick={close}>
              {activePlan.flowExportOnly ? "关闭" : "取消"}
            </button>
            {!activePlan.flowExportOnly && <button
              type="button"
              disabled={!activePlan.canRun || running || handoff?.busy || Boolean(activePlan.priorSucceededJobId && repeatPlanId !== activePlan.planId)}
              data-testid="confirm-run-job"
              onClick={() => void confirmRun(repeatPlanId === activePlan.planId ? activePlan.priorSucceededJobId : undefined)}
              className="btn-primary"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>{action === "export" && "API · "}{activePlan.priorSucceededJobId ? "确认重新生成" : "确认开始生成"}</span>
            </button>}
          </div>
        </>
      )}
    </ModalShell>
  );
}
