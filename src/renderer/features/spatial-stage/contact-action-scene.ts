import * as T from "three";
import { sampleContactAction, type ContactActionPlan } from "@shared/contact-action";

const width = 12.8, depth = 17, divisions = 48;
const point = (x: number, y: number, z: number) => new T.Vector3(x, y, z);

/** Integrate equal-length strips from a fixed spine. The free edge follows the bend. */
export function pageSections(angle: number) {
  const sections = [point(0, 0, 0)];
  for (let i = 0; i < divisions; i++) {
    const theta = angle + 0.64 * Math.sin(angle) * (0.5 - (i + 0.5) / divisions);
    sections.push(sections[i]!.clone().addScaledVector(point(Math.cos(theta), Math.sin(theta), 0), width / divisions));
  }
  return sections;
}

function paperMap(note = false) {
  const sheet = document.createElement("canvas");
  sheet.width = 512; sheet.height = 768;
  const c = sheet.getContext("2d")!;
  const wash = c.createLinearGradient(0, 0, 512, 0);
  wash.addColorStop(0, note ? "#b0d9d4" : "#ba966a");
  wash.addColorStop(0.14, note ? "#bde6dd" : "#f0dbb2");
  wash.addColorStop(1, note ? "#d9f4e6" : "#fff0ce");
  c.fillStyle = wash;
  c.fillRect(0, 0, 512, 768);
  c.fillStyle = note ? "#477675" : "#785845";
  c.fillRect(50, 64, 412, 2);
  c.fillRect(50, 72, 108, 5);
  for (let i = 0; i < 24; i++) {
    const y = 116 + i * 24;
    if (note) c.fillRect(48, y, 408, 1);
    else for (let x = i % 6 ? 52 : 80; x < (i % 6 === 5 ? 278 : 440);) {
      const length = 5 + ((x * 7 + i * 13) % 19);
      c.fillRect(x, y, length, 3);
      x += length + 5;
    }
  }
  const texture = new T.CanvasTexture(sheet);
  texture.colorSpace = T.SRGBColorSpace;
  return texture;
}

export function createContactScene(canvas: HTMLCanvasElement, plan: ContactActionPlan) {
  const renderer = new T.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFShadowMap;
  const scene = new T.Scene();
  scene.background = new T.Color(0x242931);
  const camera = new T.OrthographicCamera(-16, 16, 10, -10, 0.1, 120);
  const sun = new T.DirectionalLight(0xffedd6, 2.2);
  sun.position.set(-9, 32, 14);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  Object.assign(sun.shadow.camera, { left: -28, right: 28, top: 22, bottom: -22, far: 80 });
  sun.shadow.normalBias = 0.025;
  sun.shadow.bias = -0.00045;
  scene.add(sun, new T.HemisphereLight(0xfff9f3, 0xd5cbca, 1.65));
  const base = new T.Group();
  scene.add(base);
  function mesh(parent: T.Object3D, geometry: T.BufferGeometry, color: number, pos: T.Vector3, map?: T.Texture) {
    const m = new T.Mesh(geometry, new T.MeshStandardMaterial({ color, roughness: 0.82, map: map ?? null, side: T.DoubleSide }));
    m.position.copy(pos); m.receiveShadow = true; m.castShadow = true;
    parent.add(m);
    return m;
  }
  const box = (parent: T.Object3D, size: number[], color: number, pos: T.Vector3, map?: T.Texture) =>
    mesh(parent, new T.BoxGeometry(...size), color, pos, map);
  box(base, [140, 0.2, 140], 0x354247, point(0, -2.52, 0));
  const up = plan.direction === "up";
  const turns = plan.steps.filter(s => s.kind === "turn").length;
  const lip = plan.insert ? plan.initialExposureCm + 0.08 : 0;
  const cutX = up ? 0 : lip, cutZ = up ? lip : 0;
  box(base, [26.1 - cutX, 0.32, 17.5 - cutZ], 0x732f28, point(-cutX / 2, -2.25, cutZ / 2));
  const paper = paperMap(), note = paperMap(true);
  for (const sign of [-1, 1]) {
    const w = width - (sign > 0 ? cutX : 0), h = depth - cutZ;
    box(base, [w, 1.36, h], 0xbfa380, point(sign * w / 2, -1.41, cutZ / 2));
    for (let i = 0; i < 6; i++) {
      box(base, [w - 0.08 * (i % 2), 0.11, h - 0.06 * (i % 2)],
        i % 2 ? 0xe4c99f : 0xbfa380, point(sign * w / 2, -0.68 + 0.11 * i, cutZ / 2));
    }
    const surface = box(base, [w - 0.04, 0.06, h], 0xffffff, point(sign * w / 2, 0, cutZ / 2), paper);
    if (sign < 0) surface.rotation.y = Math.PI;
  }
  const edge = new T.Group();
  edge.position.set(up ? 6.3 : width - cutX, 0, up ? -depth / 2 + cutZ : 0);
  edge.rotation.y = up ? Math.PI / 2 : 0;
  base.add(edge);
  // Letter between the stack and the fixed covering leaf. Its outer lip admits the thumb.
  // Keep a 12 cm projected span even for a skewed corner. Cutting through the
  // centre of this rectangle exposes exactly half its area at the target.
  const skew = plan.initialExposureCm < 1.8 ? 0.27 : 0;
  const length = (12 - 7.6 * Math.sin(skew)) / Math.cos(skew);
  const letter = box(edge, [length, 0.045, 7.6], 0xffffff, point(0, 0.09, 0), note);
  letter.rotation.y = skew;
  letter.visible = plan.insert;
  box(base, [width - cutX, 0.055, depth - cutZ], 0xffffff, point((width - cutX) / 2, 0.16, cutZ / 2), paper);
  const leaves = Array.from({ length: turns }, (_, i) =>
    mesh(base, new T.PlaneGeometry(width, depth, divisions, 1), 0xffffff, point(0, 0.32 - 0.06 * i, 0), paper));
  const skin = 0xd38e68;
  const ellipsoid = (parent: T.Object3D, at: T.Vector3, scale: T.Vector3, color = skin) => {
    const part = mesh(parent, new T.SphereGeometry(1, 24, 16), color, at);
    part.scale.copy(scale);
    return part;
  };
  function link(parent: T.Object3D, from: T.Vector3, to: T.Vector3, radius: number) {
    const joint = mesh(parent, new T.CapsuleGeometry(radius, from.distanceTo(to), 8, 16), skin, from.clone().lerp(to, 0.5));
    joint.quaternion.setFromUnitVectors(point(0, 1, 0), to.clone().sub(from).normalize());
  }
  // Two opposed pads meet the two faces of the same moving sheet.
  const hand = new T.Group();
  edge.add(hand);
  const thumb = new T.Group();
  hand.add(thumb);
  thumb.position.set(4.4, 0.6, 1.1);
  link(thumb, point(-4.4, -1.11, -1.1), point(-2.6, -1.27, -0.65), 0.485);
  link(thumb, point(-2.6, -1.27, -0.65), point(0, 0, 0), 0.66);
  link(hand, point(0, 0.465, 0), point(1.5, 0.73, -0.12), 0.44);
  link(hand, point(1.5, 0.73, -0.12), point(3.1, 1.32, -0.22), 0.49);
  link(hand, point(3.1, 1.32, -0.22), point(5, 1.44, -0.3), 0.54);
  ellipsoid(hand, point(0.28, 0.88, 0), point(0.49, 0.1, 0.31), 0xf2bda0).rotation.z = 0.15;
  ellipsoid(hand, point(6, 0.94, -0.7), point(2.8, 1.19, 2.3));
  for (let i = 1; i <= 3; i++) {
    const z = -i * 0.92;
    link(hand, point(5.4, 1.28, z * 0.8), point(3.3 + 0.3 * i, 1.42, z), 0.46 - i * 0.028);
    link(hand, point(3.3 + 0.3 * i, 1.42, z), point(3.1 + 0.3 * i, 0.48, z), 0.41 - i * 0.026);
  }
  ellipsoid(hand, point(10, 1, -0.4), point(4.6, 1.5, 2.15), plan.sleeveColor);
  ellipsoid(hand, point(20, 1.1, -0.4), point(12, 1.45, 2.1), plan.sleeveColor);
  const hasFingers = plan.steps.some(s => s.kind === "touch" || s.kind === "pinch" || s.kind === "turn");
  hand.visible = hasFingers;
  let time = 0;
  function draw(seconds: number) {
    time = seconds;
    const { leafAngles, pageContact, contact, pinch, pullCm, offsetCm } = sampleContactAction(plan, time);
    const tip = point(0, 0, 0);
    leaves.forEach((leaf, index) => {
      const angle = (leafAngles[index] ?? 0) * Math.PI / 180;
      const strips = pageSections(angle);
      const coords = leaf.geometry.getAttribute("position");
      leaf.position.y = 0.32 - 0.06 * index * Math.cos(angle);
      if (index === leafAngles.length - 1) tip.copy(strips[divisions]!).add(leaf.position);
      for (let j = 0; j < 2; j++) strips.forEach((v, i) =>
        coords.setXYZ(i + j * (divisions + 1), v.x, v.y, (j - 0.5) * depth));
      coords.needsUpdate = true;
      leaf.geometry.computeVertexNormals();
      leaf.geometry.computeBoundingSphere();
    });
    letter.position.x = offsetCm - 6;
    hand.position.set((plan.insert ? plan.initialExposureCm - 0.53 : -2.2) + pullCm + 1.4 * (1 - contact),
      (plan.insert ? 0.09 : leafAngles.length < turns ? 0.325 : 0.19) + 1.35 * (1 - contact), 1.7);
    thumb.visible = plan.insert;
    thumb.rotation.z = 0.21 * (1 - pinch) + 0.33 * (1 - contact);
    // The pad centre is 0.465 cm above the local origin, with radius 0.44.
    // Follow the rendered strip endpoint, including its bend and stack height.
    hand.rotation.y = -(Math.PI / 2 + edge.rotation.y) * pageContact;
    if (pageContact > 0) {
      tip.z = 3.9;
      tip.y -= 0.025;
      edge.updateMatrixWorld();
      hand.position.lerp(edge.worldToLocal(tip), pageContact);
      hand.position.y += 2.5 * Math.sin(Math.PI * pageContact);
      thumb.rotation.z *= 1 - pageContact;
      thumb.visible = pageContact < 0.15 && plan.insert;
    }
    const focus = point(up ? 5 : turns ? 3 : 7.6, 0.65, up ? -4.8 : -1);
    camera.position.copy(focus).add(point(2, 35, 23));
    camera.lookAt(focus);
    renderer.render(scene, camera);
  }
  const resize = () => {
    const w = Math.max(1, canvas.clientWidth), h = Math.max(1, canvas.clientHeight);
    renderer.setSize(w, h, false);
    const half = Math.max(up ? 12 : 9, (turns ? 19 : 16) * h / w);
    camera.left = -half * w / h; camera.right = -camera.left;
    camera.top = half; camera.bottom = -half;
    camera.updateProjectionMatrix();
    draw(time);
  };
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  resize();
  // Sample uniform areas on the slip, not the bounding box of the hand and book.
  // Ray casts are only requested while paused. Geometry is never exported as footage.
  function estimateVisibility() {
    if (!letter.visible) return null;
    const solids: T.Mesh[] = [];
    scene.traverseVisible(o => { if (o instanceof T.Mesh) solids.push(o); });
    const ray = new T.Raycaster();
    ray.near = camera.near;
    ray.far = camera.far;
    let inFrame = 0, visible = 0;
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 16; col++) {
        const p = point(((col+0.5)/16-0.5)*length, 0.0225, ((row+0.5)/8-0.5)*7.6);
        p.applyMatrix4(letter.matrixWorld).project(camera);
        if (![p.x,p.y,p.z].every(v => Number.isFinite(v) && Math.abs(v) <= 1)) continue;
        inFrame++;
        ray.setFromCamera(new T.Vector2(p.x,p.y),camera);
        if (ray.intersectObjects(solids,false)[0]?.object === letter) visible++;
      }
    }
    return { inFrame, visible };
  }
  return { draw, estimateVisibility, dispose() {
    observer.disconnect();
    scene.traverse(o => { if (o instanceof T.Mesh) { o.geometry.dispose(); o.material.dispose(); } });
    sun.shadow.dispose(); paper.dispose(); note.dispose(); renderer.dispose();
  } };
}
