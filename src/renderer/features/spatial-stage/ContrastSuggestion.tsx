import { useEffect, useState } from "react";
import type { PagePoint as Point } from "@shared/spatial-calibration";

import {sampleFrame, suggestPage} from "./contact-corners";
import {inPicture} from "./contact-projection";
import {validPage} from "@shared/spatial-calibration";

// Local corner refinement near the last manual mark. No object/hand detector.
export function ContrastSuggestion({real,points,onPick}:{real:string;points:Point[];onPick:(p:Point)=>void}) {
  const [result,setResult]=useState<{input:Point[];pick?:Point}>();
  const [x,y]=points.at(-1) ?? [];
  if (x===undefined || y===undefined) return null;
  async function refine(u:number,v:number) {
    const image=new Image();
    image.src=real;
    await image.decode();
    const scale=Math.min(1,640/Math.max(image.width,image.height));
    const w=Math.round(image.width*scale),h=Math.round(image.height*scale);
    const canvas=document.createElement("canvas");
    canvas.width=w;canvas.height=h;
    const ctx=canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(image,0,0,w,h);
    const data=ctx.getImageData(0,0,w,h).data;
    const mono=(i:number,j:number)=>{
      const k=(i+j*w)*4;
      return (data[k]!+2*data[k+1]!+data[k+2]!)/4;
    };
    let best=0, pick:Point|undefined;
    for(let j=Math.max(3,Math.round(v*h)-8);j<=Math.min(h-4,Math.round(v*h)+8);j++)
      for(let i=Math.max(3,Math.round(u*w)-8);i<=Math.min(w-4,Math.round(u*w)+8);i++){
        let xx=0,yy=0,xy=0;
        for(let b=j-2;b<=j+2;b++)for(let a=i-2;a<=i+2;a++){
          const dx=mono(a+1,b)-mono(a-1,b),dy=mono(a,b+1)-mono(a,b-1);
          xx+=dx*dx; yy+=dy*dy; xy+=dx*dy;
        }
        const response=(xx+yy-Math.hypot(xx-yy,2*xy))/(1+Math.hypot(i-u*w,j-v*h)/4);
        if(response>Math.max(best,3000)){best=response; pick=[(i+0.5)/w,(j+0.5)/h];}
      }
    setResult({input:points,pick});
  }
  const pick=result?.input===points ? result.pick : undefined;
  return <div className="space-x-1">
    <button type="button" onClick={()=>void refine(x,y).catch(()=>setResult({input:points}))}>本机建议靠近上一点的高对比角</button>
    {pick ? <button type="button" className="text-teal-400" onClick={()=>onPick(pick)}>
      替换上一点为 {(pick[0]*100).toFixed(1)}%, {(pick[1]*100).toFixed(1)}%
    </button> : result?.input===points ? "附近无可靠角点" : null}
    <span>仅依据亮度，可能命中文字，未识别手指或夹层。</span>
  </div>;
}

export function PageSuggestion({real,page,mirrored,onPick}:{
  real:string; page?:Point[]; mirrored:boolean; onPick:(target:Point[],stage:Point[])=>void;
}) {
  const [suggestion,setSuggestion]=useState<ReturnType<typeof suggestPage>>();
  useEffect(()=>{
    let live=true;
    const image=new Image();
    image.src=real;
    void image.decode().then(()=>{
      if(!live)return;
      const s=Math.min(1,288/Math.max(image.width,image.height));
      setSuggestion(suggestPage(sampleFrame(image,Math.round(image.width*s),Math.round(image.height*s))));
    }).catch(()=>{if(live)setSuggestion(null);});
    return ()=>{live=false;};
  },[real]);
  if(suggestion===undefined) return <p>正在本机查找连续页边…</p>;
  if(!suggestion) return <p>未找到四条可靠页边。请手标或换一帧。</p>;
  const stage=page && validPage(page) && page.every(inPicture) ? page : [];
  return <div data-testid="contact-page-suggestion" className="space-y-1">
    <p>建议页框 · 四边亮度支持率 {Math.round(suggestion.quality*100)}%。请确认是{mirrored?"左":"右"}侧压纸的书页，矩形道具也可能被框选。</p>
    <div className="relative mx-auto w-1/2">
      <img className="block w-full" alt="本机建议的书页范围" src={real}/>
      <svg className="pointer-events-none absolute inset-0 h-full w-full" viewBox="0 0 1 1" preserveAspectRatio="none">
        <polygon points={suggestion.page.map(p=>p.join(",")).join(" ")} fill="none" stroke="#f59e0b" strokeWidth={2} vectorEffect="non-scaling-stroke"/>
      </svg>
    </div>
    <button type="button" className="text-teal-400" onClick={()=>onPick(suggestion.page,stage)}>
      {stage.length?"试叠建议页框和三维压页":"试用建议页框后手标三维页角"}
    </button>
    <span> · 未保存，可重标</span>
  </div>;
}
