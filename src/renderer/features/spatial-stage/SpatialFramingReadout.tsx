import type { AspectRatio, Shot } from "@shared/types/domain";
import type { ShotSpatialBlocking, SpatialCameraPose, Vec3Tuple } from "@shared/types/spatial-stage";
import { fovDegToEquivFocalMm } from "@shared/spatial-lens";

function lerp(a: Vec3Tuple, b: Vec3Tuple, k: number): Vec3Tuple {
  return a.map((v, i) => v + k * (b[i]! - v)) as Vec3Tuple;
}

function poseAt(stage: ShotSpatialBlocking, k: number): SpatialCameraPose {
  const a = stage.cameraStart, b = stage.cameraEnd;
  return {
    position: lerp(a.position, b.position, k),
    target: lerp(a.target, b.target, k),
    fovDeg: a.fovDeg + k * (b.fovDeg - a.fovDeg),
  };
}

function xyz(point: Vec3Tuple) {
  return point.map(n => n.toFixed(2)).join(", ");
}

// World up and near/far match the perspective rig in SpatialStageCanvas.
// A projected point can prove it is outside the crop, never that it is unobscured.
function cropPoint(camera: SpatialCameraPose, at: Vec3Tuple, aspect: AspectRatio) {
  const delta = camera.target.map((x, i) => x - camera.position[i]!);
  const length = Math.hypot(...delta), horizontal = Math.hypot(delta[0]!, delta[2]!);
  if (horizontal < 1e-6 || !Number.isFinite(length)) return "机位未知";
  const [x,y,z] = delta.map(d => d / length) as Vec3Tuple;
  const [u,v,w] = at.map((n,i) => n - camera.position[i]!) as Vec3Tuple;
  const distance = u*x + v*y + w*z;
  if (distance < 0.2 || distance > 48) return "裁面外";
  const rx = -delta[2]! / horizontal, rz = delta[0]! / horizontal;
  const halfHeight = distance * Math.tan(camera.fovDeg * Math.PI / 360);
  const px = (u*rx + w*rz) / (halfHeight * (aspect === "9:16" ? 9/16 : 16/9));
  const py = (-u*rz*y + v*(rz*x-rx*z) + w*rx*y) / halfHeight;
  return Math.abs(px) > 1 || Math.abs(py) > 1 ? "出框" :
    `框内 ${Math.round((1+px)*50)}%,${Math.round((1-py)*50)}%`;
}

function describe(stage: ShotSpatialBlocking, k: number, aspect: AspectRatio) {
  const camera = poseAt(stage, k);
  return <>
    机位 ({xyz(camera.position)}) → ({xyz(camera.target)}) · 垂直视角 {camera.fovDeg.toFixed(1)}°
    {stage.actors.map(actor => {
      const foot = lerp(actor.startPos, actor.endPos, k);
      return <div key={actor.assetId}>{actor.label} 站位 ({xyz(foot)}) · {cropPoint(camera, foot, aspect)}</div>;
    })}
    {!stage.actors.length && " · 站位未知"}
  </>;
}

export function SpatialFramingReadout({ stage, original, aspect, projectAspect, progress, topdown }: {
  stage: ShotSpatialBlocking; original: ShotSpatialBlocking;
  aspect: AspectRatio; projectAspect: AspectRatio; progress: number; topdown: boolean;
}) {
  const k = progress * progress * (3 - 2 * progress);
  const focal = fovDegToEquivFocalMm(poseAt(stage, k).fovDeg, aspect);
  const delta = focal - fovDegToEquivFocalMm(poseAt(original, k).fovDeg, projectAspect);
  return <details data-testid="spatial-framing" className="text-[10px] text-[var(--text-secondary)]">
    <summary className="cursor-pointer">
      {topdown ? "俯视沙盘 · 下列为导演取景器参数" : "沙盘机位与裁窗"} · {aspect} · {focal.toFixed(1)} mm
      {Math.abs(delta) >= 0.1 && <span className="text-amber-400"> · 与作品焦段相差 {delta.toFixed(1)} mm</span>}
    </summary>
    <div className="max-h-24 overflow-auto tabular-nums">
      {describe(stage, k, aspect)}
      只投影角色站位点，实际可见性未知。镜头控件编辑作品画幅 {projectAspect}。
    </div>
  </details>;
}

export function SceneCameraTable({ shots, aspect }: { shots: Shot[]; aspect?: AspectRatio }) {
  return <details className="rounded-lg border border-[var(--border-subtle)] p-2">
    <summary className="cursor-pointer">已存机位与站位 · {shots.length} 镜</summary>
    <p>以保存的沙盘为准。站位点进框不能证明身体或道具可见。</p>
    {shots.map(shot => <div key={shot.id} className="my-1 border-t border-[var(--border-subtle)] pt-1">
      <strong>{shot.title} · {shot.selectedVideoTakeId ?? shot.selectedImageTakeId ?? "无采用画面"}</strong>
      {shot.spatialBlocking && aspect ? <>
        <div>起 · {describe(shot.spatialBlocking, 0, aspect)}</div>
        <div>末 · {describe(shot.spatialBlocking, 1, aspect)}</div>
      </> : <p>机位或画幅未知</p>}
    </div>)}
  </details>;
}
