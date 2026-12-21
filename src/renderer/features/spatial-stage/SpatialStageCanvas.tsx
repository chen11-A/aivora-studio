import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import * as THREE from "three";
import type { AspectRatio } from "@shared/types/domain";
import type {
  SceneSpatialWorld,
  ShotSpatialBlocking,
  Vec3Tuple,
} from "@shared/types/spatial-stage";
import {
  applyKeyLightAndGizmo,
  buildActorRig,
  buildTerrainGeometry,
  interpolateSpatialStageAt,
  renderSoftwareFallback3dFrame,
  type BuiltStageRefs,
} from "./spatial-scene-builders";
import { disposeObject3DTree, populateSceneWorldLayer } from "./spatial-world-loaders";
import { updateTopdownCameraView } from "./spatial-camera-gizmo";

export type SpatialStageViewMode = "camera" | "topdown";
export type EditableKeyframeEdge = "start" | "end";

export type SpatialStageCanvasHandle = {
  captureSequence: (opts: {
    fps: number;
    durationSec: number;
  }) => {
    framesDataUrls: string[];
    firstFrameDataUrl: string;
    lastFrameDataUrl: string;
  };
};

type Props = {
  aspectRatio: AspectRatio;
  blocking: ShotSpatialBlocking;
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

const DEPTH_OVERRIDE_MAT = new THREE.ShaderMaterial({
  vertexShader: [
    "varying float vViewZ;",
    "void main() {",
    "  vec4 mvPos = modelViewMatrix * vec4(position, 1.0);",
    "  vViewZ = -mvPos.z;",
    "  gl_Position = projectionMatrix * mvPos;",
    "}",
  ].join("\n"),
  fragmentShader: [
    "varying float vViewZ;",
    "void main() {",
    "  float norm = clamp((13.5 - vViewZ) / (13.5 - 1.1), 0.0, 1.0);",
    "  float d = pow(norm, 0.82);",
    "  gl_FragColor = vec4(vec3(d), 1.0);",
    "}",
  ].join("\n"),
  side: THREE.DoubleSide,
});

export const SpatialStageCanvas = forwardRef<SpatialStageCanvasHandle, Props>(
  function SpatialStageCanvas(props, ref) {
    const {
      aspectRatio,
      blocking,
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
    const [softwareMode, setSoftwareMode] = useState(false);
    const [worldLoadTick, setWorldLoadTick] = useState(0);

    // 720p 预演分辨率（审计 P1）：与主流生视频模型的参考视频输入规格对齐
    const width = aspectRatio === "9:16" ? 720 : 1280;
    const height = aspectRatio === "9:16" ? 1280 : 720;
    const cameraGizmoRef = useRef<THREE.Group | null>(null);
    const topHalfHRef = useRef(6.5);

    // Initialize scene + WebGLRenderer once
    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      let disposed = false;

      const scene = new THREE.Scene();
      scene.background = new THREE.Color(0x0b1220);
      scene.add(new THREE.AmbientLight(0xffffff, 0.72));
      const keyLight = new THREE.DirectionalLight(0xf8fafc, 1.45);
      scene.add(keyLight);
      const rimLight = new THREE.DirectionalLight(0x38bdf8, 0.45);
      rimLight.position.set(0, 4, -8);
      scene.add(rimLight);

      const terrainGroup = new THREE.Group();
      const worldLayerGroup = new THREE.Group();
      const actorsGroup = new THREE.Group();
      const gizmoGroup = new THREE.Group();
      const cameraGizmoGroup = new THREE.Group();
      cameraGizmoGroup.visible = false;
      cameraGizmoRef.current = cameraGizmoGroup;
      scene.add(worldLayerGroup, terrainGroup, actorsGroup, gizmoGroup, cameraGizmoGroup);

      stageRefs.current = {
        scene,
        terrainGroup,
        worldLayerGroup,
        actorsGroup,
        gizmoGroup,
        keyLight,
        actorRigs: new Map(),
      };
      shotCamRef.current = new THREE.PerspectiveCamera(45, width / height, 0.2, 32);
      const aspect = width / height;
      const halfH = 6.5;
      const topCam = new THREE.OrthographicCamera(
        -halfH * aspect,
        halfH * aspect,
        halfH,
        -halfH,
        0.1,
        40,
      );
      topCam.position.set(0, 14, 0.01);
      topCam.lookAt(0, 0, 0);
      topCamRef.current = topCam;

      try {
        const renderer = new THREE.WebGLRenderer({
          canvas,
          antialias: true,
          preserveDrawingBuffer: true,
        });
        renderer.setPixelRatio(1);
        renderer.setSize(width, height, false);
        webglRef.current = renderer;
        setSoftwareMode(false);
      } catch {
        webglRef.current = null;
        setSoftwareMode(true);
      }

      return () => {
        disposed = true;
        disposeObject3DTree(scene);
        if (webglRef.current) {
          webglRef.current.dispose();
          webglRef.current = null;
        }
        void disposed;
      };
    }, [width, height]);

    // Load 2.5D backdrop / depth mesh / Phase 2 GLB / 3DGS world layer when scene media changes
    useEffect(() => {
      const refs = stageRefs.current;
      if (!refs || softwareMode) return;
      let disposed = false;
      onWorldError?.(null);
      void populateSceneWorldLayer({
        targetGroup: refs.worldLayerGroup,
        sceneImageUrl,
        worldAssetUrl,
        spatialWorld,
        isDisposed: () => disposed,
        onLoaded: () => setWorldLoadTick((n) => n + 1),
        onError: (msg) => onWorldError?.(msg),
      });
      return () => {
        disposed = true;
      };
    }, [sceneImageUrl, worldAssetUrl, spatialWorld, softwareMode, onWorldError]);

    // Rebuild terrain, actors, and light gizmo when blocking structure changes
    useEffect(() => {
      const refs = stageRefs.current;
      if (!refs) return;
      let disposed = false;
      disposeObject3DTree(refs.terrainGroup);
      refs.terrainGroup.clear();
      refs.terrainGroup.add(buildTerrainGeometry(blocking.terrainPreset));

      disposeObject3DTree(refs.actorsGroup);
      refs.actorsGroup.clear();
      refs.actorRigs.clear();
      for (const actor of blocking.actors) {
        const { rig, pathLine } = buildActorRig(actor, actorImageUrls?.[actor.assetId] ?? null, {
          isDisposed: () => disposed,
          onStandeeLoaded: () => setWorldLoadTick((n) => n + 1),
        });
        refs.actorsGroup.add(rig.root);
        if (pathLine) refs.actorsGroup.add(pathLine);
        refs.actorRigs.set(actor.assetId, rig);
      }

      disposeObject3DTree(refs.gizmoGroup);
      applyKeyLightAndGizmo(
        refs.keyLight,
        refs.gizmoGroup,
        blocking.lightAzimuthDeg,
        blocking.lightElevationDeg,
      );
      return () => {
        disposed = true;
      };
    }, [blocking, actorImageUrls]);

    // Render current frame whenever blocking, playhead, viewMode, or world asset updates
    useEffect(() => {
      const canvas = canvasRef.current;
      const refs = stageRefs.current;
      const shotCam = shotCamRef.current;
      const topCam = topCamRef.current;
      if (!canvas || !refs || !shotCam || !topCam) return;

      if (softwareMode || !webglRef.current) {
        const ctx = canvas.getContext("2d");
        if (ctx) renderSoftwareFallback3dFrame(ctx, width, height, blocking, playProgress);
        return;
      }

      const camGizmo = cameraGizmoRef.current;
      if (camGizmo) {
        camGizmo.visible = viewMode === "topdown";
        if (viewMode === "topdown") {
          topHalfHRef.current = updateTopdownCameraView(camGizmo, topCam, blocking, width / height);
        }
      }
      const isDepth = blocking.renderPass === "depth" && viewMode === "camera";
      const isTopDown = viewMode === "topdown";
      interpolateSpatialStageAt(refs, shotCam, blocking, playProgress, isDepth, isTopDown);
      refs.worldLayerGroup.visible =
        isTopDown || blocking.renderPass === "backdrop_composite";
      refs.gizmoGroup.visible = !isDepth;
      refs.scene.overrideMaterial = isDepth ? DEPTH_OVERRIDE_MAT : null;
      refs.scene.background = new THREE.Color(isDepth ? 0x050505 : 0x0b1220);

      webglRef.current.render(refs.scene, isTopDown ? topCam : shotCam);
      refs.scene.overrideMaterial = null;
    }, [blocking, playProgress, viewMode, softwareMode, width, height, worldLoadTick]);

    useImperativeHandle(ref, () => ({
      captureSequence: ({ fps, durationSec }) => {
        const canvas = canvasRef.current;
        const refs = stageRefs.current;
        const shotCam = shotCamRef.current;
        if (!canvas || !refs || !shotCam) {
          throw new Error("3D 舞台画布尚未就绪");
        }
        const totalFrames = Math.max(8, Math.min(240, Math.round(fps * Math.max(1, Math.min(10, durationSec)))));
        const framesDataUrls: string[] = [];

        const isDepth = blocking.renderPass === "depth";
        refs.worldLayerGroup.visible = blocking.renderPass === "backdrop_composite";
        refs.gizmoGroup.visible = false; // Clean output without light-arrow helper!
        if (cameraGizmoRef.current) cameraGizmoRef.current.visible = false;
        refs.scene.overrideMaterial = isDepth ? DEPTH_OVERRIDE_MAT : null;
        refs.scene.background = new THREE.Color(isDepth ? 0x050505 : 0x0b1220);

        for (let i = 0; i < totalFrames; i += 1) {
          const t = totalFrames <= 1 ? 0 : i / (totalFrames - 1);
          if (softwareMode || !webglRef.current) {
            const ctx = canvas.getContext("2d");
            if (ctx) renderSoftwareFallback3dFrame(ctx, width, height, blocking, t);
          } else {
            interpolateSpatialStageAt(refs, shotCam, blocking, t, isDepth, false);
            webglRef.current.render(refs.scene, shotCam);
          }
          framesDataUrls.push(canvas.toDataURL("image/jpeg", 0.9));
        }

        const firstFrameDataUrl = framesDataUrls[0]!;
        const lastFrameDataUrl = framesDataUrls[framesDataUrls.length - 1]!;

        // Restore live viewport state
        refs.gizmoGroup.visible = !isDepth;
        if (cameraGizmoRef.current) cameraGizmoRef.current.visible = viewMode === "topdown";
        refs.scene.overrideMaterial = null;
        if (webglRef.current) {
          const liveDepth = blocking.renderPass === "depth" && viewMode === "camera";
          interpolateSpatialStageAt(refs, shotCam, blocking, playProgress, liveDepth, viewMode === "topdown");
          webglRef.current.render(
            refs.scene,
            viewMode === "topdown" && topCamRef.current ? topCamRef.current : shotCam,
          );
        }
        return { framesDataUrls, firstFrameDataUrl, lastFrameDataUrl };
      },
    }));

    // Interactive mouse orbit (in camera view) & floor drag (in topdown view)
    const dragRef = useRef<{
      startX: number;
      startY: number;
      button: number;
      shift: boolean;
      origBlocking: ShotSpatialBlocking;
    } | null>(null);

    function mapClientToTopDownXZ(clientX: number, clientY: number): [number, number] | null {
      const el = canvasRef.current;
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      const nx = ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
      const ny = ((clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1;
      const aspect = width / height;
      const halfH = topHalfHRef.current;
      return [
        Number((nx * halfH * aspect).toFixed(2)),
        Number((ny * halfH).toFixed(2)),
      ];
    }

    return (
      <div className="relative flex-1 min-h-[340px] rounded-xl bg-[#070b14] border border-[var(--border-subtle)] flex items-center justify-center overflow-hidden select-none">
        <canvas
          ref={canvasRef}
          width={width}
          height={height}
          data-testid="spatial-stage-canvas"
          onContextMenu={(e) => e.preventDefault()}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            if (viewMode === "topdown") {
              const xz = mapClientToTopDownXZ(e.clientX, e.clientY);
              if (xz && blocking.actors.length > 0) {
                // Pick nearest actor if close, otherwise move currently selected actor
                let targetId = selectedActorId ?? blocking.actors[0]!.assetId;
                let bestDist = Infinity;
                for (const act of blocking.actors) {
                  const pos = activeEdge === "start" ? act.startPos : act.endPos;
                  const d = Math.hypot(pos[0] - xz[0], pos[2] - xz[1]);
                  if (d < 0.95 && d < bestDist) {
                    bestDist = d;
                    targetId = act.assetId;
                  }
                }
                onSelectActor(targetId);
              }
            }
            dragRef.current = {
              startX: e.clientX,
              startY: e.clientY,
              button: e.button,
              shift: e.shiftKey,
              origBlocking: blocking,
            };
          }}
          onPointerMove={(e) => {
            const drag = dragRef.current;
            if (!drag) return;
            if (viewMode === "topdown") {
              const xz = mapClientToTopDownXZ(e.clientX, e.clientY);
              if (!xz) return;
              const targetId = selectedActorId ?? drag.origBlocking.actors[0]?.assetId;
              if (!targetId) return;
              const nextActors = drag.origBlocking.actors.map((act) => {
                if (act.assetId !== targetId) return act;
                const keepY = activeEdge === "start" ? act.startPos[1] : act.endPos[1];
                const nextPt: Vec3Tuple = [
                  Math.max(-7.5, Math.min(7.5, xz[0])),
                  keepY,
                  Math.max(-5.5, Math.min(5.5, xz[1])),
                ];
                return activeEdge === "start"
                  ? { ...act, startPos: nextPt }
                  : { ...act, endPos: nextPt };
              });
              onChangeBlocking({ ...drag.origBlocking, actors: nextActors });
              return;
            }

            // Camera orbit / pan on active keyframe edge ('start' or 'end')
            const dx = (e.clientX - drag.startX) * 0.011;
            const dy = (e.clientY - drag.startY) * 0.011;
            const origPose =
              activeEdge === "start"
                ? drag.origBlocking.cameraStart
                : drag.origBlocking.cameraEnd;
            const [px, py, pz] = origPose.position;
            const [tx, ty, tz] = origPose.target;

            let nextPose = origPose;
            if (drag.shift || drag.button === 2) {
              nextPose = {
                ...origPose,
                position: [Number((px - dx * 2).toFixed(2)), Number(Math.max(0.25, py + dy * 2).toFixed(2)), pz],
                target: [Number((tx - dx * 2).toFixed(2)), Number(Math.max(0.2, ty + dy * 2).toFixed(2)), tz],
              };
            } else {
              const relX = px - tx;
              const relZ = pz - tz;
              const radius = Math.max(1.1, Math.hypot(relX, relZ));
              const theta = Math.atan2(relX, relZ) - dx;
              const nextY = Math.max(0.35, Math.min(9.5, py + dy * 2.4));
              nextPose = {
                ...origPose,
                position: [
                  Number((tx + radius * Math.sin(theta)).toFixed(2)),
                  Number(nextY.toFixed(2)),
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
          className="max-w-full max-h-[54vh] w-auto h-auto rounded-lg shadow-lg cursor-grab active:cursor-grabbing"
        />

        {/* Rule-of-thirds director framing guide & active edge badge */}
        <div className="pointer-events-none absolute top-2.5 left-3 flex items-center gap-1.5 text-[11px]">
          <span className="px-2 py-0.5 rounded-md bg-black/65 text-slate-100 border border-white/10">
            {viewMode === "camera"
              ? `导演取景器 (${aspectRatio}) · 拖拽旋转 ${activeEdge === "start" ? "起镜机位" : "收镜机位"}`
              : `俯视走位沙盘 · 点击拖拽角色 ${activeEdge === "start" ? "起镜位置" : "收镜终点"}`}
          </span>
          {blocking.actors.map((act) => (
            <span
              key={act.assetId}
              className="px-1.5 py-0.5 rounded bg-black/65 text-slate-100 border border-white/10 inline-flex items-center gap-1"
            >
              <span
                className="w-2 h-2 rounded-full inline-block"
                style={{ backgroundColor: act.colorHex }}
              />
              <span>{act.label}</span>
            </span>
          ))}
        </div>
      </div>
    );
  },
);
