import { Euler, Vector3 } from "three";
import type { FilmEntity } from "../film";
import type { Gesture, Item, PropPlan } from "./prop-rehearsal";
import { revealTime } from "./prop-rehearsal";
import { parkedY } from "./room-project";
import type { SceneSample, Vec3 } from "./types";

export type Side = "左"|"右";
export type Actor = {name:string; origin:Vector3; yaw:number; scale:number; color:string; lean:Vector3};
export type Placement = {item:Item; point:Vector3; open:number; untied:number; tilt:number};
export type Grip = {actor:Actor; side:Side; target:Vector3; influence:number; key:string};
export type Pose = ReturnType<typeof propPose>;
const clamp=(n:number)=>Math.max(0,Math.min(1,n));
const smooth=(t:number)=>clamp(t)**2*(3-2*clamp(t));
export const sign=(side:Side)=>side==="左"?1:-1;
export const at=(actor:Actor,dx:number,dy:number,dz:number)=>new Vector3(dx,dy,dz)
  .multiplyScalar(actor.scale).applyEuler(new Euler(0,actor.yaw,0)).add(actor.origin);
export const armLength=(a:Actor)=>.716*a.scale;
export const shoulderPoint=(a:Actor,side:Side)=>at(a,.177*sign(side),.479,0).add(a.lean);
export const palmRest=(a:Actor,side:Side)=>at(a,.222*sign(side),-.036,.242);
function sides(hand:string,alt:Side):Side[] {
  return hand==="双手"?["左","右"]:hand.startsWith("左")?["左"]:hand.startsWith("右")?["右"]:[alt];
}
const opposite=(side:Side)=>side==="左"?"右":"左";
const ghostHand=(item:Item,plan:PropPlan)=>{
  const line=plan.shot.start+"，"+plan.shot.action+"，"+plan.shot.end;
  if (item.kind==="chain") return line.match(/(左手|右手)[^，。；]{0,9}链/u)?.[1];
  if (item.kind==="comb") return line.match(/梳[^，。；]{0,7}(左臂|右臂|左手|右手)/u)?.[1];
  if (item.kind==="parcel" && /两掌|双手/u.test(line)) return "双手";
};
function actorsFor(sample:SceneSample,entities:FilmEntity[],plan:PropPlan) {
  const actors=new Map<string,Actor>();
  for (const obj of sample.objects) {
    if (obj.position[1]<=parkedY+1) continue;
    const e=entities.find(e=>e.id===obj.entityId && e.kind==="character");
    if (!e || !plan.shot.cast.includes(e.name)) continue;
    actors.set(e.name,{name:e.name,origin:new Vector3(...obj.position),yaw:obj.rotation[1],lean:new Vector3(),
      scale:obj.size[1]/1.7,color:obj.color??["#5276aa","#438379","#a76e42","#9978b8"][actors.size%4]!});
  }
  return actors;
}

// No authored clock: hold the parcel between both actors for a visible overlap.
// Only project along the line of exchange. Keep lateral staging and elevation.
const supportStart=.43, supportEnd=.57;
function parcelTransfer(before:Actor,after:Actor,from:Side[],to:Side[],key:string,pos:Vector3,t:number) {
  const line=after.origin.clone().sub(before.origin).setY(0).normalize();
  const depth=new Vector3(-line.z,0,line.x);
  const offset=before.origin.clone().lerp(after.origin,.5).sub(pos).dot(line);
  const meet=pos.clone().addScaledVector(line,offset);
  const towards=smooth((t-.15)/(supportStart-.15))*(1-smooth((t-supportEnd)/(.85-supportEnd)));
  pos.lerp(meet,towards);
  const both:Grip[]=[];
  const owner=(actor:Actor,list:Side[],influence:number,which:number)=>{
    if(influence<=.001)return;
    for (const side of list) {
      const across=shoulderPoint(actor,side).sub(actor.origin).dot(depth);
      // Separate patches on the underside. Palm radius and base thickness
      // match the geometry so that the upper palm touches the underside.
      const target=pos.clone().addScaledVector(line,which*.075)
        .addScaledVector(depth,list.length===2 ? Math.sign(across||sign(side))*.05 : 0);
      target.y-=.0305+.0305*actor.scale;
      both.push({actor,side,target,influence,key});
    }
  };
  owner(before,from,1-smooth((t-supportEnd)/.18),-1);
  owner(after,to,smooth((t-supportStart+.18)/.18),1);
  return both;
}

// Smallest shoulder movement reachable with a fixed waist and a bounded lean.
// Re-evaluate from the scene each frame so scrubbing is history-independent.
function leanFor(actor:Actor,grips:Grip[]) {
  const arms=grips.filter(g=>g.actor===actor).map(g=>({
    shoulder:shoulderPoint(actor,g.side),palm:palmRest(actor,g.side).lerp(g.target,g.influence),
  }));
  if(!arms.length)return true;
  const aim=arms.reduce((a,b)=>a.add(b.palm),new Vector3()).divideScalar(arms.length)
    .sub(actor.origin).setY(0).normalize();
  const radius=.769*actor.scale;
  const fits=(angle:number)=>{
    actor.lean.copy(aim).multiplyScalar(radius*Math.sin(angle)).setY(radius*(Math.cos(angle)-1));
    return arms.every(a=>a.shoulder.clone().add(actor.lean).distanceTo(a.palm)<=armLength(actor)-.002);
  };
  if(fits(0))return true;
  let lo=0,hi=.44; // Radians, about 25 degrees. Beyond this the actors must step closer.
  if(!fits(hi))return false;
  for (let i=0;i<12;i++) {
    const mid=(lo+hi)/2;
    if(fits(mid))hi=mid; else lo=mid;
  }
  return fits(hi);
}

/** A deterministic blocking proposal, evaluated from the actual scene clock.
 * The planned take, current media and previous frame are never modified. */
export function propPose(plan:PropPlan,sample:SceneSample,entities:FilmEntity[],sec:number) {
  const actors=actorsFor(sample,entities,plan);
  const points=new Map<string,Vector3>();
  for (const obj of sample.objects) {
    const e=entities.find(e=>e.id===obj.entityId && e.kind==="prop");
    if (e && obj.position[1]>parkedY+1) points.set(e.name,new Vector3(...obj.position));
  }
  const issues:string[]=[];
  const grips:Grip[]=[];
  const placed:Placement[]=[];
  const blocked:string[]=[];
  const {gestures:g,shot}=plan;
  const cap=shot.seconds;
  const phase=(key:Gesture,atSec=sec)=>{
    const node=g[key];
    return node?smooth((atSec-node.start)/(node.end-node.start)):0;
  };
  const pkg=plan.items.find(p=>p.kind==="parcel");
  const parcelPoint=pkg && points.get(pkg.key);
  const container=actors.get(pkg?.holderIn||pkg?.holderOut||"");
  const extracted=plan.items.find(p=>p.kind==="comb");
  const defaultSide:Side=extracted?.handOut.startsWith("左")?"左":"右";
  const startReceive=g.receive?.start ?? g.offer?.end ?? cap*.4;
  const received=g.receive?.end ?? Math.min(cap,startReceive+cap*.18);
  const loose=g.release?.end ?? Math.min(cap,received+cap*.18);
  const approach=smooth((sec-Math.max(0,startReceive-cap*.12))/Math.max(.01,received-Math.max(0,startReceive-cap*.12)));
  const leave=smooth((sec-received)/Math.max(.01,loose-received));
  const extra=plan.items.filter(i=>i.kind==="comb").length;
  if (extra>1 && g.ear) issues.push("有多把梳具，须指定抬起的是哪一把。");
  for (const item of plan.items) {
    const {key,kind,name}=item;
    const reveal=revealTime(plan,item);
    const before=actors.get(item.holderIn);
    const after=actors.get(item.holderOut);
    const inferred=kind==="comb" ? container : undefined;
    const holder=after??before??inferred;
    const unbox=!!(pkg && kind==="comb" && extra===1 && (g.extract || reveal>0));
    if (reveal===Infinity) {
      issues.push(name+" 的首次露出点不明，暂不显示。");
      continue;
    }
    if (sec<reveal) continue;
    const guessed=ghostHand(item,plan);
    const from=sides(item.handIn||guessed||"",defaultSide);
    const fallback=kind==="parcel" && extracted ? opposite(defaultSide) :
      kind==="chain" && extracted ? opposite(defaultSide) : defaultSide;
    const to=sides(item.handOut||guessed||"",fallback);
    const active=to[0]!;
    const entry=item.entrySupport && sec===0 ? actors.get(item.entrySupport.actor) : undefined;
    // Saved room coordinates already carry a previous holder forward. Never
    // overwrite that first frame with a one-frame jump to an estimated hand.
    const pos=points.get(key)?.clone() ?? (entry ? at(entry,0,.28,.34) : holder && at(holder,sign(active)*.16,.32,.39));
    if (!pos) {
      issues.push(name+" 缺少场内坐标或持物人，请先定位。");
      continue;
    }
    if (!before && !after && !inferred && !item.entrySupport && item.holderIn!=="桌面" && item.holderOut!=="桌面")
      issues.push(name+" 仍为无主占位，不推定归属。");
    if (item.entrySupport && sec===0 && !entry) issues.push(name+" 起持人缺场内位置，请核对站位。");
    if (item.holderIn && !before && item.holderIn!=="桌面" || item.holderOut && !after && item.holderOut!=="桌面")
      issues.push(name+" 持物演员未在当前机位调度中找到，请核站位。");
    const untying=phase("untie");
    const open=phase("open");
    let tilt=0;
    if (kind==="comb" && holder && extra===1) {
      const out=at(holder,sign(active)*.21,.41,.36);
      if (unbox && parcelPoint) {
        pos.copy(parcelPoint).add(new Vector3(0,.068,0)).lerp(out,g.extract ? phase("extract") : 1);
        if (g.open && sec<g.open.end) issues.push("取物和开盒重叠，核对梳具是否提前穿出盒盖。");
      }
      if (g.ear) {
        const rise=phase("ear");
        const lower=g.lower && g.lower.start>=g.ear.end ? phase("lower"):0;
        tilt=rise*(1-.65*lower);
        pos.lerp(at(holder,.16*sign(active),.69,.05),rise).lerp(out,lower);
      }
      if ((item.handOut||guessed)?.endsWith("臂"))
        pos.lerp(at(holder,sign(active)*.14,.235,.204),g.lower ? phase("lower") : 1);
    }
    const simultaneous=plan.items.some(p=>p.key!==key && p.holderOut===item.holderOut && p.holderOut);
    if (kind==="chain" && holder && simultaneous && !item.handOut)
      pos.lerp(at(holder,sign(active)*.22,.34,.35),approach);
    const add=(actor:Actor|undefined,list:Side[],influence:number,mode:"support"|"lift"="support")=>{
      if (!actor || influence<=.001) return;
      for (const side of list) {
        const d=list.length>1 ? .071 : .025;
        const point=pos.clone();
        if (mode==="lift") {
          point.y+=.064+.115*open;
          point.x+=sign(side)*(.05+.105*untying);
        } else if (kind==="parcel") {
          point.x+=sign(side)*d;
          point.y-=.064;
          if (before!==after && before && after) point.x+=(actor===before?-1:1)*.035*Math.sign(after.origin.x-before.origin.x);
        } else if (kind==="comb") {
          point.y-=.057*tilt;
          point.x-=.047*(1-tilt);
        } else if (kind==="chain") point.x+=(list.length>1 ? .083 : .022)*sign(side);
        else point.y-=.054;
        grips.push({actor,side,target:point,influence,key});
      }
    };
    const opening=kind==="parcel" && (g.open || g.untie);
    if (!shot.timing && kind==="parcel" && before && after && before!==after) {
      const supports=parcelTransfer(before,after,from,to,key,pos,sec/cap);
      const peers=[before,after];
      const overlap=parcelTransfer(before,after,from,to,key,pos.clone(),.5);
      const conflict=grips.some(g=>overlap.some(o=>o.actor===g.actor && o.side===g.side));
      const impossible=conflict || peers.some(a=>!leanFor(a,overlap));
      for (const a of peers) a.lean.set(0,0,0);
      if(impossible || peers.some(a=>!leanFor(a,supports))) {
        for (const a of peers) a.lean.set(0,0,0);
        blocked.push(name+" 交接暂停。"+(conflict?"托物手已被占用，请先腾手。":
          "在现有站位和臂展下无法共同托住盒底，请靠近或调整交接点。"));
        continue;
      }
      grips.push(...supports);
    } else if (before && after && (before!==after || (!opening && from.join()!==to.join()))) {
      add(before,from,1-leave);
      add(after,to,approach);
      if (received>loose) issues.push(name+" 松手早于接稳。图中为试排接稳后再松手。");
    } else if (opening && holder) {
      const first=g.untie??g.open!;
      const last=g.open??g.untie!;
      const working=smooth((sec-first.start)/Math.min(.24,first.end-first.start));
      const returnAt=g.extract?.start??last.end;
      const finish=smooth((sec-returnAt)/.22);
      const support=to.length===1 && item.handOut ? active : opposite(defaultSide);
      const work=opposite(support);
      if (extracted && defaultSide===support && item.handOut && extracted.handOut)
        issues.push("托盒和取物都指定同一只手，请核对交接点。");
      add(holder,[support],1);
      if (from.length===2) add(holder,[work],1-working);
      add(holder,[work],working*(1-finish),"lift");
      if (item.handOut==="双手" && extracted && finish>.5)
        issues.push("取物后盒子仍需双手。请指定托盒者或放置点。");
    } else if (unbox && holder) {
      add(holder,to,1);
    } else {
      if (before && !after) add(before,from,1-leave);
      if (after && !before) add(after,to,approach);
      if (before===after) add(holder,to,1);
    }
    placed.push({item,point:pos,open:kind==="parcel"?open:0,untied:untying,tilt});
  }
  issues.push(...blocked);
  return {actors:[...actors.values()],grips,placed,issues,blocked};
}

export const vec=(v:Vector3):Vec3=>[v.x,v.y,v.z];
