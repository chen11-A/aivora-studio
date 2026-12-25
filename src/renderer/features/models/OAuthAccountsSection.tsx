import { useEffect, useState } from "react";
import {
  Check,
  Globe,
  Loader2,
  LogIn,
  LogOut,
  Pencil,
  RefreshCw,
} from "lucide-react";
import type { ModelCenterSnapshot, OAuthProviderId } from "@shared/types/provider";
import { CollapsibleRegion } from "../../components/ui/CollapsibleRegion";
import { ConfirmInlineAction } from "../../components/ui/ConfirmInlineAction";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";

export function OAuthAccountsSection(props: {
  snapshot: ModelCenterSnapshot;
  open: boolean;
}) {
  const { snapshot, open } = props;
  const oauthBusyId = useAiGenerationStore((s) => s.oauthBusyId);
  const fetchingOAuthId = useAiGenerationStore((s) => s.fetchingOAuthId);
  const oauthErrorByProvider = useAiGenerationStore((s) => s.oauthErrorByProvider);
  const startOAuthLogin = useAiGenerationStore((s) => s.startOAuthLogin);
  const disconnectOAuth = useAiGenerationStore((s) => s.disconnectOAuth);
  const updateOAuthModels = useAiGenerationStore((s) => s.updateOAuthModels);
  const fetchOAuthModels = useAiGenerationStore((s) => s.fetchOAuthModels);

  const [editingOAuthId, setEditingOAuthId] = useState<OAuthProviderId | null>(null);
  const [oauthModelsDraft, setOauthModelsDraft] = useState("");

  useEffect(() => {
    if (!open) setEditingOAuthId(null);
  }, [open]);

  async function handleSaveOAuthModels(providerId: OAuthProviderId) {
    const models = oauthModelsDraft
      .split(/[,，\n]/)
      .map((m) => m.trim())
      .filter(Boolean);
    await updateOAuthModels(providerId, models);
    setEditingOAuthId(null);
  }

  async function handleRefreshOAuthModels(providerId: OAuthProviderId) {
    const models = await fetchOAuthModels(providerId);
    if (models && editingOAuthId === providerId) {
      setOauthModelsDraft(models.join(", "));
    }
  }

  return (
    <section className="flex flex-col gap-2.5">
      <div className="text-[12px] font-semibold text-[var(--text-secondary)] flex items-center gap-1.5">
        <Globe className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
        <span>网页会员账号登录（可选 · 通过系统浏览器安全授权，登录后自动读取可用模型）</span>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {snapshot.oauthAccounts.map((acc) => {
          const vaultBlocked = !snapshot.vaultAvailable;
          const connected = !vaultBlocked && acc.status === "connected";
          const busy = oauthBusyId === acc.providerId;
          const refreshing = fetchingOAuthId === acc.providerId;
          const oauthError = oauthErrorByProvider[acc.providerId];
          const isEditingModels = editingOAuthId === acc.providerId;
          return (
            <div
              key={acc.providerId}
              data-testid={`oauth-card-${acc.providerId}`}
              className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3.5 flex flex-col gap-2"
            >
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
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
                  {acc.models.length > 0 && (
                    <div
                      data-testid={`oauth-models-summary-${acc.providerId}`}
                      className="text-[11px] text-[var(--text-muted)] truncate mt-0.5"
                      title={acc.models.join(", ")}
                    >
                      模型：{acc.models.join("、")}
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                  {connected && (
                    <button
                      type="button"
                      disabled={refreshing}
                      data-testid={`oauth-refresh-models-${acc.providerId}`}
                      onClick={() => void handleRefreshOAuthModels(acc.providerId)}
                      className="btn-secondary h-8 px-2 text-[11px]"
                      title="从官方接口自动读取该会员账号当前可用的模型列表"
                    >
                      <RefreshCw className={`w-3 h-3 ${refreshing ? "animate-spin" : ""}`} />
                      <span>{refreshing ? "读取中" : "刷新模型"}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setEditingOAuthId(isEditingModels ? null : acc.providerId);
                      setOauthModelsDraft(acc.models.join(", "));
                    }}
                    className="btn-secondary h-8 px-2 text-[11px]"
                    title="手动补充或调整该账号可用模型"
                  >
                    <Pencil className="w-3 h-3" />
                    <span>模型</span>
                  </button>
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
                      disabled={busy}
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
              <CollapsibleRegion open={isEditingModels}>
                <div className="flex items-center gap-1.5 pt-2 border-t border-[var(--border-subtle)]">
                  <input
                    className="input-field h-7 px-2 text-[11px] flex-1"
                    placeholder="逗号分隔，如：gpt-6.2-sol, gpt-6-luna"
                    value={oauthModelsDraft}
                    onChange={(e) => setOauthModelsDraft(e.target.value)}
                  />
                  <button
                    type="button"
                    onClick={() => void handleSaveOAuthModels(acc.providerId)}
                    className="aivora-pressable h-7 px-2.5 rounded-md bg-[var(--accent-primary)] text-white text-[11px] flex items-center gap-1 cursor-pointer"
                  >
                    <Check className="w-3 h-3" />
                    <span>保存</span>
                  </button>
                </div>
              </CollapsibleRegion>
            </div>
          );
        })}
      </div>
    </section>
  );
}
