import {useEffect,useState,type FormEvent} from "react";
import {canonicalJson} from "../core/json";
import type {RevisionEdit,Snapshot} from "../app/contracts";
import {currentDirectorProposal} from "../film";
import {ticksToSeconds} from "../timeline";
import type {SceneStage,Vec3} from "../stage";
import {assertCurrentStagePlan,createStageProposal,samplePlannedStage,setPlannedCameraPose,setPlannedObjectPose,stagePlanningContext,suggestBlocking,type BlockingAction} from "../stage/planning";
import {StageContinuity} from "./StageContinuity";
import {ThreePreview} from "./StageView";
import {RoomStageRebind} from "./RoomStage";
import {SavedPropRehearsal} from "./PropRehearsal";

type Props={snapshot:Snapshot;busy:boolean;edit(command:RevisionEdit,description:string):void};
const nameOf=(snapshot:Snapshot,id:string)=>snapshot.film.outline?.entities.find(e=>e.id===id)?.name??id;
export function StagePlanningPanel({snapshot,busy,edit}:Props){
 const proposal=currentDirectorProposal(snapshot.film);
 const scenes=snapshot.scenes.filter(s=>s.episodeId===snapshot.production.activeEpisodeId&&proposal?.shots.some(sh=>sh.sceneId===s.id));
 const [sceneChoice,setSceneChoice]=useState("");
 const scene=scenes.find(s=>s.id===sceneChoice)??scenes[0];
 if(!proposal||!scene)return null;
 return <details className="panel" data-testid="stage-planning-panel"><summary>场次 3D 调度（计划预演）</summary>
  <p className="hint">使用当前已采用镜头计划的帧钟和同场次身份，不必先有视频。站位、房间代理边界和机位焦点只是可编辑建议，不代表原文已拍摄或真实回片。</p>
  {scenes.length>1&&<label className="field">场次<select aria-label="调度场次" value={scene.id} onChange={e=>setSceneChoice(e.target.value)}>{scenes.map(s=><option key={s.id} value={s.id}>{s.title}</option>)}</select></label>}
  <StageContinuity key={scene.id + proposal.id} {...{snapshot,busy,edit}} shots={proposal.shots.filter(s=>s.sceneId===scene.id)}/>
  <ScenePlan key={scene.id} {...{snapshot,busy,edit}} sceneId={scene.id}/>
 </details>;
}

function vectorFields(prefix:string,value:Vec3){
 return (["X","Y","Z"] as const).map((axis,i)=><label className="field" key={axis}>{axis}<input name={prefix+axis} aria-label={prefix+" "+axis} type="number" step="any" defaultValue={value[i]}/></label>);
}
function vec(data:FormData,prefix:string):Vec3{
 const v=["X","Y","Z"].map(axis=>{const x=String(data.get(prefix+axis)??"");if(!x.trim()||!Number.isFinite(Number(x)))throw Error("坐标必须是有限数值");return Number(x);});
 return [v[0]!,v[1]!,v[2]!];
}
function ScenePlan({snapshot,busy,edit,sceneId}:Props&{sceneId:string}){
 const [draft,setDraft]=useState<SceneStage>();
 const [frame,setFrame]=useState(0);
 const [cueId,setCueId]=useState("");
 const [objectId,setObjectId]=useState("");
 const [targetId,setTargetId]=useState("");
 const [action,setAction]=useState<BlockingAction>("move-near");
 const [error,setError]=useState("");
 const saved=snapshot.stage.worlds.find(w=>w.sceneId===sceneId);
 // Clear only after the repository has actually accepted this exact draft.
 useEffect(()=>{if(draft&&saved&&canonicalJson(draft)===canonicalJson(saved))setDraft(undefined);},[draft,saved]);
 let context;
 try{context=stagePlanningContext(snapshot,sceneId);}catch(e){return <p role="alert">{e instanceof Error?e.message:String(e)}。保留已有场次调度。</p>;}
 const maxFrame=context.durationTick/context.frameTick-1,at=Math.max(0,Math.min(maxFrame,frame));
 const cue=context.cues.find(c=>c.beatId===cueId)??context.cues[0];
 const world=draft??(saved?.planning?saved:undefined);
 let current=false;
 if(world)try{assertCurrentStagePlan(world,context);current=true;}catch{/* explicitly show previous basis */}
 const sample=world&&current?samplePlannedStage(world,at,context.frameTick):null;
 const object=sample?.objects.find(o=>o.id===objectId)??sample?.objects.find(o=>cue?.actorIds.includes(o.entityId))??sample?.objects[0];
 const targets=sample?[...sample.objects.filter(o=>o.id!==object?.id).map(o=>({id:o.id,name:nameOf(snapshot,o.entityId)})),
  ...sample.landmarks.map(x=>({id:x.id,name:x.name}))]:[];
 const target=targets.find(t=>t.id===targetId)??targets.find(t=>sample?.objects.some(o=>o.id===t.id&&cue?.propIds.includes(o.entityId)))??targets[0];
 const hasMediaBinding=snapshot.stage.bindings.some(b=>b.sceneId===sceneId);
 const replacesWorld=!!draft&&!!saved&&(!saved.planning||canonicalJson(saved.planning)!==canonicalJson(draft.planning));
 const change=(fn:()=>SceneStage)=>{setError("");try{setDraft(fn());}catch(e){setError(e instanceof Error?e.message:String(e));}};
 const generate=()=>{setError("");try{setDraft(createStageProposal(context,()=>crypto.randomUUID()));setFrame(0);setCueId("");setObjectId("");setTargetId("");}catch(e){setError(e instanceof Error?e.message:String(e));}};
 const apply=(e:FormEvent<HTMLFormElement>,camera:boolean)=>{
  e.preventDefault();if(!world||!sample)return;
  const data=new FormData(e.currentTarget),tick=sample.performanceTick;
  change(()=>camera?setPlannedCameraPose(world,sample.camera.id,{tick,position:vec(data,"机位"),target:vec(data,"注视点")}):
    setPlannedObjectPose(world,object!.id,{tick,position:vec(data,"对象"),rotation:vec(data,"朝向").map(n=>n*Math.PI/180) as Vec3}));
 };
 return <>
  <p>{context.sceneTitle} · {context.location?.name??"地点待确认"} · {context.ranges.length} 镜 · {maxFrame+1} 计划帧 / {ticksToSeconds(context.durationTick).toFixed(3)}s</p>
  <small>{context.entities.map(e=>e.name).join("、")||"角色／道具待确认"} · {context.chosen.length} 个已采用身份参考（未上传）</small>
  <div className="row wrap">
    <button disabled={busy||!!draft} onClick={generate}>{saved?"拟定新调度草案":"生成场次调度草案"}</button>
    {draft&&<button disabled={busy} onClick={()=>{setDraft(undefined);setError("");}}>放弃未保存草案</button>}
    {world&&current&&draft&&<button className="primary" disabled={busy||replacesWorld&&hasMediaBinding} onClick={()=>{
      if(replacesWorld&&!window.confirm("确认用新调度替换尚未绑定实际视频的旧场次？可撤销。"))return;
      edit({type:"setSceneStage",stage:draft,planReviewed:true},"保存已确认场次调度");
      setError("");
    }}>确认保存场次调度</button>}
  </div>
  {saved?.planning&&!draft&&<p className="hint">{current?"场次调度已确认保存；编辑后仅为草案。":"已保存历史场次调度；当前导演计划或参考已变化。"}</p>}
  {saved&&!draft&&!current&&!hasMediaBinding&&<RoomStageRebind {...{saved,context,busy,edit}}/>}
  {draft&&!current&&<p role="alert">调度草案依据已经失效，不能保存。放弃草案后可生成当前版本，不改变旧轨迹。</p>}
  {replacesWorld&&hasMediaBinding&&<p className="hint">场次已有实际视频关联，新草案仅供对照，不能覆盖原调度与绑定。</p>}
  {world&&current&&sample&&<>
    <label className="field">剧情卡点<select aria-label="调度节拍" value={cue?.beatId??""} onChange={e=>{
      const next=context.cues.find(c=>c.beatId===e.target.value)!;setCueId(next.beatId);setFrame(next.startTick/context.frameTick);setObjectId("");setTargetId("");
    }}>{context.cues.map(c=><option key={c.beatId} value={c.beatId}>{ticksToSeconds(c.startTick).toFixed(2)}s {c.text}</option>)}</select></label>
    <div className="stage-view" data-testid="planned-stage-sample" data-frame={sample.frame} data-performance-tick={sample.performanceTick} data-shot-id={sample.shotId} data-camera-id={sample.camera.id}>
      <ThreePreview sample={sample} aspect={snapshot.timeline.width/snapshot.timeline.height}/><div className="stage-overlay">计划预演 · 非实际回片<br/>场次计划帧 {sample.frame} / {maxFrame+1} · {sample.camera.name}</div>
    </div>
    <label className="field">场次计划帧<input aria-label="调度计划帧" type="number" step="1" min="0" max={maxFrame} value={at} onChange={e=>{const f=Number(e.target.value);if(Number.isSafeInteger(f))setFrame(f);}}/></label>
    <SavedPropRehearsal snapshot={snapshot} sample={sample} world={world} onSeek={setFrame}
      refs={context.chosen} unsaved={!!draft}/>
    {!!cue&&<p className="hint">{cue.text} · {ticksToSeconds(cue.startTick).toFixed(3)}–{ticksToSeconds(cue.endTick).toFixed(3)}s · {cue.kind==="action"?"动作轨迹待确认":"对白身份已确认，焦点为机位建议"}。代理白线表示对象朝向，不是眼睛或口型。</p>}
    {object&&<>
      <label className="field">调度对象<select aria-label="调度对象" value={object.id} onChange={e=>{setObjectId(e.target.value);setTargetId("");}}>{sample.objects.map(o=><option key={o.id} value={o.id}>{nameOf(snapshot,o.entityId)}</option>)}</select></label>
      {cue&&<div className="row wrap">
        <select aria-label="调度动作" value={action} onChange={e=>setAction(e.target.value as BlockingAction)}><option value="move-near">走到目标旁（代理）</option><option value="turn-to">转向目标（代理）</option><option value="hold">保持姿态</option></select>
        {action!=="hold"&&<select aria-label="调度目标" value={target?.id??""} onChange={e=>setTargetId(e.target.value)}>{targets.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select>}
        <button disabled={busy||action!=="hold"&&!target} onClick={()=>{change(()=>suggestBlocking(world,cue,object.id,action,target?.id??""));setFrame(Math.min(maxFrame,cue.endTick/context.frameTick-1));}}>在此卡点试排动作</button>
      </div>}
      <details><summary>当前帧对象位置与朝向</summary>
        <form className="row wrap" key={JSON.stringify([object.id,sample.frame,object.position,object.rotation])} onSubmit={e=>apply(e,false)}>
          {vectorFields("对象",object.position)}{vectorFields("朝向",object.rotation.map(x=>x*180/Math.PI) as Vec3)}
          <button disabled={busy} type="submit">试排对象卡点</button>
        </form>
      </details>
    </>}
    <details><summary>当前机位与注视点</summary>
      <form className="row wrap" key={JSON.stringify([sample.camera.id,sample.frame,sample.camera.position,sample.camera.target])} onSubmit={e=>apply(e,true)}>
        {vectorFields("机位",sample.camera.position)}{vectorFields("注视点",sample.camera.target)}
        <button disabled={busy} type="submit">试排机位卡点</button>
      </form>
    </details>
  </>}
  {error&&<p role="alert">{error}</p>}
 </>;
}
