import type { ScenePerspectiveCalibration } from "./types/v3-production";

export type Point2D = { x: number; y: number };
export type LineSegment2D = { a: Point2D; b: Point2D };

/**
 * Intersects two infinite 2D lines defined by segments (a->b).
 * Returns `null` when nearly parallel.
 */
export function intersectLines2D(l1: LineSegment2D, l2: LineSegment2D): Point2D | null {
  const x1 = l1.a.x;
  const y1 = l1.a.y;
  const x2 = l1.b.x;
  const y2 = l1.b.y;
  const x3 = l2.a.x;
  const y3 = l2.b.y;
  const x4 = l2.b.x;
  const y4 = l2.b.y;

  const denom = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
  if (Math.abs(denom) < 1e-6) return null;

  const t1 = x1 * y2 - y1 * x2;
  const t2 = x3 * y4 - y3 * x4;
  return {
    x: (t1 * (x3 - x4) - (x1 - x2) * t2) / denom,
    y: (t1 * (y3 - y4) - (y1 - y2) * t2) / denom,
  };
}

/**
 * Exact closed-form fSpy-style orthogonal two-vanishing-point camera calibration solver
 * (Caprile & Torre 1990 / Guillou 2000).
 *
 * Given two pairs of parallel lines lying on the ground plane along orthogonal X & Z world axes,
 * computes pixel focal length `f = sqrt(-(v1 · v2))`, `vFoV`, `pitchDeg`, `rollDeg`, horizon Y,
 * and optional camera height from a 1.75m human scale reference segment.
 */
export function solveOrthogonalPerspective(params: {
  width: number;
  height: number;
  xAxisLines: [LineSegment2D, LineSegment2D];
  zAxisLines: [LineSegment2D, LineSegment2D];
  humanPoleTopY?: number;
  humanPoleBottomY?: number;
  humanHeightM?: number;
}): { ok: true; calibration: ScenePerspectiveCalibration; vp1: Point2D; vp2: Point2D } | { ok: false; message: string } {
  const { width, height, xAxisLines, zAxisLines } = params;
  if (width <= 0 || height <= 0) {
    return { ok: false, message: "图像尺寸无效，无法求解透视标定。" };
  }

  const vp1 = intersectLines2D(xAxisLines[0], xAxisLines[1]);
  const vp2 = intersectLines2D(zAxisLines[0], zAxisLines[1]);
  if (!vp1 || !vp2) {
    return { ok: false, message: "有一组标定线接近平行，无法交出灭点；请拉开两端点夹角。" };
  }

  const cx = width * 0.5;
  const cy = height * 0.5;
  // Convert to principal-point-centered coordinates with +Y up
  const u1 = vp1.x - cx;
  const v1 = cy - vp1.y;
  const u2 = vp2.x - cx;
  const v2 = cy - vp2.y;

  const dot = u1 * u2 + v1 * v2;
  if (dot >= -100) {
    return {
      ok: false,
      message: "两个正交灭点位置异常（v1·v2 ≥ 0），请确认红线沿地面左右轴、绿线沿前后纵深轴绘制。",
    };
  }

  const fPx = Math.sqrt(-dot);
  const vFovRad = 2 * Math.atan(height / (2 * fPx));
  const vFovDeg = Math.max(12, Math.min(120, (vFovRad * 180) / Math.PI));

  // Horizon line connects VP1 and VP2
  const dx = vp2.x - vp1.x;
  const dy = vp2.y - vp1.y;
  const horizonLen = Math.hypot(dx, dy) || 1;
  const rollRad = Math.atan2(dy, dx);
  const rollDeg = Math.max(-45, Math.min(45, (rollRad * 180) / Math.PI));

  // Signed pixel distance from principal point to horizon line
  const horizonDistPx = ((vp1.x - cx) * dy - (vp1.y - cy) * dx) / horizonLen;
  const pitchRad = Math.atan(horizonDistPx / fPx);
  const pitchDeg = Math.max(-70, Math.min(70, (pitchRad * 180) / Math.PI));

  // Normalized horizon Y at screen horizontal center (0 = top, 1 = bottom)
  const horizonAtCenterY = Math.abs(dx) > 1e-4 ? vp1.y + ((cx - vp1.x) / dx) * dy : (vp1.y + vp2.y) * 0.5;
  const horizonNormY = Math.max(-0.5, Math.min(1.5, horizonAtCenterY / height));

  // Estimate camera height using single-view metrology against a vertical human reference pole
  let cameraHeightM = 1.62;
  if (
    typeof params.humanPoleTopY === "number" &&
    typeof params.humanPoleBottomY === "number" &&
    params.humanPoleBottomY > params.humanPoleTopY + 8
  ) {
    const H = params.humanHeightM ?? 1.75;
    const footToTop = params.humanPoleBottomY - params.humanPoleTopY;
    const footToHorizon = params.humanPoleBottomY - horizonAtCenterY;
    if (Math.abs(footToTop) > 1 && footToHorizon > 1) {
      cameraHeightM = Math.max(0.25, Math.min(18, H * (footToHorizon / footToTop)));
    }
  }

  return {
    ok: true,
    vp1,
    vp2,
    calibration: {
      vFovDeg: Number(vFovDeg.toFixed(2)),
      pitchDeg: Number(pitchDeg.toFixed(2)),
      rollDeg: Number(rollDeg.toFixed(2)),
      cameraHeightM: Number(cameraHeightM.toFixed(2)),
      horizonNormY: Number(horizonNormY.toFixed(4)),
      updatedAt: new Date().toISOString(),
    },
  };
}
