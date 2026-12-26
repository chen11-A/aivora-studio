import { useEffect, useRef, useState } from "react";
import { joinDelta, type JoinProbe } from "@shared/hybrid-join";

function Swatch({probe, index}: {probe: JoinProbe; index: number}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const ctx = ref.current?.getContext("2d"), frame = probe.frames[index];
    if (!frame || !ctx) return;
    const img = ctx.createImageData(probe.width, probe.height);
    for (let i=0; i < frame.rgb.length/3; i++) {
      img.data.set([frame.rgb[i*3]!,frame.rgb[i*3+1]!,frame.rgb[i*3+2]!,255], i*4);
    }
    ctx.putImageData(img,0,0);
  }, [probe,index]);
  return <canvas ref={ref} width={probe.width} height={probe.height} className="w-full" />;
}

export function HybridJoinReview({probe, video}: {probe: JoinProbe; video: () => HTMLVideoElement | null}) {
  const [zone,setZone] = useState(-1);
  const [contact,setContact] = useState<number>();
  const [sound,setSound] = useState<number>();
  const {frames,width,height,clock} = probe;
  const diff = (i: number) => joinDelta(frames[i]!.rgb, frames[i+1]!.rgb,width,height,zone);
  const atCut = diff(1);
  const jump = (s: number) => {
    const v = video();
    if (!v || v.readyState < 1) return;
    v.pause();
    v.currentTime = Math.max(0,Math.min(v.duration,s));
  };
  const mark = (put: (n:number) => void) => {
    const v = video();
    if (v && v.readyState >= 2 && !v.seeking) { v.pause(); put(Math.round(v.currentTime*30)); }
  };
  const near = probe.sound?.map((db,i) => ({db,i}))
    .filter(s => Math.abs(s.i/30 - (contact === undefined ? clock.centerSec : contact/30)) <= .6)
    .sort((a,b) => b.db-a.db)[0];
  return <div className="space-y-2 border rounded p-2">
    <strong>接缝局部比较 · 试片时间</strong>
    <p>前段 → 转场前后 → 后段。点图定位，试片按每秒 30 帧取样，中心约 {clock.centerSec.toFixed(2)} 秒。</p>
    <div className="grid grid-cols-4 gap-1">
      {frames.map((f,i) => <button type="button" key={i} onClick={() => jump(f.at)}>
        <div className="relative"><Swatch probe={probe} index={i}/>
          {zone >= 0 && <span className="absolute border border-white" style={{
            width:"33.33%", height:"33.33%", left:(zone%3)*100/3+"%", top:Math.floor(zone/3)*100/3+"%",
          }}/>}</div>{f.at.toFixed(2)} 秒</button>)}
    </div>
    <label>光影对照区域 <select className="aivora-input" value={zone} onChange={e => setZone(Number(e.target.value))}>
      {["全幅","左上","中上","右上","左中","中心","右中","左下","中下","右下"].map((name,i) =>
        <option key={i} value={i-1}>{name}</option>)}
    </select></label>
    {atCut && <p>后帧减前帧，平均亮度差 {atCut.light} 级，红蓝差变化 {atCut.redBlue} 级。
      变化像素占比 {diff(0)?.changed}% → 切点 {atCut.changed}% → {diff(2)?.changed}%。
      请先看静物边线并核对色温、朝向和前景遮挡。不同构图或有意切光也会产生差值。</p>}
    <p>测声画间隔时，先暂停在可见的动作接触帧，再试听标记实际声响。响度峰可能来自对白或其他声音。</p>
    <div className="flex flex-wrap gap-2">
      <button type="button" className="btn-secondary" onClick={() => mark(setContact)}>标记接触{contact !== undefined && " " + contact + " 帧"}</button>
      {near && near.db > -70 ? <>
        <button type="button" className="btn-secondary" onClick={() => jump(near.i/30)}>附近响度峰 {near.i} 帧 · {near.db} dBFS</button>
        <button type="button" className="btn-secondary" onClick={() => mark(setSound)}>标记声响{sound !== undefined && " " + sound + " 帧"}</button>
      </> : <span>附近没有可辨的响度峰，需实听。</span>}
      <button type="button" onClick={() => { setSound(undefined); setContact(undefined); }}>清除本次标记</button>
    </div>
    {contact !== undefined && sound !== undefined && <p>相对接触帧，声音{sound === contact ? "同帧" :
      (sound > contact ? "晚 " : "早 ") + Math.abs(sound-contact) + " 帧（约 " + Math.round(Math.abs(sound-contact)*1000/30) + " 毫秒）"}。</p>}
    {probe.notes.map(n => <p key={n}>{n}</p>)}
    <p>本次标记仅供定位。核对身份、光影、空间、动作、运镜、节奏和原声，必要时回看完整混音。测量不签核。</p>
  </div>;
}
