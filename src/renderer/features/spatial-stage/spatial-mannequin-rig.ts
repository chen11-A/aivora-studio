import * as THREE from "three";
import type { SpatialActorPose } from "@shared/types/spatial-stage";

/**
 * Tier 2 Dual-Mode Articulated 15-Joint 3D Mannequin & COCO-18 OpenPose Rig:
 * - Layer 0 (default): matte low-poly mannequin with distinct value coloring & directional face mask
 * - Layer 1 (OpenPose): standard RGB COCO-18 skeleton joints & bone capsules for ComfyUI / Wan VACE
 */

export const OPENPOSE_LAYER = 1;

const COCO_COLORS = {
  nose: 0xff0000,
  neck: 0xff5500,
  rShoulder: 0xffaa00,
  rElbow: 0xffff00,
  rWrist: 0xaaff00,
  lShoulder: 0x55ff00,
  lElbow: 0x00ff00,
  lWrist: 0x00ff55,
  rHip: 0x00ffaa,
  rKnee: 0x00ffff,
  rAnkle: 0x00aaff,
  lHip: 0x0055ff,
  lKnee: 0x0000ff,
  lAnkle: 0x5500ff,
};

export type ArticulatedMannequinJoints = {
  root: THREE.Group;
  hips: THREE.Group;
  spine: THREE.Group;
  head: THREE.Group;
  lShoulder: THREE.Group;
  rShoulder: THREE.Group;
  lElbow: THREE.Group;
  rElbow: THREE.Group;
  lHip: THREE.Group;
  rHip: THREE.Group;
  lKnee: THREE.Group;
  rKnee: THREE.Group;
  openposeGroup: THREE.Group;
  mannequinGroup: THREE.Group;
};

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

function makeJointSphere(parent: THREE.Group, color: number, radius = 0.048): THREE.Mesh {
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
  makeJointSphere(spine, COCO_COLORS.neck, 0.052);

  const head = new THREE.Group();
  head.position.y = 0.42;
  spine.add(head);
  const skull = new THREE.Mesh(new THREE.SphereGeometry(0.135, 14, 14), headMat);
  skull.position.y = 0.12;
  skull.castShadow = true;
  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.05, 0.06), faceMaskMat);
  visor.position.set(0, 0.14, 0.115);
  head.add(skull, visor);
  makeJointSphere(head, COCO_COLORS.nose, 0.045);

  const mkArm = (side: -1 | 1, shColor: number, elColor: number, wrColor: number) => {
    const sh = new THREE.Group();
    sh.position.set(side * 0.22, 0.32, 0);
    spine.add(sh);
    makeBone(sh, 0.28, 0.052, matte, -1);
    makeJointSphere(sh, shColor);

    const el = new THREE.Group();
    el.position.y = -0.28;
    sh.add(el);
    makeBone(el, 0.26, 0.044, matte, -1);
    makeJointSphere(el, elColor);

    const wr = new THREE.Group();
    wr.position.y = -0.26;
    el.add(wr);
    makeJointSphere(wr, wrColor, 0.042);
    return { sh, el };
  };

  const mkLeg = (side: -1 | 1, hColor: number, kColor: number, aColor: number) => {
    const hp = new THREE.Group();
    hp.position.set(side * 0.11, -0.02, 0);
    hips.add(hp);
    makeBone(hp, 0.44, 0.068, matte, -1);
    makeJointSphere(hp, hColor);

    const kn = new THREE.Group();
    kn.position.y = -0.44;
    hp.add(kn);
    makeBone(kn, 0.44, 0.055, matte, -1);
    makeJointSphere(kn, kColor);

    const ak = new THREE.Group();
    ak.position.y = -0.44;
    kn.add(ak);
    makeJointSphere(ak, aColor, 0.046);
    return { hp, kn };
  };

  const leftA = mkArm(1, COCO_COLORS.lShoulder, COCO_COLORS.lElbow, COCO_COLORS.lWrist);
  const rightA = mkArm(-1, COCO_COLORS.rShoulder, COCO_COLORS.rElbow, COCO_COLORS.rWrist);
  const leftL = mkLeg(1, COCO_COLORS.lHip, COCO_COLORS.lKnee, COCO_COLORS.lAnkle);
  const rightL = mkLeg(-1, COCO_COLORS.rHip, COCO_COLORS.rKnee, COCO_COLORS.rAnkle);

  return {
    root,
    hips,
    spine,
    head,
    lShoulder: leftA.sh,
    rShoulder: rightA.sh,
    lElbow: leftA.el,
    rElbow: rightA.el,
    lHip: leftL.hp,
    rHip: rightL.hp,
    lKnee: leftL.kn,
    rKnee: rightL.kn,
    openposeGroup,
    mannequinGroup,
  };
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
}
