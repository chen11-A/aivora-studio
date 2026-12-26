import { taskAvailability } from "@shared/task-availability";
import { inspectActiveVideoRefSupport } from "../../lib/provider-auto-route";
import { useEffect, useState } from "react";
import {
  ArrowLeft,
  CheckCircle2,
  Cpu,
  Globe,
  KeyRound,
  Loader2,
  LogIn,
  LogOut,
  Pencil,
  PlugZap,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import type {
  CapabilityKey,
  ProviderConfigView,
} from "@shared/types/provider";
import { isVideoOnlyProvider } from "@shared/types/provider";
import { RouteSuggestions } from "./RouteSuggestions";
import { ConfirmInlineAction } from "../../components/ui/ConfirmInlineAction";
import { ModalShell } from "../../components/ui/OverlayShell";
import { getProtocolBadgeLabel } from "../../lib/human-labels";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";
import { ModelOverview, refreshOAuthDirectory, type SettingsPanel } from "./ModelOverview";
import { TASKS, routeOptionsFor, routeId } from "./model-assignments";
import { ProviderEditorForm } from "./ProviderEditorForm";
import { GoogleLabelCheck } from "./GoogleLabelCheck";

const SETTINGS: { key: SettingsPanel; label: string }[] = [
  { key: "providers", label: "服务连接" },
  { key: "routes", label: "按任务分配" },
  { key: "accounts", label: "登录管理" },
];

export function ModelCenterModal() {
  const open = useStudioStore((s) => s.modelCenterOpen);
  const setOpen = useStudioStore((s) => s.setModelCenterOpen);
  const snapshot = useStudioStore((s) => s.modelCenter);
  const saveProvider = useStudioStore((s) => s.saveProvider);
  const deleteProvider = useStudioStore((s) => s.deleteProvider);
  const updateRouting = useStudioStore((s) => s.updateRouting);

  const oauthBusyId = useAiGenerationStore((s) => s.oauthBusyId);
  const oauthErrorByProvider = useAiGenerationStore((s) => s.oauthErrorByProvider);
  const testingProviderId = useAiGenerationStore((s) => s.testingProviderId);
  const fetchingProviderId = useAiGenerationStore((s) => s.fetchingProviderId);
  const startOAuthLogin = useAiGenerationStore((s) => s.startOAuthLogin);
  const disconnectOAuth = useAiGenerationStore((s) => s.disconnectOAuth);
  const testProvider = useAiGenerationStore((s) => s.testProvider);
  const fetchProviderModels = useAiGenerationStore((s) => s.fetchProviderModels);

  const [editingProvider, setEditingProvider] = useState<ProviderConfigView | null>(null);
  const [panel, setPanel] = useState<SettingsPanel | null>(null);
  useEffect(() => {
    if (!open) {
      setPanel(null);
      setEditingProvider(null);
    }
  }, [open]);

  function changePanel(next: SettingsPanel | null) {
    setPanel(next);
    setEditingProvider(null);
  }

  function handleRouteChange(cap: CapabilityKey, value: string) {
    if (!snapshot) return;
    const matched = routeOptionsFor(snapshot, cap).find((o) => o.value === value);
    if (value && !matched) return;
    void updateRouting({ [cap]: matched ? matched.binding : null }, snapshot.routingRevision).catch(() => useStudioStore.getState().showToast("未能保存选择，请检查模型连接。"));
  }

  return (
    <ModalShell
      open={Boolean(open && snapshot)}
      onClose={() => setOpen(false)}
      ariaLabel="模型与账号中心"
      testId="model-center-modal"
      maxWidthClass={panel ? "max-w-[860px]" : "max-w-[660px]"}
      className="max-h-[86vh] flex flex-col"
    >
      {snapshot && (
        <>
          <div className="h-12 px-5 border-b border-[var(--border-subtle)] flex items-center justify-between shrink-0 gap-2">
            <div className="flex items-center gap-2 min-w-0">
              {panel ? (
                <button type="button" className="btn-secondary" data-testid="model-back" onClick={() => changePanel(null)}>
                  <ArrowLeft className="w-4 h-4" />返回
                </button>
              ) : <Cpu className="w-4 h-4 text-[var(--accent-primary-text)] shrink-0" />}
              <h2 className="text-[15px] font-semibold text-[var(--text-primary)] truncate">
                {panel ? "高级设置" : "模型与账号中心"}
              </h2>
              {snapshot.vaultAvailable ? (
                <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] shrink-0">
                  <ShieldCheck className="w-3.5 h-3.5 text-[var(--accent-success-text)]" />
                  <span>本机安全加密</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] bg-[var(--accent-danger-soft)] text-[var(--accent-danger-text)] shrink-0">
                  <ShieldCheck className="w-3 h-3" />
                  <span>加密库不可用（已停用密钥保存）</span>
                </span>
              )}
            </div>
            <button
              type="button"
              aria-label="关闭"
              data-testid="close-model-center"
              onClick={() => setOpen(false)}
              className="aivora-pressable p-1 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {panel && <nav aria-label="高级设置" className="flex px-5 gap-2 py-2 border-b border-[var(--border-subtle)] flex-wrap">
            {SETTINGS.map(({ key, label }) => <button key={key} type="button"
              data-testid={`model-${key}-toggle`} aria-pressed={panel === key}
              className={panel === key ? "btn-primary" : "btn-secondary"}
              onClick={() => changePanel(key)}>{label}</button>)}
          </nav>}
          <div key={panel ?? "overview"} className="panel-scroll flex-1 min-h-0 p-5">
            <RouteSuggestions key={snapshot.routingRevision} snapshot={snapshot} />
            {!panel && <ModelOverview snapshot={snapshot} onSettings={changePanel} />}
            {panel === "providers" &&
            <section className="flex flex-col gap-3">
              <div className="text-[12px] font-semibold text-[var(--text-secondary)] flex items-center gap-1.5">
                <KeyRound className="w-3.5 h-3.5 text-[var(--accent-amber-text)]" />
                <span>连接其他服务或管理已有连接</span>
              </div>

              <ProviderEditorForm
                editingProvider={editingProvider}
                onCancelEdit={() => setEditingProvider(null)}
                onSave={async (input) => {
                  await saveProvider(input);
                }}
              />

              {snapshot.providers.length > 0 && (
                <div className="flex flex-col gap-2">
                  {snapshot.providers.map((p) => {
                    const testing = testingProviderId === p.id;
                    const fetching = fetchingProviderId === p.id;
                    return (
                      <div
                        key={p.id}
                        className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="text-[13px] font-medium text-[var(--text-primary)] flex items-baseline gap-1.5 flex-wrap">
                            <span>{p.name}</span>
                            <span className="text-[11px] font-normal text-[var(--text-muted)]">
                              · {isVideoOnlyProvider(p) ? "仅视频" : getProtocolBadgeLabel(p.protocol)}
                            </span>
                            {p.keyHint && (
                              <span className="text-[11px] font-normal tabular-nums text-[var(--text-muted)]">
                                · {p.keyHint}
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-[var(--text-muted)] truncate mt-0.5">
                            模型：{p.models.join("、")}
                          </div>
                          {p.lastTestMessage && (
                            <div
                              className={`text-[11px] mt-0.5 flex items-center gap-1 ${
                                p.lastTestOk
                                  ? "text-[var(--accent-success-text)]"
                                  : "text-[var(--accent-danger-text)]"
                              }`}
                            >
                              {p.lastTestOk && <CheckCircle2 className="w-3 h-3 shrink-0" />}
                              <span className="truncate">{p.lastTestMessage}</span>
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                          <button
                            type="button"
                            onClick={() => setEditingProvider(p)}
                            className="btn-secondary h-8 px-2 text-[11px]"
                            title="编辑地址、模型或密钥"
                          >
                            <Pencil className="w-3 h-3" />
                            <span>编辑</span>
                          </button>
                          <button
                            type="button"
                            disabled={fetching}
                            onClick={() => void fetchProviderModels(p.id)}
                            className="btn-secondary h-8 px-2 text-[11px]"
                            title="自动刷新远端可用模型列表"
                          >
                            <RefreshCw className={`w-3 h-3 ${fetching ? "animate-spin" : ""}`} />
                            <span>{fetching ? "刷新中" : "刷新模型"}</span>
                          </button>
                          <button
                            type="button"
                            disabled={testing}
                            onClick={() => void testProvider(p.id)}
                            className="btn-secondary h-8 px-2.5 text-[11px]"
                          >
                            {testing ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <PlugZap className="w-3 h-3 text-[var(--accent-primary-text)]" />
                            )}
                            <span>{testing ? "检测中…" : "检测连通"}</span>
                          </button>
                          <ConfirmInlineAction
                            confirmLabel="确认移除"
                            title="删除该配置"
                            onConfirm={() => {
                              if (editingProvider?.id === p.id) setEditingProvider(null);
                              return deleteProvider(p.id);
                            }}
                            className="p-1.5 rounded-md text-[var(--text-muted)] hover:text-[var(--accent-danger-text)] hover:bg-[var(--accent-danger-soft)] cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </ConfirmInlineAction>
                        </div>
                        {isVideoOnlyProvider(p) && p.hasSecret && <GoogleLabelCheck key={p.updatedAt} providerId={p.id} />}
                        <p className="text-xs w-full">目录确认 {p.models.filter(id => p.catalogModels?.includes(id)).length} 项 · 手填或推荐待核 {p.models.filter(id => !p.catalogModels?.includes(id)).length} 项 · 目录不代表生成实测</p>
                        {p.catalogCheckedAt && <p className="text-xs">上次核对 {new Date(p.catalogCheckedAt).toLocaleString("zh-CN")} {p.catalogError}</p>}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>}

            {panel === "routes" &&
            <section className="flex flex-col gap-2.5">
              <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
                只列出已连接且支持该任务的模型。ChatGPT 会员登录可用于文字创作，生图工具未开放。
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                {TASKS.map(({ key, label, fallback }) => {
                  const cur = snapshot.routing[key];
                  const curVal = routeId(cur);
                  const capOptions = routeOptionsFor(snapshot, key);
                  const hasCur = !curVal || capOptions.some((o) => o.value === curVal);
                  return (
                    <div key={key} className="flex flex-col gap-1 min-w-0">
                      <label htmlFor={`route-${key}`} className="text-[11px] text-[var(--text-muted)]">{label}</label>
                      {!cur && capOptions.length === 0 ? (
                        <span className="text-xs text-[var(--text-secondary)] py-2">{fallback} · 没有已连接的生成服务</span>
                      ) : <select id={`route-${key}`}
                        className="input-field h-9 text-[12px]"
                        value={curVal}
                        onChange={(e) => handleRouteChange(key, e.target.value)}
                      >
                        <option value="">{fallback}</option>
                        {!hasCur && cur && (
                          <option value={curVal}>
                            已失效通道 · {cur.modelId}（请重选）
                          </option>
                        )}
                        {capOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>}
                      {cur && <span className="text-xs text-[var(--text-secondary)]">{taskAvailability(snapshot, key).reason}</span>}
                      {key === "video" && taskAvailability(snapshot, key).available && <span className="text-xs">参考视频 {inspectActiveVideoRefSupport(snapshot).supportsDirectRefVideo ? "可传" : "未开放"} · 首尾双图 {inspectActiveVideoRefSupport(snapshot).supportsFirstLast ? "可传" : "未开放"} · 以单镜检查为准</span>}
                    </div>
                  );
                })}
              </div>
              <button type="button" className="btn-secondary self-start" onClick={() => changePanel("providers")}>管理服务连接</button>
            </section>}

            {panel === "accounts" &&
            <section className="flex flex-col gap-2.5">
              <div className="text-[12px] font-semibold text-[var(--text-secondary)] flex items-center gap-1.5">
                <Globe className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
                <span>网页会员账号登录（可选 · 通过系统浏览器安全授权）</span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {snapshot.oauthAccounts.map((acc) => {
                  const vaultBlocked = !snapshot.vaultAvailable;
                  const connected = !vaultBlocked && acc.status === "connected";
                  const busy = oauthBusyId === acc.providerId;
                  const oauthError = oauthErrorByProvider[acc.providerId];
                  if (acc.providerId === "grok-web") return <div key={acc.providerId} className="p-3 text-xs">
                    Grok 官方登录待核准。旧授权仅可找回已受理任务，请使用独立计费的 xAI API 或暂不连接。
                    {acc.status !== "disconnected" && <ConfirmInlineAction confirmLabel="确认退出" title="退出后无法继续通过原授权查单" onConfirm={() => disconnectOAuth(acc.providerId)}>退出旧授权</ConfirmInlineAction>}
                  </div>;
                  return (
                    <div
                      key={acc.providerId}
                      data-testid={`oauth-card-${acc.providerId}`}
                      className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3.5 flex flex-col gap-2"
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex items-baseline gap-1.5 flex-wrap">
                            <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                              {acc.displayName}
                            </span>
                            <span
                              data-testid={`oauth-status-${acc.providerId}`}
                              className={`text-[11px] ${
                                vaultBlocked
                                  ? "text-[var(--accent-danger-text)] font-medium"
                                  : connected
                                    ? "text-[var(--accent-success-text)] font-medium"
                                    : acc.status === "expired"
                                      ? "text-[var(--accent-amber-text)] font-medium"
                                      : "text-[var(--text-muted)]"
                              }`}
                            >
                              ·{" "}
                              {vaultBlocked
                                ? "未登录／本机无法安全保存凭证"
                                : connected
                                  ? "已登录"
                                  : acc.status === "expired"
                                    ? "已过期"
                                    : "未登录"}
                            </span>
                          </div>
                          <div className="text-[11px] text-[var(--text-muted)] mt-0.5 truncate">
                            {vaultBlocked
                              ? "系统加密凭据库不可用（Linux 需 gnome-keyring / kwallet，云端不支持明文保存）"
                              : acc.accountLabel || "使用系统浏览器安全登录，凭据仅存本机"}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {connected && (
                            <button type="button" className="btn-secondary h-8 px-2 text-[11px]" data-testid="refresh-chatgpt-models" onClick={async () => {
                              if (await refreshOAuthDirectory(acc.providerId)) useStudioStore.getState().showToast("已更新账号目录");
                            }}>刷新目录</button>
                          )}
                          {connected ? (
                            <ConfirmInlineAction
                              confirmLabel="确认退出"
                              title="断开账号授权"
                              onConfirm={() => disconnectOAuth(acc.providerId)}
                              className="btn-secondary h-8 px-2.5 text-[11px]"
                            >
                              <LogOut className="w-3 h-3" />
                              <span>退出</span>
                            </ConfirmInlineAction>
                          ) : (
                            <button
                              type="button"
                              disabled={busy || vaultBlocked}
                              data-testid={`oauth-login-btn-${acc.providerId}`}
                              onClick={() => void startOAuthLogin(acc.providerId)}
                              className="btn-primary h-8 px-2.5 text-[11px]"
                            >
                              {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <LogIn className="w-3 h-3" />}
                              <span>{busy ? "等待授权…" : "登录"}</span>
                            </button>
                          )}
                        </div>
                      </div>
                      {(vaultBlocked || oauthError) && (
                        <div
                          role="alert"
                          data-testid={`oauth-error-${acc.providerId}`}
                          className="rounded-lg px-2.5 py-1.5 bg-[var(--accent-danger-soft)] border border-[var(--accent-danger-border)] text-[11px] text-[var(--accent-danger-ink)] leading-snug"
                        >
                          {oauthError ||
                            acc.note ||
                            "未登录／本机无法安全保存凭证：系统加密凭据库不可用，已拒绝明文保存账号会话。"}
                        </div>
                      )}

                    </div>
                  );
                })}
              </div>
            </section>}
          </div>
        </>
      )}
    </ModalShell>
  );
}
