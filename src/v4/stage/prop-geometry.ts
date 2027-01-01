import { Euler, Quaternion, Vector3 } from "three";
import type { FilmEntity } from "../film";
import { at, propPose, sign, vec, type Placement } from "./prop-pose";
import type { PropPlan } from "./prop-rehearsal";
import { roomProjection } from "./room-project";
import type { SceneSample, Vec3 } from "./types";

export type PropView="camera"|"above"|"side"|"detail";
const up=new Vector3(0,1,0);
const skin="#d5ac89";
const cord="#fbebcd";
const palette:[RegExp,string][]=[
  [/浅红|粉红|玫瑰/u,"#d48788"],[/红/u,"#ab4242"],[/绿/u,"#496d52"],[/蓝/u,"#496ca1"],
  [/白/u,"#eee3ca"],[/黑/u,"#433a3d"],[/金/u,"#cf963e"],[/银/u,"#c7dee9"],
];
function swatch(text:string,fallback:string) {
  return palette.find(([r])=>r.test(text))?.[1]??fallback;
}
function geometry() {
  const objects:SceneSample["objects"]=[];
  const labels=new Map<string,string>();
  function put(label:string,point:Vector3,size:Vec3,color:string,shape:"sphere"|"box"="box",rotation:Vec3=[0,0,0]){
    const id="prop-proxy:"+objects.length;
    labels.set(id,label);
    objects.push({id,entityId:id,shape,size,color,rotation,position:vec(point)});
    return id;
  }
  function segment(label:string,a:Vector3,b:Vector3,r:number,color:string) {
    const delta=b.clone().sub(a);
    const h=delta.length();
    if (h<1e-6) return;
    const e=new Euler().setFromQuaternion(new Quaternion().setFromUnitVectors(up,delta.normalize()));
    put(label,a.clone().lerp(b,.5),[r,h+r*.38,r],color,"sphere",[e.x,e.y,e.z]);
  }
  return {objects,labels,put,segment};
}

function itemGeometry(out:ReturnType<typeof geometry>, placement:Placement, tied:boolean) {
  const {put,segment}=out;
  const {item,point:p,tilt,open,untied}=placement;
  const {name,kind,look}=item;
  const pos=(x:number,y:number,z:number)=>new Vector3(x,y,z).add(p);
  if (kind==="parcel") {
    const color=swatch(look,"#bd8877");
    const base=put(name,p,[.235,.061,.151],color);
    const angle=open*1.72;
    const lid=pos(0,.038+.076*Math.sin(angle),-.076+.076*Math.cos(angle));
    put(name+"盖",lid,[.244,.012,.154],color,"box",[-angle,0,0]);
    if (tied) {
      for (const d of [-1,1]) {
        const tail=pos(d*.125,.03-untied*.07,.01);
        const tip=pos(d*(.009+.155*untied),.051+Math.sin(untied*Math.PI)*.045,.01);
        segment(name+"绳",tail,tip,.012,cord);
        segment(name+"结",tip,tip.clone().add(new Vector3(d*.035,.022-.045*untied,.015)),.009,cord);
      }
    }
    return base;
  }
  if (kind==="comb") {
    const color=swatch(look,"#ca8a4a");
    const angle=tilt*1.47;
    const spine=put(name,p,[.143,.025,.012],color,"box",[0,0,angle]);
    for (let i=0;i<10;i++) {
      const tooth=new Vector3(-.061+i*.0135,-.028,0).applyAxisAngle(new Vector3(0,0,1),angle);
      put(name+"齿",p.clone().add(tooth),[.006,.044,.009],color,"box",[0,0,angle]);
    }
    return spine;
  }
  if (kind==="chain") {
    const color=swatch(look,"#c4dbe7");
    let prev=pos(-.081,0,0);
    const segments:string[]=[];
    for (let n=1;n<=14;n++) {
      const t=n/14;
      const q=pos(.162*t-.081,-.127*Math.sin(t*Math.PI),.016*Math.sin(2*Math.PI*t));
      const id=put(name,q.clone().lerp(prev,.5),[.014,q.distanceTo(prev)+.006,.012],color,
        "sphere",[0,0,-Math.atan2(q.x-prev.x,q.y-prev.y)]);
      segments.push(id);
      prev=q;
    }
    return segments[6]!;
  }
  return put(name,p,[.19,.07,.118],swatch(look,"#e0bf76"));
}

/** Modelled contact targets, not tracking data. Reach is capped at the two-link
 * arm length. A separate warning preserves the gap instead of stretching an arm. */
export function propGeometry(plan:PropPlan,sample:SceneSample,entities:FilmEntity[],aspect:number,sec:number,
  view:PropView="camera",focusKey?:string) {
  const pose=propPose(plan,sample,entities,sec);
  const {issues,actors,grips}=pose;
  const out=geometry();
  const {put,segment}=out;
  const hands:string[]=[];
  for (const actor of actors) {
    const {name,color,scale:s,yaw}=actor;
    put(name+"躯干",at(actor,0,.095,0),[.412*s,.77*s,.25*s],color,"sphere",[0,yaw,0]);
    put(name+"头部",at(actor,0,.68,0),[.222*s,.299*s,.24*s],skin,"sphere",[0,yaw,0]);
    put(name+"面向",at(actor,0,.667,.116),[.044*s,.049*s,.041*s],skin,"sphere");
    for (const side of ["左","右"] as const) {
      const q=sign(side);
      const title=name+side+"手";
      put(name+side+"耳",at(actor,.108*q,.674,.014),[.031*s,.062*s,.044*s],skin,"sphere");
      const shoulder=at(actor,q*.177,.479,0);
      const palm=at(actor,q*.222,-.036,.242);
      const targets=grips.filter(g=>g.actor===actor && g.side===side).sort((a,b)=>b.influence-a.influence);
      const first=targets[0];
      if (first) {
        const other=targets.find(g=>g.key!==first.key && g.influence>.45);
        if (other) issues.push(title+" 同时在够两个位置。先放稳一件再取下一件。");
        const same=targets.filter(g=>g.key===first.key);
        const total=same.reduce((n,g)=>n+g.influence,0);
        const centre=same.reduce((p,g)=>p.addScaledVector(g.target,g.influence/total),new Vector3());
        palm.lerp(centre,Math.min(1,total));
        hands.push(title+" → "+first.key+(total<.99?"（接近或撤回）":"（拟接触）"));
      }
      const axis=palm.clone().sub(shoulder);
      const reach=axis.length();
      axis.normalize();
      const bone=.358*s;
      if (reach>2*bone) {
        issues.push(title+" 距目标还差约 "+Math.ceil((reach-2*bone)*100)+" 厘米。靠近对方或把交接点移近。");
        palm.copy(shoulder).addScaledVector(axis,2*bone);
      }
      const pole=at(actor,.3*q,.12,-.11).sub(shoulder);
      pole.addScaledVector(axis,-axis.dot(pole)).normalize();
      const elbow=shoulder.clone().lerp(palm,.5).addScaledVector(pole,Math.sqrt(Math.max(0,bone**2-reach**2/4)));
      segment(title+"上臂",shoulder,elbow,.112*s,color);
      segment(title+"前臂",elbow,palm,.085*s,color);
      put(title,palm,[.093*s,.061*s,.108*s],skin,"sphere",[0,yaw,0]);
      const thumb=palm.clone().add(new Vector3(-q*.036,.042,.015).multiplyScalar(s).applyAxisAngle(up,yaw));
      segment(title+"拇指",palm,thumb,.029*s,skin);
      for (let finger=0;finger<4;finger++) {
        const base=palm.clone().add(new Vector3((finger-1.5)*.019,0,.039).multiplyScalar(s).applyAxisAngle(up,yaw));
        segment(title+"指",base,base.clone().add(new Vector3(0,first ? .028 : .004,.044).multiplyScalar(s).applyAxisAngle(up,yaw)),.016*s,skin);
      }
    }
  }
  const ties=/绳|结|缎带|带子/u;
  const probe=pose.placed.map(p=>{
    const start=out.objects.length;
    const id=itemGeometry(out,p,!!plan.gestures.untie || ties.test(p.item.stateIn+plan.shot.start+p.item.look));
    return {id,item:p.item,group:new Set(out.objects.slice(start).map(o=>o.id))};
  });
  const parts=new Set(entities.filter(e=>actors.some(a=>a.name===e.name) || plan.items.some(i=>i.key===e.name)).map(e=>e.id));
  const rest=sample.objects.filter(o=>!parts.has(o.entityId));
  const proxy:SceneSample={...sample,objects:[...rest,...out.objects]};
  const labels:FilmEntity[]=[...entities,...Array.from(out.labels,([id,name]):FilmEntity=>({id,name,kind:"prop"}))];
  const projected=probe.map(({id,item,group})=>{
    // Test a single ray to the monitored point without treating the object's
    // own decorative laces or teeth as an occluding person.
    const point=out.objects.find(o=>o.id===id)!;
    const blockers=proxy.objects.filter(o=>!group.has(o.id));
    const ray={...sample,objects:[point],landmarks:[...sample.landmarks,...blockers.map(o=>({
      ...o,name:out.labels.get(o.id)??entities.find(e=>e.id===o.entityId)?.name??"场内对象",
    }))]};
    const mark=roomProjection(ray,labels,aspect)[0];
    if (!mark?.onScreen) issues.push(item.name+" 观察点出画。先核计划机位与景别。");
    else if (mark.obstruction) issues.push(item.name+" 观察点可能被"+mark.obstruction+"挡住。换角度核对接触。");
    return {key:item.key,mark};
  });
  const centre=focusKey ? pose.placed.find(p=>p.item.key===focusKey)?.point : pose.placed[0]?.point;
  if (view!=="camera" && centre) {
    const offset=view==="above"?new Vector3(0,1.5,.004):view==="side"?new Vector3(1.45,.28,.08):
      new Vector3(...sample.camera.position).sub(centre).normalize().multiplyScalar(.8);
    proxy.camera={...sample.camera,fov:42,position:vec(centre.clone().add(offset)),target:vec(centre)};
  }
  return {sample:proxy,issues:[...new Set(issues)],hands,projected,placed:pose.placed};
}
