import { canonicalJson } from "../core/json";
import type { ProjectContent } from "../core/types";
import type { DirectorShot } from "../film";
import { secondsToTicks, type TimelineDocument } from "../timeline";
import { assertCurrentStagePlan, stagePlanningContext, type StagePlanningContext } from "./planning";
import { composition, roomCamera, roomShotProjection } from "./room-project";
import { propReview } from "./prop-rehearsal";
import type { SceneStage } from "./types";

export function isRoom(world: SceneStage) {
  return !!world.planning?.shots.some(s=>s.cameraId.startsWith(roomCamera));
}

/** Only replacing the art selections may preserve a reviewed camera/mark layout. */
export function rebindRoom(world:SceneStage, ctx:StagePlanningContext): SceneStage | undefined {
  const p=world.planning;
  if(!p || !isRoom(world) || p.basis===ctx.basis)return;
  try {
    const prior=JSON.parse(p.basis);
    if(!Array.isArray(prior.refs) || canonicalJson({...prior,refs:ctx.chosen})!==ctx.basis)return;
    const next={...world,planning:{...p,basis:ctx.basis}};
    assertCurrentStagePlan(next,ctx);
    return next;
  } catch { return; }
}

/** The only external signal is composition text for the current planned shot.
 * Neither a proxy image, other-scene subject, internal note nor a future prop
 * is attached to the request. No inference of delivered motion. */
export function roomDirection(input:ProjectContent<TimelineDocument>,shot:DirectorShot,offset=0) {
  const world=input.stage?.worlds?.find(w=>w.sceneId===shot.sceneId);
  if(!world || !isRoom(world))return "";
  const context=stagePlanningContext(input,shot.sceneId);
  try { assertCurrentStagePlan(world,context); }
  catch { throw Error("分镜、参考或场次调度已变化，请在分镜的场次 3D 调度中复核再生成。"); }
  const range=world.planning!.shots.find(s=>s.shotId===shot.id);
  if(!range)throw Error("当前镜头没有对应的场次调度区间。");
  const offsetTick=secondsToTicks(offset);
  if(offsetTick>=range.performanceOutTick-range.performanceInTick)
    throw Error("续拍入点超出已确认的场次调度。");
  const p=roomShotProjection(world,range,context.entities,input.timeline.width/input.timeline.height,context.frameTick,offsetTick);
  const allowed=new Set(shot.referenceEntityIds);
  const first=composition(p.first,allowed),last=composition(p.last,allowed);
  const path=p.first.flatMap(a=>{
    const b=p.last.find(m=>m.id===a.id);
    if(!allowed.has(a.id)||!a.onScreen||!b?.onScreen||!a.name)return [];
    const dx=b.x-a.x,dy=b.y-a.y;
    if(Math.max(Math.abs(dx),Math.abs(dy))<.08)return [];
    return [a.name+"在画面中"+(Math.abs(dx)>Math.abs(dy) ? dx>0?"向右":"向左" : dy>0?"向下":"向上")];
  });
  return [
    "按已排机位构图，"+p.view+"，单镜连续，不插入切换。",
    first && (offset?"续接构图":"起幅构图")+"为"+first+"。",
    path.length?"从起幅到落幅，"+path.join("，")+"。":"",
    last && "落幅构图为"+last+"。",
    "画面左右只指构图，不改变人物自身手别。",
    offset ? "" : propReview(input,shot).direction
  ].filter(Boolean).join("");
}
