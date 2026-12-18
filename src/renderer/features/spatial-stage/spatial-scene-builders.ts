import * as THREE from "three";
import type {
  ShotSpatialBlocking,
  SpatialActorTrack,
  SpatialTerrainPreset,
  Vec3Tuple,
} from "@shared/types/spatial-stage";

export type BuiltActorRig = {
  root: THREE.Group;
  rightArm: THREE.Group;
  spellRing: THREE.Mesh | null;
};

export type BuiltStageRefs = {
  scene: THREE.Scene;
  terrainGroup: THREE.Group;
  worldLayerGroup: THREE.Group;
  actorsGroup: THREE.Group;
  gizmoGroup: THREE.Group;
  keyLight: THREE.DirectionalLight;
  actorRigs: Map<string, BuiltActorRig>;
};

const CLAY_FLOOR_MAT = new THREE.MeshStandardMaterial({ color: 0x263142, roughness: 0.85, metalness: 0.08 });
const CLAY_STONE_MAT = new THREE.MeshStandardMaterial({ color: 0x3b495e, roughness: 0.78, metalness: 0.1 });
const CLAY_WATER_MAT = new THREE.MeshStandardMaterial({ color: 0x0f1d2e, roughness: 0.35, metalness: 0.25 });

export function buildTerrainGeometry(preset: SpatialTerrainPreset): THREE.Group {
  const g = new THREE.Group();
  const grid = new THREE.GridHelper(18, 18, 0x475569, 0x1e293b);
  grid.position.y = 0.005;
  g.add(grid);

  if (preset === "bridge") {
    const water = new THREE.Mesh(new THREE.PlaneGeometry(24, 24), CLAY_WATER_MAT);
    water.rotation.x = -Math.PI / 2;
    water.position.y = -1.15;
    g.add(water);

    // Left and right broken/arched bridge decks meeting near x=0
    const deckMat = CLAY_STONE_MAT;
    const leftSpan = new THREE.Mesh(new THREE.BoxGeometry(5.6, 0.36, 2.8), deckMat);
    leftSpan.position.set(-2.95, -0.18, 0);
    const rightSpan = new THREE.Mesh(new THREE.BoxGeometry(5.6, 0.36, 2.8), deckMat);
    rightSpan.position.set(2.95, -0.18, 0);
    const centerStep = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.24, 2.3), deckMat);
    centerStep.position.set(0, -0.15, 0);
    g.add(leftSpan, rightSpan, centerStep);

    for (const sideZ of [-1.28, 1.28]) {
      for (const px of [-4.8, -3.2, -1.6, 1.6, 3.2, 4.8]) {
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.78, 0.18), deckMat);
        post.position.set(px, 0.39, sideZ);
        g.add(post);
      }
      const railL = new THREE.Mesh(new THREE.BoxGeometry(3.6, 0.1, 0.12), deckMat);
      railL.position.set(-3.2, 0.68, sideZ);
      const railR = new THREE.Mesh(new THREE.BoxGeometry(3.6, 0.1, 0.12), deckMat);
      railR.position.set(3.2, 0.68, sideZ);
      g.add(railL, railR);
    }
    return g;
  }

  if (preset === "pier") {
    const water = new THREE.Mesh(new THREE.PlaneGeometry(26, 26), CLAY_WATER_MAT);
    water.rotation.x = -Math.PI / 2;
    water.position.y = -0.85;
    g.add(water);

    const pierDeck = new THREE.Mesh(new THREE.BoxGeometry(7.2, 0.32, 3.6), CLAY_STONE_MAT);
    pierDeck.position.set(-1.2, -0.16, 0);
    g.add(pierDeck);

    for (const [bx, bz] of [[-4.2, -1.5], [-1.2, -1.5], [1.8, -1.5], [1.8, 1.5]]) {
      const bollard = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.16, 0.65, 12), CLAY_FLOOR_MAT);
      bollard.position.set(bx!, 0.32, bz!);
      g.add(bollard);
    }
    // Moored ferry hull silhouette on right water edge
    const boatHull = new THREE.Mesh(new THREE.BoxGeometry(3.8, 0.55, 1.85), CLAY_FLOOR_MAT);
    boatHull.position.set(4.5, -0.42, -0.4);
    const boatCabin = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.95, 1.35), CLAY_STONE_MAT);
    boatCabin.position.set(4.6, 0.3, -0.4);
    g.add(boatHull, boatCabin);
    return g;
  }

  if (preset === "indoor_room") {
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(14, 10), CLAY_FLOOR_MAT);
    floor.rotation.x = -Math.PI / 2;
    g.add(floor);
    // Back wall with open north window frame
    const wallLeft = new THREE.Mesh(new THREE.BoxGeometry(4.5, 3.6, 0.22), CLAY_STONE_MAT);
    wallLeft.position.set(-4.2, 1.8, -3.6);
    const wallRight = new THREE.Mesh(new THREE.BoxGeometry(4.5, 3.6, 0.22), CLAY_STONE_MAT);
    wallRight.position.set(4.2, 1.8, -3.6);
    const wallBottom = new THREE.Mesh(new THREE.BoxGeometry(3.9, 1.0, 0.22), CLAY_STONE_MAT);
    wallBottom.position.set(0, 0.5, -3.6);
    const wallTop = new THREE.Mesh(new THREE.BoxGeometry(3.9, 0.8, 0.22), CLAY_STONE_MAT);
    wallTop.position.set(0, 3.2, -3.6);
    const table = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.78, 0.9), CLAY_STONE_MAT);
    table.position.set(0, 0.39, -0.6);
    g.add(wallLeft, wallRight, wallBottom, wallTop, table);
    return g;
  }

  if (preset === "alley") {
    const street = new THREE.Mesh(new THREE.PlaneGeometry(9, 20), CLAY_FLOOR_MAT);
    street.rotation.x = -Math.PI / 2;
    g.add(street);
    const leftWall = new THREE.Mesh(new THREE.BoxGeometry(0.35, 3.4, 16), CLAY_STONE_MAT);
    leftWall.position.set(-3.6, 1.7, -1);
    const rightWall = new THREE.Mesh(new THREE.BoxGeometry(0.35, 3.4, 16), CLAY_STONE_MAT);
    rightWall.position.set(3.6, 1.7, -1);
    g.add(leftWall, rightWall);
    return g;
  }

  const floor = new THREE.Mesh(new THREE.PlaneGeometry(18, 18), CLAY_FLOOR_MAT);
  floor.rotation.x = -Math.PI / 2;
  g.add(floor);
  return g;
}

export function buildActorRig(track: SpatialActorTrack): {
  rig: BuiltActorRig;
  pathLine: THREE.Object3D | null;
} {
  const root = new THREE.Group();
  const color = new THREE.Color(track.colorHex);
  const bodyMat = new THREE.MeshStandardMaterial({ color, roughness: 0.45, metalness: 0.12 });
  const accentMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.4 });

  // Ground ring
  const baseRing = new THREE.Mesh(
    new THREE.RingGeometry(0.34, 0.44, 24),
    new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }),
  );
  baseRing.rotation.x = -Math.PI / 2;
  baseRing.position.y = 0.02;
  root.add(baseRing);

  // Torso + head + facing nose cone
  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.24, 0.78, 8, 16), bodyMat);
  torso.position.y = 0.88;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.2, 16, 16), bodyMat);
  head.position.y = 1.56;
  const visor = new THREE.Mesh(new THREE.ConeGeometry(0.09, 0.24, 10), accentMat);
  visor.rotation.x = Math.PI / 2;
  visor.position.set(0, 1.56, 0.24);
  root.add(torso, head, visor);

  // Articulated right arm + prop
  const rightArm = new THREE.Group();
  rightArm.position.set(-0.28, 1.24, 0);
  const armMesh = new THREE.Mesh(new THREE.CapsuleGeometry(0.07, 0.42, 6, 10), bodyMat);
  armMesh.position.set(0, -0.18, 0.16);
  armMesh.rotation.x = Math.PI / 3;
  rightArm.add(armMesh);

  if (track.propKind === "sword") {
    const blade = new THREE.Mesh(
      new THREE.BoxGeometry(0.04, 0.06, 0.98),
      new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.75, roughness: 0.2 }),
    );
    blade.position.set(0, -0.26, 0.68);
    rightArm.add(blade);
  } else if (track.propKind === "lantern") {
    const lantern = new THREE.Mesh(
      new THREE.CylinderGeometry(0.1, 0.1, 0.24, 10),
      new THREE.MeshBasicMaterial({ color: 0xfbbf24 }),
    );
    lantern.position.set(0, -0.35, 0.36);
    rightArm.add(lantern);
  } else if (track.propKind === "scroll") {
    const scroll = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.28, 10), accentMat);
    scroll.rotation.z = Math.PI / 2;
    scroll.position.set(0, -0.28, 0.32);
    rightArm.add(scroll);
  }
  root.add(rightArm);

  let spellRing: THREE.Mesh | null = null;
  if (track.actionPose === "cast_spell") {
    spellRing = new THREE.Mesh(
      new THREE.TorusGeometry(0.36, 0.025, 8, 28),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8 }),
    );
    spellRing.position.set(0, 1.22, 0.45);
    root.add(spellRing);
  }

  let pathLine: THREE.Object3D | null = null;
  const dx = track.endPos[0] - track.startPos[0];
  const dz = track.endPos[2] - track.startPos[2];
  const dist = Math.hypot(dx, dz);
  if (dist > 0.15) {
    const dir = new THREE.Vector3(dx, 0, dz).normalize();
    const origin = new THREE.Vector3(track.startPos[0], 0.05, track.startPos[2]);
    pathLine = new THREE.ArrowHelper(dir, origin, dist, color.getHex(), 0.26, 0.16);
  }

  return { rig: { root, rightArm, spellRing }, pathLine };
}

export function applyKeyLightAndGizmo(
  keyLight: THREE.DirectionalLight,
  gizmoGroup: THREE.Group,
  azimuthDeg: number,
  elevationDeg: number,
): void {
  const az = (azimuthDeg * Math.PI) / 180;
  const el = (elevationDeg * Math.PI) / 180;
  const r = 8.5;
  const lx = r * Math.cos(el) * Math.sin(az);
  const ly = r * Math.sin(el);
  const lz = r * Math.cos(el) * Math.cos(az);
  keyLight.position.set(lx, ly, lz);

  gizmoGroup.clear();
  const from = new THREE.Vector3(lx * 0.62, Math.max(1.8, ly * 0.62), lz * 0.62);
  const dir = new THREE.Vector3(-lx, -ly, -lz).normalize();
  const arrow = new THREE.ArrowHelper(dir, from, 1.35, 0xfacc15, 0.3, 0.18);
  gizmoGroup.add(arrow);
}

function lerp3(a: Vec3Tuple, b: Vec3Tuple, t: number): Vec3Tuple {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

export function interpolateSpatialStageAt(
  refs: BuiltStageRefs,
  camera: THREE.PerspectiveCamera,
  blocking: ShotSpatialBlocking,
  tNorm: number,
): void {
  const t = Math.max(0, Math.min(1, tNorm));
  // Smooth ease-in-out for natural camera & actor acceleration
  const smooth = t * t * (3 - 2 * t);

  const camPos = lerp3(blocking.cameraStart.position, blocking.cameraEnd.position, smooth);
  const camTarget = lerp3(blocking.cameraStart.target, blocking.cameraEnd.target, smooth);
  const fov =
    blocking.cameraStart.fovDeg +
    (blocking.cameraEnd.fovDeg - blocking.cameraStart.fovDeg) * smooth;

  camera.fov = fov;
  camera.position.set(camPos[0], camPos[1], camPos[2]);
  camera.lookAt(camTarget[0], camTarget[1], camTarget[2]);
  camera.updateProjectionMatrix();

  for (const actor of blocking.actors) {
    const rig = refs.actorRigs.get(actor.assetId);
    if (!rig) continue;
    const pos = lerp3(actor.startPos, actor.endPos, smooth);
    const moved = Math.hypot(actor.endPos[0] - actor.startPos[0], actor.endPos[2] - actor.startPos[2]);
    const bob = moved > 0.2 ? Math.abs(Math.sin(t * Math.PI * 4)) * 0.05 : 0;
    rig.root.position.set(pos[0], pos[1] + bob, pos[2]);
    rig.root.rotation.y = (actor.yawDeg * Math.PI) / 180;

    if (actor.actionPose === "slash") {
      rig.rightArm.rotation.x = -0.9 + smooth * 1.45;
    } else if (actor.actionPose === "cast_spell") {
      rig.rightArm.rotation.x = -0.55;
      if (rig.spellRing) {
        const pulse = 0.85 + 0.25 * Math.sin(t * Math.PI * 3);
        rig.spellRing.scale.setScalar(pulse);
        rig.spellRing.rotation.z = t * Math.PI * 2;
      }
    } else if (actor.actionPose === "charge") {
      rig.root.rotation.x = 0.16;
      rig.rightArm.rotation.x = -0.35;
    } else {
      rig.root.rotation.x = 0;
      rig.rightArm.rotation.x = 0;
    }
  }
}

/**
 * Software 3D perspective fallback renderer used ONLY if an environment completely disables WebGL
 * (e.g. headless CI container with `--disable-gpu` and no SwiftShader), guaranteeing 100% crash-free
 * 3D frame previews and FFmpeg MP4 baking everywhere.
 */
export function renderSoftwareFallback3dFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  blocking: ShotSpatialBlocking,
  tNorm: number,
): void {
  const t = Math.max(0, Math.min(1, tNorm));
  const smooth = t * t * (3 - 2 * t);
  const camPos = lerp3(blocking.cameraStart.position, blocking.cameraEnd.position, smooth);
  const camTarget = lerp3(blocking.cameraStart.target, blocking.cameraEnd.target, smooth);
  const fovRad =
    ((blocking.cameraStart.fovDeg +
      (blocking.cameraEnd.fovDeg - blocking.cameraStart.fovDeg) * smooth) *
      Math.PI) /
    180;
  const f = 1 / Math.tan(fovRad / 2);
  const aspect = width / Math.max(1, height);

  const forward = new THREE.Vector3(
    camTarget[0] - camPos[0],
    camTarget[1] - camPos[1],
    camTarget[2] - camPos[2],
  ).normalize();
  const right = new THREE.Vector3().crossVectors(forward, new THREE.Vector3(0, 1, 0)).normalize();
  const up = new THREE.Vector3().crossVectors(right, forward).normalize();

  const project = (wx: number, wy: number, wz: number) => {
    const vx = wx - camPos[0];
    const vy = wy - camPos[1];
    const vz = wz - camPos[2];
    const cz = vx * forward.x + vy * forward.y + vz * forward.z;
    if (cz <= 0.15) return null;
    const cx = vx * right.x + vy * right.y + vz * right.z;
    const cy = vx * up.x + vy * up.y + vz * up.z;
    return {
      sx: width * 0.5 + (cx * (f / aspect) / cz) * width * 0.5,
      sy: height * 0.5 - (cy * f / cz) * height * 0.5,
      depth: cz,
    };
  };

  ctx.fillStyle = blocking.renderPass === "depth" ? "#050505" : "#0b1220";
  ctx.fillRect(0, 0, width, height);

  // Perspective ground grid
  ctx.strokeStyle = blocking.renderPass === "depth" ? "#262626" : "#1e293b";
  ctx.lineWidth = 1;
  for (let g = -6; g <= 6; g += 1) {
    const a = project(g, 0, -6);
    const b = project(g, 0, 6);
    if (a && b) {
      ctx.beginPath();
      ctx.moveTo(a.sx, a.sy);
      ctx.lineTo(b.sx, b.sy);
      ctx.stroke();
    }
    const c = project(-6, 0, g);
    const d = project(6, 0, g);
    if (c && d) {
      ctx.beginPath();
      ctx.moveTo(c.sx, c.sy);
      ctx.lineTo(d.sx, d.sy);
      ctx.stroke();
    }
  }

  // Sort actors back-to-front by camera depth
  const projectedActors = blocking.actors
    .map((actor) => {
      const pos = lerp3(actor.startPos, actor.endPos, smooth);
      const foot = project(pos[0], pos[1], pos[2]);
      const head = project(pos[0], pos[1] + 1.68, pos[2]);
      return { actor, foot, head };
    })
    .filter((item): item is { actor: SpatialActorTrack; foot: NonNullable<typeof item.foot>; head: NonNullable<typeof item.head> } =>
      Boolean(item.foot && item.head),
    )
    .sort((a, b) => b.foot.depth - a.foot.depth);

  for (const { actor, foot, head } of projectedActors) {
    const hPx = Math.max(16, Math.abs(foot.sy - head.sy));
    const wPx = hPx * 0.34;
    if (blocking.renderPass === "depth") {
      const shade = Math.round(Math.max(45, Math.min(245, 255 - foot.depth * 24)));
      ctx.fillStyle = `rgb(${shade},${shade},${shade})`;
    } else {
      ctx.fillStyle = actor.colorHex;
    }
    ctx.beginPath();
    ctx.roundRect(head.sx - wPx * 0.5, head.sy, wPx, hPx, wPx * 0.45);
    ctx.fill();
  }
}
