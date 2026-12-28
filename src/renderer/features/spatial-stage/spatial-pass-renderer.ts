import * as THREE from "three";
import type { ShotSpatialBlocking, SpatialRenderPass } from "@shared/types/spatial-stage";
import { OPENPOSE_LAYER } from "./spatial-mannequin-rig";
import { renderSobelEdgeCanvasInPlace } from "./spatial-openpose-canny";
import { interpolateSpatialStageAt, type BuiltStageRefs } from "./spatial-scene-builders";
import { updateDynamicDepthRange } from "./spatial-viewport-controls";

export function renderWebglSpatialPassFrame(params: {
  renderer: THREE.WebGLRenderer;
  refs: BuiltStageRefs;
  shotCam: THREE.PerspectiveCamera;
  activeCam: THREE.Camera;
  depthMat: THREE.ShaderMaterial | null;
  blocking: ShotSpatialBlocking;
  tNorm: number;
  pass: SpatialRenderPass;
  isTopDown: boolean;
  sceneImageUrl?: string | null;
  worldAssetUrl?: string | null;
  showGizmos: boolean;
}): void {
  const {
    renderer,
    refs,
    shotCam,
    activeCam,
    depthMat,
    blocking,
    tNorm,
    pass,
    isTopDown,
    sceneImageUrl,
    worldAssetUrl,
    showGizmos,
  } = params;

  const isDepth = pass === "depth" && !isTopDown;
  const isOpenPose = pass === "openpose" && !isTopDown;
  const isCanny = pass === "canny" && !isTopDown;
  const isComposite = pass === "backdrop_composite";

  interpolateSpatialStageAt(refs, shotCam, blocking, tNorm, isDepth || isOpenPose || isCanny, isTopDown);

  const showBackdropFloor = isComposite && Boolean(sceneImageUrl) && !isTopDown;
  refs.terrainGroup.visible = !isOpenPose && !showBackdropFloor;
  refs.shadowCatcher.visible = !isOpenPose && showBackdropFloor;
  refs.worldLayerGroup.visible =
    !isOpenPose && (isTopDown || isComposite || ((isDepth || isCanny) && Boolean(worldAssetUrl)));
  refs.gizmoGroup.visible = showGizmos && !isDepth && !isOpenPose && !isCanny;

  if (isDepth && depthMat) {
    updateDynamicDepthRange(depthMat, blocking, shotCam);
    refs.scene.overrideMaterial = depthMat;
  } else {
    refs.scene.overrideMaterial = null;
  }

  refs.scene.background = new THREE.Color(isOpenPose ? 0x000000 : isDepth || isCanny ? 0x050505 : 0x0b1220);

  if (isOpenPose) {
    activeCam.layers.set(OPENPOSE_LAYER);
  } else {
    activeCam.layers.set(0);
  }

  renderer.render(refs.scene, activeCam);
  refs.scene.overrideMaterial = null;
  activeCam.layers.set(0);
}

/**
 * Encodes a rendered 3D stage frame to JPEG data URL, running client-side Sobel edge extraction
 * when baking the `canny` ControlNet structural lineart pass.
 */
export function encodeSpatialPassFrameDataUrl(
  sourceCanvas: HTMLCanvasElement,
  pass: SpatialRenderPass,
  width: number,
  height: number,
  scratchCanvas?: HTMLCanvasElement | null,
): string {
  if (pass === "canny" && typeof document !== "undefined") {
    const target = scratchCanvas ?? document.createElement("canvas");
    if (target.width !== width) target.width = width;
    if (target.height !== height) target.height = height;
    const ctx = target.getContext("2d");
    if (ctx) {
      ctx.drawImage(sourceCanvas, 0, 0, width, height);
      renderSobelEdgeCanvasInPlace(target, 38);
      return target.toDataURL("image/jpeg", 0.92);
    }
  }
  return sourceCanvas.toDataURL("image/jpeg", 0.9);
}
