import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  X,
} from "lucide-react";
import type {
  InterruptedDirectorScene,
  ResolveInterruptedDirectorScene,
} from "../../shared/types/director-recovery";
import { getDesktopClient } from "../lib/desktop-client";
import { useStudioStore } from "../store/useStudioStore";
import { ModalShell } from "./ui/OverlayShell";

export type DirectorChargeOutcome = "no_charge" | "paid" | "unknown";

export type DirectorRecoveryFormState = {
  chargeOutcome: DirectorChargeOutcome;
  providerReviewed: boolean;
  confirmedNoCharge: boolean;
  confirmedAdditionalCharge: boolean;
  understandsRetryRisk: boolean;
};

export function createDefaultDirectorRecoveryForm(): DirectorRecoveryFormState {
  return {
    chargeOutcome: "no_charge",
    providerReviewed: false,
    confirmedNoCharge: false,
    confirmedAdditionalCharge: false,
    understandsRetryRisk: false,
  };
}

export function validateAndBuildDirectorResolution(params: {
  projectId: string;
  episodeId: string;
  scene: InterruptedDirectorScene;
  form: DirectorRecoveryFormState;
}):
  | { ok: true; payload: ResolveInterruptedDirectorScene }
  | { ok: false; error: string } {
  const { projectId, episodeId, scene, form } = params;
  if (!scene.active) {
    return { ok: false, error: "该中断记录已解除阻塞，无需重复处理。" };
  }
  if (!form.providerReviewed) {
    return { ok: false, error: "请先在服务商后台核实该笔拆镜请求是否已受理。" };
  }
  if (!form.understandsRetryRisk) {
    return { ok: false, error: "请确认已了解重复发起拆镜的计费风险。" };
  }
  if (form.chargeOutcome === "no_charge" && !form.confirmedNoCharge) {
    return { ok: false, error: "选择「确认未扣费」时，请勾选未产生扣费确认项。" };
  }
  if (
    (form.chargeOutcome === "paid" || form.chargeOutcome === "unknown") &&
    !form.confirmedAdditionalCharge
  ) {
    return {
      ok: false,
      error: "选择「已扣费」或「扣费状态未知」时，请确认知晓恢复后重跑可能带来额外费用。",
    };
  }

  return {
    ok: true,
    payload: {
      projectId,
      episodeId,
      inputDigest: scene.inputDigest,
      expectedCreatedAt: scene.createdAt,
      providerReviewed: form.providerReviewed,
      confirmedNoCharge: form.chargeOutcome === "no_charge" && form.confirmedNoCharge,
      understandsRetryRisk: form.understandsRetryRisk,
      chargeOutcome: form.chargeOutcome,
      confirmedAdditionalCharge:
        form.chargeOutcome !== "no_charge" && form.confirmedAdditionalCharge,
      expectedLedgerSnapshot: scene.ledgerSnapshot,
    },
  };
}

function fmtUsdOrDash(cents: number | null): string {
  if (cents == null || !Number.isFinite(cents)) return "—";
  return `$${(cents / 100).toFixed(2)}`;
}

export function DirectorRecoveryModal(props: {
  open: boolean;
  onClose: () => void;
  projectId: string;
  episodeId: string;
  onResolved?: () => void;
}) {
  const { open, onClose, projectId, episodeId, onResolved } = props;
  const showToast = useStudioStore((s) => s.showToast);

  const [scenes, setScenes] = useState<InterruptedDirectorScene[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [resolvingDigest, setResolvingDigest] = useState<string | null>(null);
  const [forms, setForms] = useState<Record<string, DirectorRecoveryFormState>>({});

  const reqSeq = useRef(0);

  const loadScenes = useCallback(async () => {
    if (!projectId || !episodeId) return;
    const seq = ++reqSeq.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const list = await getDesktopClient().listInterruptedDirectorScenes({
        projectId,
        episodeId,
      });
      if (seq !== reqSeq.current) return;
      setScenes(list);
    } catch (err) {
      if (seq === reqSeq.current) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [projectId, episodeId]);

  useEffect(() => {
    if (open) void loadScenes();
  }, [open, loadScenes]);

  function getForm(digest: string): DirectorRecoveryFormState {
    return forms[digest] ?? createDefaultDirectorRecoveryForm();
  }

  function updateForm(digest: string, patch: Partial<DirectorRecoveryFormState>) {
    setForms((prev) => ({
      ...prev,
      [digest]: { ...(prev[digest] ?? createDefaultDirectorRecoveryForm()), ...patch },
    }));
  }

  async function handleResolve(scene: InterruptedDirectorScene) {
    const form = getForm(scene.inputDigest);
    const check = validateAndBuildDirectorResolution({
      projectId,
      episodeId,
      scene,
      form,
    });
    if (!check.ok) {
      showToast(check.error);
      return;
    }

    setResolvingDigest(scene.inputDigest);
    try {
      const res = await getDesktopClient().resolveInterruptedDirectorScene(check.payload);
      showToast(res.message);
      if (res.ok) {
        onResolved?.();
        await loadScenes();
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setResolvingDigest(null);
    }
  }

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel="导演拆镜中断恢复中心"
      testId="director-recovery-modal"
      maxWidthClass="max-w-[640px]"
      className="p-5 flex flex-col gap-4 max-h-[85vh]"
    >
      <div className="flex items-start justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2">
          <div className="w-8 h-8 rounded-lg bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] flex items-center justify-center shrink-0">
            <ShieldAlert className="w-4 h-4 text-[var(--accent-amber-text)]" />
          </div>
          <div>
            <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
              导演拆镜中断核查与安全恢复
            </h2>
            <p className="text-[11px] text-[var(--text-secondary)]">
              程序重启或网络断连后，先核实费用状态再决定恢复，防止重复扣费。
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            data-testid="director-recovery-refresh"
            disabled={loading}
            onClick={() => void loadScenes()}
            className="btn-secondary h-7 px-2 text-[11px]"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </button>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="aivora-pressable p-1.5 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="rounded-lg bg-[var(--accent-danger-soft)] border border-[var(--accent-danger-border)] px-3 py-2 text-[11px] text-[var(--accent-danger-ink)]"
        >
          {errorMsg}
        </div>
      )}

      <div className="panel-scroll flex-1 min-h-0 flex flex-col gap-3">
        {scenes.length === 0 ? (
          <div
            data-testid="director-recovery-empty"
            className="py-12 text-center flex flex-col items-center gap-2 text-[12px] text-[var(--text-muted)]"
          >
            <CheckCircle2 className="w-6 h-6 text-[var(--accent-success-text)]" />
            <span>当前分集没有挂起或中断的导演拆镜请求。</span>
          </div>
        ) : (
          scenes.map((scene) => {
            const form = getForm(scene.inputDigest);
            const isResolving = resolvingDigest === scene.inputDigest;
            const validation = validateAndBuildDirectorResolution({
              projectId,
              episodeId,
              scene,
              form,
            });

            return (
              <section
                key={scene.inputDigest}
                data-testid={`interrupted-scene-${scene.inputDigest}`}
                className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3.5 flex flex-col gap-2.5 text-[12px]"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-semibold text-[var(--text-primary)] truncate">
                      {scene.sceneLabel}
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)] tabular-nums">
                      模型：{scene.modelLabel} · 时间：{scene.createdAt}
                    </div>
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0 ${
                      scene.active
                        ? "bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)] border border-[var(--accent-amber-border)]"
                        : "bg-[var(--accent-success-soft)] text-[var(--accent-success-text)]"
                    }`}
                  >
                    {scene.active ? "待人工核实" : "已解除"}
                  </span>
                </div>

                {/* Cost & Dispatch State Telemetry */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2 text-[11px]">
                  <div>
                    <div className="text-[var(--text-muted)]">请求发包状态</div>
                    <div className="font-medium">
                      {scene.dispatched === true
                        ? "已发出远端请求"
                        : scene.dispatched === false
                          ? "未发包即中断"
                          : "发包状态不明"}
                    </div>
                  </div>
                  <div>
                    <div className="text-[var(--text-muted)]">账本状态</div>
                    <div className="font-medium tabular-nums">
                      {scene.ledgerStatus ?? "无关联台账"}
                    </div>
                  </div>
                  <div>
                    <div className="text-[var(--text-muted)]">预估 / 暂挂</div>
                    <div className="font-medium tabular-nums">
                      {fmtUsdOrDash(scene.quotedCents)} / {fmtUsdOrDash(scene.reservedCents)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[var(--text-muted)]">已结 / 声明</div>
                    <div className="font-medium tabular-nums">
                      {fmtUsdOrDash(scene.settledCents)} / {fmtUsdOrDash(scene.declaredCents)}
                    </div>
                  </div>
                </div>

                {scene.active && (
                  <div className="pt-1 flex flex-col gap-2.5 border-t border-[var(--border-subtle)]">
                    <div className="flex flex-col gap-1">
                      <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                        费用状态决策（请根据服务商后台核实结果选择）：
                      </span>
                      <div className="grid grid-cols-3 gap-1.5 text-[11px]">
                        {(
                          [
                            { id: "no_charge", label: "确认未扣费" },
                            { id: "paid", label: "服务商已扣费" },
                            { id: "unknown", label: "状态仍未知" },
                          ] as const
                        ).map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            data-testid={`outcome-${opt.id}-${scene.inputDigest}`}
                            onClick={() =>
                              updateForm(scene.inputDigest, {
                                chargeOutcome: opt.id,
                                confirmedNoCharge: opt.id === "no_charge" ? form.confirmedNoCharge : false,
                                confirmedAdditionalCharge:
                                  opt.id !== "no_charge" ? form.confirmedAdditionalCharge : false,
                              })
                            }
                            className={`aivora-pressable h-8 rounded-lg border font-medium cursor-pointer transition-colors ${
                              form.chargeOutcome === opt.id
                                ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] text-[var(--text-primary)]"
                                : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="flex flex-col gap-1.5 text-[11px] text-[var(--text-secondary)]">
                      <label className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          data-testid={`check-provider-${scene.inputDigest}`}
                          checked={form.providerReviewed}
                          onChange={(e) =>
                            updateForm(scene.inputDigest, {
                              providerReviewed: e.target.checked,
                            })
                          }
                        />
                        <span>我已在服务商控制台核查该时段请求日志与用量</span>
                      </label>

                      {form.chargeOutcome === "no_charge" ? (
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            data-testid={`check-no-charge-${scene.inputDigest}`}
                            checked={form.confirmedNoCharge}
                            onChange={(e) =>
                              updateForm(scene.inputDigest, {
                                confirmedNoCharge: e.target.checked,
                              })
                            }
                          />
                          <span>确认本笔中断请求未产生实际扣费，可安全释放阻塞</span>
                        </label>
                      ) : (
                        <label className="inline-flex items-center gap-1.5 cursor-pointer text-[var(--accent-amber-text)]">
                          <input
                            type="checkbox"
                            data-testid={`check-additional-charge-${scene.inputDigest}`}
                            checked={form.confirmedAdditionalCharge}
                            onChange={(e) =>
                              updateForm(scene.inputDigest, {
                                confirmedAdditionalCharge: e.target.checked,
                              })
                            }
                          />
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                          <span>确认原请求可能已计费，继续重跑将按新调用额外计费</span>
                        </label>
                      )}

                      <label className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          data-testid={`check-retry-risk-${scene.inputDigest}`}
                          checked={form.understandsRetryRisk}
                          onChange={(e) =>
                            updateForm(scene.inputDigest, {
                              understandsRetryRisk: e.target.checked,
                            })
                          }
                        />
                        <span>已知晓核实结果将写入本地审计账本且不可自动回退</span>
                      </label>
                    </div>

                    <div className="flex items-center justify-end pt-1">
                      <button
                        type="button"
                        data-testid={`resolve-scene-btn-${scene.inputDigest}`}
                        disabled={!validation.ok || isResolving}
                        onClick={() => void handleResolve(scene)}
                        className="btn-primary h-8 px-3 text-[11px] disabled:opacity-50"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>{isResolving ? "安全恢复中…" : "安全恢复该分场"}</span>
                      </button>
                    </div>
                  </div>
                )}
              </section>
            );
          })
        )}
      </div>
    </ModalShell>
  );
}
