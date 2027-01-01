import type { DirectorProposal, FilmOutline } from "../film";
import type { WriterDraft, WriterShot } from "../story/writers-room";
import { propCues } from "../story/shot-cues";
import { propPlan, revealTime } from "./prop-rehearsal";
import { propGeometry } from "./prop-geometry";
import { ticksToSeconds, type FrameRate } from "../timeline";
import { createStageProposal, stagePlanningContext, type StagePlanningContext } from "./planning";
import { composition, parkedY, roomCamera, roomFraming, roomShotProjection } from "./room-project";
import { sampleScene, validateSceneStage } from "./sample";
import type { PoseKeyframe, SceneStage, Vec3 } from "./types";

export type RoomInput = {
  outline: FilmOutline;
  proposal: DirectorProposal;
  frameRate: FrameRate;
  width: number;
  height: number;
};
type Cue = WriterShot & { number: number; relay: boolean };
const actorsInOrder = (cues: Cue[]) => {
  // Preserve what was established when the cast first shared the frame.
  // An isolated close-up before the establishing shot does not determine screen order.
  const names: string[] = [];
  for (const {cast} of cues) {
    for (let i=0; i<cast.length; ++i) {
      const name = cast[i]!;
      if (names.includes(name)) continue;
      const right = cast.slice(i+1).find(n => names.includes(n));
      names.splice(right ? names.indexOf(right) : names.length,0,name);
    }
  }
  return names;
};

function contextFor({outline,proposal,frameRate,width,height}:RoomInput, sceneId:string) {
  // Same identity, timing and reference basis as an adopted scene with no images yet.
  // No writes, remote claims, draft IDs or temporary media.
  return stagePlanningContext({
    film:{scriptRevision:outline.scriptRevision,scriptSources:[],outline,previousOutlines:[],
      proposals:[proposal],adoptedProposalId:proposal.id,variants:[],candidates:[],adoptions:[]},
    assets:[],scenes:outline.scenes,shots:proposal.shots,stage:{worlds:[],bindings:[]},
    timeline:{version:1,frameRate,width,height,tracks:[]},
    production:{activeEpisodeId:outline.scenes.find(s=>s.id===sceneId)?.episodeId,
      jobs:[],episodeOverlays:[],episodeTimelines:[],subtitleDocuments:[],takeSelections:[],takes:[]},
  },sceneId);
}

const lerp = (a:Vec3,b:Vec3,t:number):Vec3 =>
  [a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t,a[2]+(b[2]-a[2])*t];
const parked:Vec3 = [0,parkedY,0];
function key(keys:PoseKeyframe[], tick:number, position:Vec3, yaw=0) {
  const next:PoseKeyframe = {tick,position:[...position],rotation:[0,yaw,0]};
  if (keys.at(-1)?.tick===tick) keys.pop();
  keys.push(next);
}

function buildWorld(context:StagePlanningContext, cues:Cue[], aspect:number, issues:string[],draft:WriterDraft) {
  let seq=0;
  const world = createStageProposal(context,()=>roomCamera+context.sceneId+":"+(seq++));
  const actors = actorsInOrder(cues);
  const props = context.entities.filter(e=>e.kind==="prop").map(e=>e.name);
  const nameOf = new Map(context.entities.map(e=>[e.id,e.name]));
  const castX = (name:string)=>(actors.indexOf(name)-(actors.length-1)/2)*1.52;
  const table = cues.some(q=>q.holderIn==="桌面" || q.holderOut==="桌面" ||
    q.propCues?.some(p=>p.holderIn==="桌面" || p.holderOut==="桌面"));
  const tableWidth = Math.max(1.7,props.length*.31+.25);
  if(table) {
    world.landmarks.push({id:"desk",name:"桌面",position:[0,.71,.55],size:[tableWidth,.08,.72]});
    for(const x of [-1,1])for(const z of [-1,1])world.landmarks.push({
      id:"leg:"+x+":"+z,name:"桌腿",position:[x*(tableWidth*.5-.08),.335,.55+z*.29],size:[.06,.67,.06],
    });
  }
  for (const obj of world.objects) {
    obj.keyframes=[];
    obj.size=obj.shape==="capsule"?[.48,1.7,.48]:[.22,.08,.14];
  }
  const holderPosition=(holder:string,name:string):Vec3=>{
    const k=props.indexOf(name)-(props.length-1)/2;
    if (holder==="桌面") return [k*.31,.79,.55];
    if (actors.includes(holder)) {
      const x=castX(holder);
      return [x+(x<=0 ? .26 : -.26),1.11,.24];
    }
    // Unknown support gets a distinct provisional shelf height. Never infer a holder.
    return [k*.31,.94,.6];
  };
  const holdings = new Map<string,string>();
  for(const [i,range] of world.planning!.shots.entries()){
    const cue=cues[i]!;
    const start=range.performanceInTick, stop=range.performanceOutTick-context.frameTick;
    const middle=(fraction:number)=>start+Math.floor((stop-start)/context.frameTick*fraction)*context.frameTick;
    const main=cue.props[0];
    const plan=cue.propCues || cue.timing ? propPlan(draft,cue.number-1) : undefined;
    const tickAt=(seconds:number)=>start+Math.ceil(seconds/ticksToSeconds(context.frameTick)-1e-8)*context.frameTick;
    const label="镜"+cue.number+" ";
    if(cue.cast.some((name,j)=>j>0 && castX(name)<castX(cue.cast[j-1]!)))
      issues.push(label+"画面左右顺序与已有站位不一致，核实转身、换位或越轴。");
    const last=main ? holdings.get(main) : undefined;
    if (main && last && cue.holderIn && last!==cue.holderIn)
      issues.push(label+main+" 上回在"+last+"，本镜从"+cue.holderIn+"开始，复核交接。");
    if (main && (!cue.holderIn || !cue.holderOut))
      issues.push(label+main+" 有未交代的承载位置，代理高度仅供构图。");
    if (i && cue.location!==cues[i-1]!.location) issues.push(label+"场景位置改变，请重建空间。");
    const pos=new Map<string,[Vec3,Vec3]>();
    const used = new Set<string>();
    for (const obj of world.objects) {
      const name=nameOf.get(obj.entityId)!;
      if(obj.shape==="capsule"){
        const x=castX(name);
        const visible=cue.cast.includes(name);
        const centre:Vec3=visible?[x,.85,-.19]:parked;
        const target=cue.cast.find(n=>n!==name && n===cue.speaker) ?? cue.cast.find(n=>n!==name);
        const turnToward = target ? Math.sign(castX(target)-x) : Math.sign(-x);
        const yaw=turnToward*1.09;
        const prior=obj.keyframes.at(-1);
        const origin=prior && prior.position[1]!==parkedY ? prior.rotation[1] : yaw;
        key(obj.keyframes,start,centre,visible ? origin : yaw);
        if(visible && main && cue.holderIn!==cue.holderOut && (name===cue.holderIn || name===cue.holderOut)) {
          const at=holderPosition(cue.holderOut,main);
          const toward=Math.atan2(at[0]-x,at[2]-centre[2]);
          key(obj.keyframes,middle(.85),centre,toward);
          key(obj.keyframes,stop,centre,toward);
        } else {
          key(obj.keyframes,stop,centre,yaw);
        }
        if(visible)pos.set(name,[[x,1.42,-.19],[x,1.42,-.19]]);
        continue;
      }
      if(!cue.props.includes(name)){
        // Park below the far plane across the entire hidden range, including both endpoints.
        key(obj.keyframes,start,parked);
        key(obj.keyframes,stop,parked);
        continue;
      }
      const detail=cue.propCues?.find(p=>p.key===name);
      const before = detail?.holderIn ?? ((main===name ? cue.holderIn : "") || holdings.get(name) || "");
      const after = detail?.holderOut ?? ((main===name ? cue.holderOut : "") || before);
      if(after)holdings.set(name,after);
      else if(detail)holdings.delete(name);
      const a = holderPosition(before,name), b = holderPosition(after,name);
      // Additional props carried by the same actor have unspecified hands.
      // Avoid overlapping them and flag the assumption for review.
      for (const [point,owner,side] of [[a,before,"in"],[b,after,"out"]] as const){
        if(!actors.includes(owner)) continue;
        const hand = side==="in" ? detail?.handIn : detail?.handOut;
        if(hand && hand!=="双手") {
          const sign=hand.startsWith("左")?1:-1;
          const yaw=Math.sign(-castX(owner))*1.09;
          point[0]+=.15*sign*Math.cos(yaw);
          point[2]-=.15*sign*Math.sin(yaw);
          if(hand.endsWith("臂"))point[1]+=.12;
          continue;
        }
        if(used.has(owner+side)){
          point[1]+=.16;
          if(side==="out")issues.push(label+owner+" 可能同时持多个物件，核实双手分工。");
        }
        used.add(owner+side);
      }
      const planned=plan?.items.find(item=>item.key===name);
      const appear=plan && planned ? tickAt(revealTime(plan,planned)) : start;
      if(appear>start) {
        key(obj.keyframes,start,parked);
        key(obj.keyframes,Math.min(stop,appear-context.frameTick),parked);
        if(appear>stop) {
          issues.push(label+name+" 缺有效的首个可见帧，请核显露时刻。");
          continue;
        }
      }
      key(obj.keyframes,appear,a);
      const move=plan?.gestures;
      if (cue.timing && move?.receive && (before!==after || detail?.handIn!==detail?.handOut)){
        const lo=Math.max(appear,Math.min(stop,tickAt(move.offer?.start??move.receive.start)));
        const hi=Math.max(lo,Math.min(stop,tickAt(move.release?.end??move.receive.end)));
        key(obj.keyframes,lo,a);
        if(hi-lo>=context.frameTick*2) {
          const mid=lerp(a,b,.5);
          mid[1]+=.09;
          const contact=Math.min(hi-context.frameTick,Math.max(lo+context.frameTick,tickAt(move.receive.end)));
          key(obj.keyframes,contact,mid);
        }
        key(obj.keyframes,hi,b);
      }else if(before!==after && appear===start && stop-start>=context.frameTick*5){
        key(obj.keyframes,middle(.15),a);
        const mid=lerp(a,b,.5);
        mid[1]+=.09;
        key(obj.keyframes,middle(.5),mid);
        key(obj.keyframes,middle(.85),b);
      }
      key(obj.keyframes,stop,b);
      pos.set(name,[a,b]);
    }
    const camera=world.cameras[i]!;
    camera.id=range.cameraId=roomCamera+cue.framing+":"+range.shotId;
    camera.name="镜 "+cue.number+" · "+roomFraming[cue.framing]+(cue.focus?" · "+cue.focus:"");
    if(i>0 && cue.relay){
      const previous=world.cameras[i-1]!;
      camera.fov=previous.fov;
      const {position,target}=previous.keyframes.at(-1)!;
      camera.keyframes=[{tick:0,position:[...position],target:[...target]}];
      continue;
    }
    const focal=pos.get(cue.focus) ?? pos.get(cue.speaker) ?? pos.values().next().value;
    const wide=cue.framing==="wide", inset=cue.framing==="insert";
    const group=wide || (cue.framing==="medium" && cue.cast.length>1);
    const points=Array.from(pos.values()).flat();
    const framed=group ? points : focal;
    const xs=framed?.map(p=>p[0]) ?? [];
    const left=xs.length?Math.min(...xs):0, right=xs.length?Math.max(...xs):0;
    const target:Vec3=group || !focal ? [(left+right)/2,wide ? .95 : 1.16,.04] : lerp(focal[0],focal[1],.5);
    const propFocus=props.includes(cue.focus);
    const tilt=/垂直俯|正上方|顶拍/u.test(cue.camera) ? 85 : /俯/u.test(cue.camera) ? 56 :
      /仰/u.test(cue.camera) ? -16 : /平视/u.test(cue.camera) ? 0 : propFocus ? (inset?58:32) : wide?9:4;
    const fov=wide ? 44 : cue.framing==="medium"?37 : inset ? 26:30;
    const height=wide?2.6:cue.framing==="medium"?1.92:inset && propFocus ? .64 : 1.04;
    const viewWidth=right-left+(group ? .97 : propFocus ? .44 : .73);
    const zSpan=focal?Math.abs(focal[0][2]-focal[1][2]):0;
    const distance=Math.max(height,viewWidth/aspect)/(2*Math.tan(fov*Math.PI/360))+.17+zSpan;
    camera.fov=fov;
    camera.keyframes=[{tick:0,target,position:[target[0],target[1]+distance*Math.sin(tilt*Math.PI/180),
      target[2]+distance*Math.cos(tilt*Math.PI/180)]}];
  }
  validateSceneStage(world);
  return world;
}

export function roomLayout(input:RoomInput, draft:WriterDraft) {
  if(!draft.shots.length || !(input.width>0) || !(input.height>0) || input.proposal.shots.length!==draft.shots.length)
    throw Error("计划镜头与当前编剧稿或画幅不符");
  const aspect=input.width/input.height;
  const issues:string[]=[];
  const rows:string[]=[];
  const scenes=new Set(input.proposal.shots.map(s=>s.sceneId));
  const worlds:SceneStage[]=[];
  for (const id of scenes) {
    const context=contextFor(input,id);
    const cues=input.proposal.shots.flatMap((shot,i)=>{
      if(shot.sceneId!==id)return [];
      const source=draft.shots[i]!;
      const props=propCues(source);
      const focus=props.find(c=>c.name===source.focus)?.key??source.focus;
      return [{...source,props:props.map(p=>p.key),focus,number:i+1,relay:shot.continuityMode==="same-camera"}];
    });
    const world=buildWorld(context,cues,aspect,issues,draft);
    worlds.push(world);
    for(const [i,range] of world.planning!.shots.entries()){
      const cue=cues[i]!;
      const p=roomShotProjection(world,range,context.entities,aspect,context.frameTick);
      const problems=new Set<string>();
      for (const panel of [p.first,p.middle,p.last]) {
        const focal=panel.find(m=>m.name===cue.focus);
        if(focal && !focal.onScreen)problems.add("焦点中心出画");
        if(focal?.obstruction)problems.add("焦点中心可能受"+focal.obstruction+"遮挡");
        for(const prop of panel.filter(m=>!m.actor && !m.onScreen))problems.add(prop.name+"中心出画");
      }
      if(problems.size)issues.push("镜"+cue.number+" "+[...problems].join("，"));
      // Existing reviews bind to the exact archived layout and notes.
      if(cue.propCues || cue.timing) {
        const plan=propPlan(draft,cue.number-1);
        issues.push(...plan.issues.map(s=>"镜"+cue.number+" "+s));
        // The review sees compact, reproducible geometry concerns at authored
        // node boundaries. These samples are never considered real footage.
        if (cue.timing && plan.items.length && plan.items.length<=8) {
          const dt=ticksToSeconds(context.frameTick);
          const last=(range.performanceOutTick-range.performanceInTick)/context.frameTick-1;
          const frames=new Set([0,...plan.nodes.map(n=>Math.min(last,Math.round(n.end/dt))),last]);
          const seen=new Set<string>();
          for (const frame of frames) {
            const at=range.performanceInTick+frame*context.frameTick;
            const sample=sampleScene(world,at,range.cameraId);
            const pose=propGeometry(plan,sample,context.entities,aspect,frame*dt);
            for (const problem of pose.issues) {
              const category=problem.replace(/[0-9]+ 厘米/u,"若干厘米");
              if(seen.has(category))continue;
              seen.add(category);
              if(seen.size<=4)issues.push("镜"+cue.number+" 手物简模第 "+frame+" 帧（从 0 计）"+problem);
            }
          }
          if (seen.size>4)issues.push("镜"+cue.number+" 另有 "+(seen.size-4)+" 类简模风险，请逐帧核对。");
        } else if (plan.items.length) {
          issues.push("镜"+cue.number+" 未自动抽查手物几何，须按本镜机位另核。");
        }
      }
      const start=composition(p.first),end=composition(p.last),mid=composition(p.middle);
      rows[cue.number-1]="镜"+cue.number+" "+p.view+" 入"+(start||"待核")+
        (mid!==start && mid!==end?"，中"+(mid||"待核"):"")+(start===end?"，出同构图":"，出"+(end||"待核"));
    }
  }
  const review=["本地三维代理首、中、最后显示帧投影，"+input.width+"×"+input.height+
    "。人物位置按同框顺序排布，不模拟进出画路径。物件按起止承载位置插值，未指定时显示临时占位。机位、身形与朝向为建议，未证实手指接触、文字可读或实拍结果。",
    ...rows,...issues].join("\n");
  return {worlds,review,issues};
}
