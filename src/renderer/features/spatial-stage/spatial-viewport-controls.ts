import * as THREE from "three";
import type { ShotSpatialBlocking, SpatialCameraPose, Vec3Tuple } from "@shared/types/spatial-stage";

export type TopdownDragTarget =
  | { kind: "actor"; assetId: string }
  | { kind: "camera"; edge: "start" | "end" }
  | { kind: "target"; edge: "start" | "end" };

/**
 * Dynamic linear depth shader whose near/far range adapts to actual scene/camera distance
 * so close-ups never clip solid white and wide shots never crush to solid black.
 */
export function createDynamicDepthMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uNear: { value: 1.0 },
      uFar: { value: 18.0 },
    },
    vertexShader: [
      "varying float vViewZ;",
      "void main() {",
      "  vec4 mvPos = modelViewMatrix * vec4(position, 1.0);",
      "  vViewZ = -mvPos.z;",
      "  gl_Position = projectionMatrix * mvPos;",
      "}",
    ].join("\n"),
    fragmentShader: [
      "uniform float uNear;",
      "uniform float uFar;",
      "varying float vViewZ;",
      "void main() {",
      "  float span = max(0.5, uFar - uNear);",
      "  float norm = clamp((uFar - vViewZ) / span, 0.0, 1.0);",
      "  float d = pow(norm, 0.85);",
      "  gl_FragColor = vec4(vec3(d), 1.0);",
      "}",
    ].join("\n"),
    side: THREE.DoubleSide,
  });
}

export function updateDynamicDepthRange(
  mat: THREE.ShaderMaterial,
  blocking: ShotSpatialBlocking,
  camera: THREE.PerspectiveCamera,
): void {
  const camPos = camera.position;
  let minD = Infinity;
  let maxD = 0;
  for (const actor of blocking.actors) {
    for (const pt of [actor.startPos, actor.endPos]) {
      const d = Math.hypot(pt[0] - camPos.x, pt[1] + 0.9 - camPos.y, pt[2] - camPos.z);
      minD = Math.min(minD, d);
      maxD = Math.max(maxD, d);
    }
  }
  const near = Number.isFinite(minD) ? Math.max(0.4, minD - 2.0) : 0.8;
  const far = Number.isFinite(maxD) ? Math.max(near + 6.0, maxD + 10.0) : 20.0;
  mat.uniforms.uNear!.value = near;
  mat.uniforms.uFar!.value = far;
}

/**
 * Camera-local pan (fixes bug where panning sideways along ±X pushed forward/back on world X).
 */
export function applyCameraLocalPan(
  origPose: SpatialCameraPose,
  dxNorm: number,
  dyNorm: number,
): SpatialCameraPose {
  const forward = new THREE.Vector3(
    origPose.target[0] - origPose.position[0],
    origPose.target[1] - origPose.position[1],
    origPose.target[2] - origPose.position[2],
  ).normalize();
  const worldUp = new THREE.Vector3(0, 1, 0);
  const right = new THREE.Vector3().crossVectors(forward, worldUp);
  if (right.lengthSq() < 1e-4) right.set(1, 0, 0);
  right.normalize();
  const up = new THREE.Vector3().crossVectors(right, forward).normalize();

  const shift = new THREE.Vector3()
    .addScaledVector(right, -dxNorm * 2.2)
    .addScaledVector(up, dyNorm * 2.2);

  return {
    ...origPose,
    position: [
      Number((origPose.position[0] + shift.x).toFixed(2)),
      Number(Math.max(0.25, origPose.position[1] + shift.y).toFixed(2)),
      Number((origPose.position[2] + shift.z).toFixed(2)),
    ],
    target: [
      Number((origPose.target[0] + shift.x).toFixed(2)),
      Number(Math.max(0.15, origPose.target[1] + shift.y).toFixed(2)),
      Number((origPose.target[2] + shift.z).toFixed(2)),
    ],
  };
}

/**
 * First-person director viewfinder fly step (WASD = dolly/truck, QE = world Y pedestal, horizon locked).
 */
export function applyViewfinderFlyStep(
  pose: SpatialCameraPose,
  keys: { forward: number; right: number; up: number },
  stepSize = 0.35,
): SpatialCameraPose {
  const fwd = new THREE.Vector3(
    pose.target[0] - pose.position[0],
    0,
    pose.target[2] - pose.position[2],
  );
  if (fwd.lengthSq() < 1e-4) fwd.set(0, 0, -1);
  fwd.normalize();
  const rightVec = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();

  const move = new THREE.Vector3()
    .addScaledVector(fwd, keys.forward * stepSize)
    .addScaledVector(rightVec, keys.right * stepSize);
  const dy = keys.up * stepSize;

  return {
    ...pose,
    position: [
      Number((pose.position[0] + move.x).toFixed(2)),
      Number(Math.max(0.25, Math.min(12, pose.position[1] + dy)).toFixed(2)),
      Number((pose.position[2] + move.z).toFixed(2)),
    ],
    target: [
      Number((pose.target[0] + move.x).toFixed(2)),
      Number(Math.max(0.15, Math.min(10, pose.target[1] + dy)).toFixed(2)),
      Number((pose.target[2] + move.z).toFixed(2)),
    ],
  };
}

/**
 * Picks nearest draggable element in overhead blocking view:
 * camera handle > target handle > actor pedestal.
 */
export function hitTestTopdownHandle(
  xz: [number, number],
  blocking: ShotSpatialBlocking,
  activeEdge: "start" | "end",
): TopdownDragTarget | null {
  const pose = activeEdge === "start" ? blocking.cameraStart : blocking.cameraEnd;
  const camDist = Math.hypot(pose.position[0] - xz[0], pose.position[2] - xz[1]);
  if (camDist < 0.72) return { kind: "camera", edge: activeEdge };

  const targetDist = Math.hypot(pose.target[0] - xz[0], pose.target[2] - xz[1]);
  if (targetDist < 0.55) return { kind: "target", edge: activeEdge };

  let bestActor: string | null = null;
  let bestDist = Infinity;
  for (const act of blocking.actors) {
    const pos = activeEdge === "start" ? act.startPos : act.endPos;
    const d = Math.hypot(pos[0] - xz[0], pos[2] - xz[1]);
    if (d < 0.95 && d < bestDist) {
      bestDist = d;
      bestActor = act.assetId;
    }
  }
  return bestActor ? { kind: "actor", assetId: bestActor } : null;
}

export function applyTopdownDragUpdate(
  orig: ShotSpatialBlocking,
  target: TopdownDragTarget,
  xz: [number, number],
): ShotSpatialBlocking {
  const clampX = (v: number) => Number(Math.max(-9.5, Math.min(9.5, v)).toFixed(2));
  const clampZ = (v: number) => Number(Math.max(-9.5, Math.min(9.5, v)).toFixed(2));
  if (target.kind === "camera") {
    const key = target.edge === "start" ? "cameraStart" : "cameraEnd";
    const pose = orig[key];
    return { ...orig, [key]: { ...pose, position: [clampX(xz[0]), pose.position[1], clampZ(xz[1])] } };
  }
  if (target.kind === "target") {
    const key = target.edge === "start" ? "cameraStart" : "cameraEnd";
    const pose = orig[key];
    return { ...orig, [key]: { ...pose, target: [clampX(xz[0]), pose.target[1], clampZ(xz[1])] } };
  }
  const nextActors = orig.actors.map((act) => {
    if (act.assetId !== target.assetId) return act;
    const keepY = act.startPos[1];
    const nextPt: Vec3Tuple = [
      Math.max(-7.5, Math.min(7.5, xz[0])),
      keepY,
      Math.max(-5.5, Math.min(5.5, xz[1])),
    ];
    return { ...act, startPos: nextPt };
  });
  return { ...orig, actors: nextActors };
}

/**
 * Deterministic 1D fractal noise for procedural non-destructive handheld camera breathing.
 */
export function sampleHandheldOffset(
  preset: "fluid_head" | "breathing" | "handheld_cinema" | "action_shake",
  tSec: number,
): { dpitch: number; dyaw: number; droll: number; dx: number; dy: number } {
  if (preset === "fluid_head") return { dpitch: 0, dyaw: 0, droll: 0, dx: 0, dy: 0 };
  const s = (freq: number, phase: number) => Math.sin(tSec * freq * Math.PI * 2 + phase);
  if (preset === "breathing") {
    return {
      dpitch: 0.002 * s(0.25, 0.3),
      dyaw: 0.0018 * s(0.19, 1.7),
      droll: 0.001 * s(0.21, 3.1),
      dx: 0.004 * s(0.23, 0.9),
      dy: 0.006 * s(0.25, 2.2),
    };
  }
  if (preset === "handheld_cinema") {
    return {
      dpitch: 0.009 * s(0.6, 0.5) + 0.0028 * s(2.1, 1.9),
      dyaw: 0.008 * s(0.47, 2.4) + 0.0024 * s(1.85, 0.4),
      droll: 0.0048 * s(0.55, 4.1),
      dx: 0.012 * s(0.58, 1.1),
      dy: 0.014 * s(0.62, 2.7),
    };
  }
  return {
    dpitch: 0.025 * s(1.8, 0.2) + 0.012 * s(4.5, 1.3),
    dyaw: 0.022 * s(1.5, 2.1) + 0.01 * s(4.1, 3.6),
    droll: 0.018 * s(1.9, 0.8),
    dx: 0.032 * s(2.2, 1.4),
    dy: 0.035 * s(2.6, 3.0),
  };
}
