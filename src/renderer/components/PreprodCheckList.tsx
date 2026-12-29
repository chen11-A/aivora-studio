import type { PreprodCheckItem, PreprodCheckRepairStage } from "@shared/types/jobs";

const STATUS_META: Record<PreprodCheckItem["status"], { badge: string; cls: string }> = {
  passed: { badge: "已生效", cls: "bg-[var(--accent-success-soft)] text-[var(--accent-success-ink)] border-[var(--accent-success-border)]" },
  warning: { badge: "待核对", cls: "bg-[var(--accent-amber-soft)] text-[var(--accent-amber-ink)] border-[var(--accent-amber-border)]" },
  blocked: { badge: "已拦截", cls: "bg-[var(--accent-danger)]/15 text-[var(--accent-danger)] border-[var(--accent-danger)]/35" },
  not_evaluated: { badge: "未评估", cls: "bg-[var(--bg-elevated)] text-[var(--text-muted)] border-[var(--border-subtle)]" },
};

const REPAIR_LABEL: Record<PreprodCheckRepairStage, string> = {
  script: "去剧本修复",
  cast: "去角色场景补齐",
  storyboard: "去分镜核对",
  model_center: "去模型中心配置",
};

export function PreprodCheckList({
  checks,
  onRepair,
}: {
  checks?: PreprodCheckItem[];
  onRepair: (stage: PreprodCheckRepairStage) => void;
}) {
  if (!checks || checks.length === 0) return null;
  const blockedCount = checks.filter((c) => c.status === "blocked").length;
  const passedCount = checks.filter((c) => c.status === "passed").length;
  const unEvalCount = checks.filter((c) => c.status === "not_evaluated").length;

  return (
    <details
      open={blockedCount > 0}
      data-testid="preprod-check-list"
      className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 text-[11px] text-[var(--text-secondary)]"
    >
      <summary className="cursor-pointer font-medium text-[var(--text-primary)] select-none">
        前期检查明细（已生效 {passedCount} · 未评估 {unEvalCount}
        {blockedCount > 0 ? ` · 拦截 ${blockedCount}` : ""}）
      </summary>
      <ul className="mt-2 space-y-1.5">
        {checks.map((item) => {
          const meta = STATUS_META[item.status];
          return (
            <li key={item.id} className="flex items-start justify-between gap-2 border-t border-[var(--border-subtle)]/60 pt-1.5">
              <div className="min-w-0 flex-1">
                <span className={`inline-block mr-1.5 px-1.5 py-0.2 rounded border text-[10px] font-medium ${meta.cls}`}>
                  {meta.badge}
                </span>
                <span className="font-medium text-[var(--text-primary)]">{item.label}：</span>
                <span>{item.detail}</span>
              </div>
              {item.repairStage && item.status !== "passed" && (
                <button
                  type="button"
                  onClick={() => onRepair(item.repairStage!)}
                  className="shrink-0 text-[10px] text-[var(--accent-primary-text)] hover:underline cursor-pointer"
                >
                  {REPAIR_LABEL[item.repairStage]}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}
