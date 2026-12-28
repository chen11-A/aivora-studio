import { describe, expect, it, vi } from "vitest";
import { buildArticulatedMannequin, applyMannequinPose, OPENPOSE_LAYER } from "./spatial-mannequin-rig";
import {
  computePoseLocalCoco18Keypoints,
  OPENPOSE_COCO18_JOINT_HEX,
  OPENPOSE_COCO18_LIMBS,
  quantizeTurnaroundSectorWithHysteresis,
  renderOpenPose2DSkeleton,
} from "./spatial-openpose-canny";

describe("spatial-stage v3 Tier 1 & Tier 2 rigs", () => {
  it("quantizes 4/8 turnaround sectors with ±3° hysteresis preventing billboard flicker", () => {
    expect(quantizeTurnaroundSectorWithHysteresis(0.02, 8, 0)).toBe(0);
    // Slightly past the 22.5° boundary but still inside hysteresis deadband (+3°)
    expect(quantizeTurnaroundSectorWithHysteresis((24 * Math.PI) / 180, 8, 0)).toBe(0);
    // Well past the boundary switches to sector 1
    expect(quantizeTurnaroundSectorWithHysteresis((35 * Math.PI) / 180, 8, 0)).toBe(1);
    expect(quantizeTurnaroundSectorWithHysteresis(Math.PI, 4, 0)).toBe(2);
  });

  it("builds 15-joint mannequin rig with full COCO-18 keypoints & 17 colored OpenPose limbs synced across poses", () => {
    const joints = buildArticulatedMannequin("#38bdf8");
    expect(joints.root.children.length).toBeGreaterThan(0);
    expect(OPENPOSE_LAYER).toBeGreaterThan(0);
    expect(joints.cocoKeypoints).toHaveLength(18);
    expect(joints.openposeLimbs).toHaveLength(17);
    expect(OPENPOSE_COCO18_JOINT_HEX).toHaveLength(18);
    expect(OPENPOSE_COCO18_LIMBS).toHaveLength(17);
    for (const limb of joints.openposeLimbs) {
      expect(limb.mesh.layers.mask).toBe(1 << OPENPOSE_LAYER);
      expect(limb.mesh.visible).toBe(true);
    }

    applyMannequinPose(joints, "idle", 0);
    const armIdle = joints.rShoulder.rotation.x;
    const wristLimbIdleY = joints.openposeLimbs[3]!.mesh.position.y;
    applyMannequinPose(joints, "slash", 0.25);
    expect(joints.rShoulder.rotation.x).not.toBe(armIdle);
    expect(joints.openposeLimbs[3]!.mesh.position.y).not.toBeCloseTo(wristLimbIdleY, 3);
  });

  it("computes pose-aware COCO-18 keypoints and renders colored skeleton limbs on pure black canvas", () => {
    const idleKps = computePoseLocalCoco18Keypoints("idle", 0);
    const slashKps = computePoseLocalCoco18Keypoints("slash", 0.2);
    const proneKps = computePoseLocalCoco18Keypoints("prone", 0);
    expect(idleKps).toHaveLength(18);
    expect(slashKps).toHaveLength(18);
    expect(proneKps).toHaveLength(18);
    // Prone drops nose close to ground vs upright idle
    expect(proneKps[0]![1]).toBeLessThan(idleKps[0]![1] - 1.0);
    // Slash raises right wrist above idle right wrist
    expect(slashKps[4]![1]).toBeGreaterThan(idleKps[4]![1] + 0.2);

    const strokes: string[] = [];
    const fills: string[] = [];
    const mockCtx = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(() => strokes.push(String(mockCtx.strokeStyle))),
      arc: vi.fn(),
      fill: vi.fn(() => fills.push(String(mockCtx.fillStyle))),
    } as unknown as CanvasRenderingContext2D;

    const projected = idleKps.map(([x, y], idx) => ({ sx: 320 + x * 100, sy: 300 - y * 100, depth: 3 + idx * 0.01 }));
    renderOpenPose2DSkeleton(mockCtx, 640, 360, [projected]);
    expect(mockCtx.fillRect).toHaveBeenCalledWith(0, 0, 640, 360);
    expect(strokes).toHaveLength(17);
    expect(fills).toHaveLength(18);
    expect(new Set(strokes).size).toBe(17);
  });
});
