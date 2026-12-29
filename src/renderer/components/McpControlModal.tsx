import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy, Play, RefreshCw, ShieldCheck, Square, Terminal, X } from "lucide-react";
import type { McpServerStatus } from "@shared/types/v23-features";
import { McpSharedThumbnail } from "./McpSharedThumbnail";
import { ModalShell } from "./ui/OverlayShell";
import { getDesktopClient } from "../lib/desktop-client";
import { useStudioStore } from "../store/useStudioStore";

const fieldLabels: Record<string, string> = {
  subtitle: "字幕", trim_in_sec: "入点（秒）", trim_out_sec: "出点（秒）",
  ambience_preset: "环境声", ambience_volume_db: "音量（dB）", seam_transition_type: "转场",
  seam_transition_sec: "转场时长（秒）", audio_jcut_sec: "声音提前（秒）",
  action_sfx_json: "动作音效", overlay_card_json: "叠加卡片", seam_sfx_type: "转场音效",
};

function formatPreview(value: unknown): string {
  if (Array.isArray(value) && value.every((row) => Array.isArray(row?.fields))) {
    return value.map((row) => [
      String(row.id),
      ...row.fields.map((item: {field: string; before: unknown; after: unknown}) =>
        (fieldLabels[item.field] ?? item.field) + "  " + JSON.stringify(item.before) + " → " + JSON.stringify(item.after)),
    ].join("\n")).join("\n");
  }
  return JSON.stringify(value, null, 2);
}

export function McpControlModal(props: {
  open: boolean;
  onClose: () => void;
  onStatusChange?: (running: boolean) => void;
}) {
  const { open, onClose, onStatusChange } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const [status, setStatus] = useState<McpServerStatus | null>(null);
  const project = useStudioStore((s) => s.workspace?.project);
  const [allowSharedLibrary, setAllowSharedLibrary] = useState(false);
  const authorizedHere = Boolean(status?.running && project && status.projectId === project.id);
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const [copiedKey, setCopiedKey] = useState<"token" | "config" | null>(null);

  useEffect(() => {
    if (!copiedKey) return;
    const timer = setTimeout(() => setCopiedKey(null), 1600);
    return () => clearTimeout(timer);
  }, [copiedKey]);

  const refresh = useCallback(async () => {
    const id = ++revision.current;
    try {
      const st = await getDesktopClient().getMcpServerStatus();
      if (revision.current !== id) return;
      setStatus(st);
      onStatusChange?.(st.running);
    } catch {
      if (revision.current === id) showToast("无法读取本地 MCP 状态，请刷新。", 3000);
    }
  }, [onStatusChange, showToast]);

  useEffect(() => {
    setAllowSharedLibrary(false);
  }, [open, project?.id]);

  useEffect(() => {
    if (!open) return;
    void refresh();
    const unsub = getDesktopClient().onWorkspaceExternalChanged(() => {
      void refresh();
    });
    return () => {
      revision.current++;
      unsub();
    };
  }, [open, refresh]);

  useEffect(() => {
    if (!open || !status?.running || busy) return;
    const timer = window.setInterval(() => {
      void refresh();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [open, status?.running, refresh, busy]);

  async function handleToggle() {
    if (busy || (!status?.running && !project)) return;
    setBusy(true);
    revision.current++;
    try {
      const next = status?.running
        ? await getDesktopClient().stopMcpServer()
        : await getDesktopClient().startMcpServer({ projectId: project!.id, allowSharedLibrary });
      setAllowSharedLibrary(false);
      setStatus(next);
      onStatusChange?.(next.running);
      showToast(next.message, 2600);
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), 3500);
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function handleChange(changeId: string, action: "apply" | "reject" | "undo") {
    if (busy || !authorizedHere || !status?.projectId) return;
    setBusy(true);
    try {
      const client = getDesktopClient();
      const input = { projectId: status.projectId, changeId };
      if (action === "apply") await client.applyMcpChange(input);
      else if (action === "reject") await client.rejectMcpChange(input);
      else await client.undoMcpChange(input);
      showToast({ apply: "已采纳提案", reject: "已拒绝提案", undo: "已撤销变更" }[action], 2600);
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), 3500);
    } finally {
      await refresh();
      setBusy(false);
    }
  }

  function copyText(text: string, which: "token" | "config") {
    void navigator.clipboard.writeText(text);
    setCopiedKey(which);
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
      <div data-testid="mcp-control-modal" className="flex flex-col gap-3.5 min-h-0 overflow-y-auto [&>*]:shrink-0">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-[15px] font-semibold text-[var(--text-primary)] flex items-center gap-2">
              <Terminal className="w-4 h-4 text-[var(--accent-primary-text)]" />
              <span>受控本地 MCP 协同服务（127.0.0.1）</span>
            </h2>
            <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
              外部协作者可读取授权作品并提交提案。你在这里确认后，镜头、环境声和素材才会变更。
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

        {/* Security Guarantee Strip */}
        <div className="rounded-lg px-3 py-2 bg-[var(--accent-success-soft)] border border-[var(--accent-success-border)] text-[11px] text-[var(--accent-success-ink)] flex items-start gap-2">
          <ShieldCheck className="w-4 h-4 text-[var(--accent-success-text)] shrink-0 mt-0.5" />
          <span>
            <strong>授权作品 · {status?.running && !authorizedHere ? status.projectId : project?.name ?? "未选择"}</strong>
            {status?.running && !authorizedHere
              ? " 当前打开的作品不同。请回到授权作品处理提案，或停止服务后重新授权。"
              : " 服务只在本机运行。切换作品不会转移授权，停止服务后本次令牌失效。"}
          </span>
        </div>

        <p className="text-[11px]">持令牌的本机客户端可读取当前作品的字幕、素材与模板摘要及质检结果，也可能转发这些信息。</p>
        <label className="text-[11px] flex items-center gap-2">
          <input type="checkbox" checked={status?.running ? status.allowSharedLibrary : allowSharedLibrary}
            disabled={busy || !project || status?.running} onChange={(event) => setAllowSharedLibrary(event.target.checked)} />
          本次额外开放共享库的素材名称、类别、编号和文件摘要。图片仅供你在本机核对。
        </label>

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
            {authorizedHere && status?.running && status.token && (
              <div className="text-[10px] text-[var(--text-muted)] font-mono mt-1 truncate" data-testid="mcp-token-preview">
                令牌已隐藏，复制配置时会包含本次令牌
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
              disabled={busy || !status || (!status.running && !project)}
              onClick={() => void handleToggle()}
              className={status?.running ? "btn-secondary h-8 px-3 text-[12px] text-[var(--accent-danger-text)]" : "btn-primary h-8 px-3 text-[12px]"}
            >
              {status?.running ? <Square className="w-3 h-3" /> : <Play className="w-3 h-3" />}
              <span>{status?.running ? "停止服务" : "启动本地 MCP"}</span>
            </button>
          </div>
        </div>

        {/* Config Snippet */}
        {authorizedHere && status?.running && status.token && (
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
              {configSnippet.replace(status.token, "••••••••")}
            </pre>
          </div>
        )}

        {authorizedHere && status?.projectId && status.changes.length > 0 && (
          <section className="rounded-lg border border-[var(--border-subtle)] p-3 text-[12px]" data-testid="mcp-change-reviews">
            <strong>变更预览与撤销</strong>
            {status.changes.map((change) => {
              const pending = change.status === "pending";
              const shared = change.kind === "shared_asset";
              const blocked = shared && pending && (!status.allowSharedLibrary ||
                (change.preview as { canApply?: boolean } | null)?.canApply !== true);
              return (
                <article className="border-t border-[var(--border-subtle)] mt-2 pt-2 space-y-2" key={change.id}>
                  <p>{shared ? "共享素材导入" : change.kind === "shot" ? "镜头" : "环境声"} · {pending ? "待确认" : "已采纳"}</p>
                  <pre className="whitespace-pre-wrap break-all text-[11px]">{formatPreview(change.preview)}</pre>
                  {shared && pending && status.allowSharedLibrary && (
                    <McpSharedThumbnail projectId={status.projectId!} changeId={change.id} />
                  )}
                  <div className="flex gap-2">
                    <button type="button" disabled={busy || blocked} className="btn-primary h-7 text-[11px]"
                      onClick={() => void handleChange(change.id, pending ? "apply" : "undo")}>
                      {pending ? "确认采纳此变更" : "撤销此变更"}
                    </button>
                    {pending && (
                      <button type="button" className="btn-secondary h-7 text-[11px]" disabled={busy}
                        onClick={() => void handleChange(change.id, "reject")}>拒绝此提案</button>
                    )}
                  </div>
                </article>
              );
            })}
          </section>
        )}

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
              实时调用审计日志（最近 {authorizedHere ? status?.auditLog.length ?? 0 : 0} 条）
            </span>
            <div data-testid="mcp-audit-log" className="panel-scroll flex-1 flex flex-col gap-1 text-[10px]">
              {!authorizedHere || !status?.auditLog.length ? (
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
