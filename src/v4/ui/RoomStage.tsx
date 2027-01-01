import { useEffect, useMemo, useState } from "react";
import type { RevisionEdit } from "../app/contracts";
import { samplePlannedStage, type StagePlanningContext } from "../stage/planning";
import { rebindRoom } from "../stage/room-direction";
import { roomLayout, type RoomInput } from "../stage/room-layout";
import { composition, parkedY, roomProjection } from "../stage/room-project";
import type { SceneSample, SceneStage } from "../stage/types";
import type { WriterDraft } from "../story/writers-room";
import { ticksPerFrame, ticksToSeconds } from "../timeline";
import { ThreePreview } from "./StageView";
import { PropRehearsal } from "./PropRehearsal";

type Props={ input:RoomInput; draft:WriterDraft };
const colours=["#e09f3e","#5ec299","#94a3b8","#eb8497","#b4a3f0","#65c5e3"];
function Plan({sample,aspect,names}:{sample:SceneSample;aspect:number;names:Map<string,string>}) {
  const [x,,z]=sample.camera.position, [tx,,tz]=sample.camera.target;
  const half=Math.atan(Math.tan(sample.camera.fov*Math.PI/360)*aspect);
  const yaw=Math.atan2(tx-x,z-tz);
  const span=Math.max(1.65,...sample.objects.map(o=>Math.abs(o.position[0])+.5),Math.abs(x)+.55);
  const back=Math.min(-1.1,tz-.5),front=Math.max(1.5,z+.5);
  const s=Math.min(250/(front-back),312/(2*span));
  const X=(world:number)=>170+world*s;
  const Z=(world:number)=>16+(world-back)*s;
  const point=(a:number)=>[X(x+(front-back)*Math.sin(a)),Z(z-(front-back)*Math.cos(a))].join(",");
  return <svg viewBox="0 0 340 290" width="100%" role="img" aria-label="俯视机位、视锥方向和场内对象"
    style={{background:"#151b25",borderRadius:6,maxHeight:320}}>
    <path d={`M${X(x)},${Z(z)} L${point(yaw-half)} L${point(yaw+half)} Z`} fill="#415164" opacity=".52"/>
    {sample.landmarks.filter(l=>l.id==="desk").map(l=>
      <rect key={l.id} x={X(l.position[0]-l.size[0]/2)} y={Z(l.position[2]-l.size[2]/2)}
        width={s*l.size[0]} height={s*l.size[2]} fill="#758195" opacity=".62" rx="2"/>)}
    {sample.objects.map(o=>{
      const [a,h,b]=o.position;
      if(h<=parkedY+1)return null;
      const actor=o.shape==="capsule";
      const r=Math.max(actor?7:4,s*o.size[0]/2);
      const name=names.get(o.entityId)??"待核";
      return <g key={o.id} transform={`translate(${X(a)} ${Z(b)})`}>
        <title>{name}</title>
        {actor?<><circle r={r} fill={o.color}/><path d={`M0,0 L${Math.sin(o.rotation[1])*r*1.55} ${Math.cos(o.rotation[1])*r*1.55}`} stroke="#fff" strokeWidth="2"/></>
          :<rect x={-r} y={-r*.65} width={2*r} height={1.3*r} rx="2" fill={o.color}/>}
        <text textAnchor="middle" y={actor?-r-5:r+11} fill="#fff" fontSize="10">{name.slice(0,8)}</text>
      </g>;
    })}
    <path d={`M${X(x)},${Z(z)} L${X(tx)},${Z(tz)}`} stroke="#eee6ab" strokeDasharray="4 3"/>
    <circle cx={X(x)} cy={Z(z)} r="6" fill="#fff5b6"/>
    <text textAnchor="middle" x={X(x)} y={Z(z)+18} fill="#fff5b6" fontSize="11">机位</text>
  </svg>;
}

export function RoomStage({input,draft}:Props) {
  const result=useMemo(()=>{
    try{return roomLayout(input,draft);}
    catch(error){return {error:error instanceof Error?error.message:"场次调度待核"};}
  },[input,draft]);
  if("error" in result)return <small role="alert">{result.error}</small>;
  return <RoomPlayer key={JSON.stringify([draft,input.width,input.height,input.frameRate])}
    input={input} draft={draft} {...result}/>;
}

function RoomPlayer({input,draft,worlds,issues,review}:Props & ReturnType<typeof roomLayout>) {
  const [at,jump]=useState(0),[running,play]=useState(false);
  const period=ticksPerFrame(input.frameRate);
  const aspect=input.width/input.height;
  const duration=input.proposal.shots.reduce((n,shot)=>n+shot.durationTick,0)/period;
  const names=new Map(input.outline.entities.map(e=>[e.id,e.name]));
  let cursor=0;
  const cues=input.proposal.shots.map((shot,i)=>{
    const start=cursor;
    cursor+=shot.durationTick/period;
    return {shot,start,end:cursor,index:i};
  });
  const cue=cues.find(c=>at>=c.start && at<c.end)!;
  const world=worlds.find(w=>w.sceneId===cue.shot.sceneId)!;
  const range=world.planning!.shots.find(r=>r.shotId===cue.shot.id)!;
  const local=at-cue.start+range.performanceInTick/period;
  const sample=samplePlannedStage(world,local,period)!;
  const shot=draft.shots[cue.index]!;
  const go=(frame:number)=>{play(false);jump(Math.max(0,Math.min(duration-1,frame)));};
  const seconds=ticksToSeconds(period);
  const painted={...sample,objects:sample.objects.map((o,i)=>({...o,color:colours[i%colours.length]}))};
  const projection=roomProjection(painted,input.outline.entities,aspect);
  useEffect(()=>{
    if(!running)return;
    const from=performance.now(),start=at;
    const timer=window.setInterval(()=>{
      const next=start+Math.floor((performance.now()-from)/(seconds*1000));
      jump(Math.min(duration-1,next));
      if(next>=duration-1)play(false);
    },Math.max(33,seconds*1000));
    return ()=>window.clearInterval(timer);
  },[running,seconds,duration]);
  return <section data-testid="room-stage" data-frame={at} data-shot={cue.index+1}>
    <h4>三维排练 · 第 {draft.round} 稿</h4>
    <p className="hint">按本稿试排站位、持物和镜长。俯视图标出机位和大致方向，代理转向与持物轨迹按起止状态推算。进出画路径、手指接触和文字可读性须另核。终审与视频仅使用构图文字，代理画面留在本机。</p>
    <div className="row wrap">
      <select aria-label="排练镜头" value={cue.index} onChange={e=>go(cues[Number(e.target.value)]!.start)}>
        {cues.map(c=><option key={c.index} value={c.index}>{c.index+1} · {c.shot.title}</option>)}
      </select>
      <button type="button" onClick={()=>{if(!running && at===duration-1)jump(0);play(!running);}}>{running?"暂停排练":"连看排练"}</button>
      <button type="button" onClick={()=>go(cue.start)}>起幅</button>
      <button type="button" onClick={()=>go(Math.floor((cue.start+cue.end-1)/2))}>中点</button>
      <button type="button" onClick={()=>go(cue.end-1)}>落幅</button>
      <button type="button" disabled={cue.end>=duration} onClick={()=>go(cue.end)}>接下一镜</button>
    </div>
    <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(min(100%,290px),1fr))",gap:12,marginTop:8}}>
      <div className="stage-view" style={{height:300}}>
        <ThreePreview sample={painted} aspect={aspect}/>
        <span className="stage-overlay">{sample.camera.name} · {sample.camera.fov}°<br/>
          {(at*seconds).toFixed(2)} 秒 · 镜内帧 {at-cue.start}</span>
      </div>
      <Plan sample={painted} names={names} aspect={aspect}/>
    </div>
    <input aria-label="排练帧" type="range" style={{width:"100%"}} min={0} max={duration-1}
      value={at} onChange={e=>go(Number(e.target.value))}/>
    <p>本帧投影 · {composition(projection)||"未见已标记的投影中心"}</p>
    <p className="hint">{shot.start} → {shot.end}</p>
    <PropRehearsal draft={draft} index={cue.index} sample={painted} range={range}
      entities={input.outline.entities} aspect={aspect} period={period} onSeek={n=>go(cue.start+n)}/>
    {issues.map((item,i)=>item.startsWith("镜"+(cue.index+1)+" ") && <p key={i} className="hint">{item}</p>)}
    <details><summary>交给下一轮的构图依据 · {issues.length} 项提醒</summary>
      <p style={{whiteSpace:"pre-wrap"}}>{review}</p></details>
  </section>;
}

/** Refresh a changed reference list only by explicit human review. All actual
 * scene and range checks run again in applyStageCommand on the main side. */
export function RoomStageRebind({saved,context,busy,edit}:{
  saved:SceneStage;context:StagePlanningContext;busy:boolean;
  edit(command:RevisionEdit,description:string):void;
}) {
  const candidate=rebindRoom(saved,context);
  if(!candidate)return null;
  return <details>
    <summary>仅参考发生变化，核对后可保留原机位</summary>
    <p>请先在角色场景核对当前采用的美术参考。此操作只更新调度的参考依据，原有位置、动作和时长不变。</p>
    {context.chosen.map(c=><p key={c.candidateId}>{context.entities.find(e=>e.id===c.entityId)?.name??context.location?.name} · {c.role} · {c.sha256.slice(0,12)}</p>)}
    {!context.chosen.length && <p>新方案无已采用的图片参考。</p>}
    <button type="button" disabled={busy} onClick={()=>edit({type:"setSceneStage",stage:candidate,planReviewed:true},"确认参考与三维排练一致")}>已核实参考，保留调度</button>
  </details>;
}
