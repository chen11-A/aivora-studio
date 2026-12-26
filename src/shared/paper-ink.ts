import { z } from "zod";

const point = z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]);
const key = z.object({
  frame: z.number().int().min(1).max(239),
  corners: z.array(point).length(4),
  mask: z.array(point).refine(p => !p.length || p.length === 4),
});
export const PaperInkSchema = z.object({
  episodeId: z.string().min(1), takeId: z.string().min(1), sha: z.string().regex(/^[a-f0-9]{64}$/),
  width: z.number().int().positive().max(1920), height: z.number().int().positive().max(1920),
  count: z.number().int().min(3).max(240),
  keys: z.array(key).min(2).max(48),
  text: z.string().min(1).max(80).refine(s => !!s.trim()),
  face: z.enum(["楷体", "宋体", "微软雅黑"]),
  size: z.number().int().min(12).max(128),
  x: z.number().int().min(0).max(500), y: z.number().int().min(0).max(244),
  alpha: z.string().length(174764),
});
export type PaperInk = z.infer<typeof PaperInkSchema>;
export type InkKey = PaperInk["keys"][number];
export type Point = InkKey["corners"][number];

export function convex(p: Point[]) {
  return p.length === 4 && p.every(([x,y],i) => {
    const [u,v] = p[(i+1)%4]!, [s,t] = p[(i+2)%4]!;
    return (u-x)*(t-y)-(v-y)*(s-x) > 0.00002;
  });
}

export function atFrame(keys: InkKey[], frame: number): InkKey | null {
  const i = keys.findIndex(k => k.frame >= frame);
  if (i < 0) return null;
  const b = keys[i]!;
  if (b.frame === frame) return b;
  if (!i) return null;
  const a = keys[i-1]!, t = (frame-a.frame)/(b.frame-a.frame);
  if (a.mask.length !== b.mask.length) throw Error("各关键帧请使用相同数量的遮挡点。");
  const mix = (p: Point[], q: Point[]) => p.map(([x,y],j): Point =>
    [x+(q[j]![0]-x)*t, y+(q[j]![1]-y)*t]);
  return { frame, corners: mix(a.corners,b.corners), mask: mix(a.mask,b.mask) };
}

// Inverse of the four-point projection used by ContactFrameComparison.
export function inkFrame(k: InkKey, texture: Uint8Array, width: number, height: number) {
  if (!convex(k.corners) || (k.mask.length && !convex(k.mask))) throw Error("四角或遮挡发生翻折，请顺时针重新标记。");
  const rows = k.corners.flatMap(([x,y], j) => {
    const u = Number(j===1 || j===2), v = Number(j>=2);
    return [[x,y,1,0,0,0,-u*x,-u*y,u], [0,0,0,x,y,1,-v*x,-v*y,v]];
  });
  for (let j=0;j<8;j++) {
    let pivot=j;
    for (let t=j+1;t<8;t++) if (Math.abs(rows[t]![j]!) > Math.abs(rows[pivot]![j]!)) pivot=t;
    const div=rows[pivot]![j]!;
    if (Math.abs(div)<1e-9) throw Error("纸面角度过小，请重新标记。");
    [rows[j],rows[pivot]]=[rows[pivot]!,rows[j]!];
    const unit=rows[j]!.map(n=>n/div);
    rows[j]=unit;
    rows.forEach((row,r)=>{ if(r!==j) rows[r]=row.map((n,c)=>n-row[j]!*unit[c]!); });
  }
  const [a,b,c,d,e,f,g,h]=rows.map(r=>r[8]!) as [number,number,number,number,number,number,number,number];
  const out=new Uint8Array(width*height);
  const xs=k.corners.map(p=>p[0]*width), ys=k.corners.map(p=>p[1]*height);
  const right=Math.max(...xs), bottom=Math.max(...ys);
  for(let j=Math.floor(Math.min(...ys));j<bottom;j++) for(let i=Math.floor(Math.min(...xs));i<right;i++){
    const x=(i+.5)/width, y=(j+.5)/height, w=g*x+h*y+1;
    const u=(a*x+b*y+c)/w, v=(d*x+e*y+f)/w;
    if(!(u>=0 && v>=0 && u<1 && v<1)) continue;
    if(k.mask.length && k.mask.every(([px,py],n)=>{
      const [qx,qy]=k.mask[(n+1)%4]!;
      return (qx-px)*(y-py)>=(qy-py)*(x-px);
    })) continue;
    out[j*width+i]=texture[Math.floor(v*256)*512+Math.floor(u*512)]!;
  }
  return out;
}

// Flow returns record the protected source interval in the take's persisted provenance.
export function firstInkFrame(providerInfo: string): number {
  const lock = /(?:^| · )保留 [a-f0-9]{64} 前 (\d+) 帧(?: · |$)/i.exec(providerInfo);
  return Math.max(1, Number(lock?.[1] ?? 1));
}
