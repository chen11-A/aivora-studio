import * as THREE from "three";
import type { ShotSpatialBlocking, SpatialCameraPose } from "./types/spatial-stage";

/**
 * Open-source 3D camera control exporters:
 * 1. CameraCtrl / RealEstate10K 19-column OpenCV normalized w2c `.txt`
 * 2. Wan 2.2 VACE spec rounding (`16x` resolution, `4n+1` frames, `#7F7F7F` neutral gray)
 * 3. Uni3C 7D custom trajectory JSON (`d_r, d_theta, d_phi, offsets, focal_length`)
 */

const GL_TO_CV = new THREE.Matrix4().makeScale(1, -1, -1);

function poseToMatrixWorldGL(pose: SpatialCameraPose): THREE.Matrix4 {
  const cam = new THREE.PerspectiveCamera(pose.fovDeg, 16 / 9, 0.1, 100);
  cam.position.set(pose.position[0], pose.position[1], pose.position[2]);
  cam.lookAt(pose.target[0], pose.target[1], pose.target[2]);
  cam.updateMatrixWorld(true);
  return cam.matrixWorld.clone();
}

function interpolatePose(a: SpatialCameraPose, b: SpatialCameraPose, t: number): SpatialCameraPose {
  const s = t * t * (3 - 2 * t);
  return {
    position: [
      a.position[0] + (b.position[0] - a.position[0]) * s,
      a.position[1] + (b.position[1] - a.position[1]) * s,
      a.position[2] + (b.position[2] - a.position[2]) * s,
    ],
    target: [
      a.target[0] + (b.target[0] - a.target[0]) * s,
      a.target[1] + (b.target[1] - a.target[1]) * s,
      a.target[2] + (b.target[2] - a.target[2]) * s,
    ],
    fovDeg: a.fovDeg + (b.fovDeg - a.fovDeg) * s,
  };
}

export function roundWanVaceFrameCount(targetFrames: number): number {
  const clamped = Math.max(5, Math.min(241, Math.round(targetFrames)));
  return Math.max(5, Math.round((clamped - 1) / 4) * 4 + 1);
}

export function roundToMultipleOf16(px: number): number {
  return Math.max(256, Math.round(px / 16) * 16);
}

/**
 * Exports normalized OpenCV (`+X right, +Y down, +Z forward`) RealEstate10K / CameraCtrl 19-column text.
 */
export function exportCameraCtrlTrajectoryTxt(params: {
  blocking: ShotSpatialBlocking;
  frameCount: number;
  fps: number;
  width: number;
  height: number;
}): string {
  const { blocking, frameCount, fps, width, height } = params;
  const total = Math.max(2, Math.round(frameCount));
  const invFirstGL = poseToMatrixWorldGL(blocking.cameraStart).invert();
  const lines: string[] = ["https://aivora.studio/local-camera-trajectory"];

  for (let i = 0; i < total; i += 1) {
    const t = i / (total - 1);
    const pose = interpolatePose(blocking.cameraStart, blocking.cameraEnd, t);
    const c2wGL = poseToMatrixWorldGL(pose);
    const relC2W_GL = new THREE.Matrix4().multiplyMatrices(invFirstGL, c2wGL);
    const relC2W_CV = new THREE.Matrix4().multiplyMatrices(GL_TO_CV, relC2W_GL).multiply(GL_TO_CV);
    const w2c = relC2W_CV.clone().invert().elements;
    const fyNorm = 0.5 / Math.tan(THREE.MathUtils.degToRad(pose.fovDeg) * 0.5);
    const fxNorm = fyNorm * (height / Math.max(1, width));
    const tsUs = Math.round((i / Math.max(1, fps)) * 1_000_000);
    lines.push(
      [
        tsUs,
        fxNorm.toFixed(6),
        fyNorm.toFixed(6),
        "0.500000",
        "0.500000",
        "0",
        "0",
        w2c[0]!.toFixed(6), w2c[4]!.toFixed(6), w2c[8]!.toFixed(6), w2c[12]!.toFixed(6),
        w2c[1]!.toFixed(6), w2c[5]!.toFixed(6), w2c[9]!.toFixed(6), w2c[13]!.toFixed(6),
        w2c[2]!.toFixed(6), w2c[6]!.toFixed(6), w2c[10]!.toFixed(6), w2c[14]!.toFixed(6),
      ].join(" "),
    );
  }
  return lines.join("\n");
}

export type Uni3cCustomTrajectory = {
  traj_type: "custom";
  d_r: number;
  d_theta: number;
  d_phi: number;
  x_offset: number;
  y_offset: number;
  z_offset: number;
  focal_length: number;
};

export function exportUni3cCustomTrajectory(blocking: ShotSpatialBlocking): Uni3cCustomTrajectory {
  const s = blocking.cameraStart;
  const e = blocking.cameraEnd;
  const distS = Math.hypot(s.position[0] - s.target[0], s.position[1] - s.target[1], s.position[2] - s.target[2]) || 1;
  const distE = Math.hypot(e.position[0] - e.target[0], e.position[1] - e.target[1], e.position[2] - e.target[2]) || 1;
  const phiS = Math.atan2(s.position[0] - s.target[0], s.position[2] - s.target[2]);
  const phiE = Math.atan2(e.position[0] - e.target[0], e.position[2] - e.target[2]);
  const thetaS = Math.atan2(s.position[1] - s.target[1], Math.hypot(s.position[0] - s.target[0], s.position[2] - s.target[2]) || 1);
  const thetaE = Math.atan2(e.position[1] - e.target[1], Math.hypot(e.position[0] - e.target[0], e.position[2] - e.target[2]) || 1);

  const clamp = (v: number, lo: number, hi: number) => Number(Math.max(lo, Math.min(hi, v)).toFixed(4));
  let dPhi = ((phiE - phiS) * 180) / Math.PI;
  while (dPhi > 180) dPhi -= 360;
  while (dPhi < -180) dPhi += 360;

  return {
    traj_type: "custom",
    d_r: clamp(distE / distS, 0.25, 2.5),
    d_theta: clamp(((thetaE - thetaS) * 180) / Math.PI, -90, 30),
    d_phi: clamp(dPhi, -360, 360),
    x_offset: clamp((e.target[0] - s.target[0]) * 0.08, -0.5, 0.5),
    y_offset: clamp((e.target[1] - s.target[1]) * 0.08, -0.5, 0.5),
    z_offset: clamp((e.target[2] - s.target[2]) * 0.08, -0.5, 0.5),
    focal_length: clamp(Math.tan(THREE.MathUtils.degToRad(s.fovDeg) * 0.5) / Math.tan(THREE.MathUtils.degToRad(e.fovDeg) * 0.5), 0.25, 2.5),
  };
}

export function buildWanVaceManifest(params: {
  blocking: ShotSpatialBlocking;
  fps: number;
  durationSec: number;
  width: number;
  height: number;
}) {
  const safeW = roundToMultipleOf16(params.width);
  const safeH = roundToMultipleOf16(params.height);
  const frameCount = roundWanVaceFrameCount(params.fps * params.durationSec);
  return {
    schema: "aivora-wan-vace-pack-v1",
    width: safeW,
    height: safeH,
    fps: params.fps,
    frameCount,
    neutralGrayHex: "#7F7F7F",
    maskSemantics: { fixedBackground: "0.0 (black)", generatedRegion: "1.0 (white)" },
    uni3c: exportUni3cCustomTrajectory(params.blocking),
    cameraCtrlTxt: exportCameraCtrlTrajectoryTxt({
      blocking: params.blocking,
      frameCount,
      fps: params.fps,
      width: safeW,
      height: safeH,
    }),
  };
}
