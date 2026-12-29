import { ProductionReviewPanel } from "./ProductionReviewPanel";
import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, ShieldAlert, Wallet } from "lucide-react";
import type { BudgetSummaryView } from "@shared/types/budget";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";

function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function ProjectBudgetSection() {
  const workspace = useStudioStore((s) => s.workspace);
  const showToast = useStudioStore((s) => s.showToast);
  const projectId = workspace?.project.id ?? "";
  const currentProjectId = useRef(projectId); currentProjectId.current = projectId;

  const [summary, setSummary] = useState<BudgetSummaryView | null>(null);
  const [capUsdDraft, setCapUsdDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setSummary(null);
    setCapUsdDraft("");
    setExpanded(false);
    setSaving(false);
    if (!projectId) {
      setSummary(null);
      return;
    }
    let cancelled = false;
    void getDesktopClient()
      .getBudgetOverview(projectId)
      .then((res) => {
        if (cancelled) return;
        setSummary(res.summary);
        setCapUsdDraft(res.summary.maxBudgetCents > 0 ? (res.summary.maxBudgetCents / 100).toFixed(2) : "");
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  if (!projectId || !summary || summary.projectId !== projectId) return null;

  async function toggleFunding(id: string, saved: NonNullable<typeof summary>) {
    if (saved.creditsOnly && !window.confirm("关闭仅用赠金后，后续获批请求可能扣实付。确认关闭？")) return;
    setSaving(true);
    try {
      const next = await getDesktopClient().setProjectBudgetCap({
        projectId: id, maxBudgetCents: saved.maxBudgetCents,
        fundingChange: { creditsOnly: !saved.creditsOnly, expectedAt: saved.fundingChangedAt ?? null },
      });
      if (currentProjectId.current === id) setSummary(next);
    } catch (error) {
      if (currentProjectId.current === id) showToast(error instanceof Error ? error.message : "资金设置未保存");
    } finally {
      if (currentProjectId.current === id) setSaving(false);
    }
  }

  async function handleSaveCap() {
    const draft = capUsdDraft.trim();
    const quotedCents = Math.round(Number(draft) * 100);
    if ((draft && !/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(draft)) ||
        !Number.isSafeInteger(quotedCents) || quotedCents < 0) {
      showToast("请输入最多两位小数的非负美元金额。留空或 0 会移除上限，不会禁用付费请求。");
      return;
    }
    setSaving(true);
    try {
      const next = await getDesktopClient().setProjectBudgetCap({
        projectId,
        maxBudgetCents: quotedCents,
      });
      if (currentProjectId.current !== projectId) return;
      setSummary(next);
      setCapUsdDraft(next.maxBudgetCents > 0 ? (next.maxBudgetCents / 100).toFixed(2) : "");
      showToast(
        next.maxBudgetCents > 0
          ? `已设置当前作品预算上限为 ${formatUsd(next.maxBudgetCents)}，按本地估算拦截超额请求，不代表服务商实际账单。`
          : next.hardFreeze ? "已取消上限，新付费请求仍暂停。" : "已取消上限，新请求仍可能计费。",
      );
    } finally {
      if (currentProjectId.current === projectId) setSaving(false);
    }
  }

  return (
    <section
      data-testid="project-budget-policy-section"
      className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3.5 flex flex-col gap-2.5"
    >
      <button type="button" data-testid="model-budget-toggle" aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className="flex items-center justify-between gap-2 cursor-pointer flex-wrap">
        <div className="flex items-center gap-1.5">
          <Wallet className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
          <span className="text-[12px] font-semibold text-[var(--text-primary)]">作品预算与账本</span>
        </div>
        <span className="text-xs text-[var(--text-secondary)] tabular-nums ml-auto">
          {summary.creditsOnly ? "仅赠金 · 资金来源未证实，暂停外发" : summary.hardFreeze ? "已暂停新付费请求" : summary.maxBudgetCents > 0
            ? `上限 ${formatUsd(summary.maxBudgetCents)} · 剩余 ${formatUsd(summary.remainingCents ?? 0)}`
            : "当前未设上限"}
        </span>
        <ChevronDown className={"w-4 h-4 text-[var(--text-muted)] " + (expanded ? "rotate-180" : "")} />
      </button>

      {expanded && <>
      <button type="button" className="btn-secondary text-xs" disabled={saving}
        aria-pressed={!!summary.creditsOnly} onClick={() => void toggleFunding(projectId, summary)}>
        {summary.creditsOnly ? "关闭仅用赠金" : "启用仅用赠金"}
      </button>
      <p className="text-xs text-[var(--text-secondary)]">
        本机作品设置 · {summary.fundingChangedAt ? new Date(summary.fundingChangedAt).toLocaleString() : "未设置"}。
        云端赠金余额、抵扣顺序与核实时间未知。仅用赠金会拦截新生成和会员代发，无法撤回已发送订单，也不约束外部网页操作。
      </p>
      <p className="text-xs text-[var(--text-secondary)]">上限仅按本地估算拦截请求。留空或填 0 会取消上限，不会切换暂停状态。要停止新付费请求，请打开顶部的预算沙盘。</p>
      <div className="grid grid-cols-3 gap-2 text-[11px]">
        <div className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-1.5">
          <div className="text-[var(--text-muted)]">已实付确认</div>
          <div className="font-semibold text-[var(--text-primary)] tabular-nums">
            {formatUsd(summary.settledCents)}
          </div>
        </div>
        <div className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-1.5">
          <div className="text-[var(--text-muted)]">按预估暂结</div>
          <div className="font-semibold text-[var(--text-primary)] tabular-nums">
            {formatUsd(summary.estimatedSettledCents)}
          </div>
        </div>
        <div className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-1.5">
          <div className="text-[var(--text-muted)]">待查单暂挂</div>
          <div
            className={`font-semibold tabular-nums ${
              summary.unknownHoldCount > 0 ? "text-[var(--accent-amber-text)]" : "text-[var(--text-primary)]"
            }`}
          >
            {formatUsd(summary.unknownHoldCents)}
            {summary.unknownHoldCount > 0 ? ` (${summary.unknownHoldCount} 笔)` : ""}
          </div>
        </div>
      </div>

      <div className="flex items-center gap-2">
        <input
          type="number"
          min="0"
          step="0.5"
          data-testid="project-budget-cap-input"
          className="input-field h-8 text-[12px] flex-1 tabular-nums"
          placeholder="作品总预算上限（美元，留空或 0 为不限）"
          value={capUsdDraft}
          onChange={(e) => setCapUsdDraft(e.target.value)}
        />
        <button
          type="button"
          data-testid="project-budget-cap-save"
          disabled={saving}
          onClick={() => void handleSaveCap()}
          className="btn-secondary h-8 px-3 text-[11px] shrink-0"
        >
          <Check className="w-3.5 h-3.5" />
          <span>{saving ? "保存中…" : "保存上限"}</span>
        </button>
      </div>
      {workspace && <ProductionReviewPanel key={JSON.stringify([workspace.dirPath, workspace.project.id])} workspace={workspace} />}
      </>}
      {summary.unknownHoldCount > 0 && (
        <div className="flex items-start gap-1.5 text-[11px] text-[var(--accent-amber-text)]">
          <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>存在 {summary.unknownHoldCount} 笔待核账记录（包括金额未知或预留为零），已阻止重复扣费。<button type="button" onClick={() => setExpanded(true)}>查看待核记录</button></span>
        </div>
      )}
    </section>
  );
}
