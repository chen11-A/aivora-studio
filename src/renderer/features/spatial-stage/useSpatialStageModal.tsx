import { captureWorkspaceReply } from "../../store/studio-session";
import { useEffect, useMemo, useRef, useState } from "react";

import { isSvgPlaceholderPath, resolveConfirmedFirstFrameTake } from "@shared/media-selection";
import {
  autoInferShotBlocking,
  compileSpatialBlockingPromptLine,
  evaluate180AxisContinuity,
  inferTerrainPresetFromScene,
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

import { getDesktopClient } from "../../lib/desktop-client";
import { inspectActiveVideoRefSupport } from "../../lib/provider-auto-route";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";
import { type EditableKeyframeEdge, type SpatialStageCanvasHandle, type SpatialStageViewMode } from "./SpatialStageCanvas";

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

export function useSpatialStageModal(props: Props) {
  const reply = captureWorkspaceReply();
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
      // Drags move the rig, they must not round-trip a cropped/clamped preview lens.
      cameraStart: { ...nextFromCanvas.cameraStart, fovDeg: blocking.cameraStart.fovDeg },
      cameraEnd: { ...nextFromCanvas.cameraEnd, fovDeg: blocking.cameraEnd.fovDeg },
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

  // Route support is eligibility, not a request to switch this shot to paid video.
  const [bindReferenceVideo, setBindReferenceVideo] = useState(false);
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
    setBindReferenceVideo(false);
    setBindFirstFrameTake(false);
    setBindEndFrame(false);
    setWorldLoadError(null);
    setPlayProgress(0);
    setCalibrating(false);
    setOtsFlip(false);
    setPlaying(false);
    setActiveEdge("start");
    setPreviewRenderPass("backdrop_composite");
    setPreviewAspect(workspace.project.aspectRatio);
  }, [open, currentShot.id, workspace.project.aspectRatio]);

  // Changing the provider must not reset unsaved blocking or reuse a binding decision.
  useEffect(() => {
    setBindReferenceVideo(false);
    setBindEndFrame(false);
  }, [modelCenter?.routing.video?.sourceId, modelCenter?.routing.video?.modelId,
    routeSupport.supportsDirectRefVideo, routeSupport.supportsFirstLast]);

  useEffect(() => {
    if (blocking.renderPass !== "backdrop_composite") {
      setBindFirstFrameTake(false);
      setBindEndFrame(false);
    }
  }, [blocking.renderPass]);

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
  const promptPreview = useMemo(() => compileSpatialBlockingPromptLine(blocking, currentShot.visualPrompt, currentShot.characterAssetIds), [blocking, currentShot.visualPrompt, currentShot.characterAssetIds]);

  const resolveMediaSrc = (rel: string | null | undefined) => {
    if (!rel || isSvgPlaceholderPath(rel)) return null;
    return rel.startsWith("data:") ? rel : client.mediaUrl(workspace.project.id, rel);
  };

  const world = sceneAsset?.spatialWorld;
  const depthSource = world?.backdropMode === "depth_mesh"
    ? world.candidates?.find((item) => item.mediaPath === world.worldAssetPath)?.sourcePath
    : undefined;
  const sceneImageUrl = resolveMediaSrc(depthSource ?? sceneAsset?.mediaPath);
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
    if (!reply.update(ws => ({ ...ws, assets: ws.assets.map((a) => (a.id === updated.id ? updated : a)) }))) return;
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
    if (!reply.update(ws => ({ ...ws, assets: ws.assets.map((a) => (a.id === updated.id ? updated : a)) }))) return;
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
      if (!reply.update(ws => ({ ...ws, shots: ws.shots.map((x) => (x.id === updated.id ? updated : x)) }))) return;
      showToast("已保存 3D 走位草稿（未烘焙，不改变本镜生成设置）");
    } catch (err) {
      showToast(`保存草稿失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    } finally {
      setSavingDraft(false);
    }
  }

  async function handleBakeAndApply(opts?: { openFirstFrameGen?: boolean; openEndFrameGen?: boolean }) {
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
      const openFrameGen = opts?.openEndFrameGen ? "end_frame" : opts?.openFirstFrameGen ? "first_frame" : null;
      const effectiveBlocking =
        openFrameGen && blocking.renderPass !== "backdrop_composite"
          ? { ...blocking, renderPass: "backdrop_composite" as const }
          : blocking;
      const captured = canvasHandleRef.current.captureSequence({
        fps,
        durationSec: clipSec,
        renderPassOverride: effectiveBlocking.renderPass,
      });
      const res = await client.bakeShotSpatialStage({
        projectId: workspace.project.id,
        shotId: currentShot.id,
        blocking: effectiveBlocking,
        fps,
        framesDataUrls: captured.framesDataUrls,
        firstFrameDataUrl: captured.firstFrameDataUrl,
        lastFrameDataUrl: captured.lastFrameDataUrl,
        bindReferenceVideo: bindReferenceVideo && routeSupport.supportsDirectRefVideo,
        bindFirstFrameTake:
          !openFrameGen && bindFirstFrameTake && effectiveBlocking.renderPass === "backdrop_composite",
        bindEndFrame:
          !openFrameGen && bindEndFrame && routeSupport.supportsFirstLast && effectiveBlocking.renderPass === "backdrop_composite",
      });
      if (res.ok && res.workspace) {
        if (!reply.apply(res.workspace)) return;
        onClose();
        if (openFrameGen === "first_frame") {
          showToast("起镜 3D 构图已烘焙，正在按此机位与锁定形象准备首帧生成确认…", 3800);
          void useAiGenerationStore.getState().openGenerationConfirm(currentShot.id, "image", "first_frame");
        } else if (openFrameGen === "end_frame") {
          showToast("收镜 3D 构图已烘焙，正在按此收镜机位与锁定首帧准备尾帧生成确认…", 3800);
          void useAiGenerationStore.getState().openEndFrameConfirm(currentShot.id);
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
  return {
    open, onClose, workspace, currentShot, prevShot, onSelectShot, showToast, routeSupport,
    client, epShots, sceneShots, currentShotIdx, prevShotItem, nextShotItem, scene, sceneAsset,
    prevEffectiveBlocking, bindingScene, setBindingScene, sidebarTab, setSidebarTab, viewMode,
    setViewMode, previewRenderPass, setPreviewRenderPass, previewAspect, setPreviewAspect,
    activeEdge, setActiveEdge, history, blocking, setBlocking, handleChangeBlocking,
    projectAspect, displayBlocking, handleCanvasBlockingChange, selectedActorId,
    setSelectedActorId, playProgress, setPlayProgress, playing, setPlaying, baking, calibrating,
    setCalibrating, otsFlip, setOtsFlip, hasRealFirstFrame, bindReferenceVideo,
    setBindReferenceVideo, bindFirstFrameTake, setBindFirstFrameTake, bindEndFrame,
    setBindEndFrame, savingDraft, worldModalOpen, setWorldModalOpen, worldLoadError,
    setWorldLoadError, canvasHandleRef, axisReport, promptPreview, sceneImageUrl, worldAssetUrl,
    actorImageUrls, handleSaveBookmark, handleDeleteBookmark, guideDurationSec, handleSaveDraft,
    handleBakeAndApply,
  };
}
