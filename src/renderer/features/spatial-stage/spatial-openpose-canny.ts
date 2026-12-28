import type { SpatialActorPose, Vec3Tuple } from "@shared/types/spatial-stage";

/**
 * Standard OpenPose COCO-18 keypoint palette & 17 anatomical limb pairs,
 * client-side Sobel edge-pass generator (`Canny` ControlNet lineart),
 * and Tier 1 Multi-Angle Turnaround Billboard 8-sector azimuth quantizer with hysteresis.
 *
 * COCO-18 Keypoint index map:
 *  0: Nose,  1: Neck,
 *  2: RShoulder, 3: RElbow, 4: RWrist,
 *  5: LShoulder, 6: LElbow, 7: LWrist,
 *  8: RHip,  9: RKnee, 10: RAnkle,
 * 11: LHip, 12: LKnee, 13: LAnkle,
 * 14: REye, 15: LEye, 16: REar, 17: LEar
 */
export const OPENPOSE_COCO18_JOINT_HEX: readonly number[] = [
  0xff0000, // 0 Nose
  0xff5500, // 1 Neck
  0xffaa00, // 2 RShoulder
  0xffff00, // 3 RElbow
  0xaaff00, // 4 RWrist
  0x55ff00, // 5 LShoulder
  0x00ff00, // 6 LElbow
  0x00ff55, // 7 LWrist
  0x00ffaa, // 8 RHip
  0x00ffff, // 9 RKnee
  0x00aaff, // 10 RAnkle
  0x0055ff, // 11 LHip
  0x0000ff, // 12 LKnee
  0x5500ff, // 13 LAnkle
  0xaa00ff, // 14 REye
  0xff00ff, // 15 LEye
  0xff00aa, // 16 REar
  0xff0055, // 17 LEar
];

export const OPENPOSE_COCO18_LIMBS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 2, 0xff0000],   // Neck -> RShoulder
  [1, 5, 0xff5500],   // Neck -> LShoulder
  [2, 3, 0xffaa00],   // RShoulder -> RElbow
  [3, 4, 0xffff00],   // RElbow -> RWrist
  [5, 6, 0xaaff00],   // LShoulder -> LElbow
  [6, 7, 0x55ff00],   // LElbow -> LWrist
  [1, 8, 0x00ff00],   // Neck -> RHip
  [8, 9, 0x00ff55],   // RHip -> RKnee
  [9, 10, 0x00ffaa],  // RKnee -> RAnkle
  [1, 11, 0x00ffff],  // Neck -> LHip
  [11, 12, 0x00aaff], // LHip -> LKnee
  [12, 13, 0x0055ff], // LKnee -> LAnkle
  [1, 0, 0x0000ff],   // Neck -> Nose
  [0, 14, 0x5500ff],  // Nose -> REye
  [14, 16, 0xaa00ff], // REye -> REar
  [0, 15, 0xff00ff],  // Nose -> LEye
  [15, 17, 0xff00aa], // LEye -> LEar
];

export type ProjectedJoint2D = { sx: number; sy: number; depth: number } | null;

function hexToCss(hex: number): string {
  return `#${hex.toString(16).padStart(6, "0")}`;
}

/**
 * Computes actor-local 3D COCO-18 keypoints (in meters, +Z facing forward, +Y up)
 * matching the articulated 3D mannequin pose presets for software-fallback rendering & tests.
 */
export function computePoseLocalCoco18Keypoints(pose: SpatialActorPose, tNorm = 0): Vec3Tuple[] {
  const s = Math.sin(tNorm * Math.PI * 2);
  const hipY = pose === "sit" ? 0.52 : pose === "prone" ? 0.2 : 0.94;
  const leanZ = pose === "charge" ? 0.14 : pose === "fly" ? 0.28 : 0;
  const neck: Vec3Tuple = [0, hipY + 0.56, leanZ];
  const nose: Vec3Tuple = [0, hipY + 0.72, leanZ + 0.12];
  const rEye: Vec3Tuple = [-0.045, hipY + 0.75, leanZ + 0.1];
  const lEye: Vec3Tuple = [0.045, hipY + 0.75, leanZ + 0.1];
  const rEar: Vec3Tuple = [-0.095, hipY + 0.73, leanZ + 0.01];
  const lEar: Vec3Tuple = [0.095, hipY + 0.73, leanZ + 0.01];

  const rSh: Vec3Tuple = [-0.22, hipY + 0.54, leanZ];
  const lSh: Vec3Tuple = [0.22, hipY + 0.54, leanZ];
  let rEl: Vec3Tuple = [-0.25, hipY + 0.26, leanZ + 0.05];
  let rWr: Vec3Tuple = [-0.26, hipY + 0.02, leanZ + 0.12];
  let lEl: Vec3Tuple = [0.25, hipY + 0.26, leanZ + 0.05];
  let lWr: Vec3Tuple = [0.26, hipY + 0.02, leanZ + 0.12];

  const rHip: Vec3Tuple = [-0.11, hipY, 0];
  const lHip: Vec3Tuple = [0.11, hipY, 0];
  let rKn: Vec3Tuple = [-0.11, hipY - 0.44, 0.03];
  let rAn: Vec3Tuple = [-0.11, Math.max(0.04, hipY - 0.88), 0];
  let lKn: Vec3Tuple = [0.11, hipY - 0.44, 0.03];
  let lAn: Vec3Tuple = [0.11, Math.max(0.04, hipY - 0.88), 0];

  if (pose === "walk" || pose === "charge") {
    const stride = pose === "charge" ? 0.26 : 0.16;
    lKn = [0.11, hipY - 0.42, s * stride];
    lAn = [0.11, 0.05, s * stride * 1.4];
    rKn = [-0.11, hipY - 0.42, -s * stride];
    rAn = [-0.11, 0.05, -s * stride * 1.4];
    rEl = [-0.24, hipY + 0.28, leanZ + (pose === "charge" ? 0.22 : -s * 0.12)];
    rWr = [-0.24, hipY + 0.1, leanZ + (pose === "charge" ? 0.36 : -s * 0.18)];
  } else if (pose === "slash") {
    const swing = -0.35 + tNorm * 0.7;
    rEl = [-0.32, hipY + 0.48 - tNorm * 0.25, 0.24];
    rWr = [-0.38 + swing * 0.5, hipY + 0.56 - tNorm * 0.52, 0.44];
    lEl = [0.28, hipY + 0.32, 0.12];
    lWr = [0.3, hipY + 0.16, 0.22];
  } else if (pose === "cast_spell") {
    rEl = [-0.2, hipY + 0.42, 0.24];
    rWr = [-0.1, hipY + 0.46, 0.44];
    lEl = [0.2, hipY + 0.4, 0.22];
    lWr = [0.1, hipY + 0.44, 0.4];
  } else if (pose === "fly") {
    rEl = [-0.46, hipY + 0.44, leanZ - 0.08];
    rWr = [-0.66, hipY + 0.36, leanZ - 0.18];
    lEl = [0.46, hipY + 0.44, leanZ - 0.08];
    lWr = [0.66, hipY + 0.36, leanZ - 0.18];
    rKn = [-0.12, hipY - 0.34, -0.22];
    rAn = [-0.12, hipY - 0.62, -0.42];
    lKn = [0.12, hipY - 0.38, -0.14];
    lAn = [0.12, hipY - 0.72, -0.28];
  } else if (pose === "sit") {
    rKn = [-0.14, 0.48, 0.4];
    rAn = [-0.14, 0.06, 0.42];
    lKn = [0.14, 0.48, 0.4];
    lAn = [0.14, 0.06, 0.42];
    rWr = [-0.2, 0.68, 0.28];
    lWr = [0.2, 0.68, 0.28];
  } else if (pose === "prone") {
    return [
      [0, 0.22, 0.76], [0, 0.2, 0.56],
      [-0.22, 0.2, 0.54], [-0.26, 0.18, 0.28], [-0.24, 0.16, 0.04],
      [0.22, 0.2, 0.54], [0.26, 0.18, 0.28], [0.24, 0.16, 0.04],
      [-0.11, 0.18, 0.0], [-0.12, 0.16, -0.44], [-0.12, 0.14, -0.86],
      [0.11, 0.18, 0.0], [0.12, 0.16, -0.44], [0.12, 0.14, -0.86],
      [-0.045, 0.24, 0.78], [0.045, 0.24, 0.78], [-0.095, 0.22, 0.7], [0.095, 0.22, 0.7],
    ];
  }

  return [
    nose, neck,
    rSh, rEl, rWr,
    lSh, lEl, lWr,
    rHip, rKn, rAn,
    lHip, lKn, lAn,
    rEye, lEye, rEar, lEar,
  ];
}

/**
 * Draws standard COCO-18 OpenPose RGB skeletons onto a pure-black 2D canvas.
 */
export function renderOpenPose2DSkeleton(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  actorsKeypoints: ReadonlyArray<ReadonlyArray<ProjectedJoint2D>>,
): void {
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, width, height);
  ctx.lineCap = "round";

  for (const joints of actorsKeypoints) {
    const neck = joints[1];
    const rHip = joints[8];
    const scalePx = neck && rHip ? Math.hypot(neck.sx - rHip.sx, neck.sy - rHip.sy) : height * 0.15;
    const lineW = Math.max(2.2, Math.min(10, scalePx * 0.13));
    const dotR = Math.max(2.5, Math.min(7, lineW * 0.78));

    ctx.lineWidth = lineW;
    for (const [aIdx, bIdx, hex] of OPENPOSE_COCO18_LIMBS) {
      const a = joints[aIdx];
      const b = joints[bIdx];
      if (!a || !b) continue;
      ctx.strokeStyle = hexToCss(hex);
      ctx.beginPath();
      ctx.moveTo(a.sx, a.sy);
      ctx.lineTo(b.sx, b.sy);
      ctx.stroke();
    }

    for (let i = 0; i < joints.length && i < OPENPOSE_COCO18_JOINT_HEX.length; i += 1) {
      const pt = joints[i];
      if (!pt) continue;
      ctx.fillStyle = hexToCss(OPENPOSE_COCO18_JOINT_HEX[i]!);
      ctx.beginPath();
      ctx.arc(pt.sx, pt.sy, dotR, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

export function quantizeTurnaroundSectorWithHysteresis(
  azimuthRad: number,
  sectorCount: 4 | 8,
  prevSector: number,
  hysteresisRad = (3 * Math.PI) / 180,
): number {
  const step = (Math.PI * 2) / sectorCount;
  let norm = azimuthRad % (Math.PI * 2);
  if (norm < 0) norm += Math.PI * 2;

  const rawSector = Math.round(norm / step) % sectorCount;
  if (rawSector === prevSector) return prevSector;

  const prevCenter = prevSector * step;
  let diff = Math.abs(norm - prevCenter);
  if (diff > Math.PI) diff = Math.PI * 2 - diff;
  return diff <= step * 0.5 + hysteresisRad ? prevSector : rawSector;
}

/**
 * Applies a fast grayscale 3×3 Sobel operator on a canvas's ImageData for exporting
 * clean white-on-black structural edge-control frames (`Canny` pass for ComfyUI ControlNet).
 */
export function renderSobelEdgeCanvasInPlace(canvas: HTMLCanvasElement, threshold = 42): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const src = ctx.getImageData(0, 0, w, h);
  const dst = ctx.createImageData(w, h);
  const s = src.data;
  const d = dst.data;

  const lumaAt = (x: number, y: number): number => {
    const i = (y * w + x) * 4;
    return 0.299 * s[i]! + 0.587 * s[i + 1]! + 0.114 * s[i + 2]!;
  };

  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const tl = lumaAt(x - 1, y - 1);
      const tc = lumaAt(x, y - 1);
      const tr = lumaAt(x + 1, y - 1);
      const ml = lumaAt(x - 1, y);
      const mr = lumaAt(x + 1, y);
      const bl = lumaAt(x - 1, y + 1);
      const bc = lumaAt(x, y + 1);
      const br = lumaAt(x + 1, y + 1);

      const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
      const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
      const mag = Math.hypot(gx, gy);
      const v = mag >= threshold ? Math.min(255, Math.round(mag)) : 0;
      const o = (y * w + x) * 4;
      d[o] = v;
      d[o + 1] = v;
      d[o + 2] = v;
      d[o + 3] = 255;
    }
  }
  ctx.putImageData(dst, 0, 0);
}
