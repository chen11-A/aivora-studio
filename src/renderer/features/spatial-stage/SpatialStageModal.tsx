import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Globe2, Pause, Play, RotateCcw, Save, Sparkles, X } from "lucide-react";
import { isSvgPlaceholderPath } from "@shared/media-selection";
import { syncStaticEndKeyframes } from "@shared/spatial-lens";
import {
  autoInferShotBlocking,
  compileSpatialBlockingPromptLine,
  evaluate180AxisContinuity,
  inferTerrainPresetFromScene,
  mirrorCameraBackToSafeAxis,
  resolveSceneUpstreamSpatialContext,
} from "@shared/spatial-auto-blocking";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import {
  SceneSpatialWorldSchema,
  type ShotSpatialBlocking,
  type SpatialCameraBookmark,
} from "@shared/types/spatial-stage";
import { ModalShell } from "../../components/ui/OverlayShell";
import { SlidingSegmentedControl } from "../../components/ui/SlidingSegmentedControl";
import { getDesktopClient } from "../../lib/desktop-client";
import { inspectActiveVideoRefSupport } from "../../lib/provider-auto-route";
import { useStudioStore } from "../../store/useStudioStore";
import {
  SpatialStageCanvas,
  type EditableKeyframeEdge,
  type SpatialStageCanvasHandle,
  type SpatialStageViewMode,
} from "./SpatialStageCanvas";
import { SpatialStageInspector } from "./SpatialStageInspector";
import { SpatialBakeBindingPanel } from "./SpatialBakeBindingPanel";
import SceneSpatialWorldModal from "./SceneSpatialWorldModal";
import { SpatialAxisBanner } from "./SpatialAxisBanner";

type Props = {
  open: boolean;
  onClose: () => void;
  workspace: ProjectWorkspace;
  currentShot: Shot;
  prevShot: Shot | null;
};

export default function SpatialStageModal(props: Props) {
  const { open, onClose, workspace, currentShot, prevShot } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const modelCenter = useStudioStore((s) => s.modelCenter);
  const routeSupport = useMemo(() => inspectActiveVideoRefSupport(modelCenter), [modelCenter]);
  const client = getDesktopClient();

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

  const [blocking, setBlocking] = useState<ShotSpatialBlocking>(() =>
    currentShot.spatialBlocking ??
    autoInferShotBlocking({ workspace, shot: currentShot, prevShot }),
  );
  const [viewMode, setViewMode] = useState<SpatialStageViewMode>("camera");
  const [activeEdge, setActiveEdge] = useState<EditableKeyframeEdge>("start");
  const [selectedActorId, setSelectedActorId] = useState<string | null>(
    blocking.actors[0]?.assetId ?? null,
  );
  const [playProgress, setPlayProgress] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [baking, setBaking] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [worldModalOpen, setWorldModalOpen] = useState(false);

  // 审计 P0-1 / P0-2：参考视频默认值跟随当前直连视频模型能力；首帧垫图默认关闭。
  const [bindReferenceVideo, setBindReferenceVideo] = useState(routeSupport.supportsDirectRefVideo);
  const [bindFirstFrameTake, setBindFirstFrameTake] = useState(false);
  const [bindEndFrame, setBindEndFrame] = useState(false);

  // 编辑起镜时，固定机位 / 原地姿态的收镜关键帧自动跟随（审计 P1）
  function handleChangeBlocking(next: ShotSpatialBlocking) {
    setBlocking((prev) => (activeEdge === "start" ? syncStaticEndKeyframes(prev, next) : next));
  }

  const canvasHandleRef = useRef<SpatialStageCanvasHandle | null>(null);

  useEffect(() => {
    if (!open) {
      setPlaying(false);
      return;
    }
    const initial =
      currentShot.spatialBlocking ??
      autoInferShotBlocking({ workspace, shot: currentShot, prevShot });
    setBlocking(initial);
    setSelectedActorId(initial.actors[0]?.assetId ?? null);
    setPlayProgress(0);
    setActiveEdge("start");
    setBindReferenceVideo(routeSupport.supportsDirectRefVideo);
    setBindFirstFrameTake(false);
    setBindEndFrame(false);
  }, [open, currentShot.id, routeSupport.supportsDirectRefVideo]);

  // Playback animation loop
  useEffect(() => {
    if (!playing) return;
    let rafId = 0;
    let lastTs = performance.now();
    const durMs = Math.max(1500, Math.min(10_000, currentShot.durationSec * 1000));
    const step = (now: number) => {
      const dt = now - lastTs;
      lastTs = now;
      setPlayProgress((prev) => {
        const next = prev + dt / durMs;
        return next >= 1 ? 0 : next;
      });
      rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [playing, currentShot.durationSec]);

  const axisReport = useMemo(
    () => evaluate180AxisContinuity(blocking, prevEffectiveBlocking),
    [blocking, prevEffectiveBlocking],
  );
  const promptPreview = useMemo(() => compileSpatialBlockingPromptLine(blocking), [blocking]);

  const resolveMediaSrc = (rel: string | null | undefined) => {
    if (!rel || isSvgPlaceholderPath(rel)) return null;
    return rel.startsWith("data:") ? rel : client.mediaUrl(workspace.project.id, rel);
  };

  const sceneImageUrl = resolveMediaSrc(sceneAsset?.mediaPath);
  const worldAssetUrl = resolveMediaSrc(sceneAsset?.spatialWorld?.worldAssetPath);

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
        ? {
            ...state.workspace,
            assets: state.workspace.assets.map((a) => (a.id === updated.id ? updated : a)),
          }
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
        ? {
            ...state.workspace,
            assets: state.workspace.assets.map((a) => (a.id === updated.id ? updated : a)),
          }
        : null,
    }));
  }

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

  async function handleBakeAndApply() {
    if (!canvasHandleRef.current || baking) return;
    setPlaying(false);
    setBaking(true);
    try {
      const fps = 24;
      const clipSec = Math.max(2, Math.min(6, currentShot.durationSec));
      const captured = canvasHandleRef.current.captureSequence({
        fps,
        durationSec: clipSec,
      });
      const res = await client.bakeShotSpatialStage({
        projectId: workspace.project.id,
        shotId: currentShot.id,
        blocking,
        fps,
        framesDataUrls: captured.framesDataUrls,
        firstFrameDataUrl: captured.firstFrameDataUrl,
        lastFrameDataUrl: captured.lastFrameDataUrl,
        bindReferenceVideo: bindReferenceVideo && routeSupport.supportsDirectRefVideo,
        bindFirstFrameTake: bindFirstFrameTake && blocking.renderPass === "backdrop_composite",
        bindEndFrame:
          bindEndFrame && routeSupport.supportsFirstLast && blocking.renderPass === "backdrop_composite",
      });
      if (res.ok && res.workspace) {
        useStudioStore.setState({ workspace: res.workspace });
        showToast(res.message, 3800);
        onClose();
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
      {/* Header */}
      <header className="h-12 px-4 border-b border-[var(--border-subtle)] flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Box className="w-4 h-4 text-[var(--accent-primary-text)] shrink-0" />
          <span className="text-[13px] font-semibold text-[var(--text-primary)] truncate">
            3D 机位与走位沙盘 · {currentShot.title}
          </span>
          <span className="text-[11px] text-[var(--text-muted)] shrink-0">
            {currentShot.scale} / {currentShot.cameraMove} / {currentShot.durationSec}s
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <SlidingSegmentedControl
            ariaLabel="3D 视图模式"
            size="sm"
            tone="surface"
            value={viewMode}
            onChange={(v) => setViewMode(v as SpatialStageViewMode)}
            options={[
              { id: "camera", content: () => <span>导演取景器</span> },
              { id: "topdown", content: () => <span>俯视摆位沙盘</span> },
            ]}
          />
          <SlidingSegmentedControl
            ariaLabel="编辑起止关键帧"
            size="sm"
            tone="surface"
            value={activeEdge}
            onChange={(edge) => {
              setPlaying(false);
              setActiveEdge(edge as EditableKeyframeEdge);
              setPlayProgress(edge === "start" ? 0 : 1);
            }}
            options={[
              { id: "start", content: () => <span>起镜 (0s)</span> },
              { id: "end", content: () => <span>收镜 (尾)</span> },
            ]}
          />
          <button
            type="button"
            data-testid="spatial-auto-reset-btn"
            onClick={() => {
              const inferred = autoInferShotBlocking({ workspace, shot: currentShot, prevShot });
              setBlocking(inferred);
              setSelectedActorId(inferred.actors[0]?.assetId ?? null);
              showToast("已按当前剧本描述、景别与上一镜站位重新自动排布");
            }}
            className="aivora-pressable h-7 px-2.5 rounded-lg bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] inline-flex items-center gap-1 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>AI 自动摆位</span>
          </button>
          {sceneAsset && (
            <button
              type="button"
              data-testid="spatial-open-scene-world-btn"
              onClick={() => setWorldModalOpen(true)}
              title="导入或云端生成本场景的真深度 / 3D 空间"
              className="aivora-pressable h-7 px-2.5 rounded-lg bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] inline-flex items-center gap-1 cursor-pointer"
            >
              <Globe2 className="w-3.5 h-3.5" />
              <span>本场 3D 空间</span>
            </button>
          )}
          <button
            type="button"
            aria-label="关闭 3D 沙盘"
            disabled={baking}
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </header>

      <SpatialAxisBanner
        violated={axisReport.violated}
        message={axisReport.message}
        showSafe={Boolean(prevEffectiveBlocking) && blocking.actors.length >= 2}
        onFix={() => {
          setBlocking((curr) => mirrorCameraBackToSafeAxis(curr, prevEffectiveBlocking));
          showToast("已将摄像机镜像回 180° 安全轴线侧，角色左右连戏已恢复一致");
        }}
      />

      {/* Main Stage + Right Inspector */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        <div className="flex-1 min-w-0 p-3.5 flex flex-col gap-2.5 bg-[var(--bg-canvas)]">
          <SpatialStageCanvas
            ref={canvasHandleRef}
            aspectRatio={workspace.project.aspectRatio}
            blocking={blocking}
            playProgress={playProgress}
            viewMode={viewMode}
            activeEdge={activeEdge}
            selectedActorId={selectedActorId}
            sceneImageUrl={sceneImageUrl}
            worldAssetUrl={worldAssetUrl}
            spatialWorld={sceneAsset?.spatialWorld}
            onSelectActor={setSelectedActorId}
            onChangeBlocking={handleChangeBlocking}
          />

          {/* Playback scrubber & compiled spatial prompt preview */}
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
              <span className="tabular-nums text-[11px] text-[var(--text-secondary)] w-24 text-right">
                {(playProgress * currentShot.durationSec).toFixed(1)}s / {currentShot.durationSec}s
              </span>
            </div>
            {promptPreview && (
              <p
                data-testid="spatial-compiled-prompt-preview"
                className="text-[10px] text-[var(--text-muted)] truncate"
                title={promptPreview}
              >
                自动注入连戏锚点：{promptPreview}
              </p>
            )}
          </div>
        </div>

        <SpatialStageInspector
          blocking={blocking}
          activeEdge={activeEdge}
          selectedActorId={selectedActorId}
          sceneName={sceneAsset?.name ?? scene?.title ?? null}
          spatialWorld={sceneAsset?.spatialWorld}
          aspectRatio={workspace.project.aspectRatio}
          bindingPanel={
            <SpatialBakeBindingPanel
              renderPass={blocking.renderPass}
              routeSupport={routeSupport}
              bindReferenceVideo={bindReferenceVideo}
              bindFirstFrameTake={bindFirstFrameTake}
              bindEndFrame={bindEndFrame}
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
      </div>

      {/* Footer */}
      <footer className="h-13 px-4 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] flex items-center justify-between gap-3 shrink-0">
        <span className="text-[11px] text-[var(--text-muted)]">
          无需 Blender：烘焙为 720p/24fps H.264 运镜参考 MP4，同时锁定生视频与网页外采包的空间轴线。
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={baking}
            onClick={onClose}
            className="aivora-pressable h-8 px-3 rounded-lg bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[12px] text-[var(--text-secondary)] cursor-pointer"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="spatial-save-draft-btn"
            disabled={baking || savingDraft}
            onClick={() => void handleSaveDraft()}
            className="aivora-pressable h-8 px-3 rounded-lg bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[12px] text-[var(--text-secondary)] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <Save className="w-3.5 h-3.5" />
            <span>仅保存草稿</span>
          </button>
          <button
            type="button"
            data-testid="spatial-bake-apply-btn"
            disabled={baking}
            onClick={() => void handleBakeAndApply()}
            className="aivora-pressable h-8 px-4 rounded-lg bg-[var(--accent-primary)] hover:opacity-95 text-white text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>{baking ? "正在通过 FFmpeg 烘焙 MP4…" : "烘焙 3D 运镜参考并应用到本镜"}</span>
          </button>
        </div>
      </footer>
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
