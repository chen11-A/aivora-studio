import { useCallback, useEffect, useState } from "react";
import { Check, Copy, Play, RefreshCw, ShieldCheck, Square, Terminal, X } from "lucide-react";
import type { McpServerStatus } from "@shared/types/v23-features";
import { ModalShell } from "./ui/OverlayShell";
import { getDesktopClient } from "../lib/desktop-client";
import { useStudioStore } from "../store/useStudioStore";
import { McpSharedThumbnail } from "./McpSharedThumbnail";

export function McpControlModal(props: {
  open: boolean;
  onClose: () => void;
  onStatusChange?: (running: boolean) => void;
}) {
  const { open, onClose, onStatusChange } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const workspace = useStudioStore((s) => s.workspace);
  const [status, setStatus] = useState<McpServerStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [allowSharedLibrary, setAllowSharedLibrary] = useState(false);
  const [copiedKey, setCopiedKey] = useState<"token" | "config" | null>(null);

  const refresh = useCallback(async () => {
    const st = await getDesktopClient().getMcpServerStatus();
    setStatus(st);
    onStatusChange?.(st.running);
  }, [onStatusChange]);

  useEffect(() => {
    if (!open) return;
    void refresh();
    const unsub = getDesktopClient().onWorkspaceExternalChanged(() => {
      void refresh();
    });
    return () => {
      unsub();
    };
  }, [open, refresh]);

  useEffect(() => {
    if (!open || !status?.running) return;
    const timer = window.setInterval(() => {
      void refresh();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [open, status?.running, refresh]);

  async function handleToggle() {
    setBusy(true);
    try {
      const next = status?.running
        ? await getDesktopClient().stopMcpServer()
        : workspace ? await getDesktopClient().startMcpServer({ projectId: workspace.project.id, allowSharedLibrary }) : null;
      if (!next) { showToast("请先打开要授权的作品。", 2600); return; }
      setStatus(next);
      onStatusChange?.(next.running);
      showToast(next.message, 2600);
    } finally {
      setBusy(false);
    }
  }

  async function handleChange(changeId: string, action: "apply" | "reject" | "undo") {
    if (!workspace || !status || workspace.project.id !== status.projectId) { showToast("当前作品与 MCP 授权作品不同，请先切回。", 2600); return; }
    setBusy(true);
    try {
      if (action === "apply") await getDesktopClient().applyMcpChange({ projectId: workspace.project.id, changeId });
      else if (action === "reject") await getDesktopClient().rejectMcpChange({ projectId: workspace.project.id, changeId });
      else await getDesktopClient().undoMcpChange({ projectId: workspace.project.id, changeId });
      showToast(action === "apply" ? "已采纳外部提案。" : action === "reject" ? "已拒绝外部提案。" : "已撤销外部变更。", 2600);
      await refresh();
    } catch (error) { showToast(error instanceof Error ? error.message : String(error), 3000); }
    finally { setBusy(false); }
  }

  function copyText(text: string, which: "token" | "config") {
    void navigator.clipboard.writeText(text);
    setCopiedKey(which);
    setTimeout(() => setCopiedKey(null), 1600);
    showToast(which === "config" ? "已复制 Claude Code / Cursor MCP 配置" : "已复制本次会话 Token", 2000);
  }

  const configSnippet = status?.running && status.endpointUrl && status.token
    ? JSON.stringify(
        {
          mcpServers: {
            "aivora-studio": {
              url: status.endpointUrl,
              headers: { Authorization: `Bearer ${status.token}` },
            },
          },
        },
        null,
        2,
      )
    : "";

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel="受控本地 MCP 协同服务"
      maxWidthClass="max-w-[660px]"
      className="p-5 flex flex-col gap-4 max-h-[84vh]"
    >
      <div data-testid="mcp-control-modal" className="flex flex-col gap-3.5 min-h-0">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-[15px] font-semibold text-[var(--text-primary)] flex items-center gap-2">
              <Terminal className="w-4 h-4 text-[var(--accent-primary-text)]" />
              <span>受控本地 MCP 协同服务（127.0.0.1）</span>
            </h2>
            <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
              外部协作者仅可访问启动时选定的作品；镜头、声景和共享素材变更需在此预览并由作者确认。
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="aivora-pressable p-1 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <label className="text-[11px]"><input type="checkbox" checked={status?.running ? status.allowSharedLibrary : allowSharedLibrary} disabled={busy || status?.running} onChange={(event) => setAllowSharedLibrary(event.target.checked)} /> 允许本次会话向外部协作者提供共享库的资产名称、类别和摘要；默认不允许。图片本身仅供作者本地核对。</label>

        {/* Security Guarantee Strip */}
        <div className="rounded-lg px-3 py-2 bg-[var(--accent-success-soft)] border border-[var(--accent-success-border)] text-[11px] text-[var(--accent-success-ink)] flex items-start gap-2">
          <ShieldCheck className="w-4 h-4 text-[var(--accent-success-text)] shrink-0 mt-0.5" />
          <span>
            默认关闭 · 仅绑定本机回环 <code className="font-mono">127.0.0.1</code> · 每次启动生成随机 Bearer Token ·
            严格白名单工具，<strong>绝不暴露 API 密钥、不可删除作品、不可绕过 F16 预算与人工审片门禁</strong>。
          </span>
        </div>

        {/* Status & Start/Stop */}
        <div className="rounded-xl p-3 bg-[var(--bg-inset)] border border-[var(--border-subtle)] flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[12px] font-semibold text-[var(--text-primary)]">
              <span
                className={`w-2 h-2 rounded-full ${status?.running ? "bg-[var(--accent-success)]" : "bg-[var(--text-muted)]"}`}
              />
              <span data-testid="mcp-status-label">
                {status?.running ? `运行中 · ${status.endpointUrl}` : "已停止（默认关闭）"}
              </span>
            </div>
            <div className="text-[11px]">授权作品：{status?.running ? status.projectId : workspace?.project.name ?? "未选择"}{status?.running && status.projectId !== workspace?.project.id ? "（当前打开的作品不同，不能在此采纳）" : ""}</div>
            {status?.running && status.token && (
              <div className="text-[10px] text-[var(--text-muted)] font-mono mt-1 truncate" data-testid="mcp-token-preview">
                Bearer {status.token.slice(0, 16)}••••••••
              </div>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void refresh()}
              title="刷新审计日志"
              className="btn-secondary h-8 w-8 p-0 justify-center"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              data-testid="btn-toggle-mcp-server"
              disabled={busy || (!status?.running && !workspace)}
              onClick={() => void handleToggle()}
              className={status?.running ? "btn-secondary h-8 px-3 text-[12px] text-[var(--accent-danger-text)]" : "btn-primary h-8 px-3 text-[12px]"}
            >
              {status?.running ? <Square className="w-3 h-3" /> : <Play className="w-3 h-3" />}
              <span>{status?.running ? "停止服务" : "启动本地 MCP"}</span>
            </button>
          </div>
        </div>

        {/* Config Snippet */}
        {status?.running && status.token && (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
              <span>客户端接入配置（JSON-RPC 2.0 HTTP）</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  data-testid="btn-copy-mcp-token"
                  onClick={() => copyText(status.token!, "token")}
                  className="btn-secondary h-6 px-2 text-[10px]"
                >
                  {copiedKey === "token" ? <Check className="w-3 h-3 text-[var(--accent-success-text)]" /> : <Copy className="w-3 h-3" />}
                  <span>复制 Token</span>
                </button>
                <button
                  type="button"
                  data-testid="btn-copy-mcp-config"
                  onClick={() => copyText(configSnippet, "config")}
                  className="btn-secondary h-6 px-2 text-[10px]"
                >
                  {copiedKey === "config" ? <Check className="w-3 h-3 text-[var(--accent-success-text)]" /> : <Copy className="w-3 h-3" />}
                  <span>复制配置 JSON</span>
                </button>
              </div>
            </div>
            <pre
              data-testid="mcp-config-snippet"
              className="p-2.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-subtle)] text-[10px] font-mono text-[var(--text-secondary)] overflow-x-auto leading-relaxed"
            >
              {configSnippet}
            </pre>
          </div>
        )}

        {status?.running && status.changes.length > 0 && <div className="rounded-lg border p-2 max-h-60 overflow-auto" data-testid="mcp-change-reviews">
          <strong>外部变更预览与撤销</strong>
          {status.changes.map((change) => <div key={change.id} className="border-t mt-2 pt-2">
            <p>{change.kind === "shot" ? "镜头" : change.kind === "shared_asset" ? "共享素材导入" : "环境声"} · {change.objectId} · {change.status === "pending" ? "待作者确认" : "已采纳"}</p>
            <pre className="whitespace-pre-wrap break-all">{JSON.stringify(change.preview, null, 2)}</pre>
            {change.kind === "shared_asset" && change.status === "pending" && status.projectId && <McpSharedThumbnail projectId={status.projectId} changeId={change.id} />}
            <button type="button" disabled={busy || workspace?.project.id !== status.projectId || (change.kind === "shared_asset" && change.status === "pending" && (change.preview as { canApply?: boolean }).canApply === false)} onClick={() => void handleChange(change.id, change.status === "pending" ? "apply" : "undo")}>{change.status === "pending" ? "确认采纳此变更" : "撤销此变更"}</button>
            {change.status === "pending" && <button type="button" disabled={busy || workspace?.project.id !== status.projectId} onClick={() => void handleChange(change.id, "reject")}>拒绝此提案</button>}
          </div>)}
        </div>}

        {/* Allowed Tools + Audit Log */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-h-0">
          <div className="rounded-lg p-2.5 bg-[var(--bg-inset)] border border-[var(--border-subtle)] flex flex-col gap-1.5">
            <span className="text-[11px] font-medium text-[var(--text-secondary)]">
              开放白名单工具（{status?.allowedTools.length ?? 0} 项）
            </span>
            <div className="flex flex-wrap gap-1">
              {(status?.allowedTools ?? []).map((t) => (
                <span
                  key={t}
                  className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[10px] font-mono text-[var(--text-secondary)]"
                >
                  {t}
                </span>
              ))}
            </div>
          </div>
          <div className="rounded-lg p-2.5 bg-[var(--bg-inset)] border border-[var(--border-subtle)] flex flex-col gap-1.5 max-h-[155px] overflow-hidden">
            <span className="text-[11px] font-medium text-[var(--text-secondary)]">
              实时调用审计日志（最近 {status?.auditLog.length ?? 0} 条）
            </span>
            <div data-testid="mcp-audit-log" className="panel-scroll flex-1 flex flex-col gap-1 text-[10px]">
              {(status?.auditLog ?? []).length === 0 ? (
                <span className="text-[var(--text-muted)]">暂无外部调用记录</span>
              ) : (
                status!.auditLog.map((row) => (
                  <div key={row.id} className="flex items-start gap-1.5">
                    <span className={row.ok ? "text-[var(--accent-success-text)]" : "text-[var(--accent-danger-text)]"}>
                      {row.ok ? "✓" : "✕"}
                    </span>
                    <span className="text-[var(--text-primary)] truncate">
                      {row.toolName ?? row.method}：{row.summary}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </ModalShell>
  );
}
