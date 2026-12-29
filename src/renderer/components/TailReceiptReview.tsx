import { useRef, useState } from "react";
import type { TailReceipt } from "@shared/types/external-pack";

export function TailReceiptReview({ receipt,approve }: { receipt: TailReceipt; approve?:()=>void }) {
  const [loaded, setLoaded] = useState(0);
  const [checked,setChecked]=useState(false);
  const rect=receipt.protectedRect;
  const images=useRef<Array<HTMLImageElement|null>>([]);
  const [review,setReview]=useState<{ok:boolean;text:string}>();
  function inspect() {
    const [a,b]=images.current;
    if (!a?.naturalWidth || !b?.naturalWidth || !a.complete || !b.complete) return;
    setReview(compareFrames(a,b,rect));
  }
  const [status, setStatus] = useState("");
  return <section className="space-y-2 rounded-lg bg-[var(--bg-inset)] p-3" data-testid="tail-receipt">
    <strong>末两拍 · 将保留 v{receipt.version} 的前 {receipt.lockedFrames} 帧 · 网页选 {receipt.flowSec} 秒</strong>
    <div className="grid grid-cols-2 gap-3 text-center">
      {[receipt.firstImage, receipt.lastImage].map((src, i) => <figure key={i}>
        <div className="relative">
        <img ref={node=>{images.current[i]=node;}} src={src} className="block w-full" alt={i ? "目标尾帧" : "续接首帧"}
          onLoad={e => { if (e.currentTarget.naturalWidth) {setLoaded(n => n | (1 << i));inspect();} }}
          onError={() => {setLoaded(0);setStatus("图片无法显示，请重新核对导出文件。");}} />
        {rect && <div className="absolute border border-fuchsia-400" style={{left:rect[0][0]*100+"%",top:rect[0][1]*100+"%",
          width:(rect[1][0]-rect[0][0])*100+"%",height:(rect[1][1]-rect[0][1])*100+"%"}}/>}
        </div>
        <figcaption>{i ? "03 · 结束" : "02 · 开始"}</figcaption>
      </figure>)}
    </div>
    <p>{receipt.contact
      ? "已把局部预演位移 " + receipt.contact.distanceCm + " 厘米和末态露出比例写入文字。"
      : "没有可核对的预演位移，本包仅使用末两拍文字和首尾图。"}未附 3D 视频。</p>
    <pre className="whitespace-pre-wrap break-words text-xs">{receipt.prompt}</pre>
    <p>{receipt.cut} {receipt.calibration}</p>
    {rect && <p>紫框为原图保护区，仅作对照，不随图导出。核对两图此区域是否变化。</p>}
    <p className={review?.ok?"":"text-amber-400"}>{review?.text}</p>
    {receipt.reviewId ? <>
      <label className="block"><input type="checkbox" checked={checked} disabled={loaded!==3 || !review?.ok}
        onChange={e=>setChecked(e.target.checked)}/> 已逐图核对同机位、手和纸的位置、压边、保护区、时窗与末段原文</label>
      <button type="button" className="btn-secondary" data-testid="export-flow-tail"
        disabled={!checked || loaded!==3 || !approve || !review?.ok} onClick={approve}>确认并导出末两拍</button>
    </> : <button type="button" disabled={loaded !== 3} className="btn-secondary" onClick={async () => {
      try {
        await navigator.clipboard.writeText(receipt.prompt);
        setStatus("已复制末段原文。请核对开始、结束两槽和点数。");
      } catch { setStatus("复制失败，请打开包内的提示词文件。"); }
    }}>复制末段原文</button>}
    <span role="status" className="ml-2">{status}</span>
  </section>;
}


// Compare decoded rows in strips. Coordinates refer to the original frame, never a CSS thumbnail.
function compareFrames(a:HTMLImageElement,b:HTMLImageElement,rect:TailReceipt["protectedRect"]) {
  if (a.naturalWidth!==b.naturalWidth || a.naturalHeight!==b.naturalHeight)
    return {ok:!rect,text:rect?"原图保护区需要尺寸完全相同的两张图。":"尺寸不同，无法逐像素核对，请检查构图。"};
  try {
    const w=a.naturalWidth,h=a.naturalHeight;
    const canvas=document.createElement("canvas");
    canvas.width=w;canvas.height=48;
    const ctx=canvas.getContext("2d",{willReadFrequently:true});
    if (!ctx) throw Error();
    let changed=0,protectedChange=0;
    const x0=rect?Math.floor(w*rect[0][0]):0,y0=rect?Math.floor(h*rect[0][1]):0;
    const x1=rect?Math.ceil(w*rect[1][0]):0,y1=rect?Math.ceil(h*rect[1][1]):0;
    for(let y=0;y<h;y+=48) {
      const rows=Math.min(48,h-y);
      const pixels=(image:HTMLImageElement)=>{
        ctx.clearRect(0,0,w,rows);
        ctx.drawImage(image,0,y,w,rows,0,0,w,rows);
        return new Uint32Array(ctx.getImageData(0,0,w,rows).data.buffer);
      };
      const before=pixels(a),after=pixels(b);
      for(let n=0;n<before.length;n++) if(before[n]!==after[n]) {
        changed++;
        const row=y+Math.floor(n/w);
        if(rect && row>=y0 && row<y1 && n%w>=x0 && n%w<x1) protectedChange++;
      }
    }
    if (!changed) return {ok:false,text:"解码后首尾图相同，请更换目标图。"};
    if (protectedChange) return {ok:false,text:"目标图在紫框内改变了 "+protectedChange+" 个像素。请修正目标图或重新标定。"};
    return {ok:true,text:(rect?"两图紫框内解码像素一致。":"")+ "全图变化 "+changed+" 个像素，动作与机位仍须看片核对。"};
  }catch{return {ok:false,text:"无法解码两图供逐像素复核，请检查尺寸和图像格式。"};}
}
