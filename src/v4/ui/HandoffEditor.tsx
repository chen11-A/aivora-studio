import {useRef,useState} from "react";
import type {FineInspection} from "../app/fine-contract";
import {frameBox,planHandoff,type HandoffDraft} from "../media/handoff-cut";

type Props={input:NonNullable<FineInspection["handoff"]>;disabled:boolean;
  invalidate:()=>void; rendered?:HandoffDraft;render:(draft:HandoffDraft)=>void};
export function HandoffEditor({input,disabled,rendered,render,invalidate}:Props){
  const player=useRef<HTMLVideoElement>(null);
  const {track,notes}=input;
  const {frames,fps,width,height}=track;
  const [frame,setFrame]=useState(0);
  const [original,setOriginal]=useState(false);
  const [draft,setDraft]=useState<HandoffDraft>(()=>input.draft??{
    revealEnd:0, reactionStart:frames, protectFrom:0,protectTo:frames,riskFrom:input.riskFrom??null,
    detail:frameBox(track,.5,.5,.74),listener:frameBox(track,.625,.5,.30)});
  const {revealEnd,reactionStart,protectFrom,protectTo,riskFrom}=draft;
  const view=frame<revealEnd?"detail":frame>=reactionStart?"listener":null;
  const crop=view?draft[view]:null;
  function seek(n:number){
    const at=Math.max(0,Math.min(frames-1,n));
    const v=player.current;
    if(v){v.pause();v.currentTime=(at+.05)/fps;}
    setFrame(at);
  }
  function update(value:Partial<HandoffDraft>,at?:number){
    invalidate();setOriginal(false);
    setDraft({...draft,...value});
    if(at!==undefined)seek(at);
  }
  function mark(title:string,key:"protectFrom"|"protectTo"|"reactionStart"|"revealEnd"|"riskFrom"){
    const n=draft[key];
    const exclusive=key==="protectTo"||key==="revealEnd";
    return <label>{title}
      <input type="number" min={0} max={key==="riskFrom"?frames-1:frames} step={1} value={n??""}
        onChange={e=>{
          const v=e.currentTarget.value;
          if(!v&&key==="riskFrom"){update({riskFrom:null});return;}
          const num=Number(v);
          if(Number.isSafeInteger(num))update({[key]:num},num-(exclusive?1:0));
        }}/>
      <button type="button" onClick={()=>update({[key]:frame+(exclusive?1:0)})}>用当前帧{exclusive?"后":""}</button>
    </label>;
  }
  let problem="";
  try{planHandoff(track,draft);}catch(error){problem=(error as Error).message;}
  function framing(key:"detail"|"listener"){
    const box=draft[key],at=key==="detail"?0:reactionStart;
    function axis(title:string,field:"x"|"y",max:number){
      return <label>{title} {box[field]}<input type="range" min={0} max={max} value={box[field]}
        onChange={e=>update({[key]:{...box,[field]:Number(e.currentTarget.value)}},at)}/></label>;
    }
    return <fieldset className="stack-8" disabled={key==="detail"?!revealEnd:reactionStart>=frames}>
      <legend>{key==="detail"?"开头物件":"尾段反应"} · {box.width} × {box.height}</legend>
      <button type="button" onClick={()=>{setOriginal(false);seek(at);}}>查看该取景</button>
      <label>保留画宽 {Math.round(box.width/width*100)}%
        <input type="range" min={40} max={95} value={box.width/width*100}
          onChange={e=>update({[key]:frameBox(track,Number(e.currentTarget.value)/100,
            (box.x+box.width/2)/width,(box.y+box.height/2)/height)},at)}/>
      </label>
      {axis("横向","x",width-box.width)}{axis("纵向","y",height-box.height)}
    </fieldset>;
  }
  return <section className="stack-8" data-testid="handoff-editor">
    <strong>物件特写 → 连续交接 → 接收者反应</strong>
    {notes.map((n,i)=><p key={i}>{n}</p>)}
    <div className="row wrap">
      {input.draft&&<button type="button" disabled={disabled} data-testid="handoff-auto" onClick={()=>{
        setOriginal(false);setDraft(input.draft!);render(input.draft!);
      }}>按本机建议试剪 · 原声不动</button>}
      <small>仅本机试排，保留每一帧的时间顺序。裁出画面的动作无法补拍。</small>
    </div>
    <details>
      <summary>逐帧核对交接与取景 · {frames} 帧 / {fps} fps</summary>
      <div style={{position:"relative",overflow:"hidden",maxWidth:720,aspectRatio:"16/9",background:"#151515"}}>
        <video ref={player} muted playsInline preload="auto" src={input.url} style={{width:"100%",display:"block"}}/>
        {crop&&!original&&<div data-testid="handoff-crop" style={{position:"absolute",left:crop.x/width*100+"%",top:crop.y/height*100+"%",
          width:crop.width/width*100+"%",height:crop.height/height*100+"%",border:"2px solid #ffcf6e",
          boxShadow:"0 0 0 100vmax #0008",boxSizing:"border-box"}}/>}
      </div>
      <div className="row wrap">
        <button type="button" onClick={()=>seek(frame-1)}>上一帧</button>
        <input type="range" aria-label="本镜原片帧" min={0} max={frames-1} value={frame} style={{flex:1}}
          onChange={e=>seek(Number(e.currentTarget.value))}/>
        <button type="button" onClick={()=>seek(frame+1)}>下一帧</button>
        <output>原片 {frame} · {original?"未遮挡原图":view==="listener"?"反应":view?"特写":"全画幅"}{frame>=protectFrom&&frame<protectTo?" · 保护中":""}</output>
      </div>
      <div className="row wrap">
        <button type="button" aria-pressed={original} onClick={()=>setOriginal(!original)}>{original?"显示取景框":"隐藏取景框看原图"}</button>
        <button type="button" onClick={()=>seek(protectFrom)}>看保护首帧</button>
        <button type="button" onClick={()=>seek(protectTo-1)}>看保护末帧</button>
        {riskFrom!==null&&<button type="button" onClick={()=>seek(riskFrom)}>看疑点 {riskFrom}</button>}
        {rendered&&<button type="button" onClick={()=>update(rendered,0)}>载入已渲染取景</button>}
        {input.draft&&<button type="button" onClick={()=>update(input.draft!,0)}>恢复本机建议</button>}
      </div>
      <p className="hint">保护区内显示完整画幅。建议边界只用于试剪，实际接触、托稳和松手时间请逐帧核对。帧号从 0 开始，终点不含。特写结束设为 0 或反应起点设为总帧数可取消对应近景。标出疑点帧后，反应不能晚于该帧。</p>
      <fieldset className="stack-8" disabled={disabled}>
        <legend>剪点与保护范围</legend>
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(120px,1fr))",gap:8}}>
          {mark("保护起帧","protectFrom")}{mark("保护终点","protectTo")}{mark("特写结束","revealEnd")}
          {mark("反应起帧","reactionStart")}{mark("疑点起帧（可空）","riskFrom")}
        </div>
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(225px,1fr))",gap:8}}>
          {framing("detail")}{framing("listener")}
        </div>
        {problem&&<p role="status">{problem}</p>}
        <button type="button" disabled={!!problem} onClick={()=>render(draft)}>按当前取景本机试剪</button>
      </fieldset>
    </details>
  </section>;
}
