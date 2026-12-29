import { taskAvailability } from "@shared/task-availability";
import { AlertTriangle, Cpu } from "lucide-react";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";

export function ScriptModelStatusBanner() {
  const modelCenter = useStudioStore((s) => s.modelCenter);
  const setModelCenterOpen = useStudioStore((s) => s.setModelCenterOpen);
  const directorSplitError = useAiGenerationStore((s) => s.directorSplitError);

  const routing = modelCenter?.routing.script ?? null;
  const oauthAcc =
    routing?.source === "oauth"
      ? (modelCenter?.oauthAccounts.find((a) => a.providerId === routing.sourceId) ?? null)
      : null;
  const vaultUnavailable = modelCenter ? !modelCenter.vaultAvailable : false;
  const assistant = taskAvailability(modelCenter, "script");
  const oauthNotConnected = Boolean(oauthAcc?.providerId === "chatgpt-web" && oauthAcc.status !== "connected");

  return (
    <div className="flex flex-col gap-1.5">
      {vaultUnavailable && (!routing || routing.source === "oauth") ? (
        <div
          data-testid="script-vault-unavailable-banner"
          className="rounded-lg bg-[var(--accent-danger-soft)] border border-[var(--accent-danger-border)] px-2.5 py-2 text-[11px] text-[var(--accent-danger-ink)] flex flex-col gap-1"
        >
          <div className="font-medium flex items-center justify-between gap-2">
            <span className="flex items-center gap-1">
              <AlertTriangle className="w-3.5 h-3.5 text-[var(--accent-danger-text)] shrink-0" />
              <span>未登录／本机无法安全保存凭证</span>
            </span>
            <button
              type="button"
              onClick={() => setModelCenterOpen(true)}
              className="text-[10px] underline text-[var(--accent-danger-text)] shrink-0 cursor-pointer"
            >
              查看模型中心
            </button>
          </div>
          <div className="text-[10px] opacity-90 leading-snug">
            在线拆镜已暂停。下方本地节奏方案可离线使用，无需登录。
          </div>
        </div>
      ) : oauthNotConnected && oauthAcc ? (
        <div
          data-testid="script-oauth-disconnected-banner"
          className="rounded-lg bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] px-2.5 py-1.5 text-[11px] text-[var(--accent-amber-ink)] flex items-center justify-between gap-2"
        >
          <span className="truncate">{oauthAcc.displayName} 未登录（不会静默切换离线拆镜）</span>
          <button
            type="button"
            onClick={() => setModelCenterOpen(true)}
            className="text-[10px] underline text-[var(--accent-amber-text)] shrink-0 cursor-pointer"
          >
            去登录
          </button>
        </div>
      ) : !routing && modelCenter ? (
        <div
          data-testid="script-unconfigured-model-banner"
          className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-1.5 text-[10px] text-[var(--text-muted)] flex items-center justify-between gap-2"
        >
          <span className="truncate">用下方本地方案拆镜，无需账号。</span>
          <button
            type="button"
            onClick={() => setModelCenterOpen(true)}
            className="text-[var(--accent-primary-text)] hover:underline shrink-0 cursor-pointer"
          >
            选择 AI 助手
          </button>
        </div>
      ) : routing && !assistant.available ? (
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-secondary)]">
          <span>{assistant.reason}。可先选择下方本地节奏方案。</span>
          <button type="button" className="underline" onClick={() => setModelCenterOpen(true)}>检查原连接</button>
        </div>
      ) : routing ? (
        <div className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)] px-0.5 truncate">
          <Cpu className="w-3 h-3 shrink-0" />
          <span className="truncate">AI 剧本模型：{routing.modelId}</span>
        </div>
      ) : null}

      {directorSplitError && (
        <div
          role="alert"
          data-testid="director-split-error"
          className="aivora-attention-in rounded-lg bg-[var(--accent-danger-soft)] border border-[var(--accent-danger-border)] px-2.5 py-2 text-[11px] text-[var(--accent-danger-ink)] flex items-start gap-1.5 leading-snug"
        >
          <AlertTriangle className="w-3.5 h-3.5 text-[var(--accent-danger-text)] shrink-0 mt-0.5" />
          <span>{directorSplitError}</span>
        </div>
      )}
    </div>
  );
}
