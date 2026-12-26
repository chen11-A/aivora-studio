import { repairTakeFromContext } from "@shared/director-assistant-context";
import { SeamSynchronizedCompare } from "../editor/SeamSynchronizedCompare";
import type { PreviewSeamCandidateResult } from "@shared/types/seam-continuation";
import type { DirectorShotAssistantTurn } from "@shared/director-v33-types";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { Check, Sparkles } from "lucide-react";
import { useStudioStore } from "../../store/useStudioStore";

import type { Dispatch, SetStateAction } from "react";
export type Comparison = { turnId: string; candidateId: string; token: string; preview: PreviewSeamCandidateResult };

export function AssistantTurns(props: {
  turns: DirectorShotAssistantTurn[];
  workspace: ProjectWorkspace;
  currentShot: Shot;
  expandedProposalTurnId: string | null;
  setExpandedProposalTurnId: Dispatch<SetStateAction<string | null>>;
  parentTurnId: string | null;
  setParentTurnId: (id: string) => void;
  applyingTurnId: string | null;
  handleAcceptProposal: (id: string, operation?: "compare" | "adopt" | "undo") => Promise<void>;
  candidateId: string;
  setCandidateId: (id: string) => void;
  candidates: ProjectWorkspace["takes"];
  comparison: Comparison | null;
  setComparison: (value: Comparison | null) => void;
}) {
  const { turns, workspace, currentShot, expandedProposalTurnId, setExpandedProposalTurnId, parentTurnId, setParentTurnId, applyingTurnId, handleAcceptProposal, candidateId, setCandidateId, candidates, comparison, setComparison } = props;
  const sequence = workspace.shots.filter(s => s.episodeId === currentShot.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const index = sequence.findIndex(s => s.id === currentShot.id);
  const subtitleCount = workspace.episodes.find(ep => ep.id === currentShot.episodeId)?.subtitleCues?.length ?? 0;
  return <>
    {turns
      .slice()
      .reverse()
      .map((turn) => {
        const repairId = repairTakeFromContext(turn.approvedContext);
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
                {turn.retainedBeatCount ? <span>已锁定前 {turn.retainedBeatCount} 拍及原时码 · </span> : null}
                问：{turn.question}
                {turn.feedbackId && <span title={turn.feedbackId}> · 批注 {turn.feedbackId.slice(-6)}</span>}
                <span>{turn.attachedRepairSheet
                  ? ` · 已附 v${turn.attachedRepairSheet.versionNumber} 的 ${turn.attachedRepairSheet.timesSec.length} 帧拼图 · ${turn.attachedRepairSheet.sheetSha256.slice(0, 8)}`
                  : turn.attachedFrame ? " · 已附首帧 v" + turn.attachedFrame.versionNumber + " · " + turn.attachedFrame.mediaSha256.slice(0, 8)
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
                  <p>前镜 {sequence[index - 1]?.title ?? "无"} · 后镜 {sequence[index + 1]?.title ?? "无"} · 本集字幕 {subtitleCount} 条</p>
                  <p>当前关键节拍 {currentShot.keyBeat ? "是" : "否"} · {currentShot.keyBeatReason || "无说明"}</p>
                  {repairId ? <p>只更新本镜画面描述与表演单，保留现有选片、原声和时长。请在生成前检查动作预演。</p> : <>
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
                    <SeamSynchronizedCompare scope="episode" key={comparison.token} preview={comparison.preview}
                      projectId={workspace.project.id} candidateId={candidateId} />
                    <button type="button" disabled={!!applyingTurnId} className="btn-primary"
                      onClick={() => void handleAcceptProposal(turn.id, "adopt")}>保留原声并采用画面与提案</button>
                    <button type="button" disabled={!!applyingTurnId}
                      onClick={() => { setCandidateId(""); setComparison(null); }}>放弃对比，保持原版</button>
                  </>}
                  </>}
                </>}
                {repairId && turn.proposal.keepConstraints?.map((item, i) => <p key={i}>保持 · {item}</p>)}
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
                  ) : candidateId && !repairId ? null : (
                    <button
                      type="button"
                      data-testid={`btn-accept-assistant-proposal-${turn.id}`}
                      disabled={applyingTurnId === turn.id}
                      onClick={() => void handleAcceptProposal(turn.id)}
                      className="btn-primary h-6 px-2.5 text-[10px]"
                    >
                      <Check className="w-3 h-3" />
                      <span>
                        {applyingTurnId === turn.id ? "正在采纳…" : repairId ? "应用到本镜和表演单" : "确认采纳提案"}
                      </span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        );
      })}
  </>;
}
