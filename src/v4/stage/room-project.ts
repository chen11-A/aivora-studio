import { Box3, Euler, Matrix4, PerspectiveCamera, Ray, Vector3 } from "three";
import type { FilmEntity } from "../film";
import { sampleScene } from "./sample";
import type { SceneSample, PlannedStageShot, SceneStage, Vec3 } from "./types";

export type Mark = {
  id: string; name: string; actor: boolean; x: number; y: number;
  onScreen: boolean; inFront: boolean; obstruction?: string; facing: string;
};
export const roomCamera = "room-v1:";
export const parkedY = -1000;
export const roomFraming = { wide: "全景", medium: "中景", close: "近景", insert: "特写" };

type Occluder = { id: string; name: string; size: Vec3; position: Vec3; rotation?: Vec3 };
function inTheWay(origin: Vector3, target: Vector3, obj: Occluder) {
  // Transform the viewing ray into the object's box, including authored turns.
  // A hit is a reason to inspect the centre, never proof of total occlusion.
  const inverse = new Matrix4().makeRotationFromEuler(new Euler(...(obj.rotation ?? [0, 0, 0] as Vec3)))
    .setPosition(...obj.position).invert();
  const p = origin.clone().applyMatrix4(inverse), q = target.clone().applyMatrix4(inverse);
  const ext = new Vector3(...obj.size).multiplyScalar(.5);
  const box = new Box3(ext.clone().negate(), ext);
  const hit = new Ray(p, q.clone().sub(p).normalize()).intersectBox(box, new Vector3());
  return box.containsPoint(p) || (hit && hit.distanceToSquared(p) + 1e-6 < p.distanceToSquared(q));
}

/** Same vertical FOV, up axis and near/far as ThreePreview. Coordinates in frame fractions. */
export function roomProjection(sample: SceneSample, entities: FilmEntity[], aspect: number): Mark[] {
  if (!Number.isFinite(aspect) || aspect <= 0) throw Error("预演画幅无效");
  const camera = new PerspectiveCamera(sample.camera.fov, aspect, .05, 300);
  camera.position.set(...sample.camera.position);
  camera.lookAt(...sample.camera.target);
  camera.updateMatrixWorld();
  const byId = new Map(entities.map(e => [e.id, e]));
  const objects = sample.objects.filter(o => o.position[1] > parkedY+1);
  const blockers: Occluder[] = [
    ...objects.map(o => ({ ...o, name: byId.get(o.entityId)?.name ?? "未命名代理" })),
    ...sample.landmarks,
  ];
  return objects.map(o => {
    const entity = byId.get(o.entityId);
    const actor = entity?.kind === "character";
    const focus = new Vector3(...o.position);
    if (actor) focus.y += o.size[1] * .34;
    const p = focus.clone().project(camera);
    const x = (p.x+1)/2, y = (1-p.y)/2;
    const inFront = p.z >= -1 && p.z <= 1;
    const onScreen = inFront && x >= 0 && y >= 0 && x <= 1 && y <= 1;
    const turn = new Vector3(0,0,1).applyEuler(new Euler(...o.rotation)).transformDirection(camera.matrixWorldInverse);
    const obstruction = onScreen ? blockers.find(b => b.id !== o.id && inTheWay(camera.position, focus, b))?.name : undefined;
    const facing = Math.abs(turn.x) > .25 ? (turn.x > 0 ? "朝画右" : "朝画左") : "";
    return { id:o.entityId, name:entity?.name ?? "", actor, x, y, onScreen, inFront, obstruction, facing };
  });
}

export function composition(marks: Mark[], allowed?: Set<string>) {
  const items = marks.filter(m => m.name && m.onScreen && (!allowed || allowed.has(m.id)));
  return items.sort((a,b) => a.x-b.x).map(m =>
    m.name + (m.x<.39 ? "在画左" : m.x>.61 ? "在画右" : "居中") + (m.actor ? m.facing : "")
  ).join("，");
}

export function roomShotProjection(world: SceneStage, shot: PlannedStageShot, entities: FilmEntity[],
  aspect: number, period: number, offset = 0) {
  // Evaluate the final *displayed* frame, not the following shot's start.
  const last = shot.performanceOutTick-period;
  const first = Math.min(last,shot.performanceInTick + Math.max(0,Math.floor(offset/period))*period);
  const at = (tick:number) => sampleScene(world,tick,shot.cameraId);
  const start = at(first), end = at(last);
  const centre = at(first + Math.floor((last-first)/(period*2))*period);
  const panels = [start, centre, end].map(s => roomProjection(s,entities,aspect));
  const camera = start.camera;
  const [px,py,pz] = camera.position, [tx,ty,tz] = camera.target;
  const angle = Math.atan2(py-ty,Math.hypot(px-tx,pz-tz))*180/Math.PI;
  const kind = camera.id.slice(roomCamera.length).split(":")[0]!;
  const framing = Object.prototype.hasOwnProperty.call(roomFraming,kind)
    ? roomFraming[kind as keyof typeof roomFraming] : "计划机位";
  const view = framing + (angle>55 ? "俯拍" : angle>13 ? "俯视" : angle<-13 ? "仰视" : "平视");
  return { first:panels[0]!, middle:panels[1]!, last:panels[2]!, view, fov:camera.fov };
}
