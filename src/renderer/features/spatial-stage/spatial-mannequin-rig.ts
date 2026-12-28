import * as THREE from "three";
import type { SpatialActorPose } from "@shared/types/spatial-stage";
import { OPENPOSE_COCO18_JOINT_HEX, OPENPOSE_COCO18_LIMBS } from "./spatial-openpose-canny";

/**
 * Tier 2 Dual-Mode Articulated 15-Joint 3D Mannequin & COCO-18 OpenPose Rig:
 * - Layer 0 (default): matte low-poly mannequin with distinct value coloring & directional face mask
 * - Layer 1 (OpenPose): standard RGB COCO-18 18-keypoint spheres & 17 colored limb capsules for ComfyUI / ControlNet
 */

export const OPENPOSE_LAYER = 1;

export type ArticulatedMannequinJoints = {
  root: THREE.Group;
  hips: THREE.Group;
  spine: THREE.Group;
  head: THREE.Group;
  lShoulder: THREE.Group;
  rShoulder: THREE.Group;
  lElbow: THREE.Group;
  rElbow: THREE.Group;
  rWrist: THREE.Group;
  lHip: THREE.Group;
  rHip: THREE.Group;
  lKnee: THREE.Group;
  rKnee: THREE.Group;
  openposeGroup: THREE.Group;
  mannequinGroup: THREE.Group;
  cocoKeypoints: THREE.Object3D[];
  openposeLimbs: Array<{ a: number; b: number; mesh: THREE.Mesh }>;
};

const UP_VEC = new THREE.Vector3(0, 1, 0);
const TMP_A = new THREE.Vector3();
const TMP_B = new THREE.Vector3();
const TMP_DIR = new THREE.Vector3();
const TMP_INV = new THREE.Matrix4();

function makeBone(
  parent: THREE.Group,
  len: number,
  radius: number,
  mat: THREE.Material,
  dir: 1 | -1 = -1,
): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.CapsuleGeometry(radius, Math.max(0.05, len - radius * 2), 4, 8), mat);
  mesh.position.y = dir * len * 0.5;
  mesh.castShadow = true;
  parent.add(mesh);
  return mesh;
}

function makeJointSphere(parent: THREE.Group, color: number, radius = 0.044): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.SphereGeometry(radius, 10, 10), new THREE.MeshBasicMaterial({ color }));
  m.layers.set(OPENPOSE_LAYER);
  parent.add(m);
  return m;
}

export function buildArticulatedMannequin(colorHex: string): ArticulatedMannequinJoints {
  const root = new THREE.Group();
  const mannequinGroup = new THREE.Group();
  const openposeGroup = new THREE.Group();
  openposeGroup.layers.set(OPENPOSE_LAYER);
  root.add(mannequinGroup, openposeGroup);

  const matte = new THREE.MeshStandardMaterial({ color: new THREE.Color(colorHex), roughness: 1.0, metalness: 0.0 });
  const headMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 1.0, metalness: 0.0 });
  const faceMaskMat = new THREE.MeshBasicMaterial({ color: 0x1e293b });

  const hips = new THREE.Group();
  hips.position.y = 0.94;
  mannequinGroup.add(hips);
  makeBone(hips, 0.22, 0.14, matte, 1);

  const spine = new THREE.Group();
  spine.position.y = 0.22;
  hips.add(spine);
  makeBone(spine, 0.36, 0.16, matte, 1);
  const neckAnchor = new THREE.Group();
  neckAnchor.position.set(0, 0.36, 0);
  spine.add(neckAnchor);
  const neckKp = makeJointSphere(neckAnchor, OPENPOSE_COCO18_JOINT_HEX[1]!, 0.05);

  const head = new THREE.Group();
  head.position.y = 0.42;
  spine.add(head);
  const skull = new THREE.Mesh(new THREE.SphereGeometry(0.135, 14, 14), headMat);
  skull.position.y = 0.12;
  skull.castShadow = true;
  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.05, 0.06), faceMaskMat);
  visor.position.set(0, 0.14, 0.115);
  head.add(skull, visor);

  const addHeadKp = (idx: number, x: number, y: number, z: number, r = 0.032) => {
    const g = new THREE.Group();
    g.position.set(x, y, z);
    head.add(g);
    return makeJointSphere(g, OPENPOSE_COCO18_JOINT_HEX[idx]!, r);
  };
  const noseKp = addHeadKp(0, 0, 0.12, 0.13, 0.042);
  const rEyeKp = addHeadKp(14, -0.045, 0.15, 0.11, 0.028);
  const lEyeKp = addHeadKp(15, 0.045, 0.15, 0.11, 0.028);
  const rEarKp = addHeadKp(16, -0.1, 0.13, 0.01, 0.028);
  const lEarKp = addHeadKp(17, 0.1, 0.13, 0.01, 0.028);

  const mkArm = (side: -1 | 1, shIdx: number, elIdx: number, wrIdx: number) => {
    const sh = new THREE.Group();
    sh.position.set(side * 0.22, 0.32, 0);
    spine.add(sh);
    makeBone(sh, 0.28, 0.052, matte, -1);
    const shKp = makeJointSphere(sh, OPENPOSE_COCO18_JOINT_HEX[shIdx]!);

    const el = new THREE.Group();
    el.position.y = -0.28;
    sh.add(el);
    makeBone(el, 0.26, 0.044, matte, -1);
    const elKp = makeJointSphere(el, OPENPOSE_COCO18_JOINT_HEX[elIdx]!);

    const wr = new THREE.Group();
    wr.position.y = -0.26;
    el.add(wr);
    const wrKp = makeJointSphere(wr, OPENPOSE_COCO18_JOINT_HEX[wrIdx]!, 0.04);
    return { sh, el, wr, shKp, elKp, wrKp };
  };

  const mkLeg = (side: -1 | 1, hIdx: number, kIdx: number, aIdx: number) => {
    const hp = new THREE.Group();
    hp.position.set(side * 0.11, -0.02, 0);
    hips.add(hp);
    makeBone(hp, 0.44, 0.068, matte, -1);
    const hKp = makeJointSphere(hp, OPENPOSE_COCO18_JOINT_HEX[hIdx]!);

    const kn = new THREE.Group();
    kn.position.y = -0.44;
    hp.add(kn);
    makeBone(kn, 0.44, 0.055, matte, -1);
    const kKp = makeJointSphere(kn, OPENPOSE_COCO18_JOINT_HEX[kIdx]!);

    const ak = new THREE.Group();
    ak.position.y = -0.44;
    kn.add(ak);
    const aKp = makeJointSphere(ak, OPENPOSE_COCO18_JOINT_HEX[aIdx]!, 0.044);
    return { hp, kn, hKp, kKp, aKp };
  };

  const rightA = mkArm(-1, 2, 3, 4);
  const leftA = mkArm(1, 5, 6, 7);
  const rightL = mkLeg(-1, 8, 9, 10);
  const leftL = mkLeg(1, 11, 12, 13);

  const cocoKeypoints: THREE.Object3D[] = [
    noseKp, neckKp,
    rightA.shKp, rightA.elKp, rightA.wrKp,
    leftA.shKp, leftA.elKp, leftA.wrKp,
    rightL.hKp, rightL.kKp, rightL.aKp,
    leftL.hKp, leftL.kKp, leftL.aKp,
    rEyeKp, lEyeKp, rEarKp, lEarKp,
  ];

  const limbGeo = new THREE.CylinderGeometry(0.028, 0.028, 1, 8);
  const openposeLimbs = OPENPOSE_COCO18_LIMBS.map(([a, b, hex]) => {
    const mesh = new THREE.Mesh(limbGeo, new THREE.MeshBasicMaterial({ color: hex }));
    mesh.layers.set(OPENPOSE_LAYER);
    openposeGroup.add(mesh);
    return { a, b, mesh };
  });

  const joints: ArticulatedMannequinJoints = {
    root,
    hips,
    spine,
    head,
    lShoulder: leftA.sh,
    rShoulder: rightA.sh,
    lElbow: leftA.el,
    rElbow: rightA.el,
    rWrist: rightA.wr,
    lHip: leftL.hp,
    rHip: rightL.hp,
    lKnee: leftL.kn,
    rKnee: rightL.kn,
    openposeGroup,
    mannequinGroup,
    cocoKeypoints,
    openposeLimbs,
  };
  syncOpenPoseLimbs(joints);
  return joints;
}

/** Updates all 17 COCO-18 OpenPose limb cylinders to connect their posed keypoint anchors. */
export function syncOpenPoseLimbs(j: ArticulatedMannequinJoints): void {
  j.root.updateMatrixWorld(true);
  TMP_INV.copy(j.openposeGroup.matrixWorld).invert();
  for (const limb of j.openposeLimbs) {
    const ka = j.cocoKeypoints[limb.a];
    const kb = j.cocoKeypoints[limb.b];
    if (!ka || !kb) continue;
    ka.getWorldPosition(TMP_A).applyMatrix4(TMP_INV);
    kb.getWorldPosition(TMP_B).applyMatrix4(TMP_INV);
    TMP_DIR.subVectors(TMP_B, TMP_A);
    const len = TMP_DIR.length();
    if (len < 1e-4) {
      limb.mesh.visible = false;
      continue;
    }
    limb.mesh.visible = true;
    limb.mesh.position.addVectors(TMP_A, TMP_B).multiplyScalar(0.5);
    limb.mesh.scale.set(1, len, 1);
    limb.mesh.quaternion.setFromUnitVectors(UP_VEC, TMP_DIR.divideScalar(len));
  }
}

/**
 * Applies anatomically plausible preset poses onto the 15-joint mannequin rig.
 */
export function applyMannequinPose(j: ArticulatedMannequinJoints, pose: SpatialActorPose, tNorm = 0): void {
  const s = Math.sin(tNorm * Math.PI * 2);
  j.hips.position.y = 0.94;
  j.hips.rotation.set(0, 0, 0);
  j.spine.rotation.set(0, 0, 0);
  j.head.rotation.set(0, 0, 0);
  j.lShoulder.rotation.set(0, 0, 0.08);
  j.rShoulder.rotation.set(0, 0, -0.08);
  j.lElbow.rotation.set(-0.18, 0, 0);
  j.rElbow.rotation.set(-0.18, 0, 0);
  j.lHip.rotation.set(0, 0, 0);
  j.rHip.rotation.set(0, 0, 0);
  j.lKnee.rotation.set(0, 0, 0);
  j.rKnee.rotation.set(0, 0, 0);

  switch (pose) {
    case "walk":
      j.lHip.rotation.x = s * 0.45;
      j.rHip.rotation.x = -s * 0.45;
      j.lKnee.rotation.x = Math.max(0, -s * 0.5);
      j.rKnee.rotation.x = Math.max(0, s * 0.5);
      j.lShoulder.rotation.x = -s * 0.35;
      j.rShoulder.rotation.x = s * 0.35;
      break;
    case "charge":
      j.spine.rotation.x = 0.28;
      j.lHip.rotation.x = s * 0.72;
      j.rHip.rotation.x = -s * 0.72;
      j.lKnee.rotation.x = Math.max(0, -s * 0.9);
      j.rKnee.rotation.x = Math.max(0, s * 0.9);
      j.rShoulder.rotation.x = -0.7;
      j.rElbow.rotation.x = -0.6;
      break;
    case "sit":
      j.hips.position.y = 0.52;
      j.lHip.rotation.x = -1.45;
      j.rHip.rotation.x = -1.45;
      j.lKnee.rotation.x = 1.45;
      j.rKnee.rotation.x = 1.45;
      j.rElbow.rotation.x = -0.7;
      j.lElbow.rotation.x = -0.7;
      break;
    case "slash":
      j.spine.rotation.y = -0.35 + tNorm * 0.7;
      j.rShoulder.rotation.set(-1.35 + tNorm * 1.4, 0, -0.3);
      j.rElbow.rotation.x = -0.25;
      j.lHip.rotation.x = -0.28;
      j.rHip.rotation.x = 0.32;
      break;
    case "cast_spell":
      j.rShoulder.rotation.set(-1.05, 0.25, -0.15);
      j.rElbow.rotation.x = -0.55;
      j.lShoulder.rotation.set(-0.9, -0.2, 0.15);
      j.lElbow.rotation.x = -0.7;
      break;
    case "fly":
      j.spine.rotation.x = 0.48;
      j.lShoulder.rotation.set(0.4, 0, 1.05);
      j.rShoulder.rotation.set(0.4, 0, -1.05);
      j.lHip.rotation.x = 0.25;
      j.rHip.rotation.x = 0.55;
      j.rKnee.rotation.x = 0.7;
      break;
    case "prone":
      j.hips.position.y = 0.18;
      j.hips.rotation.x = Math.PI / 2;
      break;
    case "idle":
      j.spine.rotation.x = s * 0.02;
      break;
  }
  syncOpenPoseLimbs(j);
}
