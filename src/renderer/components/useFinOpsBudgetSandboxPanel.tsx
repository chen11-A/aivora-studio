import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { findOpenSourceComplianceNotice, type OpenSourceModelComplianceNotice } from "../../shared/model-capabilities";
import type { EpisodeFinOpsSandbox, ShotFunnelTier } from "../../shared/types/budget";
import type { UnknownTextLedgerReview } from "../../shared/types/budget-manual-review";
import { getDesktopClient } from "../lib/desktop-client";
import { useStudioStore } from "../store/useStudioStore";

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

export type ReviewDraftState = {
  declaredUsd: string;
  evidenceNote: string;
  providerReviewed: boolean;
  amountDeclared: boolean;
  understandsRetryRisk: boolean;
};

const DEFAULT_OPENSOURCE_CHECK_MODELS = ["f5-tts", "fish-speech", "hunyuan-video"];

export function useFinOpsBudgetSandboxPanel(props: {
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
  return {
    sandbox, reviews, loading, errorMsg, capUsdDraft, setCapUsdDraft, hardFreezeDraft, savingCap,
    submittingId, drafts, customModelProbe, setCustomModelProbe, refresh, summary, warningNotices,
    handleApplyCapForm, handleToggleHardFreeze, updateDraft, handleConfirmReview,
  };
}
