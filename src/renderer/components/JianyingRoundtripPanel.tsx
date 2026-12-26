import { DirectorAssistantPanel } from "../features/script/DirectorAssistantPanel";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  FileCode2,
  FileDiff,
  Globe2,
  MessageSquarePlus,
  RefreshCw,
  Save,
  Shield,
  Volume2,
  X,
} from "lucide-react";
import type { Shot } from "../../shared/types/domain";
import type {
  EpisodeQcReport,
  FcpxmlSrtFallbackResult,
  JianyingInspectResult,
} from "../../shared/types/jianying-roundtrip";
import type {
  ProjectExportOptions,
  ProjectExportOptionsRecord,
} from "../../shared/types/project-export-options";
import { getDesktopClient } from "../lib/desktop-client";
import { useStudioStore } from "../store/useStudioStore";
import { DrawerShell } from "./ui/OverlayShell";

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

export type ShotFeedbackState = {
  items: Array<{ id: string; shotId: string; createdAt: string; note: string; episodeTimeSec?: number | null; sourceTimeSec?: number | null; authorRole?: string }>;
  aiTurns: Array<{
    id: string;
    feedbackId: string | null;
    status: string;
    suggestion: string;
    acceptedAt: string | null;
    createdAt: string;
  }>;
};

type RoundtripTab = "jianying" | "qc_export" | "feedback";

export type FeedbackAnchor = { episodeTimeSec: number; sourceTimeSec: number; expectedTakeId: string | null; expectedEpisodeDigest: string };

export function JianyingRoundtripPanel(props: {
  anchor?: FeedbackAnchor;
  projectId: string;
  episodeId: string;
  shots?: Shot[];
  activeShotId?: string | null;
  initialTab?: RoundtripTab;
}) {
  const { projectId, episodeId, shots = [], activeShotId = null, initialTab = "jianying" } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const applyIncomingWorkspace = useStudioStore((s) => s.applyIncomingWorkspace);

  const [tab, setTab] = useState<RoundtripTab>(initialTab);

  // Jianying Roundtrip State
  const [draftDir, setDraftDir] = useState("");
  const [inspectResult, setInspectResult] = useState<JianyingInspectResult | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [applying, setApplying] = useState(false);
  const [exportingFallback, setExportingFallback] = useState(false);
  const [fallbackResult, setFallbackResult] = useState<FcpxmlSrtFallbackResult | null>(null);
  const [applyTiming, setApplyTiming] = useState(true);
  const [applySubtitles, setApplySubtitles] = useState(true);

  // Overseas QC State
  const [qcReport, setQcReport] = useState<EpisodeQcReport | null>(null);
  const [runningQc, setRunningQc] = useState(false);

  // Export Compliance Options State
  const [exportRecord, setExportRecord] = useState<ProjectExportOptionsRecord | null>(null);
  const [exportDraft, setExportDraft] = useState<ProjectExportOptions>({
    aigcLabeling: false,
    aigcLabelText: "AI生成",
    autoRoomTone: false,
    encoderPreference: "auto",
  });
  const [savingExportOpts, setSavingExportOpts] = useState(false);

  // Shot Feedback State
  const workspace = useStudioStore((s) => s.workspace);
  const defaultShotId = activeShotId || shots[0]?.id || "";
  const [selectedShotId, setSelectedShotId] = useState(defaultShotId);
  const [feedbackState, setFeedbackState] = useState<ShotFeedbackState>({
    items: [],
    aiTurns: [],
  });
  const [feedbackNote, setFeedbackNote] = useState("");
  const [savingFeedback, setSavingFeedback] = useState(false);

  const loadId = useRef(0);
  useEffect(() => { setSelectedShotId(defaultShotId); }, [defaultShotId, projectId, episodeId]);
  useEffect(() => {
    setFeedbackNote("");
    setFeedbackState({ items: [], aiTurns: [] });
  }, [selectedShotId, projectId]);

  const loadExportOptions = useCallback(async () => {
    if (!projectId) return;
    try {
      const rec = await getDesktopClient().getProjectExportOptions({ projectId });
      setExportRecord(rec);
      setExportDraft(rec.options);
    } catch {
      // ignore in preview fallback if unavailable
    }
  }, [projectId]);

  const loadShotFeedback = useCallback(async () => {
    const requestId = ++loadId.current;
    if (!projectId || !selectedShotId) {
      setFeedbackState({ items: [], aiTurns: [] });
      return;
    }
    try {
      const res = await getDesktopClient().listShotFeedback({
        projectId,
        shotId: selectedShotId,
      });
      if (requestId === loadId.current) setFeedbackState(res);
    } catch {
      // ignore transient error
    }
  }, [projectId, selectedShotId]);

  useEffect(() => {
    void loadExportOptions();
  }, [loadExportOptions]);

  useEffect(() => {
    void loadShotFeedback();
  }, [loadShotFeedback]);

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
    setInspecting(true);
    setFallbackResult(null);
    try {
      const res = await getDesktopClient().inspectJianyingDraftDiff({
        projectId,
        episodeId,
        draftDir: trimmed,
      });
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
      const res = await getDesktopClient().applyJianyingDraftDiff({
        projectId,
        episodeId,
        draftDir: inspectResult.draftDir,
        applyTiming,
        applySubtitles,
        expectedRevision: inspectResult.timelineRevision,
      });
      if (res.workspace) {
        applyIncomingWorkspace(res.workspace);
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
      const res = await getDesktopClient().exportFcpxmlSrtFallback({
        projectId,
        episodeId,
      });
      setFallbackResult(res);
      showToast(res.message);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setExportingFallback(false);
    }
  }

  async function handleRunOverseasQc() {
    setRunningQc(true);
    try {
      const report = await getDesktopClient().runEpisodeOverseasQc({
        projectId,
        episodeId,
      });
      setQcReport(report);
      showToast(report.message);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningQc(false);
    }
  }

  async function handleSaveExportOptions() {
    setSavingExportOpts(true);
    try {
      const saved = await getDesktopClient().saveProjectExportOptions({
        projectId,
        options: exportDraft,
        expectedRevision: exportRecord?.revision,
      });
      setExportRecord(saved);
      setExportDraft(saved.options);
      showToast("已保存导出合规与编码首选项");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingExportOpts(false);
    }
  }

  async function handleSaveFeedback() {
    const trimmed = feedbackNote.trim();
    if (!selectedShotId) {
      showToast("请先选择一个镜头再提交批注");
      return;
    }
    if (!trimmed) {
      showToast("请输入镜头修改批注内容");
      return;
    }
    setSavingFeedback(true);
    try {
      const res = await getDesktopClient().saveShotFeedback({
        projectId,
        episodeId,
        shotId: selectedShotId,
        note: trimmed,
        ...(props.anchor && selectedShotId === activeShotId ? { anchor: props.anchor } : {}),
      });
      if (res.ok) {
        setFeedbackNote("");
        showToast("已保存镜头审片批注");
        await loadShotFeedback();
      } else {
        showToast("保存镜头批注失败");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingFeedback(false);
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
                onChange={(e) => setDraftDir(e.target.value)}
                placeholder="粘贴剪映草稿目录路径（如 D:\\JianyingPro Drafts\\ep1）"
                className="input-field h-8 text-[11px] flex-1"
              />
              <button
                type="button"
                data-testid="jianying-inspect-btn"
                disabled={inspecting}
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
                        <span>同步字幕文案</span>
                      </label>
                    </div>
                    <button
                      type="button"
                      data-testid="jianying-apply-btn"
                      disabled={applying}
                      onClick={() => void handleApplyJianying()}
                      className="btn-primary h-8 px-3 text-[11px]"
                    >
                      {applying ? "应用中…" : "应用 <=5.9 明文修改"}
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* FCPXML + SRT Fallback (highlighted on >=6.0 encrypted detection, always available as safe escape hatch) */}
            <div className="pt-2 border-t border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-[var(--text-muted)]">
                {degradation.showFcpxmlFallback
                  ? "推荐导出 FCPXML + SRT 进行无损跨软件回流："
                  : "通用剪辑软件回流兜底："}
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
                {fallbackResult.srtPath && (
                  <div className="truncate opacity-90">SRT: {fallbackResult.srtPath}</div>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Tab 2: Overseas QC & Project Export Compliance Options */}
      {tab === "qc_export" && (
        <section
          data-testid="roundtrip-qc-export-section"
          className="flex flex-col gap-3"
        >
          {/* Overseas Pre-flight QC */}
          <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3.5 flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="font-semibold">出海剧集质检预检（安全区 / 响度 / 连贯 / 合规）</div>
              <button
                type="button"
                data-testid="run-overseas-qc-btn"
                disabled={runningQc}
                onClick={() => void handleRunOverseasQc()}
                className="btn-primary h-8 px-3 text-[11px]"
              >
                <RefreshCw className={`w-3 h-3 ${runningQc ? "animate-spin" : ""}`} />
                <span>{runningQc ? "质检扫描中…" : "运行出海预检"}</span>
              </button>
            </div>

            {qcReport && (
              <div data-testid="overseas-qc-report" className="flex flex-col gap-2">
                <div className="grid grid-cols-3 gap-2 text-center text-[11px]">
                  <div className="rounded-lg bg-[var(--accent-success-soft)] border border-[var(--accent-success-border)] py-1.5 text-[var(--accent-success-text)] font-semibold tabular-nums">
                    通过 {qcReport.passCount}
                  </div>
                  <div className="rounded-lg bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] py-1.5 text-[var(--accent-amber-text)] font-semibold tabular-nums">
                    警告 {qcReport.warningCount}
                  </div>
                  <div className="rounded-lg bg-[var(--accent-danger-soft)] border border-[var(--accent-danger-border)] py-1.5 text-[var(--accent-danger-text)] font-semibold tabular-nums">
                    阻断 {qcReport.failCount}
                  </div>
                </div>
                <div className="text-[11px] text-[var(--text-secondary)]">{qcReport.message}</div>
                {qcReport.items.length > 0 && (
                  <div className="max-h-40 overflow-y-auto flex flex-col gap-1.5">
                    {qcReport.items.map((item, idx) => (
                      <div
                        key={`${item.code}-${idx}`}
                        className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-2 text-[11px] flex items-start justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <div className="font-medium">
                            {item.shotTitle ? `[${item.shotTitle}] ` : ""}
                            {item.summary}
                          </div>
                          {item.detail && (
                            <div className="text-[var(--text-muted)] text-[10px] mt-0.5">
                              {item.detail}
                            </div>
                          )}
                        </div>
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-semibold shrink-0 ${
                            item.severity === "fail"
                              ? "bg-[var(--accent-danger-soft)] text-[var(--accent-danger-text)]"
                              : item.severity === "warning"
                                ? "bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)]"
                                : "bg-[var(--accent-success-soft)] text-[var(--accent-success-text)]"
                          }`}
                        >
                          {item.severity}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Export Compliance Options */}
          <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3.5 flex flex-col gap-2.5">
            <div className="font-semibold">项目导出合规与编码首选项</div>

            <label className="inline-flex items-center gap-2 cursor-pointer text-[11px]">
              <input
                type="checkbox"
                data-testid="export-opt-aigc-toggle"
                checked={exportDraft.aigcLabeling}
                onChange={(e) =>
                  setExportDraft((prev) => ({ ...prev, aigcLabeling: e.target.checked }))
                }
              />
              <Shield className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
              <span>启用 AIGC 双重合规标识（角标水印 + 容器元数据）</span>
            </label>

            {exportDraft.aigcLabeling && (
              <input
                type="text"
                data-testid="export-opt-aigc-text"
                maxLength={120}
                value={exportDraft.aigcLabelText}
                onChange={(e) =>
                  setExportDraft((prev) => ({ ...prev, aigcLabelText: e.target.value }))
                }
                placeholder="AIGC 标识文本（如：AI生成）"
                className="input-field h-8 text-[11px]"
              />
            )}

            <label className="inline-flex items-center gap-2 cursor-pointer text-[11px]">
              <input
                type="checkbox"
                data-testid="export-opt-roomtone-toggle"
                checked={exportDraft.autoRoomTone}
                onChange={(e) =>
                  setExportDraft((prev) => ({ ...prev, autoRoomTone: e.target.checked }))
                }
              />
              <Volume2 className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
              <span>启用室温底噪连续铺底（防止切镜静音断层）</span>
            </label>

            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
                <Cpu className="w-3.5 h-3.5" />
                <span>编码器首选项</span>
              </span>
              <select
                data-testid="export-opt-encoder-select"
                value={exportDraft.encoderPreference}
                onChange={(e) =>
                  setExportDraft((prev) => ({
                    ...prev,
                    encoderPreference: e.target.value as "auto" | "cpu_only",
                  }))
                }
                className="input-field h-8 text-[11px] w-48"
              >
                <option value="auto">自动探测硬件加速 (auto)</option>
                <option value="cpu_only">仅 CPU 软件编码 (cpu_only)</option>
              </select>
            </div>

            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-[10px] text-[var(--text-muted)] tabular-nums">
                {exportRecord ? `配置版本 r${exportRecord.revision}` : ""}
              </span>
              <button
                type="button"
                data-testid="export-opt-save-btn"
                disabled={savingExportOpts}
                onClick={() => void handleSaveExportOptions()}
                className="btn-primary h-8 px-3 text-[11px]"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{savingExportOpts ? "保存中…" : "保存导出首选项"}</span>
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Tab 3: Shot Feedback Notes & AI Turns */}
      {tab === "feedback" && (
        <section
          data-testid="roundtrip-feedback-section"
          className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3.5 flex flex-col gap-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold">镜头批注与审片修改单
              {props.anchor && <span> · 集内 {props.anchor.episodeTimeSec.toFixed(2)}s · 源片 {props.anchor.sourceTimeSec.toFixed(2)}s</span>}
            </span>
            <select
              disabled={savingFeedback || Boolean(props.anchor)}
              data-testid="feedback-shot-select"
              value={selectedShotId}
              onChange={(e) => setSelectedShotId(e.target.value)}
              className="input-field h-8 text-[11px] max-w-[220px]"
            >
              {shots.length === 0 ? (
                <option value="">当前分集暂无镜头</option>
              ) : (
                shots.map((sh, idx) => (
                  <option key={sh.id} value={sh.id}>
                    #{idx + 1} {sh.title}
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="flex flex-col gap-1.5">
            <textarea
              disabled={savingFeedback}
              data-testid="feedback-note-input"
              value={feedbackNote}
              onChange={(e) => setFeedbackNote(e.target.value)}
              placeholder="输入针对当前镜头的修改批注（例如：台词第 2 秒处需要人物转身，请加强近景表情）"
              className="input-field resize-none h-20 text-[11px]"
            />
            <button
              type="button"
              data-testid="feedback-save-btn"
              disabled={savingFeedback || !selectedShotId}
              onClick={() => void handleSaveFeedback()}
              className="btn-primary h-8 px-3 text-[11px] self-end"
            >
              {savingFeedback ? "提交中…" : "保存镜头批注"}
            </button>
          </div>

          <div className="pt-2 border-t border-[var(--border-subtle)] flex flex-col gap-2">
            <div className="text-[11px] font-medium text-[var(--text-secondary)]">
              历史批注（{feedbackState.items.length}）
            </div>
            {workspace?.project.id === projectId && selectedShotId && (
              <DirectorAssistantPanel key={selectedShotId} workspace={workspace}
                episodeShots={workspace.shots.filter(s => s.id === selectedShotId && s.episodeId === episodeId)}
                notes={feedbackState.items.filter(item => item.shotId === selectedShotId)} />
            )}
            {feedbackState.items.length === 0 ? (
              <div className="text-[11px] text-[var(--text-muted)]">当前镜头暂无批注记录</div>
            ) : (
              <div className="max-h-40 overflow-y-auto flex flex-col gap-1.5">
                {feedbackState.items.map((item) => (
                  <div
                    key={item.id}
                    data-testid={`feedback-item-${item.id}`}
                    className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2 text-[11px]"
                  >
                    <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                      <span>{item.authorRole ?? "导演/审片"}</span>
                      <span>{item.episodeTimeSec != null && "集内 " + item.episodeTimeSec.toFixed(2) + "s · 源片 " + item.sourceTimeSec?.toFixed(2) + "s · "}{item.createdAt}</span>
                    </div>
                    <div className="mt-0.5 text-[var(--text-primary)]">{item.note}</div>
                  </div>
                ))}
              </div>
            )}

            {feedbackState.aiTurns.length > 0 && (
              <div className="flex flex-col gap-1.5 pt-1">
                <div className="text-[11px] font-medium text-[var(--accent-primary-text)]">
                  AI 修订建议（{feedbackState.aiTurns.length}）
                </div>
                {feedbackState.aiTurns.map((turn) => (
                  <div
                    key={turn.id}
                    className="rounded-lg bg-[var(--accent-primary-soft)] border border-[var(--accent-primary-border)] p-2 text-[11px]"
                  >
                    <div className="text-[10px] text-[var(--text-muted)]">
                      状态：{turn.status} · {turn.createdAt}
                    </div>
                    <div className="mt-0.5">{turn.suggestion}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

export function JianyingRoundtripDrawer(props: {
  anchor?: FeedbackAnchor;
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
            anchor={props.anchor} initialTab={props.anchor ? "feedback" : "jianying"}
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
