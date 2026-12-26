import { feedbackMatchesSelection, useQuestionDraft } from "./assistant-draft";
import { previewTimelineSnapshotKey } from "@shared/preview-timeline";
import { taskAvailability } from "@shared/task-availability";
import { assertVideoAdoption } from "../../lib/candidate-review";
import { AssistantTurns, type Comparison } from "./AssistantTurns";
import { useRepairSheet } from "./useRepairSheet";
import {
  buildDirectorAssistantHistory,
  repairTakeFromContext,
  buildDirectorShotAssistantConnection,
  buildDirectorShotAssistantContext,
  directorFeedbackEvidence, type DirectorFeedbackNote,
} from "@shared/director-assistant-context";
import { isVideoMediaPath, resolveConfirmedFirstFrameTake, resolvePreviewVisualTake } from "@shared/media-selection";
import type { DirectorShotAssistantAttempt, DirectorShotAssistantTurn } from "@shared/director-v33-types";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { ChevronDown, ChevronUp, Loader2, MessageSquareText } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { captureWorkspaceReply } from "../../store/studio-session";
import { getDesktopClient } from "../../lib/desktop-client";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";
export function DirectorAssistantPanel(props: {
  workspace: ProjectWorkspace;
  initialQuestion?: string;
  initialFeedback?: DirectorFeedbackNote;
  candidateTakeId?: string;
  episodeShots: Shot[];
  notes?: DirectorFeedbackNote[];
}) {
  const reply = captureWorkspaceReply();
  const { workspace, episodeShots } = props;
  const activeShotId = useStudioStore((s) => s.activeShotId);
  const modelCenter = useStudioStore((s) => s.modelCenter);
  const setModelCenterOpen = useStudioStore((s) => s.setModelCenterOpen);
  const [open, setOpen] = useState(Boolean(props.candidateTakeId || props.initialQuestion));
  const [selectedShotId, setSelectedShotId] = useState<string>("");
  const [turns, setTurns] = useState<DirectorShotAssistantTurn[]>([]);
  const [attempts, setAttempts] = useState<DirectorShotAssistantAttempt[]>([]);
  const [parentTurnId, setParentTurnId] = useState<string | null>(null);
  const [expandedProposalTurnId, setExpandedProposalTurnId] = useState<string | null>(null);
  const [lockedContext, setLockedContext] = useState("");
  const [frameConsent, setFrameConsent] = useState("");
  const [savedNotes, setSavedNotes] = useState<DirectorFeedbackNote[]>([]);
  const notes = props.notes ?? savedNotes;
  const [busy, setBusy] = useState(false);
  const [applyingTurnId, setApplyingTurnId] = useState<string | null>(null);
  const [candidateId, setCandidateId] = useState("");
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const target = props.candidateTakeId ? workspace.takes.find(t => t.id === props.candidateTakeId &&
    !t.rejected && t.kind === "video" && isVideoMediaPath(t.mediaPath)) : null;
  const currentShot = useMemo(() => {
    if (props.candidateTakeId) return episodeShots.find(s => s.id === target?.shotId) ?? null;
    const bySelected = episodeShots.find((s) => s.id === selectedShotId);
    if (bySelected) return bySelected;
    const byActive = episodeShots.find((s) => s.id === activeShotId);
    return byActive ?? episodeShots[0] ?? null;
  }, [episodeShots, selectedShotId, activeShotId, target?.shotId, props.candidateTakeId]);
  const currentShotId = currentShot?.id ?? null;
  const version = target ?? (currentShot && resolvePreviewVisualTake(currentShot, workspace.takes));
  const targetKey = JSON.stringify([workspace.project.id, currentShot?.episodeId, currentShotId, props.candidateTakeId, version?.id, version?.mediaSha256]);
  const { question, feedbackId, setQuestion } = useQuestionDraft(targetKey, props.initialQuestion);
  const timeline = useMemo(() => currentShotId && currentShot ? previewTimelineSnapshotKey(workspace, currentShot.episodeId) : "",
    [currentShotId, currentShot, workspace]);
  const valid = (note: DirectorFeedbackNote) => !!currentShot &&
    feedbackMatchesSelection(note, currentShot.id, currentShot.episodeId, version?.id ?? null, timeline);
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
    setLockedContext("");
    setSavedNotes([]);
    setTurns([]);
    setAttempts([]);
    setCandidateId("");
    setComparison(null);
    setStatusMessage(null);
  }, [targetKey, props.initialQuestion]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!open || !currentShotId || props.notes) return;
    let ignore = false;
    getDesktopClient().listShotFeedback?.({ projectId: workspace.project.id, shotId: currentShotId })
      ?.then(result => { if (!ignore) setSavedNotes(result.items); }).catch(() => {});
    return () => { ignore = true; };
  }, [open, currentShotId, props.notes, workspace.project.id, targetKey]);
  const initialFeedback = props.initialFeedback;
  const lastHandoff = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!initialFeedback || initialFeedback.shotId !== currentShotId || initialFeedback.id === lastHandoff.current) return;
    lastHandoff.current = initialFeedback.id;
    setOpen(true);
    setFrameConsent("");
    setParentTurnId(null);
    if (busy || (question && question !== initialFeedback.note)) {
      setStatusMessage("已保留问答草稿。若要替换草稿，请从本镜批注中选择刚才的意见。");
      return;
    }
    setQuestion(initialFeedback.note, initialFeedback.id);
  }, [initialFeedback, currentShotId, setQuestion, question, busy]);
  const selected = notes.find(n => n.id === feedbackId && valid(n) && n.note === question);
  const evidence = directorFeedbackEvidence(selected);
  const consentKey = JSON.stringify([targetKey, feedbackId, evidence, timeline,
    currentShot?.selectedImageTakeId, workspace.takes.find(t => t.id === currentShot?.selectedImageTakeId)?.mediaSha256,
    modelCenter && buildDirectorShotAssistantConnection(modelCenter), open]);
  useEffect(() => { setFrameConsent(""); }, [consentKey]);
  const approvedContext = (() => {
    if (!currentShot || (feedbackId && !selected)) return "";
    try {
      return buildDirectorShotAssistantContext(workspace, currentShot.id, props.candidateTakeId, selected);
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
  const gptPlan = route?.source === "oauth" && route.sourceId === "chatgpt-web";
  const configured = taskAvailability(modelCenter, "script").available;
  const confirmedFrameTake = currentShot && !target ? resolveConfirmedFirstFrameTake(currentShot, workspace.takes) : null;
  const canAttachChatGptStill = Boolean(
    configured && route?.source === "oauth" &&
      route.sourceId === "chatgpt-web" &&
      account?.status === "connected" &&
      account.catalog?.imageInputs?.[route.modelId] === "declared" &&
      confirmedFrameTake &&
      confirmedFrameTake.mediaSha256 &&
      !confirmedFrameTake.rejected && /\.(png|jpe?g)$/i.test(confirmedFrameTake.mediaPath),
  );
  const frameKey = consentKey;
  const pendingConsent = useRef(consentKey);
  pendingConsent.current = consentKey;
  const attachStillFrame = frameConsent === frameKey;
  let approvedHistory = "";
  try {
    approvedHistory = buildDirectorAssistantHistory(turns, parentTurnId);
  } catch {
    approvedHistory = "";
  }
  const prefixCount = (currentShot?.performanceSheet?.beats.length ?? 0) - 2;
  const lockBeforeLastTwo = !!target && prefixCount > 0 && prefixCount <= 3 && !!approvedContext && lockedContext === approvedContext;
  const sheet = useRepairSheet({ projectId: workspace.project.id, target, modelCenter, open, busy,
    approvedContext, feedbackId, question, history: JSON.stringify([approvedHistory, lockBeforeLastTwo]) });
  if (!currentShot) return props.candidateTakeId ? <p>目标视频已失效，请重新选择。</p> : null;
  async function handleAsk() {
    if (!currentShot || !modelCenter || !route || !approvedContext || !question.trim() || busy || sheet.blocked) return;
    const client = getDesktopClient();
    if (typeof client.directorAskShotAssistantV33 !== "function") return;
    setBusy(true);
    setStatusMessage(null);
    try {
      if (!(await flushPendingSaves())) {
        setStatusMessage("本地保存未完成，已取消发送。");
        return;
      }
      if (!reply.active() || activeTarget.current !== targetKey || pendingConsent.current !== consentKey) return;
      setFrameConsent("");
      const attachRepairSheet = sheet.consume();
      const res = await client.directorAskShotAssistantV33({
        projectId: workspace.project.id,
        shotId: currentShot.id,
        candidateTakeId: props.candidateTakeId,
        feedback: question.trim(),
        feedbackId,
        parentId: parentTurnId,
        approvedHistory,
        approvedContext,
        approvedConnection: buildDirectorShotAssistantConnection(modelCenter),
        approvedRoute: route,
        ...(lockBeforeLastTwo ? { lockBeforeLastTwo: true as const } : {}),
        ...(attachRepairSheet ? { attachRepairSheet } : {}),
        ...(attachStillFrame && canAttachChatGptStill && confirmedFrameTake?.mediaSha256
          ? {
              attachStillFrame: {
                takeId: confirmedFrameTake.id,
                mediaSha256: confirmedFrameTake.mediaSha256,
              },
            }
          : {}),
      });
      if (!reply.active() || activeTarget.current !== targetKey) return;
      setStatusMessage(res.message);
      if (res.ok) {
        sheet.cancel();
        setQuestion("");
        if (res.turnId && res.proposal) {
          setExpandedProposalTurnId(res.turnId);
        }
      }
      await refresh();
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
    const original = turns.find(t => t.id === turnId);
    if (!original || (props.candidateTakeId && repairTakeFromContext(original.approvedContext) !== props.candidateTakeId)) return;
    const client = getDesktopClient();
    if (typeof client.directorAcceptShotAssistantProposalV33 !== "function") return;
    setApplyingTurnId(turnId);
    setStatusMessage(null);
    try {
      if (!(await flushPendingSaves())) {
        setStatusMessage("本地保存未完成，请重试。");
        return;
      }
      if (!reply.active() || activeTarget.current !== targetKey) return;
      if (operation === "adopt") {
        assertVideoAdoption(useStudioStore.getState().workspace, workspace.project.id, currentShot.id, candidateId);
      } else if (operation === "undo" && original.adoptedCandidateId) {
        const previous = JSON.parse(original.approvedContext)?.current?.selectedVisualMetadata;
        if (previous?.kind === "video") {
          assertVideoAdoption(useStudioStore.getState().workspace, workspace.project.id, currentShot.id, previous.id);
        }
      }
      const res = await client.directorAcceptShotAssistantProposalV33({
        projectId: workspace.project.id,
        shotId: currentShot.id,
        turnId, operation,
        candidateId: operation === "compare" || operation === "adopt" ? candidateId : undefined,
        previewToken: operation === "adopt" ? comparison?.token : undefined,
      });
      if (activeTarget.current !== targetKey && !res.workspace) return;
      if (res.ok && res.preview && res.previewToken) {
        setComparison({ turnId, candidateId, token: res.previewToken, preview: res.preview });
      } else {
        setComparison(null);
      }
      setStatusMessage(res.message);
      if (res.ok && res.workspace) {
        setCandidateId("");
        if (useStudioStore.getState().workspace?.project.id !== workspace.project.id) return;
        if (!reply.apply(res.workspace)) return;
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
          <span>{target ? "局部返修 · v" + target.versionNumber : "镜头问答助手（纯回答 / 提案分离）"}</span>
        </span>
        {open ? (
          <ChevronUp className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
        ) : (
          <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
        )}
      </button>
      {open && (
        <div className="flex flex-col gap-2 pt-1 border-t border-[var(--border-subtle)]">
          {target && <p data-testid="repair-target">只修改本镜描述和表演单，保留视频、原声、机位与剪点。默认发送文字，不上传候选视频。</p>}
          <label className="flex flex-col gap-1">
            <span className="text-[var(--text-secondary)]">目标镜头</span>
            <select
              disabled={busy || !!applyingTurnId || Boolean(target)}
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
          {target && prefixCount > 0 && prefixCount <= 3 && <label className="flex gap-2 items-start">
            <input type="checkbox" data-testid="assistant-lock-prefix" disabled={busy || !approvedContext}
              checked={lockBeforeLastTwo} onChange={e => setLockedContext(e.target.checked ? approvedContext : "")} />
            <span>保留前 {prefixCount} 拍原文和全部时间点，只让 AI 返修最后两拍。画面需另选同一版本导出末段。</span>
          </label>}
          {target ? sheet.view : <p className="text-[var(--text-muted)] leading-snug">
            {attachStillFrame && canAttachChatGptStill
              ? "已勾选发送本镜已确认静帧（仅一张本地 PNG/JPEG 静帧 + 镜头文字证据，不发送整段视频或音频）；AI 将基于真实静帧回答并可选提出修改提案。"
              : "纯回答与可选修改提案分离展示：默认仅发送所选镜头及前后镜文字证据，不发送图片、视频或音频；如需 AI 看图，请先使用已声明支持图片的 ChatGPT 模型并显式勾选下方静帧选项。"}
          </p>}
          {notes.length > 0 && <label>从当前镜头批注提问（编辑后解除关联）
            <select data-testid="assistant-feedback" disabled={busy} className="w-full bg-[var(--bg-surface)]"
              value={feedbackId ?? ""} onChange={e => {
                const item = notes.find(n => n.id === e.target.value);
                setQuestion(item?.note ?? "", item?.id ?? null);
                setParentTurnId(null);
              }}>
              <option value="">自行输入</option>
              {notes.map(n => <option disabled={!valid(n)} key={n.id} value={n.id}>{valid(n) ? "" : "旧版 · "}{n.note} · {n.id.slice(-6)}</option>)}
            </select>
          </label>}
          {feedbackId && !selected && <p role="alert">所选批注已变化，请重新选择。</p>}
          {evidence && <div data-testid="assistant-annotations" className="break-words">
            本次提问包含批注定位，分集时间 {evidence.feedbackTimecode.episodeTimeSec ?? "未知"} 秒，
            源片时间 {evidence.feedbackTimecode.sourceTimeSec ?? "未知"} 秒
            {evidence.frameAnnotations.map(a => <div key={a.index}>{a.label} · {a.regionSummary}</div>)}
          </div>}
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
                checked={attachStillFrame} disabled={busy}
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
              {approvedHistory && "\n已选历史对话\n" + approvedHistory}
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
              <AssistantTurns {...{ turns: target ? turns.filter(t => repairTakeFromContext(t.approvedContext) === target.id) : turns, workspace, currentShot, expandedProposalTurnId, setExpandedProposalTurnId, parentTurnId, setParentTurnId, applyingTurnId, handleAcceptProposal, candidateId, setCandidateId, candidates, comparison, setComparison }} />
            </div>
          )}
          <textarea
            disabled={busy || !!applyingTurnId}
            data-testid="assistant-question-input"
            value={question}
            maxLength={4000}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder={target ? "哪里不满意？说明时间、希望改变的动作和要保留的部分" : "提问镜头细节（纯问答不生成提案），或提出具体修改建议…"}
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
              disabled={busy || sheet.blocked || !question.trim() || !approvedContext || Boolean(parentTurnId && !approvedHistory)}
              onClick={() => void handleAsk()}
              className="btn-primary h-7 text-[11px] w-full"
            >
              {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : null}
              {gptPlan && <span>使用 ChatGPT 套餐额度 · </span>}
              <span>{busy ? "正在询问 AI…" : sheet.chosen ? "确认发送拼图和文字" : "确认发送并询问 AI"}</span>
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
