import * as THREE from "three";
import type { ShotSpatialBlocking, SpatialCameraPose } from "@shared/types/spatial-stage";
import { disposeObject3DTree } from "./spatial-world-loaders";

/**
 * 俯视沙盘里的摄像机可视化（审计 P1）：
 * - 起镜 / 收镜两个机位的水平视锥（按当前 FOV 与画幅换算水平张角）；
 * - 起 → 收的运镜轨迹箭头；
 * 只在俯视视图显示，烘焙导出与导演取景器视图中隐藏。
 */
const START_COLOR = 0x22c55e;
const END_COLOR = 0xf97316;
const FRUSTUM_LEN = 3.2;
const GIZMO_Y = 0.12;

function horizontalHalfFov(pose: SpatialCameraPose, aspect: number): number {
  const vHalf = (pose.fovDeg * Math.PI) / 360;
  return Math.atan(Math.tan(vHalf) * aspect);
}

function buildFrustum(pose: SpatialCameraPose, aspect: number, color: number): THREE.Group {
  const g = new THREE.Group();
  const [px, , pz] = pose.position;
  const [tx, , tz] = pose.target;
  const yaw = Math.atan2(tx - px, tz - pz);
  const half = horizontalHalfFov(pose, aspect);
  const origin = new THREE.Vector3(px, GIZMO_Y, pz);
  const edge = (angle: number) =>
    new THREE.Vector3(
      px + Math.sin(yaw + angle) * FRUSTUM_LEN,
      GIZMO_Y,
      pz + Math.cos(yaw + angle) * FRUSTUM_LEN,
    );
  const left = edge(half);
  const right = edge(-half);
  const mat = new THREE.LineBasicMaterial({ color });
  g.add(
    new THREE.Line(new THREE.BufferGeometry().setFromPoints([origin, left, right, origin]), mat),
  );

  // 机身：小方块 + 朝向箭头
  const body = new THREE.Mesh(
    new THREE.BoxGeometry(0.42, 0.18, 0.3),
    new THREE.MeshBasicMaterial({ color }),
  );
  body.position.copy(origin);
  body.rotation.y = yaw;
  g.add(body);
  const forward = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw));
  g.add(new THREE.ArrowHelper(forward, origin, 1.1, color, 0.3, 0.2));
  // 目标注视点手柄（俯视图可直接拖拽）
  const targetDot = new THREE.Mesh(
    new THREE.RingGeometry(0.14, 0.24, 18),
    new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }),
  );
  targetDot.rotation.x = -Math.PI / 2;
  targetDot.position.set(tx, GIZMO_Y + 0.01, tz);
  g.add(targetDot);
  return g;
}

export function rebuildTopdownCameraGizmo(
  group: THREE.Group,
  blocking: ShotSpatialBlocking,
  aspect: number,
): void {
  disposeObject3DTree(group);
  group.clear();
  group.add(buildFrustum(blocking.cameraStart, aspect, START_COLOR));
  const [sx, , sz] = blocking.cameraStart.position;
  const [ex, , ez] = blocking.cameraEnd.position;
  const travel = Math.hypot(ex - sx, ez - sz);
  const fovChanged = Math.abs(blocking.cameraStart.fovDeg - blocking.cameraEnd.fovDeg) > 0.5;
  const aimChanged =
    Math.hypot(
      blocking.cameraStart.target[0] - blocking.cameraEnd.target[0],
      blocking.cameraStart.target[2] - blocking.cameraEnd.target[2],
    ) > 0.05;
  if (travel > 0.05 || fovChanged || aimChanged) {
    group.add(buildFrustum(blocking.cameraEnd, aspect, END_COLOR));
  }
  if (travel > 0.15) {
    const dir = new THREE.Vector3(ex - sx, 0, ez - sz).normalize();
    group.add(
      new THREE.ArrowHelper(dir, new THREE.Vector3(sx, GIZMO_Y, sz), travel, 0xe2e8f0, 0.28, 0.18),
    );
  }
}

/**
 * 俯视视图：重建机位示意并自适应正交相机范围（保证起/收机位与视锥都在画面内）。
 * 返回当前俯视半高，供鼠标拾取换算使用。
 */
export function updateTopdownCameraView(
  group: THREE.Group,
  topCam: THREE.OrthographicCamera,
  blocking: ShotSpatialBlocking,
  aspect: number,
): number {
  rebuildTopdownCameraGizmo(group, blocking, aspect);
  let need = 6.5;
  for (const pose of [blocking.cameraStart, blocking.cameraEnd]) {
    need = Math.max(need, Math.abs(pose.position[2]) + 1.2, Math.abs(pose.position[0]) / aspect + 1.2);
  }
  const halfH = Math.min(16, need);
  topCam.left = -halfH * aspect;
  topCam.right = halfH * aspect;
  topCam.top = halfH;
  topCam.bottom = -halfH;
  topCam.updateProjectionMatrix();
  return halfH;
}
