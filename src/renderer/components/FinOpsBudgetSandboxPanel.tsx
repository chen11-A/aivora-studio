import { AlertTriangle, CheckCircle2, Coins, Lock, RefreshCw, ShieldAlert, Sparkles, Unlock, X } from "lucide-react";

import { DrawerShell } from "./ui/OverlayShell";
import { useFinOpsBudgetSandboxPanel, formatCentsUsd, type ReviewDraftState } from "./useFinOpsBudgetSandboxPanel";
export {
  type FinOpsBudgetModeBadge,
  type FinOpsSandboxSummary,
  formatCentsUsd,
  summarizeFinOpsSandbox,
  collectComplianceWarnings,
  type UnknownTextReviewValidation,
  validateUnknownTextReviewForm,
} from "./useFinOpsBudgetSandboxPanel";

export function FinOpsBudgetSandboxPanel(props: Parameters<typeof useFinOpsBudgetSandboxPanel>[0]) {
  const model = useFinOpsBudgetSandboxPanel(props);
  const {
    sandbox, reviews, loading, errorMsg, capUsdDraft, setCapUsdDraft, hardFreezeDraft, savingCap,
    submittingId, drafts, customModelProbe, setCustomModelProbe, refresh, summary, warningNotices,
    handleApplyCapForm, handleToggleHardFreeze, updateDraft, handleConfirmReview,
  } = model;

  return (
    <div
      data-testid="finops-budget-sandbox-panel"
      className="flex flex-col gap-4 text-[12px] text-[var(--text-primary)]"
    >
      {/* Header & Refresh */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Coins className="w-4 h-4 text-[var(--accent-primary-text)]" />
          <span className="text-[13px] font-semibold">FinOps 分集预算沙盘与手动核销</span>
        </div>
        <button
          type="button"
          data-testid="finops-refresh-btn"
          disabled={loading}
          onClick={() => void refresh()}
          className="btn-secondary h-7 px-2.5 text-[11px]"
        >
          <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
          <span>刷新沙盘</span>
        </button>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="rounded-lg bg-[var(--accent-danger-soft)] border border-[var(--accent-danger-border)] px-3 py-2 text-[11px] text-[var(--accent-danger-ink)]"
        >
          {errorMsg}
        </div>
      )}

      {/* S / A / B Funnel & Estimated Range */}
      {sandbox && summary && (
        <section
          data-testid="finops-sandbox-funnel"
          className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3.5 flex flex-col gap-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-[var(--text-primary)]">
              本集镜头分级漏斗（共 {sandbox.totalShots} 镜）
            </span>
            <span
              data-testid="finops-budget-mode-badge"
              data-mode={summary.budgetMode}
              className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
                summary.budgetMode === "hard_freeze"
                  ? "bg-[var(--accent-danger-soft)] border-[var(--accent-danger-border)] text-[var(--accent-danger-text)]"
                  : summary.budgetMode === "over_budget"
                    ? "bg-[var(--accent-amber-soft)] border-[var(--accent-amber-border)] text-[var(--accent-amber-text)]"
                    : summary.budgetMode === "unlimited"
                      ? "bg-[var(--bg-surface)] border-[var(--border-strong)] text-[var(--text-secondary)]"
                      : "bg-[var(--accent-success-soft)] border-[var(--accent-success-border)] text-[var(--accent-success-text)]"
              }`}
            >
              {summary.budgetModeLabel}
            </span>
          </div>

          <div className="grid grid-cols-3 gap-2">
            {summary.tiers.map((tier) => (
              <div
                key={tier.tier}
                data-testid={`finops-tier-${tier.tier}`}
                className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-1"
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[var(--accent-primary-text)]">
                    {tier.tier} 档
                  </span>
                  <span className="text-[10px] text-[var(--text-muted)] tabular-nums">
                    {tier.sharePct}%
                  </span>
                </div>
                <div className="text-[11px] text-[var(--text-secondary)] truncate" title={tier.label}>
                  {tier.label}
                </div>
                <div className="text-[12px] font-semibold tabular-nums">
                  {tier.count} 镜 · {formatCentsUsd(tier.estimatedCents)}
                </div>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-3 gap-2 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2.5 text-[11px]">
            <div>
              <div className="text-[var(--text-muted)]">低配估算</div>
              <div className="font-semibold tabular-nums" data-testid="finops-est-low">
                {formatCentsUsd(sandbox.estimatedLowCents)}
              </div>
            </div>
            <div>
              <div className="text-[var(--text-muted)]">基准估算（中位）</div>
              <div className="font-semibold text-[var(--accent-primary-text)] tabular-nums" data-testid="finops-est-mid">
                {formatCentsUsd(sandbox.estimatedMidCents)}
              </div>
            </div>
            <div>
              <div className="text-[var(--text-muted)]">高精上限估算</div>
              <div className="font-semibold tabular-nums" data-testid="finops-est-high">
                {formatCentsUsd(sandbox.estimatedHighCents)}
              </div>
            </div>
          </div>

          {/* Hard-Freeze Toggle & Budget Cap Controls */}
          <div className="pt-2 border-t border-[var(--border-subtle)] flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                {hardFreezeDraft ? (
                  <Lock className="w-3.5 h-3.5 text-[var(--accent-danger-text)] shrink-0" />
                ) : (
                  <Unlock className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
                )}
                <div>
                  <div className="font-medium text-[var(--text-primary)]">
                    暂停新付费请求
                  </div>
                  <div className="text-[10px] text-[var(--text-muted)]">
                    此开关不会保存金额草稿。上限为 0 表示不限额，已发送的任务仍可能计费。
                  </div>
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="暂停新付费请求"
                aria-checked={hardFreezeDraft}
                data-testid="finops-hard-freeze-toggle"
                disabled={savingCap}
                onClick={() => void handleToggleHardFreeze()}
                className={`aivora-pressable h-7 px-3 rounded-full text-[11px] font-semibold border cursor-pointer shrink-0 ${
                  hardFreezeDraft
                    ? "bg-[var(--accent-danger)] border-[var(--accent-danger)] text-white"
                    : "bg-[var(--bg-surface)] border-[var(--border-strong)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {hardFreezeDraft ? "已暂停" : "未暂停"}
              </button>
            </div>

            <div className="flex items-center gap-2">
              <input
                type="number"
                min="0"
                step="0.5"
                data-testid="finops-cap-usd-input"
                value={capUsdDraft}
                onChange={(e) => setCapUsdDraft(e.target.value)}
                placeholder="预算上限美元（0 或留空 = 不设限）"
                className="input-field h-8 text-[11px] flex-1 tabular-nums"
              />
              <button
                type="button"
                data-testid="finops-cap-save-btn"
                disabled={savingCap}
                onClick={() => void handleApplyCapForm()}
                className="btn-primary h-8 px-3 text-[11px] shrink-0"
              >
                {savingCap ? "保存中…" : "应用预算策略"}
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Open-Source Model Compliance Warnings */}
      <section
        data-testid="finops-compliance-section"
        className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3.5 flex flex-col gap-2.5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-semibold">
            <Sparkles className="w-3.5 h-3.5 text-[var(--accent-amber-text)]" />
            <span>开源模型商用合规与显存扫描</span>
          </div>
          <input
            type="text"
            data-testid="finops-compliance-probe-input"
            value={customModelProbe}
            onChange={(e) => setCustomModelProbe(e.target.value)}
            placeholder="输入模型ID预检（如 f5-tts）"
            className="input-field h-7 text-[11px] w-44"
          />
        </div>

        {warningNotices.map((notice) => (
          <div
            key={notice.modelKey}
            data-testid={`compliance-warning-${notice.modelKey}`}
            className="rounded-lg bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] px-3 py-2 text-[11px] text-[var(--accent-amber-ink)] flex items-start gap-2"
          >
            <AlertTriangle className="w-4 h-4 text-[var(--accent-amber-text)] shrink-0 mt-0.5" />
            <div className="flex flex-col gap-0.5 min-w-0">
              <div className="font-semibold">
                {notice.displayName}（{notice.license} · 需 {Math.round(notice.minVramMb / 1024)}GB 显存）
              </div>
              <div className="leading-snug opacity-95">{notice.summary}</div>
            </div>
          </div>
        ))}
      </section>

      {/* Pending Unknown Text Ledger Manual Verification */}
      <section
        data-testid="finops-unknown-text-reviews"
        className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3.5 flex flex-col gap-2.5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-semibold">
            <ShieldAlert className="w-3.5 h-3.5 text-[var(--accent-amber-text)]" />
            <span>待核对的文本、蒙版重绘与会员用量（{reviews.length}）</span>
          </div>
        </div>

        {reviews.length === 0 ? (
          <div className="py-3 text-[11px] text-[var(--text-muted)] flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5 text-[var(--accent-success-text)]" />
            <span>当前没有待核的文本、重绘或会员记录。</span>
          </div>
        ) : (
          reviews.map((item) => {
            const draft: ReviewDraftState = drafts[item.ledgerId] ?? {
              declaredUsd: (item.reservedCents / 100).toFixed(2),
              evidenceNote: "",
              providerReviewed: false,
              amountDeclared: false,
              understandsRetryRisk: false,
            };
            const isBusy = submittingId === item.ledgerId;
            return (
              <div
                key={item.ledgerId}
                data-testid={`unknown-text-review-${item.ledgerId}`}
                className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3 flex flex-col gap-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--text-primary)] truncate">
                    {item.providerLabel} · {item.modelId}
                  </span>
                  <span className="text-[10px] text-[var(--accent-amber-text)] tabular-nums shrink-0">
                    {item.membership ? "套餐用量待核对" : "暂挂 " + formatCentsUsd(item.reservedCents)}
                  </span>
                </div>
                <div className="text-[11px] text-[var(--text-secondary)] leading-snug">
                  {item.maskedEdit ? "蒙版重绘 · 金额声明不代表已收到图片，核对后不会重发。" : item.note || "文本推理响应中断，需人工核对服务商扣费状态后解锁。"}
                </div>
                {item.unavailableReason && (
                  <div className="text-[11px] text-[var(--accent-danger-text)]">
                    阻塞原因：{item.unavailableReason}
                  </div>
                )}

                {item.active && <span>请求仍在处理中，请稍后刷新。</span>}
                {!item.active && !item.unavailableReason && (
                  <div className="pt-2 border-t border-[var(--border-subtle)] flex flex-col gap-2">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {!item.membership && <label className="flex flex-col gap-1 text-[11px]">
                        <span className="text-[var(--text-muted)]">核定实付金额（美元）</span>
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          data-testid={`review-declared-usd-${item.ledgerId}`}
                          value={draft.declaredUsd}
                          onChange={(e) =>
                            updateDraft(item, { declaredUsd: e.target.value })
                          }
                          className="input-field h-8 text-[11px] tabular-nums"
                        />
                      </label>}
                      <label className="flex flex-col gap-1 text-[11px]">
                        <span className="text-[var(--text-muted)]">凭证 / 账单说明（必填）</span>
                        <input
                          type="text"
                          data-testid={`review-evidence-note-${item.ledgerId}`}
                          value={draft.evidenceNote}
                          onChange={(e) =>
                            updateDraft(item, { evidenceNote: e.target.value })
                          }
                          placeholder="例如：后台无消费记录 / 账单号 #8821"
                          className="input-field h-8 text-[11px]"
                        />
                      </label>
                    </div>

                    <div className="flex flex-col gap-1 text-[11px] text-[var(--text-secondary)]">
                      <label className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          data-testid={`review-check-provider-${item.ledgerId}`}
                          checked={draft.providerReviewed}
                          onChange={(e) =>
                            updateDraft(item, { providerReviewed: e.target.checked })
                          }
                        />
                        <span>已在服务商后台核对实际请求与用量记录</span>
                      </label>
                      <label className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          data-testid={`review-check-amount-${item.ledgerId}`}
                          checked={draft.amountDeclared}
                          onChange={(e) =>
                            updateDraft(item, { amountDeclared: e.target.checked })
                          }
                        />
                        <span>{item.membership ? "确认记录套餐用量核对结果，不计入美元费用" : "确认以上声明金额准确并写入本地台账"}</span>
                      </label>
                      <label className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          data-testid={`review-check-risk-${item.ledgerId}`}
                          checked={draft.understandsRetryRisk}
                          onChange={(e) =>
                            updateDraft(item, {
                              understandsRetryRisk: e.target.checked,
                            })
                          }
                        />
                        <span>已知晓如未核实准确，重试可能再次消耗额度或产生费用</span>
                      </label>
                    </div>

                    <button
                      type="button"
                      data-testid={`review-unlock-btn-${item.ledgerId}`}
                      disabled={isBusy}
                      onClick={() => void handleConfirmReview(item)}
                      className="btn-primary h-8 text-[11px] self-start px-3"
                    >
                      {isBusy ? "核销解锁中…" : "确认凭证并核销解锁"}
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </section>
    </div>
  );
}

export function FinOpsBudgetSandboxDrawer(props: {
  open: boolean;
  onClose: () => void;
  projectId: string;
  episodeId: string;
}) {
  const { open, onClose, projectId, episodeId } = props;
  return (
    <DrawerShell
      open={open}
      onClose={onClose}
      ariaLabel="FinOps 预算沙盘与手动核销"
      testId="finops-sandbox-drawer"
      widthClass="max-w-[540px]"
    >
      <div className="h-12 px-4 border-b border-[var(--border-subtle)] flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2">
          <Coins className="w-4 h-4 text-[var(--accent-primary-text)]" />
          <h2 className="text-[14px] font-semibold text-[var(--text-primary)]">
            FinOps 预算沙盘与核销中心
          </h2>
        </div>
        <button
          type="button"
          aria-label="关闭"
          onClick={onClose}
          className="aivora-pressable p-1.5 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
      <div className="panel-scroll flex-1 p-4">
        {open && projectId && episodeId && (
          <FinOpsBudgetSandboxPanel projectId={projectId} episodeId={episodeId} />
        )}
      </div>
    </DrawerShell>
  );
}
