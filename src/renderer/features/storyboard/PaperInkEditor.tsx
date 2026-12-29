import { framesToRead, inkTextIssue, quotedReading, readingInterval, readingTarget } from "@shared/reading-plan";
import { useEffect, useMemo, useRef, useState } from "react";
import { atFrame, convex, inkFrame, inkTimeline, inkReading, describeInkReading, readingWindow, validEdge,
  PaperInkSchema, type InkKey, type InkSample, type PaperInk, type Point } from "@shared/paper-ink";
import type { GlassSign } from "@shared/glass-sign";
import type { InkProtection } from "@shared/paper-protection";
import type { Take } from "@shared/types/domain";
import { InkComparison } from "./InkComparison";
import { getDesktopClient } from "../../lib/desktop-client";
import { captureWorkspaceReply } from "../../store/studio-session";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";

type Props = { versions:Take[]; protection?:InkProtection|null; projectId:string; episodeId:string; shotId:string; takeId:string; version:number; sha:string; src:string };

export function PaperInkEditor(props: Props) {
  const [open,setOpen]=useState(false);
  return <details onToggle={e=>setOpen(e.currentTarget.open)} className="p-2 text-xs" data-testid="paper-ink">
    <summary className="cursor-pointer">B 版 v{props.version} · 纸面叠字或玻璃店标（关闭或换版清除标记）</summary>
    {open && (props.protection === undefined ? <InkComparison {...props}/> :
      props.protection && props.protection.candidateSha === props.sha ?
        <Editor key={JSON.stringify(props.protection)} {...props} protection={props.protection}/> :
        <p role="alert">该候选的帧保护记录已损坏，未开放局部修改。</p>)}
  </details>;
}

function Editor({protection,projectId,episodeId,shotId,takeId,sha,src}:Props & { protection:InkProtection }) {
  const first = protection.endExclusive;
  const shot = useStudioStore(s=>s.workspace?.shots.find(row=>row.id===shotId && row.episodeId===episodeId));
  const video=useRef<HTMLVideoElement>(null), canvas=useRef<HTMLCanvasElement>(null);
  const [meta,setMeta]=useState({width:0,height:0,count:0});
  const [frame,setFrame]=useState(1), [ready,setReady]=useState(false);
  const [keys,setKeys]=useState<InkKey[]>([]), [points,setPoints]=useState<Point[]>([]);
  const [mask,setMask]=useState(true), [text,setText]=useState("");
  const [face,setFace]=useState<PaperInk["face"]>("楷体");
  const [size,setSize]=useState(54), [x,setX]=useState(28), [y,setY]=useState(42);
  const [page,setPage]=useState(true), [reveal,setReveal]=useState(100);
  const [extra,setExtra]=useState(0);
  const [glass,setGlass]=useState(false), [signed,setSigned]=useState("");
  const [tone,setTone]=useState<GlassSign["tone"]>("frost");
  const [strength,setStrength]=useState(60);
  const [showSource,setShowSource]=useState(false);
  const [guides,setGuides]=useState(false);
  const [busy,setBusy]=useState(false), [message,setMessage]=useState("");
  const {width,height,count}=meta;
  const reply=captureWorkspaceReply();
  const texture=useMemo(()=>{
    if(!text.trim()) return null;
    const c=document.createElement("canvas"); c.width=512;c.height=256;
    const ctx=c.getContext("2d")!;
    ctx.font=size+'px "' + face + '", serif';
    ctx.textBaseline="top";
    const lines=text.split("\n");
    if(lines.some(l=>ctx.measureText(l).width+x>512) || y+lines.length*size*1.2>256) return null;
    lines.forEach((l,i)=>ctx.fillText(l,x,y+i*size*1.2));
    const data=ctx.getImageData(0,0,512,256).data;
    return Uint8Array.from({length:512*256},(_,i)=>Math.round(data[4*i+3]!*(glass?1:0.83)));
  },[text,size,face,x,y,glass]);
  const edgeAt=mask?8:4, needed=edgeAt+(page?2:0);
  const marking:InkKey={frame,corners:points.slice(0,4),mask:points.slice(4,edgeAt),reveal,
    page:page && points.length===needed ? [points[edgeAt]!,points[edgeAt+1]!] : undefined};
  const valid=points.length===needed && convex(marking.corners) && (!mask || convex(marking.mask)) &&
    (!marking.page || validEdge(marking.page));
  const reading=readingWindow(keys,count,text);
  const full=count-reading.frames, startFrame=keys[0]?.frame ?? full;
  const limit=keys.at(-1)?.frame===count-1 && reading.frames>=2 ?
    Math.max(0,Math.min(Math.floor((full-startFrame)*2/3),3*(reading.frames-1))) : 0;
  const gain=glass?0:Math.min(extra,limit);
  const readFrame=gain?full-gain:undefined;
  const sample=atFrame(keys,frame);
  const stop=useRef<AbortController|null>(null);
  useEffect(()=>()=>{stop.current?.abort();},[]);
  const [draft,setDraft]=useState<{signature:string;note:string;keys:InkKey[];texture:Uint8Array}>();
  const signature=JSON.stringify([sha,keys,readFrame,face,size,x,y,text,mask,page,glass,tone,strength,shot?.updatedAt,shot?.visibleTextConstraint]);
  const original=glass && signed===signature;
  const reviewed = (!glass || original) && draft?.signature===signature && draft.keys===keys && draft.texture===texture;
  async function previewRange() {
    if (!texture || busy || !ready || points.length || keys.length<2) return;
    const task = new AbortController();
    stop.current=task;
    setBusy(true);setMessage("正在逐帧核对遮挡…");
    try {
      const issue = shot && inkTextIssue(shot, text);
      if (issue) throw Error(glass ? issue.replace("纸面叠字","玻璃店标") : issue);
      const timeline = inkTimeline(keys,count,readFrame);
      const samples = new Map<number,InkSample>();
      for (const n of new Set(timeline)) {
        const key = atFrame(keys,n);
        if (!key) continue;
        await new Promise<void>(resolve=>setTimeout(resolve,0));
        if (task.signal.aborted) return;
        const measure = {occluded:false,visible:false};
        inkFrame(key,texture,width,height,measure,glass?1:0);
        samples.set(n,measure);
      }
      if (![...samples.values()].some(s=>s.visible)) throw Error("所选时间内没有可见文字，请重新标记。");
      const reading = inkReading(keys,timeline,text,samples);
      const requiredText=shot && quotedReading(shot);
      const target=Math.max(reading.targetSec,requiredText?readingTarget(requiredText):0);
      const range=shot && reading.clearTicks ? readingInterval(shot,count,target,reading.clearTicks) : null;
      const note=range ? " 裁后按当前倍速连续无遮挡 " + range.clear + "/" + range.required + " 帧。" +
        (range.missing ? "差 " + range.missing + " 帧，仅可作对照。": "仍要人工核对字形和阅读。") : "";
      setDraft({signature,keys,texture,note:describeInkReading(reading,glass)+note});
      setMessage("");
    } catch (err) { setMessage(err instanceof Error ? err.message : "无法完成遮挡预览。"); }
    finally { setBusy(false); stop.current=null; }
  }
  const preview=useMemo(()=>{
    const k=atFrame(keys,frame);
    if(!texture || !k || !width) return null;
    try { return inkFrame(k,texture,width,height,undefined,glass?1:0); } catch { return null; }
  },[keys,frame,texture,width,height,glass]);
  useEffect(()=>{
    const ctx=canvas.current?.getContext("2d");
    if(!ctx || !width) return;
    ctx.clearRect(0,0,width,height);
    if(!ready || (glass && showSource)) return;
    if(preview && !points.length){
      const img=ctx.createImageData(width,height);
      if (glass && tone==="frost") img.data.fill(255);
      preview.forEach((a,i)=>{img.data[i*4+3]=glass?Math.round(a*strength/100):a;});
      ctx.putImageData(img,0,0);
    }
    const draw=(list:Point[],color:string)=>{
      ctx.strokeStyle=color; ctx.fillStyle=color;
      ctx.lineWidth=Math.max(1,width/600);
      ctx.beginPath();
      list.forEach(([u,v],i)=>{
        if(i)ctx.lineTo(u*width,v*height); else ctx.moveTo(u*width,v*height);
        ctx.fillRect(u*width-2,v*height-2,4,4);
      });
      if(list.length===4)ctx.closePath();
      ctx.stroke();
    };
    if(points.length || !preview || guides){
      draw(points.length?marking.corners:sample?.corners??[],"#00ddbb");
      draw(points.length?marking.mask:sample?.mask??[],"#ff7755");
      draw(points.length?points.slice(edgeAt):sample?.page??[],"#ffc744");
    }
  },[width,height,points,edgeAt,sample,preview,ready,guides,marking.corners,marking.mask,glass,tone,strength,showSource]);

  function seek(n:number) {
    if(!video.current || n<first || n>=count || n===frame) return;
    setPoints([]);setReveal(Math.round(atFrame(keys,n)?.reveal??100));setFrame(n);setReady(false);video.current.currentTime=(n+.25)/24;
  }
  async function submit(){
    if(glass && (!original || !shot || showSource)) return;
    if(!reviewed || !texture || !preview?.some(a=>a>0) || !ready || points.length || busy || keys.length<2) return;
    setBusy(true);setMessage("");
    try{
      let binary="";
      for(let i=0;i<texture.length;i+=4096)binary+=String.fromCharCode(...texture.subarray(i,i+4096));
      const paperInk=PaperInkSchema.parse({...meta,episodeId,takeId,sha,protection,keys,readFrame,face,size,x,y,text,alpha:btoa(binary),
        ...(glass ? {glass:{tone,strength,originalMark:original,shotRevision:shot?.updatedAt}} : {})});
      if(!await flushPendingSaves() || !reply.active() || !video.current ||
        useStudioStore.getState().activeShotId!==shotId || useStudioStore.getState().activeEpisodeId!==episodeId) throw Error("请先保存当前镜头，或重新打开候选。");
      const result=await getDesktopClient().retakeVideoSegment({projectId,shotId,paperInk,
        inSec:keys[0]!.frame/24,outSec:(keys[keys.length-1]!.frame+1)/24});
      if(!reply.active() || !video.current || useStudioStore.getState().activeShotId!==shotId ||
        useStudioStore.getState().activeEpisodeId!==episodeId)return;
      if(result.ok && result.workspace)reply.apply(result.workspace);
      setMessage(result.message);
      if(result.ok){setKeys([]);setSigned("");}
    }catch(err){ setMessage(err instanceof Error?err.message:"合成失败"); }
    finally{setBusy(false);}
  }

  return <fieldset disabled={busy} className="space-y-2 mt-2 [&_button]:rounded [&_button]:border [&_button]:p-1 [&_button:disabled]:opacity-40">
    <div className="flex flex-wrap gap-2">
      <button type="button" aria-pressed={!glass} className={!glass?"btn-primary":""}
        disabled={glass && (!!keys.length || !!points.length)} onClick={()=>{setGlass(false);setSigned("");setShowSource(false);}}>纸面叠字</button>
      <button type="button" aria-pressed={glass} data-testid="glass-mode" className={glass?"btn-primary":""}
        disabled={!glass && (!!keys.length || !!points.length)} onClick={()=>{
          if(glass)return;
          setGlass(true);setMask(true);setPage(true);setReveal(100);setExtra(0);setMessage("");
        }}>玻璃店标</button>
    </div>
    {glass && <div className="space-y-1" data-testid="glass-options">
      <p>只在原画面叠印原创文字店标。手动跟随同一扇门标出关键帧，门扇转动快或袖口经过时多补几帧。
        不自动识别透视，不改机位或速度。玻璃折射、灯光和反射来自原片，不重新计算。</p>
      <label>店标明暗 <select value={tone} className="bg-[var(--bg-inset)]"
          onChange={e=>setTone(e.target.value as GlassSign["tone"])}>
        <option value="frost">浅色磨砂</option><option value="charcoal">深色贴字</option>
      </select></label>
      <label>叠印强度 {strength}% <input type="range" min={20} max={75} value={strength}
        onChange={e=>setStrength(+e.target.value)}/></label>
      <label className="block"><input type="checkbox" checked={showSource} disabled={!!points.length}
        onChange={e=>setShowSource(e.target.checked)}/> 暂看原片（隐藏标记并暂停编辑画框）</label>
      <p>预览近似显示明暗关系。合成只改字形处的亮度，保留底片色度，极暗与高光处的字会变淡。请回看候选确认。</p>
    </div>}
    <p>仅支持从零开始的 24 帧/秒、方形像素、无旋转的 YUV420P 源片。底片 {protection.sourceTakeId}，前 {first} 帧受保护。至少保存两个关键帧，区间内逐帧插值，区间外无字。切帧前请保存标记。</p>
    <div className="relative mx-auto" style={{isolation:"isolate",width:width?Math.min(560,440*width/height):240,maxWidth:"100%"}}>
      <video className="block w-full" muted playsInline preload="auto" ref={video} src={src}
        onError={()=>setMessage("源片无法播放。")}
        onLoadedMetadata={e=>{
          const v=e.currentTarget,n=protection.count;
          if(!Number.isFinite(v.duration)||Math.abs(v.duration-n/24)>0.06){setMessage("视频时长与保护记录不符，未开放标记。");return;}
          if(!Number.isFinite(n)||n<3||n>240||!v.videoWidth||!v.videoHeight||Math.max(v.videoWidth,v.videoHeight)>1920||
            v.videoWidth*v.videoHeight*n>124416000){setMessage("仅支持 10 秒内、最长边 1920、总计不超过 1.24 亿像素的短片。");return;}
          if(n-first<2){setMessage("保留前段后不足两个可标记帧。");return;}
          setMeta({width:v.videoWidth,height:v.videoHeight,count:n});
          const start=Math.max(first,Math.floor(n*.6));setFrame(start);v.currentTime=(start+.25)/24;
        }}
        onSeeked={e=>setReady(Math.floor(e.currentTarget.currentTime*24)===frame)}/>
      <canvas style={{mixBlendMode:glass && !points.length && !!preview?"overlay":"normal"}}
        data-testid="paper-plane" className="absolute inset-0 w-full h-full cursor-crosshair" width={width} height={height} ref={canvas}
        onClick={e=>{
          if(!ready || busy || showSource || points.length>=needed)return;
          const r=e.currentTarget.getBoundingClientRect();
          setPoints([...points,[(e.clientX-r.left)/r.width,(e.clientY-r.top)/r.height]]);
        }}/>
    </div>
    {count>0 && <>
      <div className="flex items-center gap-2">
        <button type="button" disabled={!!points.length || frame<=first} onClick={()=>seek(frame-1)}>上一帧</button>
        <input aria-label={glass?"店标源片帧":"纸面源片帧"} type="range" className="flex-1" min={first} max={count-1} disabled={!!points.length} value={frame} onChange={e=>seek(+e.target.value)}/>
        <button type="button" disabled={!!points.length || frame>=count-1} onClick={()=>seek(frame+1)}>下一帧</button>
        第 {frame} 帧（从零计） · {(frame/24).toFixed(3)} 秒
      </div>
      {glass ? <p>先标同一店标区域四角，再标前景袖口四角，最后从上到下点右门框两点。
        袖口尚未入画时，将遮挡框放在店标区外靠近入画方向的位置。框内与门框右侧不落字，边缘向外保护 1 像素。</p> : <>
      <label><input type="checkbox" checked={mask} disabled={!!keys.length || !!points.length} onChange={e=>setMask(e.target.checked)}/> 手指遮挡区</label>
      <label><input type="checkbox" checked={page} disabled={!!keys.length || !!points.length} onChange={e=>setPage(e.target.checked)}/> 右侧书页遮挡</label>
      <label>可见字幅 {reveal}% <input aria-label="可见字幅" type="range" min={0} max={100} value={reveal} onChange={e=>setReveal(+e.target.value)}/></label>
      <p>标出当前能看到的信纸四角。向左抽出时逐帧增加可见字幅，字从左侧随纸露出。右侧书页沿边线裁字。修改后请保存本帧。</p></>}
      <label><input type="checkbox" checked={guides} onChange={e=>setGuides(e.target.checked)}/> 显示插值轮廓</label>
      <p>依次点击左上、右上、右下、左下。{points.length===needed?(valid?"可以保存当前帧。":"四角顺序错误或面积过小。"):
        points.length>=edgeAt ? (glass?"右门框 · ":"右侧压页边线 · ")+(points.length===edgeAt?"上端":"下端") :
        (points.length<4?(glass?"店标区域":"信纸"):(glass?"前景袖口":"前景遮挡"))+" · "+["左上","右上","右下","左下"][points.length%4]}</p>
      <div className="flex gap-2 flex-wrap">
        <button type="button" disabled={!sample || showSource || !!points.length} onClick={()=>{if(sample)setPoints([...sample.corners,...sample.mask,...(sample.page??[])]);}}>复制当前轮廓到标记</button>
        <button type="button" onClick={()=>setPoints(points.slice(0,-1))}>撤回一点</button>
        <button type="button" onClick={()=>setPoints([])}>清空未存点</button>
        <button type="button" disabled={!ready || !valid || (keys.length>=48 && !keys.some(k=>k.frame===frame))}
          onClick={()=>{setKeys([...keys.filter(k=>k.frame!==frame),marking].sort((a,b)=>a.frame-b.frame));setPoints([]);}}>保存或替换本帧</button>
        {keys.map(k=><button type="button" disabled={!!points.length} key={k.frame} onClick={()=>seek(k.frame)}>帧 {k.frame}</button>)}
        <button type="button" disabled={!keys.some(k=>k.frame===frame)} onClick={()=>setKeys(keys.filter(k=>k.frame!==frame))}>移除本帧</button>
      </div>
      <textarea rows={2} maxLength={80} placeholder={glass?"输入原创店标文字":"输入纸面文字"} className="w-full bg-transparent border"
        value={text} onChange={e=>{setText(e.target.value);setSigned("");}}/>
      {glass && <label className="block"><input type="checkbox" checked={original} disabled={!text.trim() || keys.length<2 || !!points.length || showSource}
        onChange={e=>setSigned(e.target.checked ? signature : "")}/> 已核对原创店标、门扇透视和袖口运动，未沿用他人标识</label>}
      <select aria-label="字形" className="bg-[var(--bg-inset)]" value={face} onChange={e=>setFace(e.target.value as PaperInk["face"])}>
        {["楷体","宋体","微软雅黑"].map(f=><option key={f}>{f}</option>)}
      </select>
      {([["字号",size,setSize,12,128],["横偏移",x,setX,0,500],["纵偏移",y,setY,0,244]] as const).map(([label,n,set,min,max])=>
        <label key={label}>{label} {n}<input type="range" value={n} min={min} max={max} onChange={e=>set(+e.target.value)}/></label>)}
      {text.trim() && count-first < framesToRead(reading.target) && <p className="text-amber-400">
        原速可写 {count-first} 帧，至少需 {framesToRead(reading.target)} 帧，差 {framesToRead(reading.target)-(count-first)} 帧。仍可另作对照候选，不能按当前原速直接交付。
      </p>}
      {!glass && keys.length>=2 && <div className="space-y-1">
        <p>当前源帧已存字幅 {Math.round(sample?.reveal??0)}%。按 1× 估算，末段完整展开 {((reading.frames+gain)/24).toFixed(2)} 秒，参考阅读时间 {reading.target.toFixed(1)} 秒。遮挡与实际可读性请回放核对。</p>
        {limit>0 && <label>镜内留读 · 多留 {gain} 帧
          <input aria-label="镜内留读" type="range" min={0} max={limit} value={gain} onChange={e=>setExtra(+e.target.value)}/>
          {gain>0 && <span>从第 {startFrame} 帧加快抽出，源帧 {full} 提前到第 {readFrame} 帧，放慢末段，片长和原声不变。标记窗口仍按源帧显示。</span>}
        </label>}
        {(reading.frames+gain)/24<reading.target && <p className="text-amber-400">阅读时间偏短。可在末尾保留两帧以上完整字幅并标到片尾，或复核保护范围和文字要求。定格未计入阅读证据。</p>}
      </div>}
      <p>{!texture?"请输入文字，超出区域请换行或缩小字号。":!preview?.some(a=>a>0)?"请定位到能看见文字的有效关键帧区间内预览。":"请逐帧检查文字和遮挡，确认后仅新增候选。"}</p>
      {reviewed && !points.length ? <div className="space-y-1" data-testid="paper-impact">
        <p>本机合成 1 条候选，无在线费用。保留第 0–{first-1} 帧。仅第 {startFrame}–{keys.at(-1)?.frame} 帧叠字
          {gain ? "并按上方映射变速" : "，不变速"}。片长 {(count/24).toFixed(3)} 秒，原选择、原声、字幕和邻镜不变。</p>
        <p>{draft?.note}</p>
        <p>确认后先在本机做一次不加字的空回贴，逐帧对照{gain ? "变速映射后的" : ""}源画面。像素不同就停止，不存候选。
          这项检查无法证明标点跟踪准确。{glass ? "请复看袖口、门框、高光和玻璃反射。" :
          "请复看指腹、压页、弯折与移动阴影。"}遮挡背后的内容不会自动补全。</p>
        <button type="button" data-testid="paper-confirm" disabled={!ready || showSource || !preview?.some(a=>a>0)} onClick={()=>void submit()}>
          {busy?"正在核对空回贴并本地合成…":"确认合成并加入候选"}
        </button>
        <button type="button" onClick={()=>{setDraft(undefined);setMessage("已取消合成，未新增候选。");}}>取消合成</button>
      </div> : <button type="button" data-testid="paper-preview"
        disabled={!ready || showSource || (glass && !original) || !preview?.some(a=>a>0) || !!points.length || keys.length<2} onClick={()=>void previewRange()}>
        预览影响与留读
      </button>}
    </>}
    <output className="block" role="status">{message}</output>
  </fieldset>;
}
