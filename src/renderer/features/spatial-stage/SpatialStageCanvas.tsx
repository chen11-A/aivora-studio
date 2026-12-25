import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import * as THREE from "three";
import type { AspectRatio } from "@shared/types/domain";
import type { SceneSpatialWorld, ShotSpatialBlocking, SpatialRenderPass, Vec3Tuple } from "@shared/types/spatial-stage";
import {
  applyKeyLightAndGizmo,
  buildActorRig,
  buildTerrainGeometry,
  computeBlockingStructureKey,
  interpolateSpatialStageAt,
  renderSoftwareFallback3dFrame,
  type BuiltStageRefs,
} from "./spatial-scene-builders";
import { disposeObject3DTree, populateSceneWorldLayer } from "./spatial-world-loaders";
import { updateTopdownCameraView } from "./spatial-camera-gizmo";
import {
  applyCameraLocalPan,
  applyTopdownDragUpdate,
  applyViewfinderFlyStep,
  createDynamicDepthMaterial,
  hitTestTopdownHandle,
  updateDynamicDepthRange,
  type TopdownDragTarget,
} from "./spatial-viewport-controls";

export type SpatialStageViewMode = "camera" | "topdown";
export type EditableKeyframeEdge = "start" | "end";

export type SpatialStageCanvasHandle = {
  captureSequence: (opts: { fps: number; durationSec: number }) => {
    framesDataUrls: string[];
    firstFrameDataUrl: string;
    lastFrameDataUrl: string;
  };
};

type Props = {
  aspectRatio: AspectRatio;
  blocking: ShotSpatialBlocking;
  previewRenderPass?: SpatialRenderPass;
  playProgress: number;
  viewMode: SpatialStageViewMode;
  activeEdge: EditableKeyframeEdge;
  selectedActorId: string | null;
  sceneImageUrl: string | null;
  worldAssetUrl: string | null;
  actorImageUrls?: Record<string, string>;
  spatialWorld: SceneSpatialWorld | null | undefined;
  onSelectActor: (assetId: string) => void;
  onChangeBlocking: (next: ShotSpatialBlocking) => void;
  onWorldError?: (message: string | null) => void;
};

export const SpatialStageCanvas = forwardRef<SpatialStageCanvasHandle, Props>(
  function SpatialStageCanvas(props, ref) {
    const {
      aspectRatio,
      blocking,
      previewRenderPass = blocking.renderPass,
      playProgress,
      viewMode,
      activeEdge,
      selectedActorId,
      sceneImageUrl,
      worldAssetUrl,
      actorImageUrls,
      spatialWorld,
      onSelectActor,
      onChangeBlocking,
      onWorldError,
    } = props;

    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const webglRef = useRef<THREE.WebGLRenderer | null>(null);
    const stageRefs = useRef<BuiltStageRefs | null>(null);
    const shotCamRef = useRef<THREE.PerspectiveCamera | null>(null);
    const topCamRef = useRef<THREE.OrthographicCamera | null>(null);
    const depthMatRef = useRef<THREE.ShaderMaterial | null>(null);
    const cameraGizmoRef = useRef<THREE.Group | null>(null);
    const worldReadyRef = useRef(false);
    const topHalfHRef = useRef(6.5);
    const [softwareMode, setSoftwareMode] = useState(false);
    const [worldLoadTick, setWorldLoadTick] = useState(0);

    // Latest blocking ref so structure effect only rebuilds on topology/texture changes (zero drag flicker!)
    const blockingRef = useRef(blocking);
    blockingRef.current = blocking;
    const structureKey = computeBlockingStructureKey(blocking, actorImageUrls);

    const width = aspectRatio === "9:16" ? 720 : 1280;
    const height = aspectRatio === "9:16" ? 1280 : 720;

    // Initialize scene + WebGLRenderer once
    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const scene = new THREE.Scene();
      scene.background = new THREE.Color(0x0b1220);
      scene.add(new THREE.AmbientLight(0xffffff, 0.72));
      const keyLight = new THREE.DirectionalLight(0xf8fafc, 1.45);
      keyLight.castShadow = true;
      keyLight.shadow.mapSize.set(1024, 1024);
      scene.add(keyLight);
      const rimLight = new THREE.DirectionalLight(0x38bdf8, 0.45);
      rimLight.position.set(0, 4, -8);
      scene.add(rimLight);

      const terrainGroup = new THREE.Group();
      const shadowCatcher = new THREE.Mesh(
        new THREE.PlaneGeometry(36, 36),
        new THREE.ShadowMaterial({ color: 0x0a0a12, opacity: 0.42 }),
      );
      shadowCatcher.rotation.x = -Math.PI / 2;
      shadowCatcher.receiveShadow = true;
      shadowCatcher.visible = false;

      const worldLayerGroup = new THREE.Group();
      const actorsGroup = new THREE.Group();
      const gizmoGroup = new THREE.Group();
      const cameraGizmoGroup = new THREE.Group();
      cameraGizmoGroup.visible = false;
      cameraGizmoRef.current = cameraGizmoGroup;
      scene.add(worldLayerGroup, terrainGroup, shadowCatcher, actorsGroup, gizmoGroup, cameraGizmoGroup);

      depthMatRef.current = createDynamicDepthMaterial();
      stageRefs.current = {
        scene,
        terrainGroup,
        shadowCatcher,
        worldLayerGroup,
        actorsGroup,
        gizmoGroup,
        keyLight,
        actorRigs: new Map(),
      };
      const shotCam = new THREE.PerspectiveCamera(45, width / height, 0.2, 48);
      shotCam.rotation.order = "YXZ";
      shotCamRef.current = shotCam;
      const aspect = width / height;
      const halfH = 6.5;
      const topCam = new THREE.OrthographicCamera(-halfH * aspect, halfH * aspect, halfH, -halfH, 0.1, 45);
      topCam.position.set(0, 14, 0.01);
      topCam.lookAt(0, 0, 0);
      topCamRef.current = topCam;

      try {
        const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
        renderer.setPixelRatio(1);
        renderer.setSize(width, height, false);
        renderer.shadowMap.enabled = true;
        renderer.shadowMap.type = THREE.PCFSoftShadowMap;
        webglRef.current = renderer;
        setSoftwareMode(false);
      } catch {
        webglRef.current = null;
        setSoftwareMode(true);
      }

      return () => {
        disposeObject3DTree(scene);
        depthMatRef.current?.dispose();
        depthMatRef.current = null;
        if (webglRef.current) {
          webglRef.current.dispose();
          webglRef.current = null;
        }
      };
    }, [width, height]);

    // Load 2.5D backdrop / depth mesh / GLB / 3DGS world layer when scene media changes
    useEffect(() => {
      const refs = stageRefs.current;
      if (!refs || softwareMode) return;
      let disposed = false;
      let failed = false;
      worldReadyRef.current = false;
      onWorldError?.(null);
      void populateSceneWorldLayer({
        targetGroup: refs.worldLayerGroup,
        sceneImageUrl,
        worldAssetUrl,
        spatialWorld,
        isDisposed: () => disposed,
        onLoaded: () => setWorldLoadTick((n) => n + 1),
        onError: (msg) => { failed = true; onWorldError?.(msg); },
      }).then(() => { if (!disposed && !failed) worldReadyRef.current = true; });
      return () => {
        disposed = true;
        worldReadyRef.current = false;
      };
    }, [sceneImageUrl, worldAssetUrl, spatialWorld, softwareMode, onWorldError]);

    // Rebuild geometry & load standee textures ONLY when topology/pose/prop/url changes (NOT on drag!)
    useEffect(() => {
      const refs = stageRefs.current;
      if (!refs) return;
      const b = blockingRef.current;
      let disposed = false;
      disposeObject3DTree(refs.terrainGroup);
      refs.terrainGroup.clear();
      refs.terrainGroup.add(buildTerrainGeometry(b.terrainPreset));

      disposeObject3DTree(refs.actorsGroup);
      refs.actorsGroup.clear();
      refs.actorRigs.clear();
      for (const actor of b.actors) {
        const { rig, pathLine } = buildActorRig(actor, actorImageUrls?.[actor.assetId] ?? null, {
          isDisposed: () => disposed,
          onStandeeLoaded: () => setWorldLoadTick((n) => n + 1),
        });
        refs.actorsGroup.add(rig.root);
        if (pathLine) refs.actorsGroup.add(pathLine);
        refs.actorRigs.set(actor.assetId, rig);
      }
      return () => {
        disposed = true;
      };
    }, [structureKey]);

    // Lightweight light-gizmo update (no geometry rebuild of actors or terrain)
    useEffect(() => {
      const refs = stageRefs.current;
      if (!refs) return;
      disposeObject3DTree(refs.gizmoGroup);
      applyKeyLightAndGizmo(refs.keyLight, refs.gizmoGroup, blocking.lightAzimuthDeg, blocking.lightElevationDeg);
    }, [blocking.lightAzimuthDeg, blocking.lightElevationDeg]);

    // Fast render pass update on every drag / playhead tick
    useEffect(() => {
      const canvas = canvasRef.current;
      const refs = stageRefs.current;
      const shotCam = shotCamRef.current;
      const topCam = topCamRef.current;
      const depthMat = depthMatRef.current;
      if (!canvas || !refs || !shotCam || !topCam) return;

      if (softwareMode || !webglRef.current) {
        const ctx = canvas.getContext("2d");
        if (ctx) renderSoftwareFallback3dFrame(ctx, width, height, { ...blocking, renderPass: previewRenderPass }, playProgress);
        return;
      }

      const isTopDown = viewMode === "topdown";
      const isDepth = previewRenderPass === "depth" && !isTopDown;
      const isComposite = previewRenderPass === "backdrop_composite";

      const camGizmo = cameraGizmoRef.current;
      if (camGizmo) {
        camGizmo.visible = isTopDown;
        if (isTopDown) topHalfHRef.current = updateTopdownCameraView(camGizmo, topCam, blocking, width / height);
      }

      interpolateSpatialStageAt(refs, shotCam, blocking, playProgress, isDepth, isTopDown);
      // 透明阴影捕捉面：在「场景背景合成」通道隐藏深灰 3D 地板，避免与 2D 场景地面透视打架
      const showBackdropFloor = isComposite && Boolean(sceneImageUrl) && !isTopDown;
      refs.terrainGroup.visible = !showBackdropFloor;
      refs.shadowCatcher.visible = showBackdropFloor;
      // 修复缺陷 1：Z-Depth 通道保留已加载的外部 3D 世界（GLB / 真深度网格 / 点云），不再强制隐藏！
      const hasWorldAsset = Boolean(worldAssetUrl);
      refs.worldLayerGroup.visible = isTopDown || isComposite || (isDepth && hasWorldAsset);
      refs.gizmoGroup.visible = !isDepth;
      if (isDepth && depthMat) {
        updateDynamicDepthRange(depthMat, blocking, shotCam);
        refs.scene.overrideMaterial = depthMat;
      } else {
        refs.scene.overrideMaterial = null;
      }
      refs.scene.background = new THREE.Color(isDepth ? 0x050505 : 0x0b1220);

      webglRef.current.render(refs.scene, isTopDown ? topCam : shotCam);
      refs.scene.overrideMaterial = null;
    }, [blocking, previewRenderPass, playProgress, viewMode, softwareMode, width, height, worldLoadTick, sceneImageUrl, worldAssetUrl]);

    useImperativeHandle(ref, () => ({
      captureSequence: ({ fps, durationSec }) => {
        const canvas = canvasRef.current;
        const refs = stageRefs.current;
        const shotCam = shotCamRef.current;
        const depthMat = depthMatRef.current;
        if (!canvas || !refs || !shotCam) throw new Error("3D 舞台画布尚未就绪");
        if (softwareMode && (sceneImageUrl || worldAssetUrl)) throw new Error("WebGL 不可用：当前仅显示简化走位示意，无法烘焙已绑定的场景或模型。请恢复 WebGL 后重试。");
        if ((sceneImageUrl || worldAssetUrl) && !worldReadyRef.current) throw new Error("场景尚未加载完成或加载失败，不能烘焙为空白参考。请等待或检查场景素材。");
        const totalFrames = Math.max(8, Math.min(360, Math.round(fps * Math.max(1, Math.min(15, durationSec)))));
        const framesDataUrls: string[] = [];

        const isDepth = blocking.renderPass === "depth";
        const isComposite = blocking.renderPass === "backdrop_composite";
        const showBackdropFloor = isComposite && Boolean(sceneImageUrl);
        refs.terrainGroup.visible = !showBackdropFloor;
        refs.shadowCatcher.visible = showBackdropFloor;
        refs.worldLayerGroup.visible = isComposite || (isDepth && Boolean(worldAssetUrl));
        refs.gizmoGroup.visible = false;
        if (cameraGizmoRef.current) cameraGizmoRef.current.visible = false;
        refs.scene.overrideMaterial = isDepth && depthMat ? depthMat : null;
        refs.scene.background = new THREE.Color(isDepth ? 0x050505 : 0x0b1220);

        for (let i = 0; i < totalFrames; i += 1) {
          const t = totalFrames <= 1 ? 0 : i / (totalFrames - 1);
          if (softwareMode || !webglRef.current) {
            const ctx = canvas.getContext("2d");
            if (ctx) renderSoftwareFallback3dFrame(ctx, width, height, blocking, t);
          } else {
            interpolateSpatialStageAt(refs, shotCam, blocking, t, isDepth, false);
            if (isDepth && depthMat) updateDynamicDepthRange(depthMat, blocking, shotCam);
            webglRef.current.render(refs.scene, shotCam);
          }
          framesDataUrls.push(canvas.toDataURL("image/jpeg", 0.9));
        }

        // Restore live viewport
        const liveTopDown = viewMode === "topdown";
        const liveDepth = previewRenderPass === "depth" && !liveTopDown;
        const liveComposite = previewRenderPass === "backdrop_composite";
        const liveBackdropFloor = liveComposite && Boolean(sceneImageUrl) && !liveTopDown;
        refs.terrainGroup.visible = !liveBackdropFloor;
        refs.shadowCatcher.visible = liveBackdropFloor;
        refs.worldLayerGroup.visible = liveTopDown || liveComposite || (liveDepth && Boolean(worldAssetUrl));
        refs.gizmoGroup.visible = !liveDepth;
        if (cameraGizmoRef.current) cameraGizmoRef.current.visible = viewMode === "topdown";
        refs.scene.overrideMaterial = null;
        if (webglRef.current) {
          interpolateSpatialStageAt(refs, shotCam, blocking, playProgress, liveDepth, viewMode === "topdown");
          refs.scene.overrideMaterial = liveDepth && depthMat ? depthMat : null;
          if (liveDepth && depthMat) updateDynamicDepthRange(depthMat, blocking, shotCam);
          refs.scene.background = new THREE.Color(liveDepth ? 0x050505 : 0x0b1220);
          webglRef.current.render(refs.scene, viewMode === "topdown" && topCamRef.current ? topCamRef.current : shotCam);
          refs.scene.overrideMaterial = null;
        } else {
          const ctx = canvas.getContext("2d");
          if (ctx) renderSoftwareFallback3dFrame(ctx, width, height, { ...blocking, renderPass: previewRenderPass }, playProgress);
        }
        return {
          framesDataUrls,
          firstFrameDataUrl: framesDataUrls[0]!,
          lastFrameDataUrl: framesDataUrls[framesDataUrls.length - 1]!,
        };
      },
    }));

    const dragRef = useRef<{
      startX: number;
      startY: number;
      button: number;
      shift: boolean;
      topdownTarget: TopdownDragTarget | null;
      origBlocking: ShotSpatialBlocking;
    } | null>(null);

    function mapClientToTopDownXZ(clientX: number, clientY: number): [number, number] | null {
      const el = canvasRef.current;
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      const nx = ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
      const ny = ((clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1;
      const halfH = topHalfHRef.current;
      return [Number((nx * halfH * (width / height)).toFixed(2)), Number((ny * halfH).toFixed(2))];
    }

    // Viewfinder WASD/QE horizon-locked fly-through keyboard handler
    function handleKeyDown(e: React.KeyboardEvent<HTMLCanvasElement>) {
      if (viewMode !== "camera") return;
      const key = e.key.toLowerCase();
      const move =
        key === "w" ? { forward: 1, right: 0, up: 0 }
          : key === "s" ? { forward: -1, right: 0, up: 0 }
            : key === "a" ? { forward: 0, right: -1, up: 0 }
              : key === "d" ? { forward: 0, right: 1, up: 0 }
                : key === "e" ? { forward: 0, right: 0, up: 1 }
                  : key === "q" ? { forward: 0, right: 0, up: -1 }
                    : null;
      if (!move) return;
      e.preventDefault();
      const poseKey = activeEdge === "start" ? "cameraStart" : "cameraEnd";
      const nextPose = applyViewfinderFlyStep(blocking[poseKey], move, e.shiftKey ? 0.7 : 0.3);
      onChangeBlocking({ ...blocking, [poseKey]: nextPose });
    }

    return (
      <div className="relative flex-1 min-h-[340px] rounded-xl bg-[#070b14] border border-[var(--border-subtle)] flex items-center justify-center overflow-hidden select-none">
        <canvas
          ref={canvasRef}
          width={width}
          height={height}
          tabIndex={0}
          data-testid="spatial-stage-canvas"
          onKeyDown={handleKeyDown}
          onContextMenu={(e) => e.preventDefault()}
          onPointerDown={(e) => {
            e.currentTarget.focus();
            e.currentTarget.setPointerCapture(e.pointerId);
            let tdTarget: TopdownDragTarget | null = null;
            if (viewMode === "topdown") {
              const xz = mapClientToTopDownXZ(e.clientX, e.clientY);
              if (xz) {
                tdTarget = hitTestTopdownHandle(xz, blocking, activeEdge);
                if (tdTarget?.kind === "actor") onSelectActor(tdTarget.assetId);
                else if (!tdTarget && selectedActorId) tdTarget = { kind: "actor", assetId: selectedActorId };
              }
            }
            dragRef.current = {
              startX: e.clientX,
              startY: e.clientY,
              button: e.button,
              shift: e.shiftKey,
              topdownTarget: tdTarget,
              origBlocking: blocking,
            };
          }}
          onPointerMove={(e) => {
            const drag = dragRef.current;
            if (!drag) return;
            if (viewMode === "topdown") {
              const xz = mapClientToTopDownXZ(e.clientX, e.clientY);
              if (!xz || !drag.topdownTarget) return;
              onChangeBlocking(applyTopdownDragUpdate(drag.origBlocking, drag.topdownTarget, xz));
              return;
            }
            const dx = (e.clientX - drag.startX) * 0.011;
            const dy = (e.clientY - drag.startY) * 0.011;
            const origPose = activeEdge === "start" ? drag.origBlocking.cameraStart : drag.origBlocking.cameraEnd;
            let nextPose = origPose;
            if (drag.shift || drag.button === 2) {
              nextPose = applyCameraLocalPan(origPose, dx, dy);
            } else {
              const [px, py, pz] = origPose.position;
              const [tx, , tz] = origPose.target;
              const relX = px - tx;
              const relZ = pz - tz;
              const radius = Math.max(1.1, Math.hypot(relX, relZ));
              const theta = Math.atan2(relX, relZ) - dx;
              nextPose = {
                ...origPose,
                position: [
                  Number((tx + radius * Math.sin(theta)).toFixed(2)),
                  Number(Math.max(0.35, Math.min(9.5, py + dy * 2.4)).toFixed(2)),
                  Number((tz + radius * Math.cos(theta)).toFixed(2)),
                ],
              };
            }
            onChangeBlocking({
              ...drag.origBlocking,
              ...(activeEdge === "start" ? { cameraStart: nextPose } : { cameraEnd: nextPose }),
            });
          }}
          onPointerUp={() => {
            dragRef.current = null;
          }}
          onWheel={(e) => {
            if (viewMode !== "camera") return;
            const pose = activeEdge === "start" ? blocking.cameraStart : blocking.cameraEnd;
            const vx = pose.position[0] - pose.target[0];
            const vy = pose.position[1] - pose.target[1];
            const vz = pose.position[2] - pose.target[2];
            const factor = e.deltaY > 0 ? 1.08 : 0.92;
            const dist = Math.hypot(vx, vy, vz);
            if ((dist < 1.2 && factor < 1) || (dist > 18 && factor > 1)) return;
            const nextPose = {
              ...pose,
              position: [
                Number((pose.target[0] + vx * factor).toFixed(2)),
                Number(Math.max(0.35, pose.target[1] + vy * factor).toFixed(2)),
                Number((pose.target[2] + vz * factor).toFixed(2)),
              ] as Vec3Tuple,
            };
            onChangeBlocking({
              ...blocking,
              ...(activeEdge === "start" ? { cameraStart: nextPose } : { cameraEnd: nextPose }),
            });
          }}
          className="max-w-full max-h-[54vh] w-auto h-auto rounded-lg shadow-lg cursor-grab active:cursor-grabbing outline-none"
        />

        <div className="pointer-events-none absolute top-2.5 left-3 flex items-center gap-1.5 text-[11px]">
          <span className="px-2 py-0.5 rounded-md bg-black/65 text-slate-100 border border-white/10">
            {viewMode === "camera"
              ? `导演取景器 (${aspectRatio}) · 拖拽环绕 / 右键平移 / WASD·QE 飞行`
              : `俯视沙盘 · 可拖拽角色、机位方块或目标圆环`}
          </span>
          {blocking.actors.map((act) => (
            <span
              key={act.assetId}
              className="px-1.5 py-0.5 rounded bg-black/65 text-slate-100 border border-white/10 inline-flex items-center gap-1"
            >
              <span className="w-2 h-2 rounded-full inline-block" style={{ backgroundColor: act.colorHex }} />
              <span>{act.label}</span>
            </span>
          ))}
        </div>
        {softwareMode && <div role="alert" className="absolute bottom-2 left-2 right-2 rounded bg-black/85 p-2 text-xs text-white">WebGL 不可用，当前仅为简化走位示意，不显示真实场景网格、深度或角色立绘；不能据此确认遮挡。</div>}
      </div>
    );
  },
);
