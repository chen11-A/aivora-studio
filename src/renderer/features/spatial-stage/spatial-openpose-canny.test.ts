import { describe, expect, it } from "vitest";
import { buildArticulatedMannequin, applyMannequinPose, OPENPOSE_LAYER } from "./spatial-mannequin-rig";
import { quantizeTurnaroundSectorWithHysteresis } from "./spatial-openpose-canny";

describe("spatial-stage v3 Tier 1 & Tier 2 rigs", () => {
  it("quantizes 4/8 turnaround sectors with ±3° hysteresis preventing billboard flicker", () => {
    expect(quantizeTurnaroundSectorWithHysteresis(0.02, 8, 0)).toBe(0);
    // Slightly past the 22.5° boundary but still inside hysteresis deadband (+3°)
    expect(quantizeTurnaroundSectorWithHysteresis((24 * Math.PI) / 180, 8, 0)).toBe(0);
    // Well past the boundary switches to sector 1
    expect(quantizeTurnaroundSectorWithHysteresis((35 * Math.PI) / 180, 8, 0)).toBe(1);
    expect(quantizeTurnaroundSectorWithHysteresis(Math.PI, 4, 0)).toBe(2);
  });

  it("builds 15-joint mannequin rig with COCO-18 OpenPose layer and applies preset poses", () => {
    const joints = buildArticulatedMannequin("#38bdf8");
    expect(joints.root.children.length).toBeGreaterThan(0);
    expect(OPENPOSE_LAYER).toBeGreaterThan(0);
    applyMannequinPose(joints, "idle", 0);
    const armIdle = joints.rShoulder.rotation.x;
    applyMannequinPose(joints, "slash", 0.25);
    expect(joints.rShoulder.rotation.x).not.toBe(armIdle);
  });
});
