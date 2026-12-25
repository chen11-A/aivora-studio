import { effectiveEpisodeSubtitleCues } from "@shared/episode-subtitle-track";
import type { ReviewConfirmation } from "@shared/seam-evidence";
import { memo } from "react";
import { AlertTriangle, CheckCircle2, Download, Scissors } from "lucide-react";
import { type resolveShotTrimWindow, type evaluateEpisodeExportReadiness } from "@shared/media-selection";
import { buildSeamVisualReviewUpdate, type SeamContinuityAudit } from "@shared/seam-continuity-audit";
import type { SeamVisualReviewStatus } from "@shared/types/continuity";
import type { Asset, ColorGradePreset, Episode, EpisodeBgmCue, ProjectWorkspace, Shot, Take } from "@shared/types/domain";
import { SlidingSegmentedControl } from "../../components/ui/SlidingSegmentedControl";
import { useStudioStore } from "../../store/useStudioStore";
import { BgmTrackControls } from "./BgmTrackControls";
import { ShotCinematicControls } from "./ShotCinematicControls";
import { ShotOverlayControls } from "./ShotOverlayControls";
import { ShotSeamContinuityCard } from "./ShotSeamContinuityCard";
import { ShotSeamControls } from "./ShotSeamControls";
import { ShotSubtitleReviewBanner } from "./ShotSubtitleReviewBanner";
import { ShotSubtitleTimingControls } from "./ShotSubtitleTimingControls";
import { SoundscapeControls } from "./SoundscapeControls";
import { SubtitleStylePicker } from "./SubtitleStylePicker";
import type { TimelineSegment } from "./useTimelinePlayback";

export type EditorInspectorTab = "video" | "subtitle" | "audio" | "export";

export const EditorInspectorPanel = memo(function EditorInspectorPanel(props: {
  workspace: ProjectWorkspace;
  effectiveEpId: string;
  activeEpisode: Episode | undefined;
  epShotsCount: number;
  activeShotIndex: number;
  currentShot: Shot | null;
  currentTrim: ReturnType<typeof resolveShotTrimWindow> | null;
  currentSpeech: Take | null;
  activeSegmentStartSec: number;
  getOffsetInShotSec: () => number;
  activeEpisodeCueIdx?: number;
  totalSec: number;
  episodeColorGrade: ColorGradePreset;
  effectiveBgmCues: EpisodeBgmCue[];
  bgmAsset: Asset | null;
  musicAssets: Asset[];
  selectedCueId: string | null;
  onSelectCue: (id: string | null) => void;
  trimPulseSeq: number;
  onBumpTrimPulse: () => void;
  readiness: ReturnType<typeof evaluateEpisodeExportReadiness>;
  activeTab: EditorInspectorTab;
  onTabChange: (tab: EditorInspectorTab) => void;
  onUpdateEpisodeSubtitleCues: (cues: NonNullable<Episode["subtitleCues"]>, label?: string) => void;
  seamAudits?: SeamContinuityAudit[];
  focusedSeamIndex?: number | null;
  segments?: TimelineSegment[];
  onPlaySeam?: (cutTimeSec: number, seamIndex: number) => void;
  onOpenSeamContinuation?: (audit: SeamContinuityAudit) => void;
}) {
  const {
    workspace,
    effectiveEpId,
    activeEpisode,
    epShotsCount,
    activeShotIndex,
    currentShot,
    currentTrim,
    currentSpeech,
    activeSegmentStartSec,
    getOffsetInShotSec,
    activeEpisodeCueIdx,
    totalSec,
    episodeColorGrade,
    effectiveBgmCues,
    bgmAsset,
    musicAssets,
    selectedCueId,
    onSelectCue,
    trimPulseSeq,
    onBumpTrimPulse,
    readiness,
    activeTab,
    onTabChange,
    onUpdateEpisodeSubtitleCues,
    seamAudits = [],
    focusedSeamIndex = null,
    segments = [],
    onPlaySeam,
    onOpenSeamContinuation,
  } = props;

  const updateProjectSettings = useStudioStore((s) => s.updateProjectSettings);
  const importProjectBgm = useStudioStore((s) => s.importProjectBgm);
  const clearProjectBgm = useStudioStore((s) => s.clearProjectBgm);
  const jumpToShot = useStudioStore((s) => s.jumpToShot);
  const editShot = useStudioStore((s) => s.editShot);
  const setExportModalOpen = useStudioStore((s) => s.setExportModalOpen);

  const issueCount = readiness.formalBlockingIssues.length;
  const subtitleNeedsReview = currentShot?.subtitleAlignmentStatus === "needs_review";
  const compactStatusLabel = readiness.canFormalExport
    ? "正片已就绪"
    : !readiness.canExport
      ? "缺画面待补"
      : issueCount > 0
        ? `可试片 · 待修 ${issueCount} 项`
        : "可试片导出";

  const targetSeamIndex =
    seamAudits.length === 0
      ? null
      : focusedSeamIndex !== null && focusedSeamIndex >= 0 && focusedSeamIndex < seamAudits.length
        ? focusedSeamIndex
        : Math.min(Math.max(0, activeShotIndex), seamAudits.length - 1);
  const targetSeamAudit = targetSeamIndex !== null ? (seamAudits[targetSeamIndex] ?? null) : null;
  const targetCutTimeSec =
    targetSeamIndex !== null && segments[targetSeamIndex] && segments[targetSeamIndex + 1]
      ? Number(((segments[targetSeamIndex]!.endSec + segments[targetSeamIndex + 1]!.startSec) / 2).toFixed(3))
      : null;

  function handleSetSeamVisualStatus(status: SeamVisualReviewStatus, proof?: ReviewConfirmation) {
    if (!targetSeamAudit) return;
    const patch = buildSeamVisualReviewUpdate(workspace, targetSeamAudit, status, proof);
    if (patch) editShot(patch);
  }

  return (
    <aside className="bg-[var(--bg-surface)] border-l border-[var(--border-subtle)] flex flex-col min-h-0 overflow-hidden">
      <div className="px-3 py-2.5 border-b border-[var(--border-subtle)] flex flex-col gap-2 shrink-0">
        <div
          data-testid="export-readiness-card"
          className={`rounded-xl px-2.5 py-2 border text-[11px] flex flex-col gap-1 ${
            readiness.canFormalExport
              ? "bg-[var(--accent-success-soft)] border-[var(--accent-success-border)] text-[var(--accent-success-ink)]"
              : "bg-[var(--accent-amber-soft)] border-[var(--accent-amber-border)] text-[var(--accent-amber-ink)]"
          }`}
        >
          <div className="flex items-center justify-between gap-2 font-semibold text-[12px]">
            <span className="flex items-center gap-1.5 min-w-0">
              {readiness.canFormalExport ? (
                <CheckCircle2 className="w-3.5 h-3.5 text-[var(--accent-success-text)] shrink-0" />
              ) : (
                <AlertTriangle className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0" />
              )}
              <span className="truncate">{compactStatusLabel}</span>
            </span>
            <button
              type="button"
              data-testid="open-export-modal"
              onClick={() => setExportModalOpen(true)}
              className="btn-primary h-7 px-2.5 text-[11px] shrink-0"
            >
              <Download className="w-3 h-3 shrink-0" />
              <span>导出本集</span>
            </button>
          </div>
          <div className="flex items-center justify-between gap-2 text-[10px] opacity-90 tabular-nums">
            <span className="truncate">
              画面 {readiness.visualReadyCount}/{readiness.totalShots} ·{" "}
              {readiness.subtitleMode === "episode_srt"
                ? `整集 SRT ${readiness.subtitleCount}`
                : `字幕 ${readiness.subtitleCount}`}{" "}
              · 配音 {readiness.speechCount}
            </span>
            {issueCount > 0 && activeTab !== "export" && (
              <button
                type="button"
                data-testid="btn-view-readiness-issues"
                onClick={() => onTabChange("export")}
                className="aivora-pressable shrink-0 font-medium text-[var(--accent-amber-text)] hover:underline cursor-pointer"
              >
                查看待修
              </button>
            )}
          </div>
        </div>

        <SlidingSegmentedControl<EditorInspectorTab>
          ariaLabel="剪辑属性分组"
          size="sm"
          tone="surface"
          fullWidth
          value={activeTab}
          onChange={onTabChange}
          buttonClassName="px-1.5 text-[11px]"
          options={[
            { id: "video", testId: "editor-inspector-tab-video", content: () => <span>画面</span> },
            {
              id: "subtitle",
              testId: "editor-inspector-tab-subtitle",
              content: () => (
                <span className="inline-flex items-center gap-1">
                  <span>字幕</span>
                  {subtitleNeedsReview && <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-amber)]" />}
                </span>
              ),
            },
            { id: "audio", testId: "editor-inspector-tab-audio", content: () => <span>声音</span> },
            {
              id: "export",
              testId: "editor-inspector-tab-export",
              content: () => (
                <span className="inline-flex items-center gap-1">
                  <span>交付</span>
                  {issueCount > 0 && <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-amber)]" />}
                </span>
              ),
            },
          ]}
        />
      </div>

      <div className="panel-scroll flex-1 p-3">
        <div key={activeTab} className="aivora-panel-swap flex flex-col gap-3">
          {activeTab === "video" && (
            <>
              {currentShot && currentTrim ? (
                <div
                  data-testid="editor-shot-trim-card"
                  className="rounded-xl p-2.5 bg-[var(--bg-inset)] border border-[var(--border-subtle)] flex flex-col gap-1.5"
                >
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-[var(--text-secondary)] flex items-center gap-1.5 font-medium truncate">
                      <Scissors className="w-3.5 h-3.5 text-[var(--accent-primary-text)] shrink-0" />
                      <span className="truncate">无损裁切：{currentShot.title}</span>
                    </span>
                    {currentTrim.isTrimmed && (
                      <button
                        type="button"
                        onClick={() => {
                          editShot({ shotId: currentShot.id, trimInSec: 0, trimOutSec: 0 });
                          onBumpTrimPulse();
                        }}
                        className="aivora-pressable text-[10px] text-[var(--accent-primary-text)] hover:underline shrink-0 cursor-pointer"
                      >
                        重置
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-[1fr_1fr_auto] gap-2 items-center text-[11px]">
                    <label className="flex items-center gap-1 min-w-0 text-[var(--text-muted)]">
                      <span className="whitespace-nowrap shrink-0">入点</span>
                      <input
                        type="number"
                        min={0}
                        max={59}
                        step={0.5}
                        value={currentTrim.trimInSec}
                        onChange={(e) => {
                          const nextIn = Math.max(0, Number(e.target.value) || 0);
                          const nextOut =
                            currentTrim.trimOutSec > nextIn + 0.5
                              ? currentTrim.trimOutSec
                              : Number((nextIn + currentTrim.sourceDurationSec).toFixed(2));
                          editShot({ shotId: currentShot.id, trimInSec: nextIn, trimOutSec: nextOut });
                        }}
                        className="w-full min-w-0 h-6 px-1.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)] tabular-nums text-[11px]"
                      />
                    </label>
                    <label className="flex items-center gap-1 min-w-0 text-[var(--text-muted)]">
                      <span className="whitespace-nowrap shrink-0">出点</span>
                      <input
                        type="number"
                        min={0.5}
                        max={60}
                        step={0.5}
                        value={currentTrim.trimOutSec}
                        onChange={(e) => {
                          const rawOut = Math.max(currentTrim.trimInSec + 0.5, Number(e.target.value) || 1);
                          editShot({ shotId: currentShot.id, trimInSec: currentTrim.trimInSec, trimOutSec: rawOut });
                        }}
                        className="w-full min-w-0 h-6 px-1.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)] tabular-nums text-[11px]"
                      />
                    </label>
                    <span
                      key={trimPulseSeq}
                      className={`px-1 rounded text-right font-medium tabular-nums text-[11px] text-[var(--accent-primary-text)] whitespace-nowrap ${
                        trimPulseSeq > 0 ? "aivora-value-pulse" : ""
                      }`}
                    >
                      {currentTrim.effectiveDurationSec}s
                    </span>
                  </div>
                </div>
              ) : (
                <div className="rounded-xl p-3 bg-[var(--bg-inset)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-muted)]">
                  选择左侧镜头以调整裁切、变速、调色与接缝转场。
                </div>
              )}

              {currentShot && (
                <ShotCinematicControls
                  projectId={workspace.project.id}
                  episodeId={effectiveEpId}
                  episodeColorGrade={episodeColorGrade}
                  shot={currentShot}
                  onUpdateShot={(patch) => editShot({ shotId: currentShot.id, ...patch })}
                />
              )}

              {targetSeamAudit && (
                <ShotSeamContinuityCard
                  key={JSON.stringify([workspace.project.id, targetSeamAudit.prevShotId, targetSeamAudit.nextShotId, targetSeamAudit.evidence?.digest])}
                  projectId={workspace.project.id}
                  episodeId={effectiveEpId}
                  audit={targetSeamAudit}
                  cutTimeSec={targetCutTimeSec}
                  candidateCount={workspace.shots.find((s) => s.id === targetSeamAudit.nextShotId)?.performanceSheet?.seamContinuations?.length ?? 0}
                  onPlaySeam={() => {
                    if (targetCutTimeSec !== null && targetSeamIndex !== null) {
                      onPlaySeam?.(targetCutTimeSec, targetSeamIndex);
                    }
                  }}
                  onSetVisualStatus={handleSetSeamVisualStatus}
                  onOpenContinuation={onOpenSeamContinuation ? () => onOpenSeamContinuation(targetSeamAudit) : undefined}
                />
              )}

              {currentShot && (
                <ShotSeamControls
                  shot={currentShot}
                  isLastShot={activeShotIndex >= epShotsCount - 1}
                  onUpdate={(patch) => editShot({ shotId: currentShot.id, ...patch })}
                />
              )}
            </>
          )}

          {activeTab === "subtitle" && (
            <>
              <ShotSubtitleReviewBanner
                shot={currentShot}
                onConfirm={(subtitle) => {
                  if (currentShot) editShot({ shotId: currentShot.id, subtitle, subtitleAlignmentStatus: "aligned" });
                }}
              />
              <SubtitleStylePicker
                value={workspace.project.subtitleStyle}
                onChange={(subtitleStyle) => void updateProjectSettings({ subtitleStyle })}
              />
              {currentShot && currentTrim && (
                <ShotSubtitleTimingControls
                  projectId={workspace.project.id}
                  episodeId={effectiveEpId}
                  shot={currentShot}
                  shotDurationSec={currentTrim.effectiveDurationSec}
                  shotStartSec={activeSegmentStartSec}
                  episodeDurationSec={totalSec}
                  activeEpisodeCueIdx={activeEpisodeCueIdx}
                  hasSpeechTake={Boolean(currentSpeech)}
                  episodeSubtitleCues={effectiveEpisodeSubtitleCues(workspace, effectiveEpId)}
                  onUpdateCues={(dialogueCues) =>
                    editShot({ shotId: currentShot.id, dialogueCues, subtitleAlignmentStatus: "aligned" })
                  }
                  onUpdateEpisodeCues={onUpdateEpisodeSubtitleCues}
                />
              )}
              {currentShot && (
                <ShotOverlayControls
                  shot={currentShot}
                  onChange={(overlayCard) => editShot({ shotId: currentShot.id, overlayCard })}
                />
              )}
            </>
          )}

          {activeTab === "audio" && (
            <>
              <SoundscapeControls
                projectId={workspace.project.id}
                episodeId={effectiveEpId}
                ambiencePreset={activeEpisode?.ambiencePreset ?? "none"}
                ambienceVolumeDb={activeEpisode?.ambienceVolumeDb ?? -26}
                currentShot={currentShot}
                getCurrentOffsetSec={getOffsetInShotSec}
                onUpdateShotActionSfx={(shotId, actionSfxCues) => editShot({ shotId, actionSfxCues })}
              />
              <BgmTrackControls
                projectId={workspace.project.id}
                episodeId={effectiveEpId}
                projectName={workspace.project.name}
                stylePreset={workspace.project.stylePreset}
                episodeTitle={activeEpisode?.title ?? "第 1 集"}
                shotCount={epShotsCount}
                activeShotIndex={activeShotIndex}
                bgmCues={effectiveBgmCues}
                selectedCueId={selectedCueId}
                onSelectCue={onSelectCue}
                bgmAsset={bgmAsset}
                musicAssets={musicAssets}
                bgmCandidates={musicAssets.filter(
                  (a) => a.id !== workspace.project.bgmAssetId && !effectiveBgmCues.some((c) => c.assetId === a.id),
                )}
                bgmVolumeDb={workspace.project.bgmVolumeDb}
                onImportBgm={(fp) => void importProjectBgm(fp)}
                onClearBgm={() => void clearProjectBgm()}
                onVolumeChange={(db) => void updateProjectSettings({ bgmVolumeDb: db })}
              />
              <label className="flex items-start gap-2.5 p-2.5 rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={workspace.project.loudnessNormalize}
                  onChange={(e) => void updateProjectSettings({ loudnessNormalize: e.target.checked })}
                  className="mt-0.5 accent-[#10b981]"
                />
                <div>
                  <div className="text-[12px] font-medium text-[var(--text-primary)]">自动音量均衡（-16 LUFS）</div>
                  <div className="text-[11px] text-[var(--text-muted)]">导出自动校准人声与配乐音量，清晰不破音。</div>
                </div>
              </label>
            </>
          )}

          {activeTab === "export" && (
            <div data-testid="editor-inspector-delivery-panel" className="flex flex-col gap-3">
              <div className="rounded-xl p-3 bg-[var(--bg-inset)] border border-[var(--border-subtle)] flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold text-[var(--text-primary)]">本集出片体检明细</span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-medium tabular-nums ${
                      readiness.canFormalExport
                        ? "bg-[var(--accent-success-soft)] text-[var(--accent-success-text)]"
                        : "bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)]"
                    }`}
                  >
                    {readiness.canFormalExport ? "正片就绪" : `待修 ${issueCount} 项`}
                  </span>
                </div>

                <div className="grid grid-cols-3 gap-1.5 text-center tabular-nums">
                  <div className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] py-1.5 px-1">
                    <div className="text-[10px] text-[var(--text-muted)]">画面</div>
                    <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                      {readiness.visualReadyCount}/{readiness.totalShots}
                    </div>
                    <div className="text-[10px] text-[var(--text-muted)]">
                      视{readiness.realVideoCount} 图{readiness.realImageCount}
                    </div>
                  </div>
                  <div className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] py-1.5 px-1">
                    <div className="text-[10px] text-[var(--text-muted)]">字幕</div>
                    <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                      {readiness.subtitleMode === "episode_srt"
                        ? `${readiness.subtitleCount} 条`
                        : `${readiness.subtitleCount}/${readiness.totalShots}`}
                    </div>
                    <div className="text-[10px] text-[var(--text-muted)]">
                      {readiness.subtitleMode === "episode_srt"
                        ? "整集 SRT 轨"
                        : `画板 ${readiness.placeholderCount}`}
                    </div>
                  </div>
                  <div className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] py-1.5 px-1">
                    <div className="text-[10px] text-[var(--text-muted)]">配音</div>
                    <div className="text-[12px] font-semibold text-[var(--text-primary)]">{readiness.speechCount} 镜</div>
                    <div className="text-[10px] text-[var(--text-muted)]">人声轨</div>
                  </div>
                </div>

                {issueCount > 0 ? (
                  <div className="flex flex-col gap-1.5 pt-1 border-t border-[var(--border-subtle)]">
                    <div className="text-[10px] text-[var(--text-muted)]">点击直接定位到对应镜头修复</div>
                    {readiness.formalBlockingIssues.map((issue, idx) => (
                      <button
                        key={`${issue.shotId}-${idx}`}
                        type="button"
                        title={issue.suggestion}
                        onClick={() => void jumpToShot(issue.shotId)}
                        className="aivora-pressable w-full text-left px-2.5 py-1.5 rounded-lg bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] border border-[var(--accent-amber-border)] text-[11px] text-[var(--accent-amber-text)] font-medium cursor-pointer flex items-center justify-between gap-2"
                      >
                        <span className="truncate">
                          {issue.shotIndex > 0 ? `去修第 ${issue.shotIndex} 镜` : `去修${issue.shotTitle}`}：{issue.reason}
                        </span>
                        <span className="text-[10px] opacity-80 shrink-0">定位 →</span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="text-[11px] text-[var(--accent-success-text)] leading-relaxed">
                    所有镜头均已通过正片检查，可直接审片导出或打包精剪交接包。
                  </div>
                )}
              </div>

              <div className="rounded-xl p-3 bg-[var(--bg-inset)] border border-[var(--border-subtle)] flex flex-col gap-2">
                <button
                  type="button"
                  onClick={() => setExportModalOpen(true)}
                  className="btn-primary w-full"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>打开导出与精剪交接</span>
                </button>
                <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
                  支持正式成片、带水印试片，以及剪映 / Premiere / 达芬奇 FCPXML + SRT 精剪交接包。
                </p>
              </div>
            </div>
          )}
        </div>
      </div>
    </aside>
  );
});
