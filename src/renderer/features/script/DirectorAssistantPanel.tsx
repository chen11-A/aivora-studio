import {
  buildDirectorAssistantHistory,
  buildDirectorShotAssistantConnection,
  buildDirectorShotAssistantContext,
} from "@shared/director-assistant-context";
import { SeamSynchronizedCompare } from "../editor/SeamSynchronizedCompare";
import type { PreviewSeamCandidateResult } from "@shared/types/seam-continuation";
import { isVideoMediaPath, resolveConfirmedFirstFrameTake } from "@shared/media-selection";
import type {
  DirectorShotAssistantAttempt,
  DirectorShotAssistantTurn,
} from "@shared/director-v33-types";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { Check, ChevronDown, ChevronUp, Loader2, MessageSquareText, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getDesktopClient } from "../../lib/desktop-client";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";

export function DirectorAssistantPanel(props: {
  workspace: ProjectWorkspace;
  episodeShots: Shot[];
  notes?: { id: string; note: string }[];
}) {
  const { workspace, episodeShots } = props;
  const activeShotId = useStudioStore((s) => s.activeShotId);
  const modelCenter = useStudioStore((s) => s.modelCenter);
  const setModelCenterOpen = useStudioStore((s) => s.setModelCenterOpen);

  const [open, setOpen] = useState(false);
  const [selectedShotId, setSelectedShotId] = useState<string>("");
  const [turns, setTurns] = useState<DirectorShotAssistantTurn[]>([]);
  const [attempts, setAttempts] = useState<DirectorShotAssistantAttempt[]>([]);
  const [parentTurnId, setParentTurnId] = useState<string | null>(null);
  const [expandedProposalTurnId, setExpandedProposalTurnId] = useState<string | null>(null);
  const [question, setQuestion] = useState("");
  const [frameConsent, setFrameConsent] = useState("");
  const [feedbackId, setFeedbackId] = useState<string | null>(null);
  const [savedNotes, setSavedNotes] = useState<{ id: string; note: string }[]>([]);
  const notes = props.notes ?? savedNotes;
  const [busy, setBusy] = useState(false);
  const [applyingTurnId, setApplyingTurnId] = useState<string | null>(null);
  const [candidateId, setCandidateId] = useState("");
  const [comparison, setComparison] = useState<{ turnId: string; candidateId: string; token: string; preview: PreviewSeamCandidateResult } | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const currentShot = useMemo(() => {
    const bySelected = episodeShots.find((s) => s.id === selectedShotId);
    if (bySelected) return bySelected;
    const byActive = episodeShots.find((s) => s.id === activeShotId);
    return byActive ?? episodeShots[0] ?? null;
  }, [episodeShots, selectedShotId, activeShotId]);

  const currentShotId = currentShot?.id ?? null;

  const targetKey = JSON.stringify([workspace.project.id, currentShotId]);
  const activeTarget = useRef(targetKey);
  activeTarget.current = targetKey;
  const refresh = useCallback(async () => {
    if (!open || !currentShotId) return;
    const client = getDesktopClient();
    try {
      const [loadedTurns, loadedAttempts] = await Promise.all([
        typeof client.directorListShotAssistantTurnsV33 === "function"
          ? client.directorListShotAssistantTurnsV33({
              projectId: workspace.project.id,
              shotId: currentShotId,
            })
          : Promise.resolve([]),
        typeof client.directorListShotAssistantAttemptsV33 === "function"
          ? client.directorListShotAssistantAttemptsV33({
              projectId: workspace.project.id,
              shotId: currentShotId,
            })
          : Promise.resolve([]),
      ]);
      if (activeTarget.current !== targetKey) return;
      setTurns(loadedTurns);
      setAttempts(loadedAttempts);
    } catch {
      if (activeTarget.current !== targetKey) return;
      setTurns([]);
      setAttempts([]);
    }
  }, [open, workspace.project.id, currentShotId, targetKey]);

  useEffect(() => {
    setParentTurnId(null);
    setExpandedProposalTurnId(null);
    setFrameConsent("");
    setQuestion("");
    setFeedbackId(null);
    setSavedNotes([]);
    setTurns([]);
    setAttempts([]);
    setCandidateId("");
    setComparison(null);
    setStatusMessage(null);
  }, [workspace.project.id, currentShotId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!open || !currentShotId || props.notes) return;
    let ignore = false;
    getDesktopClient().listShotFeedback?.({ projectId: workspace.project.id, shotId: currentShotId })
      ?.then(result => { if (!ignore) setSavedNotes(result.items); }).catch(() => {});
    return () => { ignore = true; };
  }, [open, currentShotId, props.notes, workspace.project.id]);

  const consentKey = JSON.stringify([workspace.project.id, currentShotId,
    currentShot?.selectedImageTakeId, workspace.takes.find(t => t.id === currentShot?.selectedImageTakeId)?.mediaSha256,
    modelCenter && buildDirectorShotAssistantConnection(modelCenter), open]);
  useEffect(() => { setFrameConsent(""); }, [consentKey]);

  if (!currentShot) return null;

  const approvedContext = (() => {
    try {
      return buildDirectorShotAssistantContext(workspace, currentShot.id);
    } catch {
      return "";
    }
  })();

  const route = modelCenter?.routing.script ?? null;
  const provider =
    route?.source === "provider"
      ? modelCenter?.providers.find((p) => p.id === route.sourceId)
      : null;
  const account =
    route?.source === "oauth"
      ? modelCenter?.oauthAccounts.find((a) => a.providerId === route.sourceId)
      : null;
  const configured =
    route?.source === "provider"
      ? Boolean(
          provider?.enabled &&
            provider.hasSecret &&
            provider.models.includes(route.modelId) &&
            ["gemini-official", "openai-chat"].includes(provider.protocol),
        )
      : Boolean(route && account?.status === "connected" && account.models.includes(route.modelId));

  const confirmedFrameTake = resolveConfirmedFirstFrameTake(currentShot, workspace.takes);
  const canAttachChatGptStill = Boolean(
    route?.source === "oauth" &&
      route.sourceId === "chatgpt-web" &&
      account?.status === "connected" &&
      account.catalog?.imageInputs?.[route.modelId] === "declared" &&
      confirmedFrameTake &&
      confirmedFrameTake.mediaSha256 &&
      !confirmedFrameTake.rejected && /\.(png|jpe?g)$/i.test(confirmedFrameTake.mediaPath),
  );

  const frameKey = consentKey;
  const attachStillFrame = frameConsent === frameKey;
  let approvedHistory = "";
  try {
    approvedHistory = buildDirectorAssistantHistory(turns, parentTurnId);
  } catch {
    approvedHistory = "";
  }

  async function handleAsk() {
    if (!currentShot || !modelCenter || !route || !question.trim() || busy) return;
    const client = getDesktopClient();
    if (typeof client.directorAskShotAssistantV33 !== "function") return;
    setBusy(true);
    setStatusMessage(null);
    try {
      if (!(await flushPendingSaves())) {
        setStatusMessage("本地保存未完成，已取消发送。");
        return;
      }
      const res = await client.directorAskShotAssistantV33({
        projectId: workspace.project.id,
        shotId: currentShot.id,
        feedback: question.trim(),
        feedbackId,
        parentId: parentTurnId,
        approvedHistory,
        approvedContext,
        approvedConnection: buildDirectorShotAssistantConnection(modelCenter),
        approvedRoute: route,
        ...(attachStillFrame && canAttachChatGptStill && confirmedFrameTake?.mediaSha256
          ? {
              attachStillFrame: {
                takeId: confirmedFrameTake.id,
                mediaSha256: confirmedFrameTake.mediaSha256,
              },
            }
          : {}),
      });
      if (activeTarget.current !== targetKey) return;
      setStatusMessage(res.message);
      if (res.ok) {
        setQuestion("");
        setFeedbackId(null);
        setFrameConsent("");
        if (res.turnId && res.proposal) {
          setExpandedProposalTurnId(res.turnId);
        }
        await refresh();
      } else {
        await refresh();
      }
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "询问失败");
    } finally {
      setBusy(false);
    }
  }

  const candidates = workspace.takes.filter(t => t.shotId === currentShot.id && t.kind === "video" &&
    !t.rejected && t.id !== currentShot.selectedVideoTakeId && isVideoMediaPath(t.mediaPath));
  async function handleAcceptProposal(turnId: string, operation?: "compare" | "adopt" | "undo") {
    if (!currentShot || applyingTurnId) return;
    const client = getDesktopClient();
    if (typeof client.directorAcceptShotAssistantProposalV33 !== "function") return;
    setApplyingTurnId(turnId);
    setStatusMessage(null);
    try {
      if (!(await flushPendingSaves())) {
        setStatusMessage("本地保存未完成，请重试。");
        return;
      }
      const res = await client.directorAcceptShotAssistantProposalV33({
        projectId: workspace.project.id,
        shotId: currentShot.id,
        turnId, operation,
        candidateId: operation === "compare" || operation === "adopt" ? candidateId : undefined,
        previewToken: operation === "adopt" ? comparison?.token : undefined,
      });
      if (res.ok && res.preview && res.previewToken) {
        setComparison({ turnId, candidateId, token: res.previewToken, preview: res.preview });
      } else {
        setComparison(null);
      }
      setStatusMessage(res.message);
      if (res.ok && res.workspace) {
        setCandidateId("");
        if (useStudioStore.getState().workspace?.project.id !== workspace.project.id) return;
        useStudioStore.getState().applyIncomingWorkspace(res.workspace);
        useStudioStore.getState().showToast(res.message);
        await refresh();
      }
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "采纳提案失败");
    } finally {
      setApplyingTurnId(null);
    }
  }

  async function handleAckAttemptNoCharge(attemptId: string) {
    if (!currentShot) return;
    const client = getDesktopClient();
    if (typeof client.directorAckShotAssistantNoChargeV33 !== "function") return;
    const res = await client.directorAckShotAssistantNoChargeV33({
      projectId: workspace.project.id,
      shotId: currentShot.id,
      attemptId,
    });
    setStatusMessage(res.message);
    await refresh();
  }

  const unknownAttempts = attempts.filter(
    (item) => item.status === "unknown" || item.status === "dispatched",
  );

  return (
    <div
      data-testid="director-assistant-panel"
      className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3 flex flex-col gap-2 text-[11px]"
    >
      <button
        type="button"
        data-testid="toggle-director-assistant"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-2 text-left cursor-pointer"
      >
        <span className="font-semibold text-[var(--text-primary)] inline-flex items-center gap-1.5">
          <MessageSquareText className="w-3.5 h-3.5 text-[var(--accent-primary-text)] shrink-0" />
          <span>镜头问答助手（纯回答 / 提案分离）</span>
        </span>
        {open ? (
          <ChevronUp className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
        ) : (
          <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
        )}
      </button>

      {open && (
        <div className="flex flex-col gap-2 pt-1 border-t border-[var(--border-subtle)]">
          <label className="flex flex-col gap-1">
            <span className="text-[var(--text-secondary)]">目标镜头</span>
            <select
              disabled={busy || !!applyingTurnId}
              data-testid="assistant-shot-select"
              value={currentShot.id}
              onChange={(e) => setSelectedShotId(e.target.value)}
              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
            >
              {episodeShots.map((shot) => (
                <option key={shot.id} value={shot.id}>
                  {shot.title}
                </option>
              ))}
            </select>
          </label>

          <p className="text-[var(--text-muted)] leading-snug">
            {attachStillFrame && canAttachChatGptStill
              ? "已勾选发送本镜已确认静帧（仅一张本地 PNG/JPEG 静帧 + 镜头文字证据，不发送整段视频或音频）；AI 将基于真实静帧回答并可选提出修改提案。"
              : "纯回答与可选修改提案分离展示：默认仅发送所选镜头及前后镜文字证据，不发送图片、视频或音频；如需 AI 看图，请先使用已声明支持图片的 ChatGPT 模型并显式勾选下方静帧选项。"}
          </p>

          {notes.length > 0 && <label>从当前镜头批注提问（编辑后解除关联）
            <select data-testid="assistant-feedback" className="w-full bg-[var(--bg-surface)]"
              value={feedbackId ?? ""} onChange={e => {
                const item = notes.find(n => n.id === e.target.value);
                setFeedbackId(item?.id ?? null);
                setQuestion(item?.note ?? "");
                setParentTurnId(null);
              }}>
              <option value="">自行输入</option>
              {notes.map(n => <option key={n.id} value={n.id}>{n.note} · {n.id.slice(-6)}</option>)}
            </select>
          </label>}
          <span>在线提问可能收费，金额以服务商账单为准。</span>
          {canAttachChatGptStill && confirmedFrameTake && (
            <img key={frameKey} className="max-h-36 object-contain" alt="待授权首帧预览"
              src={getDesktopClient().mediaUrl(workspace.project.id, confirmedFrameTake.mediaPath)} />
          )}
          {canAttachChatGptStill && confirmedFrameTake && (
            <label className="flex items-center gap-1.5 rounded border border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] px-2 py-1.5 text-[11px] text-[var(--text-primary)] cursor-pointer">
              <input
                type="checkbox"
                data-testid="checkbox-assistant-attach-still"
                checked={attachStillFrame}
                onChange={(e) => setFrameConsent(e.target.checked ? frameKey : "")}
              />
              <span>
                显式附带当前镜已确认静帧（版本 v{confirmedFrameTake.versionNumber}）供 ChatGPT 看图分析
              </span>
            </label>
          )}

          <details className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1">
            <summary className="cursor-pointer text-[var(--text-secondary)]">
              查看将发送的文字证据
            </summary>
            <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all text-[10px] text-[var(--text-muted)]">
              {approvedContext}
            </pre>
          </details>

          {unknownAttempts.length > 0 && (
            <div
              data-testid="assistant-unknown-attempts"
              className="rounded-lg border border-[var(--accent-amber-border)] bg-[var(--accent-amber-soft)] p-2 flex flex-col gap-1.5"
            >
              {unknownAttempts.map((item) => (
                <div key={item.id} className="flex flex-col gap-1">
                  <div>
                    存在结果及费用未知的提问记录：「{item.request.feedback}」（模型{" "}
                    {item.request.approvedRoute.modelId}）。请先向供应商核对账单。
                  </div>
                  <button
                    type="button"
                    data-testid={`btn-ack-attempt-${item.id}`}
                    onClick={() => void handleAckAttemptNoCharge(item.id)}
                    className="btn-secondary h-6 px-2 text-[11px] self-start"
                  >
                    确认已核对未扣费
                  </button>
                </div>
              ))}
            </div>
          )}

          {turns.length > 0 && (
            <div data-testid="assistant-turns-list" className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="font-medium text-[var(--text-secondary)]">
                  已保存对话（{turns.length}）
                </span>
                {parentTurnId && (
                  <button
                    type="button"
                    onClick={() => setParentTurnId(null)}
                    className="text-[var(--accent-primary-text)] hover:underline cursor-pointer"
                  >
                    开始新对话
                  </button>
                )}
              </div>

              {turns
                .slice()
                .reverse()
                .map((turn) => {
                  const hasProposal = Boolean(turn.proposal);
                  const isProposalExpanded = expandedProposalTurnId === turn.id;
                  return (
                    <div
                      key={turn.id}
                      data-testid={`assistant-turn-${turn.id}`}
                      className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2 flex flex-col gap-1.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1 text-[10px]">
                        <span className="font-semibold text-[var(--text-primary)] truncate">
                          问：{turn.question}
                          {turn.feedbackId && <span title={turn.feedbackId}> · 批注 {turn.feedbackId.slice(-6)}</span>}
                          <span>{turn.attachedFrame ? " · 已附首帧 v" + turn.attachedFrame.versionNumber + " · " + turn.attachedFrame.mediaSha256.slice(0, 8)
                            : " · 无附图记录"}</span>
                        </span>
                        <span
                          data-testid={`assistant-turn-badge-${turn.id}`}
                          className={`px-1.5 py-0.5 rounded font-medium ${
                            hasProposal
                              ? turn.acceptedAt
                                ? "bg-[var(--accent-success-soft)] text-[var(--accent-success-text)]"
                                : "bg-[var(--accent-primary-soft)] text-[var(--accent-primary-text)]"
                              : "bg-[var(--bg-inset)] text-[var(--text-muted)]"
                          }`}
                        >
                          {hasProposal
                            ? turn.acceptedAt
                              ? "含可选提案 · 已采纳"
                              : "含可选提案 · 未采纳"
                            : "纯回答（无提案）"}
                        </span>
                      </div>

                      {/* Pure answer block — ALWAYS shown, strictly read-only */}
                      <div
                        data-testid={`assistant-turn-answer-${turn.id}`}
                        className="rounded bg-[var(--bg-inset)] px-2 py-1.5 text-[var(--text-primary)] whitespace-pre-wrap leading-relaxed"
                      >
                        AI 回答：{turn.answer}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          data-testid={`btn-continue-turn-${turn.id}`}
                          onClick={() => setParentTurnId(turn.id)}
                          className={`btn-secondary h-6 px-2 text-[10px] ${
                            parentTurnId === turn.id ? "border-[var(--accent-primary)]" : ""
                          }`}
                        >
                          {parentTurnId === turn.id ? "已选为上轮对话" : "继续此对话"}
                        </button>

                        {/* Optional proposal toggle — ONLY shown when proposal !== null */}
                        {hasProposal && (
                          <button
                            type="button"
                            data-testid={`btn-view-assistant-proposal-${turn.id}`}
                            onClick={() =>
                              setExpandedProposalTurnId((prev) => (prev === turn.id ? null : turn.id))
                            }
                            className="btn-secondary h-6 px-2 text-[10px]"
                          >
                            <Sparkles className="w-3 h-3 text-[var(--accent-primary-text)]" />
                            <span>{isProposalExpanded ? "收起提案" : "查看提案"}</span>
                          </button>
                        )}
                      </div>

                      {/* Separate optional proposal block */}
                      {hasProposal && turn.proposal && isProposalExpanded && (
                        <div
                          data-testid={`assistant-turn-proposal-${turn.id}`}
                          className="rounded-lg bg-[var(--accent-primary-soft)] border border-[var(--accent-primary-border)] p-2 flex flex-col gap-1.5"
                        >
                          <div className="font-semibold text-[var(--accent-primary-text)]">
                            可选修改提案（{turn.proposal.suggestedScale} ·{" "}
                            {turn.proposal.suggestedCameraMove} ·{" "}
                            {turn.proposal.suggestedDurationSec}s）
                          </div>
                          <div className="text-[var(--text-primary)] leading-relaxed">
                            {turn.proposal.refinedVisualPrompt}
                          </div>
                          <p>当前 {currentShot.scale} · {currentShot.cameraMove} · {currentShot.durationSec}s · {currentShot.visualPrompt}</p>
                          <p>关键节拍 {turn.proposal.keyBeat ? "是" : "否"} · {turn.proposal.keyBeatReason}</p>
                          {!turn.acceptedAt && <>
                            <p>仅采用文字提案会应用建议时长，可能改变字幕和后续镜头时间。留声换画保留原剪点与时长，需复核相邻接缝和字幕。</p>
                            <button type="button" className="btn-secondary" disabled={!!applyingTurnId}
                              onClick={() => void useStudioStore.getState().importShotTake(currentShot.id, "video", undefined, false)}>
                              导入本镜候选视频（不采用）
                            </button>
                            <select aria-label="本镜候选视频" className="bg-[var(--bg-surface)]" value={candidateId}
                              disabled={!!applyingTurnId} onChange={e => { setCandidateId(e.target.value); setComparison(null); }}>
                              <option value="">仅采用文字提案</option>
                              {candidates.map(t => <option key={t.id} value={t.id}>候选 v{t.versionNumber} · {t.providerInfo}</option>)}
                            </select>
                            {candidateId && <button type="button" disabled={!!applyingTurnId} className="btn-secondary"
                              onClick={() => void handleAcceptProposal(turn.id, "compare")}>
                              {applyingTurnId ? "处理中…" : "本地整场 A/B · 共用原混音（无在线费用）"}
                            </button>}
                            {comparison?.turnId === turn.id && comparison.candidateId === candidateId && <>
                              <SeamSynchronizedCompare key={comparison.token} preview={comparison.preview}
                                projectId={workspace.project.id} candidateId={candidateId} />
                              <button type="button" disabled={!!applyingTurnId} className="btn-primary"
                                onClick={() => void handleAcceptProposal(turn.id, "adopt")}>保留原声并采用画面与提案</button>
                              <button type="button" disabled={!!applyingTurnId}
                                onClick={() => { setCandidateId(""); setComparison(null); }}>放弃对比，保持原版</button>
                            </>}
                          </>}
                          {turn.proposal.actionBeats.length > 0 && (
                            <div className="text-[10px] text-[var(--text-secondary)]">
                              节拍：{turn.proposal.actionBeats.join(" → ")}
                            </div>
                          )}
                          <div className="flex items-center justify-end gap-1.5">
                            {turn.acceptedAt ? (
                              <span className="text-[10px] text-[var(--accent-success-text)] font-medium">
                                已于 {turn.acceptedAt} 采纳
                                {turn.adoptedCandidateId && <span> · 留声视频 v{workspace.takes.find(t => t.id === turn.adoptedCandidateId)?.versionNumber}</span>}
                                {turn.canUndo && <button type="button" disabled={!!applyingTurnId} className="btn-secondary"
                                  onClick={() => void handleAcceptProposal(turn.id, "undo")}>撤销本次采纳</button>}
                              </span>
                            ) : candidateId ? null : (
                              <button
                                type="button"
                                data-testid={`btn-accept-assistant-proposal-${turn.id}`}
                                disabled={applyingTurnId === turn.id}
                                onClick={() => void handleAcceptProposal(turn.id)}
                                className="btn-primary h-6 px-2.5 text-[10px]"
                              >
                                <Check className="w-3 h-3" />
                                <span>
                                  {applyingTurnId === turn.id ? "正在采纳…" : "确认采纳提案"}
                                </span>
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
            </div>
          )}

          <textarea
            disabled={busy}
            data-testid="assistant-question-input"
            value={question}
            maxLength={4000}
            onChange={(e) => { setFeedbackId(null); setQuestion(e.target.value); }}
            placeholder="提问镜头细节（纯问答不生成提案），或提出具体修改建议…"
            className="min-h-16 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
          />

          <div className="text-[10px] text-[var(--text-muted)]">
            模型：
            {configured && route
              ? `${provider?.name ?? account?.displayName ?? route.sourceId} · ${route.modelId}`
              : "未配置或不可用"}
          </div>

          {!configured || !route ? (
            <button
              type="button"
              data-testid="btn-assistant-open-models"
              onClick={() => setModelCenterOpen(true)}
              className="btn-secondary h-7 text-[11px] w-full"
            >
              前往模型中心连接剧本模型
            </button>
          ) : (
            <button
              type="button"
              data-testid="btn-send-assistant-question"
              disabled={busy || !question.trim() || !approvedContext || Boolean(parentTurnId && !approvedHistory)}
              onClick={() => void handleAsk()}
              className="btn-primary h-7 text-[11px] w-full"
            >
              {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : null}
              <span>{busy ? "正在询问 AI…" : "确认发送并询问 AI"}</span>
            </button>
          )}

          {statusMessage && (
            <div role="status" data-testid="assistant-status-message" className="text-[11px] text-[var(--text-secondary)]">
              {statusMessage}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
