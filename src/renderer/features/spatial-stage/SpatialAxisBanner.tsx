import { AlertTriangle, CheckCircle2, Compass } from "lucide-react";

type Props = {
  violated: boolean;
  message: string;
  showSafe: boolean;
  onFix: () => void;
};

/** 180° 轴线守卫横幅：跳轴告警 + 一键镜像回正；连续时显示通过提示。 */
export function SpatialAxisBanner({ violated, message, showSafe, onFix }: Props) {
  if (violated) {
    return (
      <div
        role="alert"
        data-testid="spatial-axis-violation-banner"
        className="px-4 py-2 bg-[var(--accent-amber-soft)] border-b border-[var(--accent-amber-border)] flex items-center justify-between gap-3 text-[11px] text-[var(--accent-amber-text)] shrink-0"
      >
        <span className="inline-flex items-center gap-1.5">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{message}</span>
        </span>
        <button
          type="button"
          data-testid="spatial-fix-axis-btn"
          onClick={onFix}
          className="aivora-pressable h-6 px-2.5 rounded-md bg-[var(--accent-primary)] text-white font-medium inline-flex items-center gap-1 shrink-0 cursor-pointer"
        >
          <Compass className="w-3 h-3" />
          <span>一键镜像回正守轴机位</span>
        </button>
      </div>
    );
  }
  if (!showSafe) return null;
  return (
    <div
      data-testid="spatial-axis-safe-banner"
      className="px-4 py-1.5 bg-[var(--accent-success-soft)] border-b border-[var(--accent-success-border)] flex items-center gap-1.5 text-[11px] text-[var(--accent-success-text)] shrink-0"
    >
      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
      <span>180° 轴线守卫通过：本镜与上一镜角色画面左右站位连续无跳轴。</span>
    </div>
  );
}
