import {useRef,useState} from "react";
import type {DesktopResponse} from "../app/contracts";
import type {TrialReview} from "../app/letter-output";

type Saved = Extract<DesktopResponse,{kind:"export"}>;
type Ready = Extract<TrialReview,{status:"ready"}>;

export function TrialPlayback({file,disabled}:{file:Saved;disabled:boolean}) {
  const review=file.trialReview;
  const issues=file.qc?.issues.filter(issue=>issue.severity!=="intentional")??[];
  return <section className="stack-8" aria-label="试剪成片复核">
    {file.qcError&&<p role="alert">本次试剪已保存，但整集技术质检未完成。请核对保存文件。</p>}
    {issues.length>0&&<details open><summary>整集技术质检 · {issues.length} 条待看</summary>
      <ul>{issues.map((issue,i)=><li key={i}>{issue.message}</li>)}</ul>
    </details>}
    {review?.status==="ready"
      ? <Viewer key={review.url} review={review} disabled={disabled}/>
      : <p role="status">{review?.reason??"本次导出缺少片内定位信息，请打开保存文件复核。"}</p>}
  </section>;
}

function Viewer({review,disabled}:{review:Ready;disabled:boolean}) {
  const {motion,window:{first,total,rate,mapping}}=review;
  const {touch,outputStart,outputStable,outputFrames}=mapping;
  const fps=rate.num/rate.den;
  const start=Math.max(0,first-Math.round(2*fps));
  const dialog=useRef<HTMLDialogElement>(null);
  const player=useRef<HTMLVideoElement>(null);
  const [position,setPosition]=useState(start);
  const [error,setError]=useState(false);
  const [ready,setReady]=useState(false);
  const local=position-first;
  const seek=(absolute:number)=>{
    const video=player.current;
    if(!video || video.readyState<1)return;
    video.pause();
    const target=Math.max(0,Math.min(total-1,absolute));
    video.currentTime=(target+.25)/fps;
    setPosition(target);
  };
  const mark=(offset:number,label:string)=>
    <button type="button" disabled={!ready} onClick={()=>seek(first+offset)}>{label}</button>;
  const delta=(measured:number,planned:number)=>measured===planned?"对齐":
    (measured>planned?"晚":"早")+Math.abs(measured-planned)+" 帧";
  return <>
    <strong>成片复测 · 仅按可见纸边判读</strong>
    {mapping.leadInOffset?<p>本次仅画面从原片第 {mapping.first+mapping.leadInOffset} 帧进入，声音仍从原剪点开始。</p>:null}
    {motion.status==="measured"?<>
      <p>镜内起抽第 {motion.start} 帧（{delta(motion.start,outputStart)}），停稳第 {motion.stable} 帧（{delta(motion.stable,outputStable)}），末段保持 {motion.holdFrames} 帧。</p>
      <small>不同阈值下，起抽第 {motion.startRange.join("–")} 帧，停稳第 {motion.stableRange.join("–")} 帧。叠图、字幕或阴影可能影响读数。</small>
    </>:<p>成片纸边无法确认。{motion.reason}</p>}
    <p>{touch?"触纸位置沿用手动标记，请看前后帧核实。":"未标首次触纸，请手动复看。"}检查换机位时指尖是否退回、纸动时是否已夹住、松手后纸是否又动。</p>
    <button type="button" disabled={disabled} onClick={()=>{dialog.current?.showModal();seek(start);}}>回看已导出试剪与两侧接缝</button>
    <dialog ref={dialog} aria-label="保声试剪回看" style={{width:"min(920px,94vw)",maxHeight:"94vh",overflow:"auto"}}
      onKeyDown={event=>event.stopPropagation()} onClose={()=>player.current?.pause()}>
      <div className="stack-8">
        <div style={{display:"flex",alignItems:"center",gap:12}}><strong>整集试剪 · 未采用</strong><button type="button" onClick={()=>dialog.current?.close()}>关闭回看</button></div>
        <video controls preload="metadata" ref={player} src={review.url}
          style={{background:"#000",width:"100%",maxHeight:"52vh",display:"block"}}
          onLoadedMetadata={()=>{setReady(true);seek(start);}}
          onTimeUpdate={event=>setPosition(Math.min(total-1,Math.floor(event.currentTarget.currentTime*fps)))}
          onError={()=>{setReady(false);setError(true);}} />
        {error&&<p role="alert">本次回看已失效。可直接打开保存的 MP4，无需重新生成。</p>}
        <small>整集 {(position/fps).toFixed(3)} 秒 · 第 {position} 帧 · {local<0?"上游画面":local>=outputFrames?"下游画面":"本镜第 "+local+" 帧"}（从 0 计）</small>
        <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
          {mark(start-first,"连看起点")}{first>0&&mark(-1,"入点前一帧")}{mark(0,"本镜开头")}
          {touch&&mark(touch.output,"触纸标记")}{mark(outputStart,"计划起抽")}{mark(outputStable,"计划停稳")}
          {motion.status==="measured"&&mark(motion.start,"实测起抽")}
          {motion.status==="measured"&&mark(motion.stable,"实测停稳")}
          {mark(outputFrames-1,"本镜末帧")}{first+outputFrames<total&&mark(outputFrames,"下一镜")}
          <button type="button" disabled={!ready||position<=0} onClick={()=>seek(position-1)}>上一帧</button>
          <button type="button" disabled={!ready||position>=total-1} onClick={()=>seek(position+1)}>下一帧</button>
        </div>
      </div>
    </dialog>
  </>;
}
