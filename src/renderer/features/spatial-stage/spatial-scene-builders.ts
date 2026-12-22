import * as THREE from "three";
import type {
  ShotSpatialBlocking,
  SpatialActorTrack,
  Vec3Tuple,
} from "@shared/types/spatial-stage";
export { buildTerrainGeometry } from "./spatial-terrain-builders";

export type BuiltActorRig = {
  root: THREE.Group;
  bodyGroup: THREE.Group;
  baseRing: THREE.Mesh;
  dirArrow: THREE.ArrowHelper;
  contactShadow: THREE.Mesh;
  rightArm: THREE.Group;
  spellRing: THREE.Mesh | null;
  standeeMesh: THREE.Mesh | null;
  dropLine: THREE.Line;
};

export type BuiltStageRefs = {
  scene: THREE.Scene;
  terrainGroup: THREE.Group;
  shadowCatcher: THREE.Mesh;
  worldLayerGroup: THREE.Group;
  actorsGroup: THREE.Group;
  gizmoGroup: THREE.Group;
  keyLight: THREE.DirectionalLight;
  actorRigs: Map<string, BuiltActorRig>;
};

let sharedContactShadowTex: THREE.CanvasTexture | null = null;
function getContactShadowTexture(): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  if (sharedContactShadowTex) return sharedContactShadowTex;
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const g = ctx.createRadialGradient(size / 2, size / 2, 2, size / 2, size / 2, size / 2);
  g.addColorStop(0, "rgba(0,0,0,0.58)");
  g.addColorStop(0.55, "rgba(0,0,0,0.22)");
  g.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  sharedContactShadowTex = new THREE.CanvasTexture(canvas);
  return sharedContactShadowTex;
}

export function computeBlockingStructureKey(
  blocking: ShotSpatialBlocking,
  actorImageUrls?: Record<string, string>,
): string {
  const actorSig = blocking.actors
    .map((a) => `${a.assetId}:${a.actionPose}:${a.propKind}:${a.colorHex}:${actorImageUrls?.[a.assetId] ?? ""}`)
    .join("|");
  return `${blocking.terrainPreset}#${actorSig}`;
}

export function buildActorRig(
  track: SpatialActorTrack,
  standeeUrl?: string | null,
  opts?: { isDisposed?: () => boolean; onStandeeLoaded?: () => void },
): {
  rig: BuiltActorRig;
  pathLine: THREE.Object3D | null;
} {
  const root = new THREE.Group();
  const bodyGroup = new THREE.Group();
  root.add(bodyGroup);

  const color = new THREE.Color(track.colorHex);
  // 零塑料高光（roughness=1.0, metalness=0.0），防止 3D 预演高光污染下游视频材质
  const bodyMat = new THREE.MeshStandardMaterial({ color, roughness: 1.0, metalness: 0.0 });
  const accentMat = new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 1.0, metalness: 0.0 });

  // Ground anchor ring & directional arrow (stays pinned at y=0.02 so true yawDeg is always visible)
  const baseRing = new THREE.Mesh(
    new THREE.RingGeometry(0.34, 0.44, 24),
    new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }),
  );
  baseRing.rotation.x = -Math.PI / 2;
  baseRing.position.y = 0.02;
  root.add(baseRing);

  const dirArrow = new THREE.ArrowHelper(
    new THREE.Vector3(0, 0, 1),
    new THREE.Vector3(0, 0.04, 0),
    0.72,
    color.getHex(),
    0.22,
    0.14,
  );
  root.add(dirArrow);

  // Soft foot Contact AO shadow disc (keeps actor grounded even in overcast / backdrop_composite)
  const contactTex = getContactShadowTexture();
  const contactShadow = new THREE.Mesh(
    new THREE.PlaneGeometry(1.15, 1.15),
    new THREE.MeshBasicMaterial({
      ...(contactTex ? { map: contactTex } : { color: 0x000000, opacity: 0.28 }),
      transparent: true,
      depthWrite: false,
    }),
  );
  contactShadow.rotation.x = -Math.PI / 2;
  contactShadow.position.y = 0.015;
  root.add(contactShadow);

  // Vertical elevation tether from actor down to ground when y > 0
  const dropGeo = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(0, -1, 0),
  ]);
  const dropLine = new THREE.Line(
    dropGeo,
    new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.72 }),
  );
  dropLine.visible = false;
  root.add(dropLine);

  // Torso + head + facing nose cone (matte clay value separation)
  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.24, 0.78, 8, 16), bodyMat);
  torso.position.y = 0.88;
  torso.castShadow = true;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.2, 16, 16), bodyMat);
  head.position.y = 1.56;
  head.castShadow = true;
  const visor = new THREE.Mesh(new THREE.ConeGeometry(0.09, 0.24, 10), accentMat);
  visor.rotation.x = Math.PI / 2;
  visor.position.set(0, 1.56, 0.24);
  bodyGroup.add(torso, head, visor);

  // Swept wing silhouette for airborne/flying poses
  if (track.actionPose === "fly") {
    const wingMat = new THREE.MeshStandardMaterial({
      color,
      roughness: 1.0,
      metalness: 0.0,
      side: THREE.DoubleSide,
    });
    for (const side of [-1, 1]) {
      const wing = new THREE.Mesh(new THREE.BoxGeometry(0.76, 0.05, 0.34), wingMat);
      wing.position.set(side * 0.56, 1.18, -0.06);
      wing.rotation.z = side * -0.22;
      wing.rotation.y = side * -0.24;
      bodyGroup.add(wing);
    }
  }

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
      new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.25, roughness: 0.8 }),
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
  bodyGroup.add(rightArm);

  let spellRing: THREE.Mesh | null = null;
  if (track.actionPose === "cast_spell") {
    spellRing = new THREE.Mesh(
      new THREE.TorusGeometry(0.36, 0.025, 8, 28),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8 }),
    );
    spellRing.position.set(0, 1.22, 0.45);
    bodyGroup.add(spellRing);
  }

  const rig: BuiltActorRig = {
    root,
    bodyGroup,
    baseRing,
    dirArrow,
    contactShadow,
    rightArm,
    spellRing,
    standeeMesh: null,
    dropLine,
  };

  // Locked character portrait standee billboard — hides capsule body behind it to prevent clipping!
  if (standeeUrl && typeof Image !== "undefined") {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (opts?.isDisposed?.()) return;
      const tex = new THREE.Texture(img);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.needsUpdate = true;
      const imgAspect =
        img.naturalWidth > 0 && img.naturalHeight > 0
          ? Math.max(0.55, Math.min(1.4, img.naturalWidth / img.naturalHeight))
          : 0.72;
      const cardH = 1.62;
      const cardW = cardH * imgAspect;
      const card = new THREE.Mesh(
        new THREE.PlaneGeometry(cardW, cardH),
        new THREE.MeshBasicMaterial({
          map: tex,
          side: THREE.DoubleSide,
          transparent: true,
          opacity: 0.98,
        }),
      );
      card.position.set(0, 0.85, 0);
      card.castShadow = true;
      root.add(card);
      rig.standeeMesh = card;
      opts?.onStandeeLoaded?.();
    };
    img.src = standeeUrl;
  }

  let pathLine: THREE.Object3D | null = null;
  const dx = track.endPos[0] - track.startPos[0];
  const dy = track.endPos[1] - track.startPos[1];
  const dz = track.endPos[2] - track.startPos[2];
  const dist = Math.hypot(dx, dy, dz);
  if (dist > 0.15) {
    const dir = new THREE.Vector3(dx, dy, dz).normalize();
    const origin = new THREE.Vector3(track.startPos[0], track.startPos[1] + 0.08, track.startPos[2]);
    pathLine = new THREE.ArrowHelper(dir, origin, dist, color.getHex(), 0.26, 0.16);
  }

  return { rig, pathLine };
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
  isDepthPass = false,
  isTopDown = false,
): void {
  const t = Math.max(0, Math.min(1, tNorm));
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
    const isFly = actor.actionPose === "fly";
    const bob = isFly
      ? Math.sin(t * Math.PI * 3) * 0.12
      : moved > 0.2
        ? Math.abs(Math.sin(t * Math.PI * 4)) * 0.05
        : 0;
    const worldY = Math.max(0, pos[1] + bob);
    rig.root.position.set(pos[0], worldY, pos[2]);
    rig.root.rotation.y = (actor.yawDeg * Math.PI) / 180;

    // Keep base ring, dir arrow & soft contact AO shadow pinned to y=0.02
    rig.baseRing.position.y = -worldY + 0.02;
    rig.dirArrow.position.y = -worldY + 0.04;
    rig.contactShadow.position.y = -worldY + 0.015;
    rig.contactShadow.scale.setScalar(Math.max(0.45, 1 - worldY * 0.14));
    rig.contactShadow.visible = !isDepthPass;
    rig.dropLine.visible = worldY > 0.15;
    rig.dropLine.scale.y = Math.max(0.01, worldY);

    // Reset body group transform before applying pose
    rig.bodyGroup.position.set(0, 0, 0);
    rig.bodyGroup.rotation.set(0, 0, 0);
    rig.bodyGroup.scale.set(1, 1, 1);
    rig.rightArm.rotation.x = 0;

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
      rig.bodyGroup.rotation.x = 0.18;
      rig.rightArm.rotation.x = -0.35;
    } else if (actor.actionPose === "fly") {
      rig.bodyGroup.rotation.x = 0.34;
      rig.rightArm.rotation.x = -0.25;
    } else if (actor.actionPose === "sit") {
      rig.bodyGroup.position.y = -0.34;
      rig.bodyGroup.scale.y = 0.74;
    } else if (actor.actionPose === "prone") {
      rig.bodyGroup.position.set(0, 0.24, -0.55);
      rig.bodyGroup.rotation.x = Math.PI / 2;
    }

    const showStandee = Boolean(rig.standeeMesh) && !isDepthPass && !isTopDown;
    // Hide overlapping capsule body when portrait standee is active (zero clipping!)
    rig.bodyGroup.visible = !showStandee;
    if (rig.standeeMesh) {
      rig.standeeMesh.visible = showStandee;
      if (showStandee) {
        const standeeY = actor.actionPose === "prone" ? 0.56 : actor.actionPose === "sit" ? 0.68 : 0.85;
        const dx = camPos[0] - pos[0];
        const dy = camPos[1] - (worldY + standeeY);
        const dz = camPos[2] - pos[2];
        const horiz = Math.max(0.2, Math.hypot(dx, dz));
        const localYaw = Math.atan2(dx, dz) - rig.root.rotation.y;
        const clampedPitch = Math.max(-0.38, Math.min(0.38, -Math.atan2(dy, horiz) * 0.45));
        rig.standeeMesh.rotation.set(clampedPitch, localYaw, 0);
        rig.standeeMesh.position.set(0, standeeY, 0);
        // Subtle visual hint when camera looks at the actor's BACK (dim back silhouette vs front face)
        const actorFwdX = Math.sin(rig.root.rotation.y);
        const actorFwdZ = Math.cos(rig.root.rotation.y);
        const dotFront = (dx * actorFwdX + dz * actorFwdZ) / horiz;
        const mat = rig.standeeMesh.material as THREE.MeshBasicMaterial;
        mat.color.setHex(dotFront < -0.35 ? 0x64748b : 0xffffff);
      }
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
      const actorH = actor.actionPose === "prone" ? 0.45 : actor.actionPose === "sit" ? 1.15 : 1.68;
      const ground = project(pos[0], 0, pos[2]);
      const foot = project(pos[0], pos[1], pos[2]);
      const head = project(pos[0], pos[1] + actorH, pos[2]);
      return { actor, pos, ground, foot, head };
    })
    .filter(
      (item): item is {
        actor: SpatialActorTrack;
        pos: Vec3Tuple;
        ground: ReturnType<typeof project>;
        foot: NonNullable<ReturnType<typeof project>>;
        head: NonNullable<ReturnType<typeof project>>;
      } => Boolean(item.foot && item.head),
    )
    .sort((a, b) => b.foot.depth - a.foot.depth);

  for (const { actor, pos, ground, foot, head } of projectedActors) {
    if (pos[1] > 0.15 && ground) {
      ctx.strokeStyle = blocking.renderPass === "depth" ? "#525252" : actor.colorHex;
      ctx.beginPath();
      ctx.moveTo(ground.sx, ground.sy);
      ctx.lineTo(foot.sx, foot.sy);
      ctx.stroke();
    }
    const hPx = Math.max(14, Math.abs(foot.sy - head.sy));
    const wPx = actor.actionPose === "prone" ? hPx * 2.2 : hPx * 0.36;
    if (blocking.renderPass === "depth") {
      const shade = Math.round(Math.max(45, Math.min(245, 255 - foot.depth * 24)));
      ctx.fillStyle = `rgb(${shade},${shade},${shade})`;
    } else {
      ctx.fillStyle = actor.colorHex;
    }
    ctx.beginPath();
    ctx.roundRect(head.sx - wPx * 0.5, head.sy, wPx, hPx, Math.min(wPx, hPx) * 0.4);
    ctx.fill();
  }
}
