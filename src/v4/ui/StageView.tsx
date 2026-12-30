import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { sampleStageFrame, sampleStageContributors, type SceneStage, type SceneSample } from "../stage";
import type { RenderPlan } from "../timeline";
import { ticksToSeconds } from "../timeline";
import type { RevisionEdit, Snapshot } from "../app/contracts";
import { initialStage } from "./stage-draft";
import { plannedStageBinding, stagePlanningContext, assertCurrentStagePlan } from "../stage/planning";

type Sample = SceneSample & {frame:number};
type Vec = [number,number,number];

export function ThreePreview({sample}: {sample: Sample}) {
  const host=useRef<HTMLDivElement>(null);
  const [fallback,setFallback]=useState(false);
  const rendererRef=useRef<THREE.WebGLRenderer|null>(null);
  useEffect(()=>{
    const target=host.current;
    if (!target) return;
    let renderer: THREE.WebGLRenderer;
    try { renderer=new THREE.WebGLRenderer({antialias:true,preserveDrawingBuffer:true}); } catch { setFallback(true);return; }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio,2));
    renderer.domElement.setAttribute("aria-label","3D 实际代理画面");
    renderer.domElement.dataset.renderer="webgl";
    target.append(renderer.domElement);
    rendererRef.current=renderer;
    return ()=>{rendererRef.current=null;renderer.dispose();renderer.forceContextLoss();renderer.domElement.remove();};
  },[]);
  useEffect(()=>{
    const target=host.current,renderer=rendererRef.current;
    if(!target||!renderer)return;
    const scene=new THREE.Scene();
    scene.background=new THREE.Color("#151d29");
    const camera=new THREE.PerspectiveCamera(sample.camera.fov,1,.05,300);
    camera.position.set(...sample.camera.position);
    camera.lookAt(...sample.camera.target);
    scene.add(new THREE.HemisphereLight("#e1e8f1","#4a5668",2.2));
    const sun=new THREE.DirectionalLight("#ffffff",2); sun.position.set(3,7,4); scene.add(sun);
    scene.add(new THREE.GridHelper(24,24,0x6080a0,0x344454));
    const geometry: THREE.BufferGeometry[]=[];
    const materials: THREE.Material[]=[];
    function mesh(geom:THREE.BufferGeometry, color:string, position:readonly number[], rotation?:readonly number[]) {
      geometry.push(geom);
      const mat=new THREE.MeshStandardMaterial({color,roughness:.85});materials.push(mat);
      const object=new THREE.Mesh(geom,mat);
      object.position.set(position[0]!,position[1]!,position[2]!);
      if(rotation)object.rotation.set(rotation[0]!,rotation[1]!,rotation[2]!);
      scene.add(object);
    }
    sample.landmarks.forEach(item=>mesh(new THREE.BoxGeometry(...item.size),"#64748b",item.position));
    sample.objects.forEach((item,index)=>{
      const color=["#80dbc8","#e9aa64","#97a8f5"][index%3]!;
      const [x,y,z]=item.size;
      const geom=item.shape==="capsule" ? new THREE.CapsuleGeometry(Math.min(x,z)/2,Math.max(0,y-Math.min(x,z)),5,10)
        : item.shape==="sphere" ? new THREE.SphereGeometry(.5,12,8).scale(x,y,z) : new THREE.BoxGeometry(x,y,z);
      mesh(geom,color,item.position,item.rotation);
      // Capsule yaw alone is visually ambiguous. Show the proxy's authored +Z
      // facing direction, not a measured eye gaze or model performance.
      if(item.shape==="capsule"){
        const a=new THREE.Vector3(...item.position),b=new THREE.Vector3(0,0,Math.max(x,z)*1.7).applyEuler(new THREE.Euler(...item.rotation)).add(a);
        const lineGeometry=new THREE.BufferGeometry().setFromPoints([a,b]),material=new THREE.LineBasicMaterial({color:"#f8fafc"});
        geometry.push(lineGeometry);materials.push(material);scene.add(new THREE.Line(lineGeometry,material));
      }
    });
    const draw=()=>{
      const width=target.clientWidth,height=target.clientHeight;
      if(!width||!height)return;
      renderer.setSize(width,height,false);
      camera.aspect=width/height;camera.updateProjectionMatrix();
      renderer.render(scene,camera);
      renderer.domElement.dataset.rendered="true";
      renderer.domElement.dataset.frame=String(sample.frame);
    };
    const resize=new ResizeObserver(draw);resize.observe(target);draw();
    return ()=>{resize.disconnect();geometry.forEach(item=>item.dispose());materials.forEach(item=>item.dispose());scene.traverse(obj=>{if(obj instanceof THREE.GridHelper){obj.geometry.dispose();(obj.material as THREE.Material).dispose();}});};
  },[sample]);
  return <div className="stage-canvas" ref={host}>{fallback&&<ProjectedStage sample={sample}/>}</div>;
}

/** A real perspective projection of exactly the same authored 3D sample when the
 * device has no WebGL context. Edges, coordinates and camera are not screenshot mocks. */
function ProjectedStage({sample}:{sample:Sample}){
 const ref=useRef<HTMLCanvasElement>(null);
 useEffect(()=>{
  const canvas=ref.current;if(!canvas)return;
  const ctx=canvas.getContext("2d");if(!ctx)return;
  const draw=()=>{
   const w=canvas.clientWidth,h=canvas.clientHeight;if(!w||!h)return;
   canvas.width=w;canvas.height=h;ctx.fillStyle="#151d29";ctx.fillRect(0,0,w,h);
   const camera=new THREE.PerspectiveCamera(sample.camera.fov,w/h,.05,300);
   camera.position.set(...sample.camera.position);camera.lookAt(...sample.camera.target);camera.updateMatrixWorld();camera.updateProjectionMatrix();
   const project=(v:THREE.Vector3)=>{const p=v.clone().project(camera);return [(p.x+1)*w/2,(1-p.y)*h/2,p.z] as const;};
   const line=(a:THREE.Vector3,b:THREE.Vector3,color:string,width=1)=>{const p=project(a),q=project(b);if(p[2]<-1||p[2]>1||q[2]<-1||q[2]>1)return;ctx.strokeStyle=color;ctx.lineWidth=width;ctx.beginPath();ctx.moveTo(p[0],p[1]);ctx.lineTo(q[0],q[1]);ctx.stroke();};
   for(let i=-10;i<=10;i++){line(new THREE.Vector3(i,0,-10),new THREE.Vector3(i,0,10),"#344454");line(new THREE.Vector3(-10,0,i),new THREE.Vector3(10,0,i),"#344454");}
   const shape=(size:Vec,position:Vec,rotation:Vec,color:string,kind:"box"|"capsule"|"sphere")=>{
    const g=kind==="capsule"?new THREE.CapsuleGeometry(Math.min(size[0],size[2])/2,Math.max(0,size[1]-Math.min(size[0],size[2])),4,8):kind==="sphere"?new THREE.SphereGeometry(.5,8,6).scale(...size):new THREE.BoxGeometry(...size);
    const edges=new THREE.EdgesGeometry(g);const vertices=edges.getAttribute("position");const euler=new THREE.Euler(...rotation);const translation=new THREE.Vector3(...position);
    for(let i=0;i<vertices.count;i+=2){const a=new THREE.Vector3().fromBufferAttribute(vertices,i).applyEuler(euler).add(translation);const b=new THREE.Vector3().fromBufferAttribute(vertices,i+1).applyEuler(euler).add(translation);line(a,b,color,2);}
    edges.dispose();g.dispose();
   };
   sample.landmarks.forEach(item=>shape(item.size,item.position,[0,0,0],"#64748b","box"));sample.objects.forEach((item,index)=>{
    shape(item.size,item.position,item.rotation,["#80dbc8","#e9aa64","#97a8f5"][index%3]!,item.shape);
    if(item.shape==="capsule"){const a=new THREE.Vector3(...item.position),b=new THREE.Vector3(0,0,Math.max(item.size[0],item.size[2])*1.7).applyEuler(new THREE.Euler(...item.rotation)).add(a);line(a,b,"#f8fafc",2);}
   });
   ctx.font="12px sans-serif";ctx.fillStyle="#b9c8d9";ctx.fillText("Canvas 透视投影 · WebGL 不可用",10,20);
   canvas.dataset.rendered="true";canvas.dataset.frame=String(sample.frame);
  };
  const resize=new ResizeObserver(draw);resize.observe(canvas);draw();return()=>resize.disconnect();
 },[sample]);
 return <canvas ref={ref} aria-label="3D 实际代理画面" data-renderer="canvas-perspective"/>;
}

export function StageView({snapshot,plan,frame,edit,busy}: {snapshot:Snapshot;plan:RenderPlan;frame:number;edit(command:RevisionEdit,description:string):void;busy:boolean}) {
  const contributors=sampleStageContributors(snapshot.stage,plan,frame);
  if(contributors.length>1)return <div className="stage-dissolve" data-testid="stage-dissolve"><p>叠化的两个实际来源（不是最终合成画面）</p><div className="stage-dissolve-grid">{contributors.map((item,index)=><article key={item.clipId}><small data-weight-num={item.weightNumerator} data-weight-den={item.weightDenominator} data-source-tick={item.sourceTick}>{index===0?"A":"B（预滚）"} · {(100*item.weightNumerator/item.weightDenominator).toFixed(1)}% · 源 {ticksToSeconds(item.sourceTick).toFixed(3)}s</small>{item.sample?<div className="stage-view"><ThreePreview sample={item.sample}/></div>:<p className="hint">该源时刻没有有效舞台关联；不伪造姿态。</p>}</article>)}</div></div>;
  const sample=sampleStageFrame(snapshot.stage,plan,frame);
  const span=plan.videoSpans.find(item=>frame>=item.outputStartFrame&&frame<item.outputStartFrame+item.outputFrames);
  const sceneId=sample?.sceneId??snapshot.shots.find(shot=>shot.id===(span?.shotId??span?.clipId))?.sceneId;
  const scene=sceneId?snapshot.stage.worlds.find(item=>item.sceneId===sceneId):undefined;
  if(!sceneId) return <div className="monitor-empty">先采用视频镜头，才有可同步的场次时间。</div>;
  if(!sample&&scene?.planning){
    try{
      if(!span)throw Error("当前实际剪辑不存在");
      const binding=plannedStageBinding(snapshot,scene,span.clipId);
      return <div className="monitor-empty"><strong>批准的场次调度尚未关联当前素材</strong><p>当前同镜头等长 1× 源区间可关联，不证明回片动作与计划一致。其它声音与剪点不变。</p>
        <button disabled={busy} onClick={()=>edit({type:"setStageBinding",binding},"按批准计划关联实际媒体")}>按批准计划关联实际媒体</button></div>;
    }catch(error){return <div className="monitor-empty"><strong>批准的 3D 调度需要核对关联</strong><p>{error instanceof Error?error.message:String(error)}</p></div>;}
  }
  if(!sample) return <div className="monitor-empty"><strong>此镜头没有可验证的 3D 绑定</strong>
    {!scene&&<button disabled={busy} onClick={()=>{const setup=initialStage(snapshot,sceneId,()=>crypto.randomUUID());edit({type:"setSceneStage",...setup},"初始化场次 3D");}}>初始化场次 3D</button>}
    {scene&&<><p>当前媒体或源区间没有有效绑定；不会显示错误的表演时刻。</p>{span&&<button disabled={busy} onClick={()=>{
      const duration=snapshot.assets.find(asset=>asset.id===span.assetId)?.durationTick??span.sourceOutTick;
      edit({type:"setSceneStage",stage:{...scene,durationTick:scene.durationTick+duration},bindings:[{clipId:span.clipId,assetId:span.assetId,shotId:span.shotId??span.clipId,sceneId,cameraId:scene.cameras[0]!.id,sourceInTick:0,sourceOutTick:duration,performanceInTick:scene.durationTick,performanceOutTick:scene.durationTick+duration}]},"绑定当前媒体到新表演区间");
    }}>绑定当前媒体到新表演区间</button>}</>}</div>;
  let oldPlan=false;
  if(scene?.planning)try{assertCurrentStagePlan(scene,stagePlanningContext(snapshot,scene.sceneId));}catch{oldPlan=true;}
  return <div className="stage-view" data-testid="stage-sample" data-frame={sample.frame} data-source-tick={sample.sourceTick} data-performance-tick={sample.performanceTick} data-clip-id={sample.clipId} data-camera-x={sample.camera.position[0]}>
    <ThreePreview sample={sample}/>
    <div className="stage-overlay">3D 本地代理 · 非生成结果{oldPlan?" · 历史调度":""}<br/>主帧 {sample.frame} · 源时刻 {ticksToSeconds(sample.sourceTick).toFixed(3)}s · 场次表演 {ticksToSeconds(sample.performanceTick).toFixed(3)}s</div>
  </div>;
}

export function StageInspector({snapshot,plan,frame,edit,busy}: {snapshot:Snapshot;plan:RenderPlan;frame:number;edit(command:RevisionEdit,description:string):void;busy:boolean}) {
  const sample=sampleStageFrame(snapshot.stage,plan,frame);
  const [objectId,setObjectId]=useState("");
  const [x,setX]=useState("");
  const [cameraX,setCameraX]=useState("");
  if(!sample)return <p className="hint">{sampleStageContributors(snapshot.stage,plan,frame).length>1?"叠化区间有两个独立来源，请移动到非叠化帧再编辑单一 3D 场景。":"先为当前场次初始化 3D。"}</p>;
  const world=snapshot.stage.worlds.find(item=>item.sceneId===sample.sceneId);
  if(!world)return null;
  if(world.planning)try{assertCurrentStagePlan(world,stagePlanningContext(snapshot,world.sceneId));}catch{return <p className="hint">当前画面仍关联历史调度；请在分镜复核新的场次计划，不覆盖旧轨迹。</p>;}
  const object=sample.objects.find(item=>item.id===objectId)??sample.objects[0];
  const tick=sample.performanceTick;
  const update=(stage:SceneStage)=>edit({type:"setSceneStage",stage},"保存 3D 卡点");
  const camera=world.cameras.find(item=>item.id===sample.camera.id)!;
  const keyframes=<T extends {tick:number}>(items:T[],item:T)=>[...items.filter(value=>value.tick!==tick),item].sort((a,b)=>a.tick-b.tick);
  return <div className="stage-inspector">
    <small>在当前主帧修改场次表演卡点（米）。不代表供应商接受运动控制。</small>
    {object&&<>
      <label className="field">代理对象<select aria-label="3D 代理对象" value={object.id} onChange={e=>{setObjectId(e.target.value);setX("");}}>
        {sample.objects.map(item=><option key={item.id} value={item.id}>{snapshot.film.outline?.entities.find(entity=>entity.id===item.entityId)?.name??item.entityId}</option>)}
      </select></label>
      <label className="field">对象 X<input aria-label="3D 对象 X" type="number" step=".25" value={x||String(object.position[0])} onChange={e=>setX(e.target.value)}/></label>
      <button disabled={busy||!x||!Number.isFinite(Number(x))} onClick={()=>{const position:Vec=[Number(x),object.position[1],object.position[2]];
        update({...world,objects:world.objects.map(item=>item.id===object.id?{...item,keyframes:keyframes(item.keyframes,{tick,position,rotation:[...object.rotation] as Vec})}:item)});setX("");}}>保存对象卡点</button>
    </>}
    <label className="field">机位 X<input aria-label="3D 机位 X" type="number" step=".25" value={cameraX||String(sample.camera.position[0])} onChange={e=>setCameraX(e.target.value)}/></label>
    <button disabled={busy||!cameraX||!Number.isFinite(Number(cameraX))} onClick={()=>{update({...world,cameras:world.cameras.map(item=>item.id===camera.id?{...item,keyframes:keyframes(item.keyframes,{tick,position:[Number(cameraX),sample.camera.position[1],sample.camera.position[2]],target:[...sample.camera.target] as Vec})}:item)});setCameraX("");}}>保存机位卡点</button>
    <p className="hint">3D 与实际视频共用主时间线。这里只显示本地几何代理，未验证远程生成模型控制输入。</p>
  </div>;
}
