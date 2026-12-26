import { useEffect, useState } from "react";
import { Check, Clapperboard, Film, Image as ImageIcon, Loader2, Lock, Sparkles, Star, Unlock, Wand2, X } from "lucide-react";
import { evaluatePerformanceSheetState } from "@shared/performance-sheet";
import { shotFeedbackConnection, shotFeedbackContext } from "@shared/shot-feedback-context";
import { previewTimelineSnapshotKey } from "@shared/preview-timeline";
import { resolveActiveVisualTake } from "@shared/media-selection";
import type { ShotFeedback } from "@shared/types/shot-feedback";
import { feedbackConversationHistory, type ShotFeedbackAiAttempt, type ShotFeedbackAiTurn } from "@shared/types/shot-feedback-ai";
import type { Shot } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { ConfirmInlineAction } from "../../components/ui/ConfirmInlineAction";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";
import { ShotPerformanceSheetBox } from "./ShotPerformanceSheetBox";
import { AstraLocalToolsPanel } from "./AstraLocalToolsPanel";
import { DialogueDirectorStrip } from "./DialogueDirectorStrip";
import { ShotReworkImpactCard } from "../../components/ShotReworkImpactCard";

export function ShotActionPolishBox({ currentShot }: { currentShot: Shot }) {
  const workspace = useStudioStore((s) => s.workspace);
  const modelCenter = useStudioStore((s) => s.modelCenter);
  const openModelCenter = useStudioStore((s) => s.setModelCenterOpen);
  const editShot = useStudioStore((s) => s.editShot);
  const loadingShotId = useAiGenerationStore((s) => s.actionPolishLoadingShotId);
  const actionPolishProposal = useAiGenerationStore((s) => s.actionPolishProposal);
  const proposeActionPolish = useAiGenerationStore((s) => s.proposeActionPolish);
  const closeActionPolish = useAiGenerationStore((s) => s.closeActionPolish);
  const [perfOpen, setPerfOpen] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [savedFeedback, setSavedFeedback] = useState<ShotFeedback[]>([]);
  const [savedTurns, setSavedTurns] = useState<ShotFeedbackAiTurn[]>([]);
  const [attempts, setAttempts] = useState<ShotFeedbackAiAttempt[]>([]);
  const [parentTurnId, setParentTurnId] = useState<string | null>(null);
  const [selectedFeedbackId, setSelectedFeedbackId] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);

  useEffect(() => { setFeedback(""); setSavedFeedback([]); setSavedTurns([]); setAttempts([]); setParentTurnId(null); setSelectedFeedbackId(null); setFeedbackOpen(false); }, [currentShot.id, workspace?.project.id]);
  useEffect(() => {
    if (!feedbackOpen || !workspace) return;
    let cancelled = false;
    void getDesktopClient().listShotFeedback(workspace.project.id, currentShot.id).then((items) => { if (!cancelled) setSavedFeedback(items.slice(-5).reverse()); }).catch(() => { if (!cancelled) setSavedFeedback([]); });
    return () => { cancelled = true; };
  }, [feedbackOpen, workspace?.project.id, currentShot.id]);
  useEffect(() => {
    if (!feedbackOpen || !workspace) return;
    let cancelled = false;
    void getDesktopClient().listShotFeedbackAiTurns(workspace.project.id, currentShot.id).then((items) => { if (!cancelled) setSavedTurns(items); }).catch(() => { if (!cancelled) setSavedTurns([]); });
    return () => { cancelled = true; };
  }, [feedbackOpen, workspace?.project.id, currentShot.id, actionPolishProposal?.feedbackTurnId, loadingShotId]);
  useEffect(() => {
    if (!feedbackOpen || !workspace) return;
    let cancelled = false;
    void getDesktopClient().listShotFeedbackAiAttempts(workspace.project.id, currentShot.id).then((items) => { if (!cancelled) setAttempts(items); }).catch(() => { if (!cancelled) setAttempts([]); });
    return () => { cancelled = true; };
  }, [feedbackOpen, workspace?.project.id, currentShot.id, loadingShotId]);

  useEffect(() => {
    if (actionPolishProposal && actionPolishProposal.shotId !== currentShot.id) {
      closeActionPolish();
    }
  }, [currentShot.id, actionPolishProposal, closeActionPolish]);

  const isLoadingThisShot = loadingShotId === currentShot.id;
  const activePolish =
    actionPolishProposal && actionPolishProposal.shotId === currentShot.id
      ? actionPolishProposal
      : null;

  const isPaidVideo = (currentShot.videoPlanMode ?? "paid_video") === "paid_video";
  const isLocked = Boolean(currentShot.locked);
  const perfState = workspace ? evaluatePerformanceSheetState(workspace, currentShot).status : "none";
  const selectedFeedback = selectedFeedbackId ? savedFeedback.find((item) => item.id === selectedFeedbackId) ?? null : null;
  const feedbackContext = workspace?.shots.some((shot) => shot.id === currentShot.id) ? shotFeedbackContext(workspace, currentShot.id, selectedFeedback) : "";
  const route = modelCenter?.routing.script ?? null;
  let approvedHistory = "";
  try { approvedHistory = feedbackConversationHistory(savedTurns, parentTurnId); } catch { /* stale history cannot be sent */ }
  const provider = route?.source === "provider" ? modelCenter?.providers.find((item) => item.id === route.sourceId) : null;
  const account = route?.source === "oauth" ? modelCenter?.oauthAccounts.find((item) => item.providerId === route.sourceId) : null;
  const configured = route?.source === "provider" ? Boolean(provider?.enabled && provider.hasSecret && provider.models.includes(route.modelId) && ["gemini-official", "openai-chat"].includes(provider.protocol)) : Boolean(route && account?.status === "connected" && account.models.includes(route.modelId));

  async function applyPolish() {
    if (!activePolish) return;
    if (activePolish.feedbackContext && activePolish.feedbackContext !== feedbackContext) {
      useStudioStore.getState().showToast("镜头或相邻镜已变化，请重新生成提案。");
      return;
    }
    if (activePolish.feedbackTurnId) {
      if (!workspace || applying) return;
      setApplying(true);
      try {
        if (!(await flushPendingSaves())) throw new Error("本地保存未完成，请重试。");
        const updated = await getDesktopClient().acceptShotFeedbackAiTurn({ projectId: workspace.project.id, shotId: currentShot.id, turnId: activePolish.feedbackTurnId });
        if (useStudioStore.getState().workspace?.project.id === workspace.project.id) useStudioStore.getState().applyIncomingWorkspace(updated);
        closeActionPolish();
      } catch (error) { useStudioStore.getState().showToast(error instanceof Error ? error.message : String(error)); }
      finally { setApplying(false); }
      return;
    }
    editShot({
      shotId: currentShot.id,
      visualPrompt: activePolish.refinedVisualPrompt,
      scale: activePolish.suggestedScale,
      cameraMove: activePolish.suggestedCameraMove,
      durationSec: activePolish.suggestedDurationSec,
      keyBeat: activePolish.keyBeat,
      keyBeatReason: activePolish.keyBeatReason || currentShot.keyBeatReason,
    });
    closeActionPolish();
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          data-testid="toggle-shot-lock"
          onClick={() => editShot({ shotId: currentShot.id, locked: !isLocked })}
          title={isLocked ? "已单镜锁定：批量生图/生视频、导演重拆、删除和选版改动都会跳过本镜（点击解锁）" : "锁定已满意的镜头，防止批量重拍或导演重拆误改本镜"}
          className={`col-span-2 aivora-pressable h-7 px-2 rounded-md text-[11px] border inline-flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap ${
            isLocked
              ? "bg-[var(--accent-amber-soft)] border-[var(--accent-amber-border)] text-[var(--accent-amber-text)] font-medium"
              : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
          }`}
        >
          {isLocked ? <Lock className="w-3 h-3 shrink-0" /> : <Unlock className="w-3 h-3 shrink-0" />}
          <span className="truncate">{isLocked ? "已单镜锁定（点击解锁）" : "锁定本镜防误改"}</span>
        </button>

        <button
          type="button"
          data-testid="toggle-shot-key-beat"
          onClick={() =>
            editShot({
              shotId: currentShot.id,
              keyBeat: !currentShot.keyBeat,
              keyBeatReason: !currentShot.keyBeat
                ? currentShot.keyBeatReason || "手动标记为关键节拍"
                : "",
            })
          }
          title={currentShot.keyBeatReason || "标记关键动作/反应/道具，拆镜合并时绝不被吞掉"}
          className={`aivora-pressable h-7 px-1.5 rounded-md text-[11px] border inline-flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap ${
            currentShot.keyBeat
              ? "bg-[var(--accent-success-soft)] border-[var(--accent-success-border)] text-[var(--accent-success-text)] font-medium"
              : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
          }`}
        >
          <span key={currentShot.keyBeat ? "k1" : "k0"} className="aivora-icon-pop inline-flex">
            <Star className="w-3 h-3 shrink-0" />
          </span>
          <span className="truncate">{currentShot.keyBeat ? "关键节拍" : "关键标记"}</span>
        </button>

        <button
          type="button"
          data-testid="toggle-shot-video-mode"
          onClick={() =>
            editShot({
              shotId: currentShot.id,
              videoPlanMode: isPaidVideo ? "still_motion" : "paid_video",
            })
          }
          title={
            isPaidVideo
              ? "当前计入付费动态视频（点击改为静帧推拉以节省视频费用）"
              : "当前为静帧推拉，批量生视频时自动跳过省费（点击切回付费动态视频）"
          }
          className={`aivora-pressable h-7 px-1.5 rounded-md text-[11px] border inline-flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap ${
            isPaidVideo
              ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)] font-medium"
              : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
          }`}
        >
          <span key={isPaidVideo ? "vid" : "still"} className="aivora-icon-pop inline-flex">
            {isPaidVideo ? (
              <Film className="w-3 h-3 shrink-0" />
            ) : (
              <ImageIcon className="w-3 h-3 shrink-0" />
            )}
          </span>
          <span className="truncate">{isPaidVideo ? "付费动态" : "静帧推拉"}</span>
        </button>

        <button
          type="button"
          data-testid="btn-action-polish"
          disabled={isLoadingThisShot}
          onClick={() => setFeedbackOpen((value) => !value)}
          className="aivora-pressable h-7 px-1.5 rounded-md text-[11px] bg-[var(--bg-inset)] border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)] inline-flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap"
          title="仅对当前复杂动作镜做起势→发力→定格三拍细化（仅给提案，不自动改写）"
        >
          {isLoadingThisShot ? (
            <Loader2 className="w-3 h-3 animate-spin shrink-0" />
          ) : (
            <Wand2 className="w-3 h-3 text-[var(--accent-primary-text)] shrink-0" />
          )}
          <span className="truncate">镜头反馈</span>
        </button>

        <button
          type="button"
          data-testid="btn-toggle-performance-sheet"
          onClick={() => setPerfOpen((v) => !v)}
          className={`aivora-pressable h-7 px-1.5 rounded-md text-[11px] border inline-flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap ${
            perfState === "needs_review"
              ? "bg-[var(--accent-amber-soft)] border-[var(--accent-amber-border)] text-[var(--accent-amber-text)] font-medium"
              : perfState === "ready" || perfOpen
                ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)] font-medium"
                : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)]"
          }`}
          title="单镜表演单：独立记录表演意图、开场状态、动作节拍与收镜状态，供 Flow 外采使用"
        >
          <Clapperboard className="w-3 h-3 shrink-0" />
          <span className="truncate">
            {perfState === "needs_review" ? "表演单·待复核" : perfState === "ready" ? "表演单·已就绪" : "表演单"}
          </span>
        </button>
      </div>

      {feedbackOpen && (
        <div className="rounded-lg border border-[var(--border-subtle)] p-2 flex flex-col gap-2 text-[11px]">
          <label htmlFor="shot-feedback">告诉 AI 你希望如何调整这个镜头</label>
          {savedFeedback.length > 0 && <div>最近剪辑意见（选择后仍需确认发送）：{savedFeedback.map((item) => <button key={item.id} type="button" className="block text-left border rounded p-1 my-1" onClick={() => { setFeedback(item.text); setSelectedFeedbackId(item.id); }}>{item.text}{item.annotations?.length ? ` · 含 ${item.annotations.length} 处画框标注` : ""} · 记录画面 {item.takeId ?? "未知"} · 摘要 {item.mediaSha256?.slice(0, 12) ?? "未知"} · {workspace && item.episodeDigest === previewTimelineSnapshotKey(workspace, currentShot.episodeId) && item.takeId === (resolveActiveVisualTake(currentShot, workspace.takes)?.id ?? null) ? "同分集和选版，素材仍需核验" : "旧版本或选版不同，需复核"}</button>)}</div>}
          {savedTurns.length > 0 && <div>已保存 AI 对话：{savedTurns.slice(-8).reverse().map((turn) => <div key={turn.id} className="border rounded p-1 my-1"><span>{turn.question} · {turn.proposal ? (turn.acceptedAt ? "提案已采纳" : "提案未采纳") : "无提案"} · 费用待核对</span><p className="whitespace-pre-wrap">AI 回答：{turn.answer ?? `旧记录的原始模型结果：${turn.rawResponse}`}</p><button type="button" onClick={() => { try { feedbackConversationHistory(savedTurns, turn.id); setParentTurnId(turn.id); } catch (error) { useStudioStore.getState().showToast(error instanceof Error ? error.message : String(error)); } }}>继续此对话</button>{turn.proposal && <button type="button" onClick={() => useAiGenerationStore.setState({ actionPolishProposal: turn.proposal })}>查看提案</button>}<AstraLocalToolsPanel turn={turn} /></div>)}<button type="button" onClick={() => setParentTurnId(null)}>开始新对话</button></div>}
          {attempts.filter((item) => item.status === "unknown" || item.status === "dispatched").map((item) => <div key={item.id} className="border rounded p-2">请求结果及费用未知：{item.request.feedback} · 模型 {item.request.approvedRoute.modelId} · 连接 {item.request.approvedConnection}。请先向供应商核对；若错误确认可能重复计费，预算账本仍需单独核对。<ConfirmInlineAction confirmLabel="确认已核对未扣费" onConfirm={async () => { if (!workspace) return; try { await getDesktopClient().acknowledgeShotFeedbackAiNoCharge({ projectId: workspace.project.id, shotId: currentShot.id, attemptId: item.id }); setAttempts(await getDesktopClient().listShotFeedbackAiAttempts(workspace.project.id, currentShot.id)); } catch (error) { useStudioStore.getState().showToast(error instanceof Error ? error.message : String(error)); } }}>我已向供应商核对</ConfirmInlineAction></div>)}
          {parentTurnId && <details open><summary>本次还将发送以下已选历史对话</summary><pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">{approvedHistory || "历史不可用，请重新选择"}</pre></details>}
          <textarea id="shot-feedback" value={feedback} maxLength={4000} onChange={(event) => { setFeedback(event.target.value); setSelectedFeedbackId(null); }} className="min-h-16 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2" />
          <p>将发送下列作品、当前镜头和前后镜的文字，不发送图片、视频或音频。请确认不含不愿发送的内容。</p>
          <details><summary>查看将发送的文字证据</summary><pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">{feedbackContext}</pre></details>
          <p>AI 看不到实际视频；未列出的原文和画面细节属于未知，请人工核对提案。</p>
          <p>模型：{configured && route ? `${provider?.name ?? account?.displayName ?? route.sourceId} · ${route.modelId}（已配置，实际可用性待服务验证）` : "未配置或不可用"}。{provider ? `发送至 ${provider.baseUrl}。` : ""}费用预估未知，服务可能收费；实际费用以供应商账单为准。</p>
          {!configured || !route ? <button type="button" className="btn-secondary" onClick={() => openModelCenter(true)}>连接模型</button> : <button type="button" className="btn-primary" disabled={!feedback.trim() || isLoadingThisShot || !feedbackContext || !modelCenter || Boolean(parentTurnId && !approvedHistory)} onClick={() => { if (modelCenter) void proposeActionPolish(currentShot.id, { feedback, feedbackId: selectedFeedbackId, parentId: parentTurnId, approvedHistory, approvedContext: feedbackContext, approvedConnection: shotFeedbackConnection(modelCenter), approvedRoute: route }); }}>确认发送并询问 AI</button>}
        </div>
      )}

      <ShotPerformanceSheetBox
        currentShot={currentShot}
        open={perfOpen}
        onClose={() => setPerfOpen(false)}
      />

      {activePolish && (
        <div
          data-testid="action-polish-card"
          className="aivora-attention-in rounded-xl bg-[var(--accent-primary-soft)] border border-[var(--accent-primary-border)] p-2.5 flex flex-col gap-1.5 text-[11px]"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-[var(--accent-primary-text)] inline-flex items-center gap-1 tabular-nums">
              <Sparkles className="w-3 h-3" />
              动作精修提案（{activePolish.suggestedScale} · {activePolish.suggestedCameraMove} ·{" "}
              {activePolish.suggestedDurationSec}s）
            </span>
            <button
              type="button"
              onClick={closeActionPolish}
              aria-label="放弃精修提案"
              className="aivora-pressable p-0.5 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <p className="text-[var(--text-primary)] leading-relaxed">
            {activePolish.refinedVisualPrompt}
          </p>
          <p>来源：{activePolish.skillTrace.providerSummary}（{activePolish.skillTrace.sourceMode === "ai" ? "AI" : "本地规则"}）</p>
          {activePolish.actionBeats.length > 0 && (
            <div className="text-[11px] text-[var(--text-secondary)] leading-snug pt-0.5 border-t border-[var(--accent-primary-border)]/40">
              {activePolish.actionBeats.join(" → ")}
            </div>
          )}
          <div className="flex items-center justify-end gap-1.5 pt-1">
            <button
              type="button"
              onClick={closeActionPolish}
              className="btn-secondary h-6 px-2 text-[11px]"
            >
              放弃
            </button>
            <button
              type="button"
              data-testid="accept-action-polish"
              disabled={applying}
              onClick={() => void applyPolish()}
              className="btn-primary h-6 px-2.5 text-[11px]"
            >
              <Check className="w-3 h-3" />
              <span>采纳精修</span>
            </button>
          </div>
        </div>
      )}
      {workspace && (
        <>
          <DialogueDirectorStrip workspace={workspace} shot={currentShot} />
          <ShotReworkImpactCard workspace={workspace} shotId={currentShot.id} />
        </>
      )}
    </div>
  );
}
