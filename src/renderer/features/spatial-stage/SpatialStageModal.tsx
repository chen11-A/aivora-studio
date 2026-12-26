import { useEffect, useMemo, useRef, useState } from "react";
import { Pause, Play } from "lucide-react";
import { isSvgPlaceholderPath, resolveConfirmedFirstFrameTake } from "@shared/media-selection";
import {
  autoInferShotBlocking,
  compileSpatialBlockingPromptLine,
  evaluate180AxisContinuity,
  inferTerrainPresetFromScene,
  inheritPrevShotEndBlocking,
  mirrorCameraBackToSafeAxis,
  resolveInitialSpatialBlocking,
  resolveSceneUpstreamSpatialContext,
} from "@shared/spatial-auto-blocking";
import { adaptCameraPoseForAspectRatio, syncStaticEndKeyframes } from "@shared/spatial-lens";
import type { AspectRatio, ProjectWorkspace, Shot } from "@shared/types/domain";
import {
  SceneSpatialWorldSchema,
  type ShotSpatialBlocking,
  type SpatialCameraBookmark,
  type SpatialRenderPass,
} from "@shared/types/spatial-stage";
import { ModalShell } from "../../components/ui/OverlayShell";
import { getDesktopClient } from "../../lib/desktop-client";
import { inspectActiveVideoRefSupport } from "../../lib/provider-auto-route";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";
import {
  SpatialStageCanvas,
  type EditableKeyframeEdge,
  type SpatialStageCanvasHandle,
  type SpatialStageViewMode,
} from "./SpatialStageCanvas";
import { SpatialStageFooter } from "./SpatialStageFooter";
import { SpatialStageHeader } from "./SpatialStageHeader";
import { SpatialStageInspector } from "./SpatialStageInspector";
import { SpatialBakeBindingPanel } from "./SpatialBakeBindingPanel";
import { SpatialSceneBinding } from "./SpatialSceneBinding";
import { SceneSpatialProfilePanel } from "./SceneSpatialProfilePanel";
import SceneSpatialWorldModal from "./SceneSpatialWorldModal";
import { computeOtsReversePair } from "@shared/spatial-camera-axis";
import { SpatialPerspectiveOverlay } from "./SpatialPerspectiveOverlay";
import { SpatialV3ToolbarActions } from "./SpatialV3ToolbarActions";
import { useSpatialBlockingHistory } from "./useSpatialBlockingHistory";

type Props = {
  open: boolean;
  onClose: () => void;
  workspace: ProjectWorkspace;
  currentShot: Shot;
  prevShot: Shot | null;
  onSelectShot?: (shotId: string) => void;
};

type RightSidebarTab = "stage" | "profile";

export default function SpatialStageModal(props: Props) {
  const { open, onClose, workspace, currentShot, prevShot, onSelectShot } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const modelCenter = useStudioStore((s) => s.modelCenter);
  const routeSupport = useMemo(() => inspectActiveVideoRefSupport(modelCenter), [modelCenter]);
  const client = getDesktopClient();

  const epShots = useMemo(
    () =>
      workspace.shots
        .filter((s) => s.episodeId === currentShot.episodeId)
        .sort((a, b) => a.orderIndex - b.orderIndex),
    [workspace.shots, currentShot.episodeId],
  );
  const sceneShots = useMemo(
    () =>
      workspace.shots
        .filter((s) => s.sceneId === currentShot.sceneId)
        .sort((a, b) => a.orderIndex - b.orderIndex),
    [workspace.shots, currentShot.sceneId],
  );
  const currentShotIdx = epShots.findIndex((s) => s.id === currentShot.id);
  const prevShotItem = currentShotIdx > 0 ? (epShots[currentShotIdx - 1] ?? null) : null;
  const nextShotItem =
    currentShotIdx >= 0 && currentShotIdx < epShots.length - 1
      ? (epShots[currentShotIdx + 1] ?? null)
      : null;

  const scene = workspace.scenes.find((s) => s.id === currentShot.sceneId) ?? null;
  const sceneAsset =
    workspace.assets.find((a) => a.id === scene?.locationAssetId && a.kind === "scene") ??
    workspace.assets.find((a) => currentShot.characterAssetIds.includes(a.id) && a.kind === "scene") ??
    null;

  const prevEffectiveBlocking = useMemo(() => {
    const upstream = resolveSceneUpstreamSpatialContext(workspace, currentShot);
    if (upstream.latestMultiActorBlocking) return upstream.latestMultiActorBlocking;
    if (!prevShot || prevShot.sceneId !== currentShot.sceneId) return null;
    return (
      prevShot.spatialBlocking ??
      autoInferShotBlocking({ workspace, shot: prevShot, prevShot: null })
    );
  }, [workspace, prevShot, currentShot]);

  const [bindingScene, setBindingScene] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<RightSidebarTab>("stage");
  const [viewMode, setViewMode] = useState<SpatialStageViewMode>("camera");
  const [previewRenderPass, setPreviewRenderPass] = useState<SpatialRenderPass>("backdrop_composite");
  const [previewAspect, setPreviewAspect] = useState<AspectRatio>(workspace.project.aspectRatio);
  const [activeEdge, setActiveEdge] = useState<EditableKeyframeEdge>("start");
  const activeEdgeRef = useRef<EditableKeyframeEdge>(activeEdge);
  activeEdgeRef.current = activeEdge;
  const initialBlocking = useMemo(
    () => resolveInitialSpatialBlocking({ workspace, shot: currentShot, prevShot }),
    [currentShot.id],
  );
  const history = useSpatialBlockingHistory({
    open,
    initial: initialBlocking,
    transformNext: (prev, next) => (activeEdgeRef.current === "start" ? syncStaticEndKeyframes(prev, next) : next),
  });
  const blocking = history.blocking;
  const setBlocking = (updater: ShotSpatialBlocking | ((prev: ShotSpatialBlocking) => ShotSpatialBlocking)) => {
    if (typeof updater === "function") history.commit(updater(history.blocking));
    else history.commit(updater);
  };
  function handleChangeBlocking(next: ShotSpatialBlocking) {
    history.commit(next);
  }

  // R48: Same camera pose adapted across landscape (16:9) & portrait (9:16) preview ratios
  const projectAspect = workspace.project.aspectRatio;
  const displayBlocking = useMemo<ShotSpatialBlocking>(() => {
    if (previewAspect === projectAspect) return blocking;
    return {
      ...blocking,
      cameraStart: adaptCameraPoseForAspectRatio(blocking.cameraStart, projectAspect, previewAspect),
      cameraEnd: adaptCameraPoseForAspectRatio(blocking.cameraEnd, projectAspect, previewAspect),
    };
  }, [blocking, projectAspect, previewAspect]);

  function handleCanvasBlockingChange(nextFromCanvas: ShotSpatialBlocking) {
    if (previewAspect === projectAspect) {
      handleChangeBlocking(nextFromCanvas);
      return;
    }
    handleChangeBlocking({
      ...nextFromCanvas,
      cameraStart: adaptCameraPoseForAspectRatio(nextFromCanvas.cameraStart, previewAspect, projectAspect),
      cameraEnd: adaptCameraPoseForAspectRatio(nextFromCanvas.cameraEnd, previewAspect, projectAspect),
    });
  }

  const [selectedActorId, setSelectedActorId] = useState<string | null>(
    blocking.actors[0]?.assetId ?? null,
  );
  const [playProgress, setPlayProgress] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [baking, setBaking] = useState(false);
  const [calibrating, setCalibrating] = useState(false);
  const [otsFlip, setOtsFlip] = useState(false);

  const hasRealFirstFrame = useMemo(() => {
    const firstTake = resolveConfirmedFirstFrameTake(currentShot, workspace.takes);
    return Boolean(firstTake && !isSvgPlaceholderPath(firstTake.mediaPath));
  }, [currentShot, workspace.takes]);

  // 审计 P0-1 / P0-2：参考视频默认值跟随当前直连视频模型能力；首帧垫图默认关闭（灰盒帧不宜作首帧）。
  const [bindReferenceVideo, setBindReferenceVideo] = useState(routeSupport.supportsDirectRefVideo);
  const [bindFirstFrameTake, setBindFirstFrameTake] = useState(false);
  const [bindEndFrame, setBindEndFrame] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [worldModalOpen, setWorldModalOpen] = useState(false);
  const [worldLoadError, setWorldLoadError] = useState<string | null>(null);
  const canvasHandleRef = useRef<SpatialStageCanvasHandle | null>(null);

  useEffect(() => {
    if (!open) {
      setPlaying(false);
      return;
    }
    const initial = resolveInitialSpatialBlocking({ workspace, shot: currentShot, prevShot });
    history.reset(initial);
    setSelectedActorId(initial.actors[0]?.assetId ?? null);
    setBindReferenceVideo(routeSupport.supportsDirectRefVideo);
    setBindFirstFrameTake(false);
    setBindEndFrame(false);
    setWorldLoadError(null);
    setPlayProgress(0);
    setActiveEdge("start");
    setPreviewRenderPass("backdrop_composite");
    setPreviewAspect(workspace.project.aspectRatio);
  }, [open, currentShot.id, routeSupport.supportsDirectRefVideo, workspace.project.aspectRatio]);

  useEffect(() => {
    if (!playing) return;
    let rafId = 0;
    let lastTs = performance.now();
    const durMs = Math.max(1500, Math.min(10_000, currentShot.durationSec * 1000));
    const step = (now: number) => {
      const dt = now - lastTs;
      lastTs = now;
      setPlayProgress((prev) => (prev + dt / durMs >= 1 ? 0 : prev + dt / durMs));
      rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [playing, currentShot.durationSec]);

  const axisReport = useMemo(
    () => evaluate180AxisContinuity(blocking, prevEffectiveBlocking),
    [blocking, prevEffectiveBlocking],
  );
  const promptPreview = useMemo(() => compileSpatialBlockingPromptLine(blocking, currentShot.visualPrompt), [blocking, currentShot.visualPrompt]);

  const resolveMediaSrc = (rel: string | null | undefined) => {
    if (!rel || isSvgPlaceholderPath(rel)) return null;
    return rel.startsWith("data:") ? rel : client.mediaUrl(workspace.project.id, rel);
  };

  const sceneImageUrl = resolveMediaSrc(sceneAsset?.mediaPath);
  const worldAssetUrl = resolveMediaSrc(sceneAsset?.spatialWorld?.worldAssetPath);
  const actorImageUrls = useMemo(() => {
    const out: Record<string, string> = {};
    for (const asset of workspace.assets) {
      if (asset.kind === "scene") continue;
      const url =
        asset.mediaPath && !isSvgPlaceholderPath(asset.mediaPath)
          ? asset.mediaPath.startsWith("data:")
            ? asset.mediaPath
            : client.mediaUrl(workspace.project.id, asset.mediaPath)
          : null;
      if (url) out[asset.id] = url;
    }
    return out;
  }, [workspace.assets, workspace.project.id, client]);

  async function handleSaveBookmark(label: string) {
    if (!sceneAsset) return;
    const baseWorld =
      sceneAsset.spatialWorld ??
      SceneSpatialWorldSchema.parse({
        terrainPreset: inferTerrainPresetFromScene(scene, sceneAsset),
      });
    const pose = activeEdge === "start" ? blocking.cameraStart : blocking.cameraEnd;
    const nextBookmarks: SpatialCameraBookmark[] = [
      ...baseWorld.cameraBookmarks,
      { id: `bm_${Date.now().toString(36)}`, label, pose },
    ].slice(-24);
    const updated = await client.updateAsset({
      projectId: workspace.project.id,
      assetId: sceneAsset.id,
      spatialWorld: { ...baseWorld, cameraBookmarks: nextBookmarks },
    });
    useStudioStore.setState((state) => ({
      workspace: state.workspace
        ? { ...state.workspace, assets: state.workspace.assets.map((a) => (a.id === updated.id ? updated : a)) }
        : null,
    }));
    showToast(`已保存场景固定机位书签「${label}」`);
  }

  async function handleDeleteBookmark(bookmarkId: string) {
    if (!sceneAsset?.spatialWorld) return;
    const updated = await client.updateAsset({
      projectId: workspace.project.id,
      assetId: sceneAsset.id,
      spatialWorld: {
        ...sceneAsset.spatialWorld,
        cameraBookmarks: sceneAsset.spatialWorld.cameraBookmarks.filter((b) => b.id !== bookmarkId),
      },
    });
    useStudioStore.setState((state) => ({
      workspace: state.workspace
        ? { ...state.workspace, assets: state.workspace.assets.map((a) => (a.id === updated.id ? updated : a)) }
        : null,
    }));
  }

  const guideDurationSec = Math.max(2, Math.min(15, currentShot.durationSec));

  async function handleSaveDraft() {
    if (savingDraft || baking) return;
    setSavingDraft(true);
    try {
      const updated = await client.updateShot({
        projectId: workspace.project.id,
        shotId: currentShot.id,
        spatialBlocking: { ...blocking, updatedAt: new Date().toISOString() },
      });
      useStudioStore.setState((state) => ({
        workspace: state.workspace
          ? { ...state.workspace, shots: state.workspace.shots.map((x) => (x.id === updated.id ? updated : x)) }
          : null,
      }));
      showToast("已保存 3D 走位草稿（未烘焙，不改变本镜生成设置）");
    } catch (err) {
      showToast(`保存草稿失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    } finally {
      setSavingDraft(false);
    }
  }

  async function handleBakeAndApply(opts?: { openFirstFrameGen?: boolean }) {
    if (!canvasHandleRef.current || baking) return;
    if (previewAspect !== projectAspect) {
      showToast(`当前处于 ${previewAspect} 跨画幅预览，请先切回作品画幅 ${projectAspect} 后再烘焙。`, 4000);
      return;
    }
    setPlaying(false);
    setBaking(true);
    try {
      const fps = 24;
      const clipSec = guideDurationSec;
      const captured = canvasHandleRef.current.captureSequence({ fps, durationSec: clipSec });
      const res = await client.bakeShotSpatialStage({
        projectId: workspace.project.id,
        shotId: currentShot.id,
        blocking,
        fps,
        framesDataUrls: captured.framesDataUrls,
        firstFrameDataUrl: captured.firstFrameDataUrl,
        lastFrameDataUrl: captured.lastFrameDataUrl,
        bindReferenceVideo: bindReferenceVideo && routeSupport.supportsDirectRefVideo,
        bindFirstFrameTake:
          !opts?.openFirstFrameGen && bindFirstFrameTake && blocking.renderPass === "backdrop_composite",
        bindEndFrame: bindEndFrame && routeSupport.supportsFirstLast && blocking.renderPass === "backdrop_composite",
      });
      if (res.ok && res.workspace) {
        useStudioStore.setState({ workspace: res.workspace });
        onClose();
        if (opts?.openFirstFrameGen) {
          showToast("3D 构图已烘焙，正在按此机位与锁定形象准备首帧生成确认…", 3800);
          void useAiGenerationStore.getState().openGenerationConfirm(currentShot.id, "image", "first_frame");
        } else {
          showToast(res.message, 3800);
        }
      } else {
        showToast(res.message || "烘焙 3D 空间参考失败", 4200);
      }
    } catch (err) {
      showToast(`烘焙失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    } finally {
      setBaking(false);
    }
  }

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      disableClose={baking}
      ariaLabel="3D 空间机位与走位沙盘"
      testId="spatial-stage-modal"
      maxWidthClass="max-w-[1140px]"
      className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] flex flex-col max-h-[90vh]"
    >
      <SpatialStageHeader
        currentShot={currentShot}
        currentShotIdx={currentShotIdx}
        totalShots={epShots.length}
        hasPrevShot={Boolean(prevShotItem)}
        hasNextShot={Boolean(nextShotItem)}
        canInheritPrev={Boolean(prevEffectiveBlocking)}
        hasPrevEffectiveBlocking={Boolean(prevEffectiveBlocking)}
        actorCount={blocking.actors.length}
        viewMode={viewMode}
        activeEdge={activeEdge}
        baking={baking}
        axisReport={axisReport}
        hasSceneAsset={Boolean(sceneAsset)}
        onSelectPrevShot={onSelectShot && prevShotItem ? () => onSelectShot(prevShotItem.id) : onSelectShot ? () => {} : undefined}
        onSelectNextShot={onSelectShot && nextShotItem ? () => onSelectShot(nextShotItem.id) : onSelectShot ? () => {} : undefined}
        onChangeViewMode={setViewMode}
        onChangeActiveEdge={(edge) => {
          setPlaying(false);
          setActiveEdge(edge);
          setPlayProgress(edge === "start" ? 0 : 1);
        }}
        onInheritPrevEnd={() => {
          if (!prevEffectiveBlocking) return;
          setBlocking((curr) =>
            inheritPrevShotEndBlocking(
              curr,
              prevEffectiveBlocking,
              prevShot?.sceneId === currentShot.sceneId,
            ),
          );
          showToast("已承接上一镜收镜终点站位与朝向（当前机位已保留）");
        }}
        onAutoReset={() => {
          const inferred = autoInferShotBlocking({ workspace, shot: currentShot, prevShot });
          setBlocking(inferred);
          setSelectedActorId(inferred.actors[0]?.assetId ?? null);
          showToast("已按当前剧本描述、景别与上一镜站位重新自动排布");
        }}
        onFixAxis={() => {
          setBlocking((curr) => mirrorCameraBackToSafeAxis(curr, prevEffectiveBlocking));
          showToast("已将摄像机镜像回 180° 安全轴线侧，角色左右连戏已恢复一致");
        }}
        onOpenSceneWorld={() => (sceneAsset ? setWorldModalOpen(true) : setBindingScene(true))}
        v3Actions={
          <SpatialV3ToolbarActions
            canUndo={history.canUndo}
            canRedo={history.canRedo}
            calibrating={calibrating}
            hasTwoActors={blocking.actors.length >= 2}
            onUndo={history.undo}
            onRedo={history.redo}
            onToggleCalibrate={() => setCalibrating((v) => !v)}
            onReverseOts={() => {
              const pair = computeOtsReversePair(blocking);
              if (!pair) return;
              const pose = otsFlip ? pair.otsAtoB : pair.otsBtoA;
              setOtsFlip((v) => !v);
              setBlocking((c) => ({ ...c, cameraStart: pose, cameraEnd: pose }));
              showToast(
                otsFlip
                  ? "已切换为 A→B 过肩正打（180° 安全轴线）"
                  : "已切换为 B→A 过肩反打（180° 安全轴线）",
              );
            }}
            onExportOpenPack={() =>
              void client
                .exportSpatialOpenPack({ projectId: workspace.project.id, shotId: currentShot.id })
                .then((r) => showToast(r.message))
            }
          />
        }
        onClose={onClose}
      />

      {/* R48 precision disclaimer + unassociated local scene quick binding */}
      <div
        data-testid="spatial-preview-disclaimer"
        className="px-4 py-1.5 bg-[var(--bg-inset)] border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)] shrink-0"
      >
        <span>
          简化点云/深度预览，不代表生成画面遵循；沙盘用于机位与遮挡预演，最终请对照真实生成画面复核。
        </span>
        {!sceneAsset && (
          <button
            type="button"
            data-testid="spatial-inline-bind-scene-btn"
            onClick={() => setBindingScene(true)}
            className="aivora-pressable px-2 py-0.5 rounded bg-[var(--accent-primary-soft)] border border-[var(--accent-primary-border)] text-[var(--accent-primary-text)] text-[10px] font-medium cursor-pointer"
          >
            未关联场景 · 选择或新建本地场景并关联本镜
          </button>
        )}
      </div>

      {/* Main Stage + Right Sidebar (Stage Inspector / Scene Spatial Profile) */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        <div className="flex-1 min-w-0 p-3.5 flex flex-col gap-2.5 bg-[var(--bg-canvas)]">
          <div className="relative flex-1 min-h-0 flex flex-col">
            <SpatialStageCanvas
              ref={canvasHandleRef}
              aspectRatio={previewAspect}
              blocking={displayBlocking}
              previewRenderPass={previewRenderPass}
              playProgress={playProgress}
              viewMode={viewMode}
              activeEdge={activeEdge}
              selectedActorId={selectedActorId}
              sceneImageUrl={sceneImageUrl}
              worldAssetUrl={worldAssetUrl}
              actorImageUrls={actorImageUrls}
              spatialWorld={sceneAsset?.spatialWorld}
              onSelectActor={setSelectedActorId}
              onChangeBlocking={handleCanvasBlockingChange}
              onWorldError={setWorldLoadError}
            />
            {calibrating && (
              <SpatialPerspectiveOverlay
                widthPx={previewAspect === "9:16" ? 720 : 1280}
                heightPx={previewAspect === "9:16" ? 1280 : 720}
                onClose={() => setCalibrating(false)}
                onApply={({ vFovDeg, pitchDeg }) => {
                  setBlocking((c) => ({
                    ...c,
                    cameraStart: {
                      ...c.cameraStart,
                      fovDeg: Math.round(vFovDeg),
                      position: [
                        c.cameraStart.position[0],
                        c.cameraStart.position[1] + Math.sin((pitchDeg * Math.PI) / 180) * 1.2,
                        c.cameraStart.position[2],
                      ],
                    },
                  }));
                  setCalibrating(false);
                  showToast(`已按 fSpy 双灭点标定应用焦距 FOV ${vFovDeg.toFixed(1)}°`);
                }}
              />
            )}
          </div>

          {worldLoadError && (
            <div
              data-testid="spatial-world-load-error"
              className="rounded-lg bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] px-3 py-1.5 text-[11px] text-[var(--accent-amber-ink)]"
            >
              {worldLoadError}
            </div>
          )}

          {/* Playback scrubber, aspect ratio check & compiled spatial prompt preview */}
          <div className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3 py-2 flex flex-col gap-1.5">
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                data-testid="spatial-play-btn"
                onClick={() => setPlaying((p) => !p)}
                className="aivora-pressable h-7 px-2.5 rounded-md bg-[var(--accent-primary)] text-white text-[11px] inline-flex items-center gap-1 cursor-pointer shrink-0"
              >
                {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                <span>{playing ? "暂停预演" : "播放运镜走位"}</span>
              </button>
              <input
                type="range"
                aria-label="运镜时间轴预演进度"
                min={0}
                max={1}
                step={0.01}
                value={playProgress}
                onChange={(e) => {
                  setPlaying(false);
                  setPlayProgress(Number(e.target.value));
                }}
                className="flex-1 accent-[var(--accent-primary)]"
              />
              <span className="tabular-nums text-[11px] text-[var(--text-secondary)] w-12 text-right">
                {Math.round(playProgress * 100)}%
              </span>
              <div
                className="inline-flex items-center rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-0.5 text-[10px]"
                role="group"
                aria-label="横竖画幅同机位预览"
              >
                {(["16:9", "9:16"] as const).map((ratio) => (
                  <button
                    key={ratio}
                    type="button"
                    data-testid={`spatial-aspect-toggle-${ratio.replace(":", "-")}`}
                    aria-pressed={previewAspect === ratio}
                    onClick={() => setPreviewAspect(ratio)}
                    className={`px-1.5 py-0.5 rounded cursor-pointer ${
                      previewAspect === ratio
                        ? "bg-[var(--accent-primary)] text-white font-medium"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {ratio}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[10px] text-[var(--text-secondary)]">
              {([["起", 0], ["中", 0.5], ["末", 1]] as const).map(([label, progress]) => (
                <button
                  type="button"
                  key={label}
                  aria-label={`查看${label}段构图`}
                  onClick={() => {
                    setPlaying(false);
                    setPlayProgress(progress);
                  }}
                  aria-pressed={playProgress === progress}
                  className="btn-secondary !px-2 !py-0.5"
                >
                  {label}
                </button>
              ))}
              <span>
                检查构图与走位；动作先后和停顿看表演单。镜头 {currentShot.durationSec}s；构图参考烘焙 {guideDurationSec}s。
              </span>
              {previewAspect !== projectAspect && (
                <span data-testid="spatial-aspect-mismatch-note" className="text-[var(--accent-amber-text)]">
                  正在以 {previewAspect} 预览同一机位（等效焦段自动适配；烘焙请切回 {projectAspect}）。
                </span>
              )}
            </div>
            {promptPreview && (
              <p
                data-testid="spatial-compiled-prompt-preview"
                className="text-[11px] text-[var(--text-secondary)] max-h-20 overflow-y-auto"
                title={promptPreview}
              >
                机位与走位的文字草稿 · {promptPreview}
              </p>
            )}
          </div>
        </div>

        <div className="w-[310px] shrink-0 border-l border-[var(--border-subtle)] bg-[var(--bg-surface)] flex flex-col min-h-0">
          <div className="p-2 border-b border-[var(--border-subtle)] grid grid-cols-2 gap-1 text-[11px] shrink-0">
            <button
              type="button"
              data-testid="spatial-sidebar-tab-stage"
              onClick={() => setSidebarTab("stage")}
              className={`h-7 rounded-md font-medium cursor-pointer ${
                sidebarTab === "stage"
                  ? "bg-[var(--accent-primary)] text-white"
                  : "bg-[var(--bg-inset)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              机位与排布
            </button>
            <button
              type="button"
              data-testid="spatial-sidebar-tab-profile"
              onClick={() => setSidebarTab("profile")}
              className={`h-7 rounded-md font-medium cursor-pointer ${
                sidebarTab === "profile"
                  ? "bg-[var(--accent-primary)] text-white"
                  : "bg-[var(--bg-inset)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              场景空间档案
            </button>
          </div>

          {sidebarTab === "stage" ? (
            <SpatialStageInspector
              previewRenderPass={previewRenderPass}
              onChangePreviewRenderPass={setPreviewRenderPass}
              hasSceneImage={Boolean(sceneImageUrl)}
              blocking={blocking}
              activeEdge={activeEdge}
              selectedActorId={selectedActorId}
              sceneName={sceneAsset?.name ?? scene?.title ?? null}
              spatialWorld={sceneAsset?.spatialWorld}
              aspectRatio={previewAspect}
              bindingPanel={
                <SpatialBakeBindingPanel
                  renderPass={blocking.renderPass}
                  routeSupport={routeSupport}
                  bindReferenceVideo={bindReferenceVideo}
                  bindFirstFrameTake={bindFirstFrameTake}
                  bindEndFrame={bindEndFrame}
                  hasRealFirstFrame={hasRealFirstFrame}
                  onToggleBindRefVideo={setBindReferenceVideo}
                  onToggleBindFirstFrame={setBindFirstFrameTake}
                  onToggleBindEndFrame={setBindEndFrame}
                />
              }
              onSelectActor={setSelectedActorId}
              onChangeBlocking={handleChangeBlocking}
              onSaveCameraBookmark={(label) => void handleSaveBookmark(label)}
              onDeleteCameraBookmark={(id) => void handleDeleteBookmark(id)}
              onApplyCameraBookmark={(bm) => {
                setBlocking((curr) =>
                  activeEdge === "start"
                    ? { ...curr, cameraStart: bm.pose, cameraEnd: bm.pose }
                    : { ...curr, cameraEnd: bm.pose },
                );
                showToast(`已调用固定机位「${bm.label}」`);
              }}
            />
          ) : (
            <SceneSpatialProfilePanel
              projectId={workspace.project.id}
              sceneId={currentShot.sceneId}
              sceneTitle={scene?.title ?? sceneAsset?.name ?? currentShot.sceneId}
              sceneShots={sceneShots}
              currentShotId={currentShot.id}
            />
          )}
        </div>
      </div>

      <SpatialStageFooter
        baking={baking}
        savingDraft={savingDraft}
        onCancel={onClose}
        onSaveDraft={() => void handleSaveDraft()}
        onBakeAndGenFirstFrame={() => void handleBakeAndApply({ openFirstFrameGen: true })}
        onBakeAndApply={() => void handleBakeAndApply()}
      />
      <SpatialSceneBinding
        open={bindingScene}
        workspace={workspace}
        shot={currentShot}
        onClose={() => setBindingScene(false)}
        onBound={() => {
          setBindingScene(false);
          setWorldModalOpen(true);
        }}
      />
      {sceneAsset && worldModalOpen && (
        <SceneSpatialWorldModal
          open={worldModalOpen}
          onClose={() => setWorldModalOpen(false)}
          projectId={workspace.project.id}
          asset={sceneAsset}
        />
      )}
    </ModalShell>
  );
}
