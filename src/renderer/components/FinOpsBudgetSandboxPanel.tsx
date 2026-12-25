import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Coins,
  Lock,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Unlock,
  X,
} from "lucide-react";
import {
  findOpenSourceComplianceNotice,
  type OpenSourceModelComplianceNotice,
} from "../../shared/model-capabilities";
import type { EpisodeFinOpsSandbox, ShotFunnelTier } from "../../shared/types/budget";
import type { UnknownTextLedgerReview } from "../../shared/types/budget-manual-review";
import { getDesktopClient } from "../lib/desktop-client";
import { useStudioStore } from "../store/useStudioStore";
import { DrawerShell } from "./ui/OverlayShell";

export type FinOpsBudgetModeBadge =
  | "hard_freeze"
  | "unlimited"
  | "over_budget"
  | "within_cap";

export type FinOpsSandboxSummary = {
  totalTierShots: number;
  totalTierCents: number;
  tiers: Array<ShotFunnelTier & { sharePct: number }>;
  budgetMode: FinOpsBudgetModeBadge;
  budgetModeLabel: string;
};

export function formatCentsUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/**
 * Computes pure tier share percentages and distinguishes `maxBudgetCents === 0` (unlimited)
 * from `hardFreeze === true` (hard-frozen order lock).
 */
export function summarizeFinOpsSandbox(sandbox: EpisodeFinOpsSandbox): FinOpsSandboxSummary {
  const totalTierShots = sandbox.tiers.reduce((acc, item) => acc + item.count, 0);
  const totalTierCents = sandbox.tiers.reduce((acc, item) => acc + item.estimatedCents, 0);
  const denom = Math.max(1, sandbox.totalShots || totalTierShots);
  const tiers = sandbox.tiers.map((tier) => ({
    ...tier,
    sharePct: Math.round((tier.count / denom) * 100),
  }));

  let budgetMode: FinOpsBudgetModeBadge;
  let budgetModeLabel: string;
  if (sandbox.hardFreeze) {
    budgetMode = "hard_freeze";
    budgetModeLabel = "Hard-Freeze 硬冻结锁单（阻断新增付费请求）";
  } else if (sandbox.maxBudgetCents === 0) {
    budgetMode = "unlimited";
    budgetModeLabel = "未设金额上限（自由生成）";
  } else if (sandbox.overBudget) {
    budgetMode = "over_budget";
    budgetModeLabel = "预估已超预算上限";
  } else {
    budgetMode = "within_cap";
    budgetModeLabel = "预算控制内";
  }

  return {
    totalTierShots,
    totalTierCents,
    tiers,
    budgetMode,
    budgetModeLabel,
  };
}

/**
 * Evaluates open-source model identifiers via `findOpenSourceComplianceNotice` and returns
 * deduplicated notices highlighting non-commercial or regional-restriction warnings.
 */
export function collectComplianceWarnings(
  modelIds: ReadonlyArray<string>,
): OpenSourceModelComplianceNotice[] {
  const seen = new Set<string>();
  const notices: OpenSourceModelComplianceNotice[] = [];
  for (const rawId of modelIds) {
    const notice = findOpenSourceComplianceNotice(rawId);
    if (!notice || seen.has(notice.modelKey)) continue;
    seen.add(notice.modelKey);
    notices.push(notice);
  }
  return notices;
}

export type UnknownTextReviewValidation =
  | { ok: true; declaredCents: number; evidenceNote: string }
  | { ok: false; error: string };

/**
 * Validates manual unknown-cost text ledger verification inputs before calling IPC unlock.
 */
export function validateUnknownTextReviewForm(input: {
  declaredUsd: string;
  evidenceNote: string;
  providerReviewed: boolean;
  amountDeclared: boolean;
  understandsRetryRisk: boolean;
}): UnknownTextReviewValidation {
  const trimmedUsd = input.declaredUsd.trim();
  if (!trimmedUsd || !/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(trimmedUsd)) {
    return { ok: false, error: "请输入有效的非负美元金额（最多两位小数）" };
  }
  const declaredCents = Math.round(Number(trimmedUsd) * 100);
  if (!Number.isSafeInteger(declaredCents) || declaredCents < 0) {
    return { ok: false, error: "核销金额超出安全整数范围" };
  }
  const evidenceNote = input.evidenceNote.trim();
  if (evidenceNote.length < 3) {
    return { ok: false, error: "请填写至少 3 个字的核销凭证说明（如服务商账单流水号或零扣费截图说明）" };
  }
  if (!input.providerReviewed || !input.amountDeclared || !input.understandsRetryRisk) {
    return { ok: false, error: "请完整勾选全部三项核销安全确认后再解锁" };
  }
  return { ok: true, declaredCents, evidenceNote };
}

type ReviewDraftState = {
  declaredUsd: string;
  evidenceNote: string;
  providerReviewed: boolean;
  amountDeclared: boolean;
  understandsRetryRisk: boolean;
};

const DEFAULT_OPENSOURCE_CHECK_MODELS = ["f5-tts", "fish-speech", "hunyuan-video"];

export function FinOpsBudgetSandboxPanel(props: {
  projectId: string;
  episodeId: string;
  extraModelIds?: string[];
  onBudgetUpdated?: () => void;
}) {
  const { projectId, episodeId, extraModelIds = [], onBudgetUpdated } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const modelCenter = useStudioStore((s) => s.modelCenter);

  const [sandbox, setSandbox] = useState<EpisodeFinOpsSandbox | null>(null);
  const [reviews, setReviews] = useState<UnknownTextLedgerReview[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [capUsdDraft, setCapUsdDraft] = useState("");
  const [hardFreezeDraft, setHardFreezeDraft] = useState(false);
  const [savingCap, setSavingCap] = useState(false);
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, ReviewDraftState>>({});
  const [customModelProbe, setCustomModelProbe] = useState("");

  const requestSeq = useRef(0);

  const refresh = useCallback(async () => {
    if (!projectId || !episodeId) return;
    const seq = ++requestSeq.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const client = getDesktopClient();
      const [nextSandbox, nextReviews] = await Promise.all([
        client.estimateEpisodeFinOpsSandbox({ projectId, episodeId }),
        client.listUnknownTextLedgerReviews({ projectId }),
      ]);
      if (seq !== requestSeq.current) return;
      setSandbox(nextSandbox);
      setReviews(nextReviews);
      setCapUsdDraft(
        nextSandbox.maxBudgetCents > 0 ? (nextSandbox.maxBudgetCents / 100).toFixed(2) : "",
      );
      setHardFreezeDraft(nextSandbox.hardFreeze);
    } catch (err) {
      if (seq === requestSeq.current) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [projectId, episodeId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const summary = useMemo(() => (sandbox ? summarizeFinOpsSandbox(sandbox) : null), [sandbox]);

  const complianceNotices = useMemo(() => {
    const routedIds: string[] = [];
    if (modelCenter?.routing) {
      for (const binding of Object.values(modelCenter.routing)) {
        if (binding?.modelId) routedIds.push(binding.modelId);
      }
    }
    if (modelCenter?.providers) {
      for (const provider of modelCenter.providers) {
        for (const m of provider.models ?? []) routedIds.push(m);
        if (provider.workerCapabilities) {
          for (const cap of Object.values(provider.workerCapabilities)) {
            for (const m of cap.ttsModels ?? []) routedIds.push(m);
            for (const m of cap.lipsyncModels ?? []) routedIds.push(m);
          }
        }
      }
    }
    const candidates = [
      ...routedIds,
      ...extraModelIds,
      ...(customModelProbe.trim() ? [customModelProbe.trim()] : []),
      ...DEFAULT_OPENSOURCE_CHECK_MODELS,
    ];
    return collectComplianceWarnings(candidates);
  }, [modelCenter, extraModelIds, customModelProbe]);

  const warningNotices = complianceNotices.filter((n) => n.severity === "warning");

  async function saveBudgetPolicy(nextCapCents: number, nextHardFreeze: boolean) {
    setSavingCap(true);
    try {
      const updated = await getDesktopClient().setProjectBudgetCap({
        projectId,
        maxBudgetCents: nextCapCents,
        hardFreeze: nextHardFreeze,
      });
      setHardFreezeDraft(Boolean(updated.hardFreeze));
      setCapUsdDraft(
        updated.maxBudgetCents > 0 ? (updated.maxBudgetCents / 100).toFixed(2) : "",
      );
      showToast(
        updated.hardFreeze
          ? "已启用 Hard-Freeze 硬冻结预算锁单，所有新增付费调用已拦截"
          : updated.maxBudgetCents === 0
            ? "已设为不限预算上限（未启用硬冻结）"
            : `已保存预算上限 ${formatCentsUsd(updated.maxBudgetCents)}`,
      );
      onBudgetUpdated?.();
      await refresh();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingCap(false);
    }
  }

  async function handleApplyCapForm() {
    const trimmed = capUsdDraft.trim();
    if (trimmed && !/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(trimmed)) {
      showToast("请输入合法的非负美元金额（最多两位小数）");
      return;
    }
    const cents = trimmed ? Math.round(Number(trimmed) * 100) : 0;
    await saveBudgetPolicy(cents, hardFreezeDraft);
  }

  async function handleToggleHardFreeze() {
    const trimmed = capUsdDraft.trim();
    const cents =
      trimmed && /^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(trimmed)
        ? Math.round(Number(trimmed) * 100)
        : (sandbox?.maxBudgetCents ?? 0);
    await saveBudgetPolicy(cents, !hardFreezeDraft);
  }

  function updateDraft(
    item: UnknownTextLedgerReview,
    patch: Partial<ReviewDraftState>,
  ) {
    setDrafts((prev) => {
      const current: ReviewDraftState = prev[item.ledgerId] ?? {
        declaredUsd: (item.reservedCents / 100).toFixed(2),
        evidenceNote: "",
        providerReviewed: false,
        amountDeclared: false,
        understandsRetryRisk: false,
      };
      return { ...prev, [item.ledgerId]: { ...current, ...patch } };
    });
  }

  async function handleConfirmReview(item: UnknownTextLedgerReview) {
    const draft: ReviewDraftState = drafts[item.ledgerId] ?? {
      declaredUsd: (item.reservedCents / 100).toFixed(2),
      evidenceNote: "",
      providerReviewed: false,
      amountDeclared: false,
      understandsRetryRisk: false,
    };
    const check = validateUnknownTextReviewForm(draft);
    if (!check.ok) {
      showToast(check.error);
      return;
    }
    setSubmittingId(item.ledgerId);
    try {
      const res = await getDesktopClient().confirmUnknownTextLedgerReview({
        projectId,
        ledgerId: item.ledgerId,
        snapshot: item.snapshot,
        declaredCents: check.declaredCents,
        evidenceNote: check.evidenceNote,
        providerReviewed: draft.providerReviewed,
        amountDeclared: draft.amountDeclared,
        understandsRetryRisk: draft.understandsRetryRisk,
      });
      showToast(res.message);
      onBudgetUpdated?.();
      await refresh();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingId(null);
    }
  }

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
                    Hard-Freeze 硬冻结预算锁单
                  </div>
                  <div className="text-[10px] text-[var(--text-muted)]">
                    开启后立即锁死全部付费请求；关闭且金额为 0 表示不设上限。
                  </div>
                </div>
              </div>
              <button
                type="button"
                role="switch"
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
                {hardFreezeDraft ? "已硬冻结" : "未冻结"}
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
            <span>待核销文本扣费台账（{reviews.length}）</span>
          </div>
        </div>

        {reviews.length === 0 ? (
          <div className="py-3 text-[11px] text-[var(--text-muted)] flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5 text-[var(--accent-success-text)]" />
            <span>当前没有挂起的未知文本扣费台账。</span>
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
                    暂挂 {formatCentsUsd(item.reservedCents)}
                  </span>
                </div>
                <div className="text-[11px] text-[var(--text-secondary)] leading-snug">
                  {item.note || "文本推理响应中断，需人工核对服务商扣费状态后解锁。"}
                </div>
                {item.unavailableReason && (
                  <div className="text-[11px] text-[var(--accent-danger-text)]">
                    阻塞原因：{item.unavailableReason}
                  </div>
                )}

                {item.active && (
                  <div className="pt-2 border-t border-[var(--border-subtle)] flex flex-col gap-2">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <label className="flex flex-col gap-1 text-[11px]">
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
                      </label>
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
                        <span>确认以上声明金额准确并写入本地台账</span>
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
                        <span>已知晓如未核实准确，重试可能引发二次计费</span>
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
