import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, BookOpen, ChevronLeft, Film, Grid2x2, Image as ImageIcon, Layers, LayoutGrid, Plus, Square } from "lucide-react";
import { evaluateShotVisualStatus, isAudioMediaPath, isImageMediaPath, isVideoMediaPath, resolveActivePreservedNativeAudio, resolveEffectiveSpeechTake, resolvePreviewVisualTake, resolveShotTrimWindow } from "@shared/media-selection";
import { formatFlowPromptForShot } from "@shared/performance-sheet";
import { evaluateEpisodePreGenQc } from "@shared/pregen-qc";
import { evaluateEpisodeScriptSyncStatus, STALE_SCRIPT_GENERATION_MESSAGE } from "@shared/script-sync";
import type { ExternalDownloadEvent } from "@shared/types/external-pack";
import { SlidingSegmentedControl } from "../../components/ui/SlidingSegmentedControl";
import { getDesktopClient } from "../../lib/desktop-client";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";
import { ExternalWorkflowModal } from "./ExternalWorkflowModal";
import { GridKeyframeModal } from "./GridKeyframeModal";
import { isPerformanceSheetDraftDirty } from "./performance-sheet-draft-state";
import { PreGenQcBar } from "./PreGenQcBar";
import { ScenePreviewButton } from "./ScenePreviewButton";
import { ShotInspector } from "./ShotInspector";
import { SkillTemplateModal } from "./SkillTemplateModal";
import { StoryboardGridView } from "./StoryboardGridView";
import { StoryboardTakeFilmstrip } from "./StoryboardTakeFilmstrip";
import { TrimmedShotVideo } from "./TrimmedShotVideo";
import { useStoryboardHotkeys } from "./useStoryboardHotkeys";

const GOOGLE_FLOW_URL = "https://flow.google.com/";

export function StoryboardStage() {
  const [externalModalOpen, setExternalModalOpen] = useState(false);
  const [gridModalOpen, setGridModalOpen] = useState(false);
  const [skillModalOpen, setSkillModalOpen] = useState(false);
  const [viewMode, setViewMode] = useState<"detail" | "grid">("detail");
  const [detectedDownload, setDetectedDownload] = useState<ExternalDownloadEvent | null>(null);
  const [canvasDragOver, setCanvasDragOver] = useState(false);
  const [copiedFlow, setCopiedFlow] = useState(false);

  const workspace = useStudioStore((s) => s.workspace);
  const activeEpisodeId = useStudioStore((s) => s.activeEpisodeId);
  const activeShotId = useStudioStore((s) => s.activeShotId);
  const sidebarCollapsed = useStudioStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useStudioStore((s) => s.toggleSidebar);
  const selectShot = useStudioStore((s) => s.selectShot);
  const setStage = useStudioStore((s) => s.setStage);
  const createShot = useStudioStore((s) => s.createShot);
  const selectTake = useStudioStore((s) => s.selectTake);
  const addSyntheticTake = useStudioStore((s) => s.addSyntheticTake);
  const importShotTake = useStudioStore((s) => s.importShotTake);
  const openBatchModal = useAiGenerationStore((s) => s.openBatchModal);

  const speechPreviewRef = useRef<HTMLAudioElement | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    return getDesktopClient().onExternalDownloadDetected((ev) => {
      setDetectedDownload(ev);
    });
  }, []);

  const epShots = workspace
    ? workspace.shots
        .filter((s) => s.episodeId === activeEpisodeId)
        .sort((a, b) => a.orderIndex - b.orderIndex)
    : [];
  const epScene = workspace
    ? (workspace.scenes.find((s) => s.episodeId === activeEpisodeId) ?? workspace.scenes[0])
    : undefined;
  const currentShotIndex = Math.max(
    0,
    epShots.findIndex((s) => s.id === activeShotId),
  );
  const currentShot = epShots[currentShotIndex] ?? epShots[0] ?? null;
  const shotTakes =
    workspace && currentShot
      ? workspace.takes
          .filter((t) => t.shotId === currentShot.id && (t.kind === "image" || t.kind === "video"))
          .sort((a, b) => a.versionNumber - b.versionNumber)
      : [];

  useStoryboardHotkeys({
    epShots,
    currentShot,
    shotTakes,
    onSelectShot: selectShot,
    onSelectTake: (shotId, takeId, kind) => void selectTake(shotId, takeId, kind),
    onTogglePlay: () => {
      const el = previewVideoRef.current;
      if (!el) return;
      if (el.paused) void el.play().catch(() => undefined);
      else el.pause();
    },
  });

  const preGenReport = useMemo(
    () => (workspace ? evaluateEpisodePreGenQc(workspace, activeEpisodeId) : null),
    [workspace, activeEpisodeId],
  );

  if (!workspace || !preGenReport) return null;
  const client = getDesktopClient();

  const activeTake = currentShot ? resolvePreviewVisualTake(currentShot, workspace.takes) : null;
  const speechResolution = currentShot
    ? resolveEffectiveSpeechTake(currentShot, workspace.takes, workspace.assets)
    : null;
  const speechTake = speechResolution?.take ?? null;
  const currentShotNum = currentShot ? epShots.findIndex((s) => s.id === currentShot.id) + 1 : 0;
  const cleanCurrentTitle = currentShot ? currentShot.title.replace(/^镜\s*\d+\s*[·:：\-—]?\s*/u, "").trim() || currentShot.title : "";
  const currentShotLabel = currentShot ? `镜 ${String(Math.max(1, currentShotNum)).padStart(2, "0")} · ${cleanCurrentTitle}` : "当前镜头";
  const castAssets = workspace.assets.filter((a) => a.kind === "character" || a.kind === "scene");

  async function handleCopyPromptAndOpenFlow() {
    if (!currentShot || !workspace) return;
    if (evaluateEpisodeScriptSyncStatus(workspace, currentShot.episodeId).isStale) {
      useStudioStore.getState().showToast(STALE_SCRIPT_GENERATION_MESSAGE, 4400);
      return;
    }
    if (isPerformanceSheetDraftDirty(currentShot.id)) {
      useStudioStore.getState().showToast("当前镜头表演单有未保存修改，请先点「保存表演单」后再复制（避免误用旧版本）", 4400);
      return;
    }
    const resolved = formatFlowPromptForShot({ workspace, shot: currentShot, mode: "auto" });
    try {
      await navigator.clipboard.writeText(resolved.prompt);
    } catch {
      useStudioStore.getState().showToast("剪贴板写入失败，已取消打开 Flow（避免带入上一次提示词）", 4400);
      return;
    }
    setCopiedFlow(true);
    setTimeout(() => setCopiedFlow(false), 2000);
    await client.configureDownloadWatch({ enabled: true, projectId: workspace.project.id });
    await client.openExternalUrl(GOOGLE_FLOW_URL);
    const toastMsg = resolved.usedPerformanceSheet
      ? `已复制「${currentShotLabel}」已保存表演单并打开 Flow，下载完成后将提示归入`
      : resolved.skippedStaleSheet
        ? `「${currentShotLabel}」表演单待复核（未沿用旧单），已按原描述复制并打开 Flow`
        : `已复制「${currentShotLabel}」提示词并打开 Flow，下载完成后将提示归入`;
    useStudioStore.getState().showToast(toastMsg, 4400);
  }

  const resolveSrc = (mediaPath: string | null | undefined) => {
    if (!mediaPath) return null;
    return mediaPath.startsWith("data:") ? mediaPath : client.mediaUrl(workspace.project.id, mediaPath);
  };

  const isPortrait = workspace.project.aspectRatio === "9:16";
  const activeSrc = resolveSrc(activeTake?.mediaPath);
  const activeIsVideo = isVideoMediaPath(activeTake?.mediaPath);
  const speechSrc = resolveSrc(speechTake?.mediaPath);
  const activePreserved = currentShot ? resolveActivePreservedNativeAudio(currentShot, Boolean(speechTake)) : null;
  const preservedAudioSrc = resolveSrc(activePreserved?.mediaPath);

  function handleCanvasDrop(e: React.DragEvent) {
    e.preventDefault();
    setCanvasDragOver(false);
    if (!currentShot) return;
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    const filePath = client.resolveDroppedFilePath?.(file);
    if (!filePath) return;
    if (isVideoMediaPath(filePath)) {
      void importShotTake(currentShot.id, "video", filePath);
    } else if (isImageMediaPath(filePath)) {
      void importShotTake(currentShot.id, "image", filePath);
    } else if (isAudioMediaPath(filePath)) {
      void importShotTake(currentShot.id, "speech", filePath);
    }
  }

  return (
    <div
      className="h-full min-h-0 overflow-hidden aivora-stage-grid aivora-storyboard-layout"
      data-collapsed={sidebarCollapsed ? "true" : "false"}
    >
      {/* Left Shot List */}
      <aside className="bg-[var(--bg-surface)] border-r border-[var(--border-subtle)] flex flex-col min-h-0 overflow-hidden">
        <div className="h-10 px-2.5 border-b border-[var(--border-subtle)] flex items-center justify-between gap-1 shrink-0">
          {!sidebarCollapsed && (
            <span className="text-[12px] font-semibold text-[var(--text-secondary)] truncate tabular-nums">
              镜头 ({epShots.length})
            </span>
          )}
          <div className="flex items-center gap-1 shrink-0">
            {!sidebarCollapsed && epScene && (
              <button
                type="button"
                data-testid="add-shot-btn"
                onClick={() => void createShot(epScene.id)}
                className="aivora-pressable p-1 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                title="新增镜头"
                aria-label="新增镜头"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            )}
            {!sidebarCollapsed && (
              <button
                type="button"
                data-testid="open-batch-modal-btn"
                onClick={() => void openBatchModal("image")}
                className="aivora-pressable h-6 px-2 rounded-md bg-[var(--accent-primary-soft)] hover:brightness-110 border border-[var(--accent-primary-border)] text-[10px] text-[var(--accent-primary-text)] font-medium flex items-center gap-1 cursor-pointer"
                title="一键为整集补齐缺失的配音、首帧或视频"
              >
                <Layers className="w-3 h-3" />
                <span>批量补齐</span>
              </button>
            )}
            <button
              type="button"
              onClick={toggleSidebar}
              className="aivora-pressable p-1 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
              title={sidebarCollapsed ? "展开镜头列表" : "收起镜头列表"}
            >
              <ChevronLeft
                className="w-3.5 h-3.5 transition-transform duration-[var(--dur-fast)] ease-[var(--ease-standard)]"
                style={{ transform: sidebarCollapsed ? "rotate(180deg)" : "rotate(0deg)" }}
              />
            </button>
          </div>
        </div>

        <div className="panel-scroll aivora-shot-rail-list flex-1 p-2 flex flex-col gap-1.5">
          {epShots.map((shot, idx) => {
            const take = resolvePreviewVisualTake(shot, workspace.takes);
            const thumbSrc = resolveSrc(take?.mediaPath);
            const active = shot.id === currentShot?.id;
            const freshness = evaluateShotVisualStatus(shot, workspace.takes, workspace.assets);
            const win = resolveShotTrimWindow(shot);
            return (
              <button
                key={shot.id}
                type="button"
                data-testid={`shot-item-${idx}`}
                onClick={() => selectShot(shot.id)}
                className={`aivora-pressable aivora-shot-rail-item shrink-0 w-full text-left rounded-lg overflow-hidden border cursor-pointer ${
                  active
                    ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] ring-1 ring-[var(--ring-focus)]"
                    : "bg-[var(--bg-inset)] border-[var(--border-subtle)] hover:border-[var(--border-strong)]"
                }`}
                title={shot.title}
              >
                {sidebarCollapsed ? (
                  <div className="h-9 flex items-center justify-center text-[11px] font-semibold text-[var(--text-primary)] tabular-nums">
                    {String(idx + 1).padStart(2, "0")}
                  </div>
                ) : (
                  <>
                    <div className="aspect-video w-full bg-[var(--bg-canvas)] overflow-hidden relative">
                      {thumbSrc && !isVideoMediaPath(take?.mediaPath) ? (
                        <img src={thumbSrc} alt={shot.title} className="w-full h-full object-cover" />
                      ) : thumbSrc ? (
                        <video src={thumbSrc} muted preload="metadata" className="w-full h-full object-cover" />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-[var(--text-muted)]">
                          <Film className="w-4 h-4" />
                        </div>
                      )}
                      <div className="absolute top-1 left-1 flex items-center gap-1">
                        {take && (
                          <span className="px-1.5 py-0.5 rounded bg-[var(--bg-overlay-chip)] text-[10px] text-[#34d399] tabular-nums">
                            版本 {take.versionNumber}
                          </span>
                        )}
                        {freshness.state === "stale" && (
                          <span className="px-1.5 py-0.5 rounded bg-[var(--accent-amber)] text-[10px] text-black font-semibold">
                            待更新
                          </span>
                        )}
                      </div>
                      <span className="absolute bottom-1 right-1 px-1.5 py-0.5 rounded bg-[var(--bg-overlay-chip)] text-[10px] text-white tabular-nums">
                        {win.effectiveDurationSec}s
                      </span>
                    </div>
                    <div className="px-2 py-1.5">
                      <div className="text-[11px] font-medium text-[var(--text-primary)] truncate">
                        {shot.title}
                      </div>
                      <div className="text-[10px] text-[var(--text-muted)] truncate flex items-center gap-1">
                        <span>
                          {shot.scale} · {shot.cameraMove}
                        </span>
                        {shot.keyBeat && (
                          <span className="text-[var(--accent-success-text)] font-medium">· 关键</span>
                        )}
                        {shot.videoPlanMode === "still_motion" && (
                          <span className="opacity-80">· 静帧</span>
                        )}
                        {shot.speakerStatus === "unconfirmed" && (
                          <span className="text-[var(--accent-amber-text)] font-medium">· 待定说话人</span>
                        )}
                      </div>
                    </div>
                  </>
                )}
              </button>
            );
          })}
        </div>
      </aside>

      {/* Center Visual Preview / Grid Overview + Horizontal Take Filmstrip */}
      <section
        className="bg-[var(--bg-canvas)] flex flex-col min-h-0 min-w-0 overflow-hidden"
        onDragOver={(e) => {
          e.preventDefault();
          if (!canvasDragOver) setCanvasDragOver(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target) setCanvasDragOver(false);
        }}
        onDrop={handleCanvasDrop}
      >
        <div className="h-10 px-2 sm:px-4 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex items-center justify-between gap-1 sm:gap-2 shrink-0">
          <SlidingSegmentedControl<"detail" | "grid">
            ariaLabel="分镜视图模式"
            size="sm"
            tone="surface"
            value={viewMode}
            onChange={setViewMode}
            options={[
              {
                id: "detail",
                testId: "btn-storyboard-view-detail",
                content: () => (
                  <>
                    <Square className="w-3 h-3 hidden sm:block" />
                    <span>单镜精修</span>
                  </>
                ),
              },
              {
                id: "grid",
                testId: "btn-storyboard-view-grid",
                content: () => (
                  <>
                    <LayoutGrid className="w-3 h-3 hidden sm:block" />
                    <span>全集总览</span>
                  </>
                ),
              },
            ]}
          />
          <div className="flex items-center gap-1 sm:gap-2 shrink-0">
            {currentShot && (
              <ScenePreviewButton workspace={workspace} shot={currentShot} pauseClip={() => { previewVideoRef.current?.pause(); speechPreviewRef.current?.pause(); }} />
            )}
            <button
              type="button"
              data-testid="btn-open-grid-keyframe"
              disabled={!currentShot}
              onClick={() => setGridModalOpen(true)}
              className="aivora-pressable h-7 px-1.5 sm:px-2.5 rounded-md bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center gap-1 sm:gap-1.5 cursor-pointer disabled:opacity-50"
              title="2×2 / 3×3 宫格首帧提示词与 FFmpeg 无损自动切镜"
            >
              <Grid2x2 className="w-3.5 h-3.5 text-[var(--accent-primary-text)] hidden sm:block" />
              <span>宫格首帧</span>
            </button>
            <button
              type="button"
              data-testid="btn-open-skill-templates"
              onClick={() => setSkillModalOpen(true)}
              className="aivora-pressable h-7 px-1.5 sm:px-2.5 rounded-md bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center gap-1 sm:gap-1.5 cursor-pointer"
              title="切换内置赛道导演 SKILL.md（现代爽剧/古风仙侠/悬疑/武戏）或导入自定义模板"
            >
              <BookOpen className="w-3.5 h-3.5 text-[var(--accent-amber-text)] hidden sm:block" />
              <span>赛道模板</span>
            </button>
          </div>
        </div>

        {evaluateEpisodeScriptSyncStatus(workspace, activeEpisodeId).isStale && (
          <div data-testid="storyboard-script-stale-banner" className="border-b border-[var(--accent-amber-border)] bg-[var(--accent-amber-soft)] px-4 py-1.5 text-[11px] text-[var(--accent-amber-ink)] flex items-center justify-between gap-2 shrink-0">
            <span className="flex items-center gap-1.5 min-w-0 font-medium truncate">
              <AlertTriangle className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0" />
              <span className="truncate">本集剧本已改稿，当前分镜与旧签核已失效（重拆前仅可试片）</span>
            </span>
            <button type="button" onClick={() => void setStage("script")} className="aivora-pressable px-2 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--accent-amber-border)] text-[10px] font-medium shrink-0 cursor-pointer">回剧本页重拆</button>
          </div>
        )}

        <PreGenQcBar
          report={preGenReport}
          onLocateShot={(shotId) => {
            selectShot(shotId);
            setViewMode("detail");
          }}
        />

        {viewMode === "grid" ? (
          <div key="storyboard-grid" className="aivora-panel-swap flex-1 min-h-0 flex flex-col">
            <StoryboardGridView
              shots={epShots}
              takes={workspace.takes}
              assets={workspace.assets}
              activeShotId={currentShot?.id ?? null}
              isPortrait={isPortrait}
              preGenIssues={preGenReport.issues}
              resolveSrc={resolveSrc}
              onPickShot={(shotId) => {
                selectShot(shotId);
                setViewMode("detail");
              }}
            />
          </div>
        ) : (
          <div key="storyboard-detail" className="aivora-panel-swap flex-1 min-h-0 flex flex-col">
            <div className="flex-1 min-h-0 p-4 sm:p-5 flex items-center justify-center overflow-hidden">
              {currentShot ? (
                <div
                  className={`relative rounded-xl overflow-hidden bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-2xl flex items-center justify-center transition-[border-color,box-shadow] duration-[var(--dur-fast)] ease-[var(--ease-out)] ${
                    canvasDragOver ? "aivora-drop-active" : ""
                  } ${
                    isPortrait ? "h-full max-h-[460px] aspect-[9/16]" : "w-full max-w-[780px] aspect-video"
                  }`}
                >
                  {activeSrc && activeIsVideo ? (
                    <TrimmedShotVideo shot={currentShot} takeId={activeTake?.id} src={activeSrc} speechSrc={speechSrc} preservedAudioSrc={preservedAudioSrc} videoRef={previewVideoRef} />
                  ) : activeSrc ? (
                    <img
                      key={`${currentShot.id}-${activeTake?.id}`}
                      src={activeSrc}
                      alt={currentShot.title}
                      className="w-full h-full object-cover aivora-frame-fade"
                    />
                  ) : (
                    <div className="flex flex-col items-center gap-2 text-[var(--text-muted)]">
                      <ImageIcon className="w-8 h-8" />
                      <span className="text-[12px]">拖入视频 / 图片 / 音频，或点击右侧生成</span>
                    </div>
                  )}
                  {canvasDragOver && (
                    <div className="aivora-attention-in absolute inset-0 bg-[var(--accent-primary)]/20 backdrop-blur-xs flex items-center justify-center pointer-events-none">
                      <span className="px-4 py-2 rounded-xl bg-[var(--bg-overlay-chip)] text-white text-[13px] font-semibold">
                        松手导入至「{currentShot.title}」（自动识别视频 / 图片 / 配音）
                      </span>
                    </div>
                  )}
                  {currentShot.subtitle && (
                    <div
                      data-testid="storyboard-subtitle-overlay"
                      className={`absolute ${isVideoMediaPath(activeTake?.mediaPath) ? "bottom-14" : "bottom-3"} inset-x-4 text-center pointer-events-none`}
                    >
                      <span className="inline-block px-3 py-1 rounded-md bg-black/72 text-[13px] text-white font-medium">
                        {currentShot.subtitle}
                      </span>
                    </div>
                  )}
                </div>
              ) : (
                <div className="text-[var(--text-muted)]">当前分集还没有镜头</div>
              )}
            </div>

            <StoryboardTakeFilmstrip
              currentShot={currentShot}
              currentShotLabel={currentShotLabel}
              shotTakes={shotTakes}
              activeTake={activeTake}
              detectedDownload={detectedDownload}
              copiedFlow={copiedFlow}
              resolveSrc={resolveSrc}
              onDismissDownload={() => setDetectedDownload(null)}
              onAdoptDownload={(ev) => {
                setDetectedDownload(null);
                if (currentShot) void importShotTake(currentShot.id, ev.mediaKind, ev.filePath);
              }}
              onCopyOpenFlow={() => void handleCopyPromptAndOpenFlow()}
              onOpenExternalPack={() => setExternalModalOpen(true)}
              onImportTake={(shotId, kind) => void importShotTake(shotId, kind)}
              onAddSyntheticTake={(shotId) => void addSyntheticTake(shotId, "image")}
              onSelectTake={(shotId, takeId, kind, options) => void selectTake(shotId, takeId, kind, options)}
              onUseStillImage={(shotId) => useStudioStore.getState().editShot({ shotId, selectedVideoTakeId: null })}
            />
          </div>
        )}
      </section>

      <ShotInspector
        currentShot={currentShot}
        shotIndex={currentShotIndex}
        epScene={epScene}
        epShotsCount={epShots.length}
        castAssets={castAssets}
        speechTake={speechTake}
        rawSpeechTake={speechResolution?.rawSelectedTake ?? null}
        speechTakes={currentShot ? workspace.takes.filter((t) => t.shotId === currentShot.id && t.kind === "speech") : []}
        speechSrc={speechSrc}
        speechPreviewRef={speechPreviewRef}
      />

      {activeEpisodeId && (
        <ExternalWorkflowModal open={externalModalOpen} onClose={() => setExternalModalOpen(false)} projectId={workspace.project.id} episodeId={activeEpisodeId} epShots={epShots} />
      )}
      {activeEpisodeId && currentShot && (
        <GridKeyframeModal open={gridModalOpen} onClose={() => setGridModalOpen(false)} projectId={workspace.project.id} episodeId={activeEpisodeId} startShotId={currentShot.id} startShotLabel={currentShotLabel} />
      )}
      <SkillTemplateModal open={skillModalOpen} onClose={() => setSkillModalOpen(false)} projectId={workspace.project.id} />
    </div>
  );
}
