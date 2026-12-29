import * as THREE from "three";
import type { SceneSample, Vec3 } from "../stage";

type Color = readonly [number, number, number];
type Pair = readonly [THREE.Vector3, THREE.Vector3];

/** CPU wireframe uses the same camera, world coordinates and proxy dimensions as the stage.
 * It is not a beauty render, a depth map, a skeleton or a claim of matching WebGL pixels.
 */
export function projectStageRgb(sample: SceneSample, width: number, height: number): Buffer {
  const rgb = Buffer.alloc(width * height * 3);
  rgb.fill(Buffer.from([21, 29, 41]));
  const camera = new THREE.PerspectiveCamera(sample.camera.fov, width / height, 0.05, 300);
  camera.position.set(...sample.camera.position);
  camera.lookAt(...sample.camera.target);
  camera.updateMatrixWorld();
  camera.updateProjectionMatrix();
  const transform = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  const pixel = (x: number, y: number, color: Color) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const offset = (y * width + x) * 3;
    rgb[offset] = color[0]; rgb[offset + 1] = color[1]; rgb[offset + 2] = color[2];
  };
  // Homogeneous clipping prevents lines behind/across the camera becoming giant projections.
  const clipLine = (pair: Pair): [number, number, number, number] | null => {
    const a = new THREE.Vector4(...pair[0].toArray(), 1).applyMatrix4(transform);
    const b = new THREE.Vector4(...pair[1].toArray(), 1).applyMatrix4(transform);
    let lo = 0, hi = 1;
    for (const axis of ["x", "y", "z"] as const) for (const sign of [-1, 1]) {
      const p = a.w + sign * a[axis], q = b.w + sign * b[axis];
      if (p < 0 && q < 0) return null;
      if (p >= 0 && q >= 0) continue;
      const cross = p / (p - q);
      if (p < 0) lo = Math.max(lo, cross); else hi = Math.min(hi, cross);
      if (lo > hi) return null;
    }
    const from = a.clone().lerp(b, lo), to = a.clone().lerp(b, hi);
    const screen = (p: THREE.Vector4) => [
      Math.round((p.x / p.w + 1) * (width - 1) / 2),
      Math.round((1 - p.y / p.w) * (height - 1) / 2),
    ] as const;
    const coords = [...screen(from), ...screen(to)] as [number, number, number, number];
    return coords.every(Number.isFinite) ? coords : null;
  };
  const line = (a: THREE.Vector3, b: THREE.Vector3, color: Color, bold = false) => {
    const p = clipLine([a, b]);
    if (!p) return;
    let [x, y] = p;
    const [, , x2, y2] = p;
    const dx = Math.abs(x2 - x), dy = -Math.abs(y2 - y);
    const sx = x < x2 ? 1 : -1, sy = y < y2 ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      pixel(x, y, color);
      if (bold) { pixel(x + 1, y, color); pixel(x, y + 1, color); }
      if (x === x2 && y === y2) break;
      const e = 2 * err;
      if (e >= dy) { err += dy; x += sx; }
      if (e <= dx) { err += dx; y += sy; }
    }
  };
  for (let i = -10; i <= 10; i++) {
    line(new THREE.Vector3(i, 0, -10), new THREE.Vector3(i, 0, 10), [52, 68, 84]);
    line(new THREE.Vector3(-10, 0, i), new THREE.Vector3(10, 0, i), [52, 68, 84]);
  }
  const shape = (size: Vec3, position: Vec3, rotation: Vec3, color: Color, kind: "box" | "capsule" | "sphere") => {
    const [x, y, z] = size;
    const geom = kind === "capsule" ? new THREE.CapsuleGeometry(Math.min(x, z) / 2, Math.max(0, y - Math.min(x, z)), 5, 10)
      : kind === "sphere" ? new THREE.SphereGeometry(.5, 12, 8).scale(x, y, z) : new THREE.BoxGeometry(x, y, z);
    const edges = new THREE.EdgesGeometry(geom);
    const vertices = edges.getAttribute("position"), euler = new THREE.Euler(...rotation), translate = new THREE.Vector3(...position);
    try {
      for (let i = 0; i < vertices.count; i += 2) {
        const a = new THREE.Vector3().fromBufferAttribute(vertices, i).applyEuler(euler).add(translate);
        const b = new THREE.Vector3().fromBufferAttribute(vertices, i + 1).applyEuler(euler).add(translate);
        line(a, b, color, true);
      }
    } finally { edges.dispose(); geom.dispose(); }
  };
  const colors: Color[] = [[128, 219, 200], [233, 170, 100], [151, 168, 245]];
  sample.landmarks.forEach((item) => shape(item.size, item.position, [0, 0, 0], [100, 116, 139], "box"));
  sample.objects.forEach((item, i) => shape(item.size, item.position, item.rotation, colors[i % colors.length]!, item.shape));
  return rgb;
}
