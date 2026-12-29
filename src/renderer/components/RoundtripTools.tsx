import { FrameAnnotationCanvas } from "../features/editor/FrameAnnotationCanvas";
import { useFeedbackDraft } from "../lib/feedback-draft";
import { previewTimelineSnapshotKey } from "@shared/preview-timeline";
import type { DirectorFeedbackNote } from "@shared/director-assistant-context";
import { DirectorAssistantPanel } from "../features/script/DirectorAssistantPanel";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Cpu, RefreshCw, Save, Shield, Volume2 } from "lucide-react";
import type { Shot } from "../../shared/types/domain";
import type { EpisodeQcReport } from "../../shared/types/jianying-roundtrip";
import type { ProjectExportOptions, ProjectExportOptionsRecord } from "../../shared/types/project-export-options";
import { getDesktopClient } from "../lib/desktop-client";
import { ShotReworkImpactCard } from "./ShotReworkImpactCard";
import { useStudioStore } from "../store/useStudioStore";

export type ShotFeedbackState = {
  items: Array<DirectorFeedbackNote & { shotId: string; createdAt: string; authorRole?: string }>;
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

export function RoundtripTools(props: {
  // undefined means an unanchored note; null means a timeline selection awaiting a verified snapshot.
  anchor?: FeedbackAnchor | null;
  projectId: string;
  episodeId: string;
  shots: Shot[];
  activeShotId: string | null;
  tab: RoundtripTab;
}) {
  const { projectId, episodeId, shots, activeShotId, tab } = props;
  const showToast = useStudioStore(s => s.showToast);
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
  const [handoff, setHandoff] = useState<string>();
  const version = useMemo(() => props.anchor === undefined && workspace?.project.id === projectId
    ? previewTimelineSnapshotKey(workspace, episodeId) : props.anchor, [props.anchor, workspace, projectId, episodeId]);
  const { draft, key, setDraft, clearSaved, changed } = useFeedbackDraft(projectId, episodeId, selectedShotId, version);
  const { text: feedbackNote, marks: annotations } = draft;
  const currentKey = useRef(key);
  currentKey.current = key;
  const frame = workspace?.takes.find(t => t.id === props.anchor?.expectedTakeId && t.shotId === selectedShotId);
  const pending = props.anchor === null || (props.anchor !== undefined && selectedShotId !== activeShotId);
  const inFlight = useRef(false);
  const [savingFeedback, setSavingFeedback] = useState(false);

  const loadId = useRef(0);
  useEffect(() => { setSelectedShotId(defaultShotId); }, [defaultShotId, projectId, episodeId]);
  useEffect(() => {
    setHandoff(undefined);
    setFeedbackState({ items: [], aiTurns: [] });
  }, [selectedShotId, projectId, episodeId]);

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
      if (requestId === loadId.current) setFeedbackState(previous => ({ ...previous, aiTurns: [] }));
    }
  }, [projectId, selectedShotId]);

  useEffect(() => {
    void loadExportOptions();
  }, [loadExportOptions]);

  useEffect(() => {
    if (tab !== "feedback") return;
    setFeedbackState(previous => ({ ...previous, aiTurns: [] }));
    void loadShotFeedback();
    return () => { loadId.current++; };
  }, [loadShotFeedback, tab, workspace]);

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

  async function handleSaveFeedback(prepare = false) {
    if (pending || changed || inFlight.current || !shots.some(s => s.id === selectedShotId && s.episodeId === episodeId)) return;
    const trimmed = feedbackNote.trim();
    if (!selectedShotId) {
      showToast("请先选择一个镜头再提交批注");
      return;
    }
    if (!trimmed) {
      showToast("请输入镜头修改批注内容");
      return;
    }
    inFlight.current = true;
    setSavingFeedback(true);
    try {
      const res = await getDesktopClient().saveShotFeedback({
        projectId,
        episodeId,
        shotId: selectedShotId,
        note: trimmed,
        ...(annotations.length ? { annotations } : {}),
        ...(props.anchor && selectedShotId === activeShotId ? { anchor: props.anchor } : {}),
      });
      if (res.ok) clearSaved();
      if (currentKey.current !== key) return;
      if (res.ok) {
        showToast(prepare ? "已保存，等待你核对提问范围。尚未发送。" : "已保存镜头审片批注");
        await loadShotFeedback();
        if (prepare && currentKey.current === key) setHandoff(res.id);
      } else {
        showToast("保存镜头批注失败");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showToast(message.replace(/^Error invoking remote method .*?: Error: /, ""));
    } finally {
      inFlight.current = false;
      setSavingFeedback(false);
    }
  }
  return <>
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
              disabled={savingFeedback || props.anchor !== undefined}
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

          {!savingFeedback && !pending && !changed && props.anchor && workspace?.project.id === projectId && frame && <FrameAnnotationCanvas
            key={JSON.stringify([frame.id, props.anchor.sourceTimeSec])} aspectRatio={workspace.project.aspectRatio} annotations={annotations}
            onChange={next => setDraft(feedbackNote, next)}
            videoSec={frame.kind === "video" ? props.anchor.sourceTimeSec : undefined}
            previewImageUrl={getDesktopClient().mediaUrl(projectId, frame.mediaPath)} />}
          {!pending && workspace?.project.id === projectId && shots.some(s => s.id === selectedShotId && s.episodeId === episodeId) && (
            <ShotReworkImpactCard workspace={workspace} shotId={selectedShotId} />
          )}
          <div className="flex flex-col gap-1.5">
            <textarea
              disabled={savingFeedback || changed || pending} maxLength={4000}
              data-testid="feedback-note-input"
              value={feedbackNote}
              onChange={e => setDraft(e.target.value, annotations)}
              onKeyDown={e => {
                if (e.key !== "Enter" || e.altKey || (!e.ctrlKey && !e.metaKey) || e.nativeEvent.isComposing || e.repeat || e.defaultPrevented) return;
                e.preventDefault();
                e.stopPropagation();
                void handleSaveFeedback(e.shiftKey);
              }}
              placeholder="输入针对当前镜头的修改批注（例如：台词第 2 秒处需要人物转身，请加强近景表情）"
              className="input-field resize-none h-20 text-[11px]"
            />
            {pending && <p role="status">等待当前镜头时间轴同步。若镜头已移除，请重新选镜。</p>}
            {changed && !pending && <button type="button" className="btn-secondary" data-testid="feedback-reanchor"
              onClick={() => setDraft(feedbackNote, [], true)}>
              时间或版本已变化，确认保留文字、清除旧圈注并绑定当前选择
            </button>}
            <button
              type="button"
              data-testid="feedback-save-btn"
              disabled={savingFeedback || !selectedShotId || pending || changed}
              onClick={() => void handleSaveFeedback()}
              className="btn-primary h-8 px-3 text-[11px] self-end"
            >
              {savingFeedback ? "提交中…" : "保存镜头批注"}
            </button>
            <button type="button" data-testid="feedback-prepare" className="btn-secondary text-xs"
              disabled={savingFeedback || !selectedShotId || pending || changed || !feedbackNote.trim()}
              onClick={() => void handleSaveFeedback(true)}>保存并带入本镜问答（不发送）</button>
            <p>Ctrl + Enter 保存，加 Shift 同时带入问答。草稿仅在本次打开作品期间保留。</p>
          </div>

          <div className="pt-2 border-t border-[var(--border-subtle)] flex flex-col gap-2">
            <div className="text-[11px] font-medium text-[var(--text-secondary)]">
              历史批注（{feedbackState.items.length}）
            </div>
            {workspace?.project.id === projectId && selectedShotId && (
              <DirectorAssistantPanel key={key} workspace={workspace}
                initialFeedback={feedbackState.items.find(n => n.id === handoff && n.shotId === selectedShotId)}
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
                    <button type="button" className="btn-secondary text-xs" disabled={pending || savingFeedback}
                      onClick={() => setHandoff(item.id)}>
                      带入本镜问答{item.annotations?.length ? " · " + item.annotations.length + " 处圈注" : ""}
                    </button>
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
                      状态：{turn.acceptedAt ? "已采纳" : "未采纳"} · {turn.createdAt}
                    </div>
                    <div className="mt-0.5">{turn.suggestion}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      )}
  </>;
}
