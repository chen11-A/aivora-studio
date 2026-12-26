import { captureWorkspaceReply } from "../store/studio-session";
import { useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, FileCode2, FileDiff, Globe2, MessageSquarePlus, X } from "lucide-react";
import type { Shot } from "../../shared/types/domain";
import type { FcpxmlSrtFallbackResult, JianyingInspectResult } from "../../shared/types/jianying-roundtrip";
import { getDesktopClient } from "../lib/desktop-client";
import { flushPendingSaves, useStudioStore } from "../store/useStudioStore";
import { DrawerShell } from "./ui/OverlayShell";

import { RoundtripTools, type FeedbackAnchor } from "./RoundtripTools";
export type { FeedbackAnchor, ShotFeedbackState } from "./RoundtripTools";

export type JianyingDegradationState = {
  encryptedBlocked: boolean;
  canApplyPlaintext: boolean;
  showFcpxmlFallback: boolean;
  bannerTone: "none" | "info" | "warning";
  bannerMessage: string;
};

/**
 * Resolves Jianying v5.9 plaintext apply vs v6.0+ encrypted draft auto-degradation
 * to FCPXML + SRT fallback.
 */
export function resolveJianyingDegradationState(
  inspect: JianyingInspectResult | null,
): JianyingDegradationState {
  if (!inspect) {
    return {
      encryptedBlocked: false,
      canApplyPlaintext: false,
      showFcpxmlFallback: false,
      bannerTone: "none",
      bannerMessage: "",
    };
  }

  const isEncrypted =
    inspect.encryptedDetected ||
    inspect.versionKind === "encrypted_v6_or_later" ||
    inspect.fallbackSuggested === "fcpxml_srt";

  if (isEncrypted) {
    return {
      encryptedBlocked: true,
      canApplyPlaintext: false,
      showFcpxmlFallback: true,
      bannerTone: "warning",
      bannerMessage:
        inspect.warningMessage ||
        "检测到剪映 >= 6.0 加密草稿（draft_content.json 已加密），禁止直接写回；请改用 FCPXML + SRT 通用轨道回退。",
    };
  }

  if (inspect.ok && inspect.versionKind === "plaintext_v5_or_earlier") {
    return {
      encryptedBlocked: false,
      canApplyPlaintext: true,
      showFcpxmlFallback: false,
      bannerTone: "info",
      bannerMessage: `检测到剪映 <= 5.9 明文草稿，已匹配 ${inspect.matchedShots} 镜，可直接核对差异并安全回写。`,
    };
  }

  return {
    encryptedBlocked: false,
    canApplyPlaintext: inspect.ok,
    showFcpxmlFallback: !inspect.ok,
    bannerTone: inspect.ok ? "info" : "warning",
    bannerMessage: inspect.message,
  };
}

type RoundtripTab = "jianying" | "qc_export" | "feedback";

export function JianyingRoundtripPanel(props: {
  anchor?: FeedbackAnchor | null;
  projectId: string;
  episodeId: string;
  shots?: Shot[];
  activeShotId?: string | null;
  initialTab?: RoundtripTab;
}) {
  const reply = captureWorkspaceReply();
  const { projectId, episodeId, shots = [], activeShotId = null, initialTab = "jianying" } = props;
  const showToast = useStudioStore((s) => s.showToast);

  const [tab, setTab] = useState<RoundtripTab>(initialTab);

  // Jianying Roundtrip State
  const [draftDir, setDraftDir] = useState("");
  const [inspectResult, setInspectResult] = useState<JianyingInspectResult | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [applying, setApplying] = useState(false);
  const [range, setRange] = useState({ start: "", end: "" });
  const [exportingFallback, setExportingFallback] = useState(false);
  const [fallbackResult, setFallbackResult] = useState<FcpxmlSrtFallbackResult | null>(null);
  const [applyTiming, setApplyTiming] = useState(true);
  const [applySubtitles, setApplySubtitles] = useState(true);

  const degradation = useMemo(
    () => resolveJianyingDegradationState(inspectResult),
    [inspectResult],
  );

  async function handleInspectJianying() {
    const trimmed = draftDir.trim();
    if (!trimmed) {
      showToast("请输入剪映草稿目录路径后再比对");
      return;
    }
    setInspectResult(null);
    setInspecting(true);
    setFallbackResult(null);
    try {
      if (!await flushPendingSaves() || !reply.active()) return showToast("请先保存修改，再对比草稿。");
      const res = await getDesktopClient().inspectJianyingDraftDiff({
        projectId,
        episodeId,
        draftDir: trimmed,
      });
      if (!reply.active()) return;
      setInspectResult(res);
      showToast(res.message);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setInspecting(false);
    }
  }

  async function handleApplyJianying() {
    if (!inspectResult || !degradation.canApplyPlaintext) return;
    setApplying(true);
    try {
      if (!await flushPendingSaves() || !reply.active()) return showToast("请先保存修改，再核对时码。");
      const res = await getDesktopClient().applyJianyingDraftDiff({
        projectId,
        episodeId,
        draftDir: inspectResult.draftDir,
        applyTiming,
        applySubtitles,
        expectedRevision: inspectResult.timelineRevision,
      });
      if (!reply.active()) return;
      setInspectResult(null);
      if (res.workspace) {
        if (!reply.apply(res.workspace)) return;
      }
      showToast(res.message);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  }

  async function handleExportFallback() {
    setExportingFallback(true);
    try {
      if (!await flushPendingSaves() || !reply.active()) return showToast("请先保存修改，再导出交换文件。");
      const enabled = !!(range.start || range.end);
      if (enabled && ![range.start, range.end].every(v => /^\d+(?:\.\d{1,3})?$/.test(v)))
        return showToast("请同时填写起止秒数，最多三位小数。");
      const res = await getDesktopClient().exportFcpxmlSrtFallback({
        ...(enabled ? { clip: { startMs: Math.round(Number(range.start) * 1000), endMs: Math.round(Number(range.end) * 1000) } } : {}),
        projectId,
        episodeId,
      });
      if (!reply.active()) return;
      setFallbackResult(res);
      showToast(res.message);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setExportingFallback(false);
    }
  }


  return (
    <div
      data-testid="jianying-roundtrip-panel"
      className="flex flex-col gap-3.5 text-[12px] text-[var(--text-primary)]"
    >
      {/* Sub-navigation Tabs */}
      <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)]">
        {(
          [
            { id: "jianying", label: "剪映双轨回流", icon: FileDiff },
            { id: "qc_export", label: "出海质检与合规", icon: Globe2 },
            { id: "feedback", label: "镜头批注反馈", icon: MessageSquarePlus },
          ] as const
        ).map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            data-testid={`roundtrip-tab-${id}`}
            onClick={() => setTab(id)}
            className={`aivora-pressable h-8 px-2 rounded-lg text-[11px] font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
              tab === id
                ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm border border-[var(--border-subtle)]"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Icon className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{label}</span>
          </button>
        ))}
      </div>

      {/* Tab 1: Jianying Draft Diff + v5.9 Apply / v6.0+ Encrypted Fallback */}
      {tab === "jianying" && (
        <section
          data-testid="roundtrip-jianying-section"
          className="flex flex-col gap-3"
        >
          <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3.5 flex flex-col gap-2.5">
            <div className="font-semibold text-[var(--text-primary)]">
              剪映草稿目录 Diff 比对（&lt;=5.9 明文直写 / &gt;=6.0 自动降级）
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                data-testid="jianying-draft-dir-input"
                value={draftDir}
                disabled={inspecting || applying}
                onChange={(e) => { setInspectResult(null); setDraftDir(e.target.value); }}
                placeholder="粘贴剪映草稿目录路径（如 D:\\JianyingPro Drafts\\ep1）"
                className="input-field h-8 text-[11px] flex-1"
              />
              <button
                type="button"
                data-testid="jianying-inspect-btn"
                disabled={inspecting || applying}
                onClick={() => void handleInspectJianying()}
                className="btn-primary h-8 px-3 text-[11px] shrink-0"
              >
                {inspecting ? "扫描中…" : "扫描 Diff"}
              </button>
            </div>

            {degradation.bannerTone !== "none" && (
              <div
                data-testid={
                  degradation.encryptedBlocked
                    ? "jianying-encrypted-warning"
                    : "jianying-plaintext-banner"
                }
                className={`rounded-lg border px-3 py-2 text-[11px] flex items-start gap-2 ${
                  degradation.bannerTone === "warning"
                    ? "bg-[var(--accent-amber-soft)] border-[var(--accent-amber-border)] text-[var(--accent-amber-ink)]"
                    : "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--text-primary)]"
                }`}
              >
                {degradation.bannerTone === "warning" ? (
                  <AlertTriangle className="w-4 h-4 text-[var(--accent-amber-text)] shrink-0 mt-0.5" />
                ) : (
                  <CheckCircle2 className="w-4 h-4 text-[var(--accent-primary-text)] shrink-0 mt-0.5" />
                )}
                <span className="leading-snug">{degradation.bannerMessage}</span>
              </div>
            )}

            {inspectResult && (
              <div className="flex flex-col gap-2 pt-1">
                <div className="grid grid-cols-5 gap-1.5 text-[10px] text-center">
                  <div className="rounded bg-[var(--bg-surface)] p-1.5 border border-[var(--border-subtle)]">
                    <div className="text-[var(--text-muted)]">时长变更</div>
                    <div className="font-semibold tabular-nums">
                      {inspectResult.diffSummary.timingChangedCount}
                    </div>
                  </div>
                  <div className="rounded bg-[var(--bg-surface)] p-1.5 border border-[var(--border-subtle)]">
                    <div className="text-[var(--text-muted)]">文案变更</div>
                    <div className="font-semibold tabular-nums">
                      {inspectResult.diffSummary.textChangedCount}
                    </div>
                  </div>
                  <div className="rounded bg-[var(--bg-surface)] p-1.5 border border-[var(--border-subtle)]">
                    <div className="text-[var(--text-muted)]">新增</div>
                    <div className="font-semibold tabular-nums">
                      {inspectResult.diffSummary.addedCount}
                    </div>
                  </div>
                  <div className="rounded bg-[var(--bg-surface)] p-1.5 border border-[var(--border-subtle)]">
                    <div className="text-[var(--text-muted)]">删除</div>
                    <div className="font-semibold tabular-nums">
                      {inspectResult.diffSummary.deletedCount}
                    </div>
                  </div>
                  <div className="rounded bg-[var(--bg-surface)] p-1.5 border border-[var(--border-subtle)]">
                    <div className="text-[var(--text-muted)]">重排</div>
                    <div className="font-semibold tabular-nums">
                      {inspectResult.diffSummary.reorderedCount}
                    </div>
                  </div>
                </div>

                {inspectResult.diffs.length > 0 && (
                  <div className="max-h-40 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-subtle)] text-[11px]">
                    {inspectResult.diffs.map((diff) => (
                      <div key={diff.segmentId} className="px-2.5 py-1.5 flex items-center justify-between gap-2">
                        <div className="min-w-0 truncate">
                          <span className="font-medium">[{diff.trackType}]</span>{" "}
                          <span>{diff.shotId ?? diff.segmentId}</span>
                          {diff.afterText && (
                            <span className="text-[var(--text-muted)] ml-1.5">→ {diff.afterText}</span>
                          )}
                        </div>
                        <span className="px-1.5 py-0.5 rounded bg-[var(--bg-inset)] text-[10px] shrink-0">
                          {diff.changeKind}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {degradation.canApplyPlaintext && (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <div className="flex items-center gap-3 text-[11px] text-[var(--text-secondary)]">
                      <label className="inline-flex items-center gap-1 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={applyTiming}
                          onChange={(e) => setApplyTiming(e.target.checked)}
                        />
                        <span>同步时间裁剪</span>
                      </label>
                      <label className="inline-flex items-center gap-1 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={applySubtitles}
                          onChange={(e) => setApplySubtitles(e.target.checked)}
                        />
                        <span>按成片时码更新整集字幕轨</span>
                      </label>
                    </div>
                    <button
                      type="button"
                      data-testid="jianying-apply-btn"
                      disabled={applying || inspecting || (!applyTiming && !applySubtitles)}
                      onClick={() => void handleApplyJianying()}
                      className="btn-primary h-8 px-3 text-[11px]"
                    >
                      {applying ? "应用中…" : "应用 <=5.9 明文修改"}
                    </button>
                  </div>
                )}
              </div>
            )}

            <label className="flex gap-2 flex-wrap items-center">另附片段 SRT（选填，按片头归零，不含终点）
              {(["start","end"] as const).map(k => <input key={k} className="w-24 bg-transparent border"
                aria-label={k === "start" ? "片段起点秒" : "片段终点秒"} placeholder={k === "start" ? "起点秒" : "终点秒"}
                value={range[k]} disabled={exportingFallback} onChange={e => {
                  setRange({ ...range, [k]: e.target.value.trim() }); setFallbackResult(null);
                }} />)}
            </label>
            {/* FCPXML + SRT Fallback (highlighted on >=6.0 encrypted detection, always available as safe escape hatch) */}
            <div className="pt-2 border-t border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-[var(--text-muted)]">
                FCPXML + SRT 供剪辑参考。溶解按中点硬切，变速、定格、混音和字幕样式请在目标软件复核。
              </span>
              <button
                type="button"
                data-testid="jianying-fcpxml-fallback-btn"
                disabled={exportingFallback}
                onClick={() => void handleExportFallback()}
                className={
                  degradation.showFcpxmlFallback
                    ? "btn-primary h-8 px-3 text-[11px]"
                    : "btn-secondary h-8 px-3 text-[11px]"
                }
              >
                <FileCode2 className="w-3.5 h-3.5" />
                <span>
                  {exportingFallback ? "导出中…" : "导出 FCPXML + SRT 回退工程"}
                </span>
              </button>
            </div>

            {fallbackResult && fallbackResult.ok && (
              <div
                data-testid="fcpxml-fallback-result"
                className="rounded-lg bg-[var(--accent-success-soft)] border border-[var(--accent-success-border)] px-3 py-2 text-[11px] text-[var(--accent-success-ink)]"
              >
                <div>{fallbackResult.message}</div>
                {fallbackResult.fcpxmlPath && (
                  <div className="truncate opacity-90">FCPXML: {fallbackResult.fcpxmlPath}</div>
                )}
                {fallbackResult.clipSrtPath && <div className="break-all">片段 SRT {fallbackResult.clipSrtPath}</div>}
                {fallbackResult.srtPath && (
                  <div className="truncate opacity-90">SRT: {fallbackResult.srtPath}</div>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      <RoundtripTools tab={tab} projectId={projectId} episodeId={episodeId}
        shots={shots} activeShotId={activeShotId} anchor={props.anchor} />
    </div>
  );
}

export function JianyingRoundtripDrawer(props: {
  anchor?: FeedbackAnchor | null;
  open: boolean;
  onClose: () => void;
  projectId: string;
  episodeId: string;
  shots?: Shot[];
  activeShotId?: string | null;
}) {
  const { open, onClose, projectId, episodeId, shots, activeShotId } = props;
  return (
    <DrawerShell
      open={open}
      onClose={onClose}
      ariaLabel="剪映回流与出海质检"
      testId="jianying-roundtrip-drawer"
      widthClass="max-w-[580px]"
    >
      <div className="h-12 px-4 border-b border-[var(--border-subtle)] flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2">
          <FileDiff className="w-4 h-4 text-[var(--accent-primary-text)]" />
          <h2 className="text-[14px] font-semibold text-[var(--text-primary)]">
            剪映双轨回流 · 出海质检 · 镜头批注
          </h2>
        </div>
        <button
          type="button"
          aria-label="关闭"
          onClick={onClose}
          className="aivora-pressable p-1.5 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
      <div className="panel-scroll flex-1 p-4">
        {open && projectId && episodeId && (
          <JianyingRoundtripPanel
            anchor={props.anchor} initialTab={props.anchor !== undefined ? "feedback" : "jianying"}
            projectId={projectId}
            episodeId={episodeId}
            shots={shots}
            activeShotId={activeShotId}
          />
        )}
      </div>
    </DrawerShell>
  );
}
