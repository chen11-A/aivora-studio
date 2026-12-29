import { InkProtectionSchema, type InkProtection } from "./paper-protection";
import { readingTarget } from "./reading-plan";
import { z } from "zod";
import { GlassSignSchema } from "./glass-sign";

const point = z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]);
const key = z.object({
  frame: z.number().int().min(1).max(239),
  corners: z.array(point).length(4),
  // Fraction of the laid-out sheet inside the marked quadrilateral. Never squeeze all glyphs into a sliver.
  reveal: z.number().min(0).max(100).optional(),
  page: z.tuple([point,point]).optional(),
  mask: z.array(point).refine(p => !p.length || p.length === 4),
});
export const PaperInkSchema = z.object({
  episodeId: z.string().min(1), takeId: z.string().min(1), sha: z.string().regex(/^[a-f0-9]{64}$/),
  width: z.number().int().positive().max(1920), height: z.number().int().positive().max(1920),
  count: z.number().int().min(3).max(240),
  protection: InkProtectionSchema,
  keys: z.array(key).min(2).max(48),
  readFrame: z.number().int().min(1).max(239).optional(),
  text: z.string().min(1).max(80).refine(s => !!s.trim()),
  face: z.enum(["楷体", "宋体", "微软雅黑"]),
  size: z.number().int().min(12).max(128),
  x: z.number().int().min(0).max(500), y: z.number().int().min(0).max(244),
  alpha: z.string().length(174764),
  glass: GlassSignSchema.optional(),
}).refine(p => !p.glass || (p.readFrame === undefined && p.keys.every(k =>
  k.mask.length === 4 && k.page && (k.reveal ?? 100) === 100)),
  "玻璃店标需逐处标记袖口与右门框，不允许重排帧或截短字幅。");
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
  if (!!a.page !== !!b.page) throw Error("请为每一帧标记同一侧压页边线。");
  const reveal = (a.reveal ?? 100)*(1-t)+(b.reveal ?? 100)*t;
  const page = a.page && b.page ? mix(a.page,b.page) as [Point,Point] : undefined;
  return { frame, corners: mix(a.corners,b.corners), mask: mix(a.mask,b.mask), reveal, page };
}

// Inverse of the four-point projection used by ContactFrameComparison.
export type InkSample = { occluded: boolean; visible: boolean };
export function inkFrame(k: InkKey, texture: Uint8Array, width: number, height: number, check?: InkSample, guardPixels = 0) {
  if (!convex(k.corners) || (k.mask.length && !convex(k.mask))) throw Error("四角或遮挡发生翻折，请顺时针重新标记。");
  const fraction=(k.reveal ?? 100)/100;
  if(k.page && !validEdge(k.page)) throw Error(guardPixels?"右门框必须从上到下，且不能重合。":"压页边线必须从上到下，且不能重合。");
  const rows = k.corners.flatMap(([x,y], j) => {
    const u = Number(j===1 || j===2), v = Number(j>=2);
    return [[x,y,1,0,0,0,-u*x,-u*y,u], [0,0,0,x,y,1,-v*x,-v*y,v]];
  });
  for (let j=0;j<8;j++) {
    let pivot=j;
    for (let t=j+1;t<8;t++) if (Math.abs(rows[t]![j]!) > Math.abs(rows[pivot]![j]!)) pivot=t;
    const div=rows[pivot]![j]!;
    if (Math.abs(div)<1e-9) throw Error(guardPixels?"门扇角度过小，请重新标记。":"纸面角度过小，请重新标记。");
    [rows[j],rows[pivot]]=[rows[pivot]!,rows[j]!];
    const unit=rows[j]!.map(n=>n/div);
    rows[j]=unit;
    rows.forEach((row,r)=>{ if(r!==j) rows[r]=row.map((n,c)=>n-row[j]!*unit[c]!); });
  }
  const [a,b,c,d,e,f,g,h]=rows.map(r=>r[8]!) as [number,number,number,number,number,number,number,number];
  const out=new Uint8Array(width*height);
  if(!fraction) return out;
  const xs=k.corners.map(p=>p[0]*width), ys=k.corners.map(p=>p[1]*height);
  const right=Math.max(...xs), bottom=Math.max(...ys);
  const margin = ([x,y]:Point,[u,v]:Point) => guardPixels * Math.hypot((v-y)/width,(u-x)/height);
  const jamb = k.page && guardPixels ? margin(...k.page) : 0;
  const edge = guardPixels ? k.mask.map((p,i)=>margin(p,k.mask[(i+1)%4]!)) : null;
  for(let j=Math.floor(Math.min(...ys));j<bottom;j++) for(let i=Math.floor(Math.min(...xs));i<right;i++){
    const x=(i+.5)/width, y=(j+.5)/height;
    let hidden=false;
    if(k.page) {
      const [[x0,y0],[x1,y1]]=k.page;
      if((x-x0)*(y1-y0)>=(y-y0)*(x1-x0)-jamb) hidden=true;
    }
    if(k.mask.length && k.mask.every(([px,py],n)=>{
      const [qx,qy]=k.mask[(n+1)%4]!;
      return (qx-px)*(y-py)>=(qy-py)*(x-px)-(edge?.[n] ?? 0);
    })) hidden=true;
    if (hidden && (!check || check.occluded)) continue;
    // Integrate the glyph over the pixel footprint so thin strokes survive moving subpixel boundaries.
    let alpha=0;
    for(let dy=-1;dy<=1;dy++) for(let dx=-1;dx<=1;dx++){
      const xx=x+dx/(3*width), yy=y+dy/(3*height), w=g*xx+h*yy+1;
      const u=(a*xx+b*yy+c)/w, v=(d*xx+e*yy+f)/w;
      if(u>=0 && v>=0 && u<1 && v<1)
        alpha+=texture[Math.floor(v*256)*512+Math.floor(u*fraction*512)]!;
    }
    const opacity = Math.round(alpha/9);
    if (check && opacity > 0) {
      if (hidden) check.occluded = true;
      else check.visible = true;
    }
    if (!hidden) out[j*width+i]=opacity;
  }
  return out;
}

export function validEdge([[,top],[,bottom]]:[Point,Point]) {
  return bottom-top>0.01;
}

// Estimate only the uninterrupted fully extended interval. Occlusion and reading speed still require playback.
export function readingWindow(keys:InkKey[],count:number,text:string) {
  const end=keys.at(-1)?.frame ?? -1;
  let frames=0;
  for(let n=end;n>=0;n--){
    const k=atFrame(keys,n);
    if(!k || (k.reveal ?? 100)<99.999) break;
    frames++;
  }
  const target=readingTarget(text);
  const hold=frames && end===count-1 ? Math.min(3,Math.ceil(Math.max(0,target-frames/24)*10)/10) : 0;
  return {frames,target,hold};
}

// Output index -> source index. Keep the first marked frame and both endpoints, preserving audio timestamps.
export function inkTimeline(keys: InkKey[],count:number,readFrame?:number) {
  const map=Array.from({length:count},(_,i)=>i);
  if(readFrame===undefined) return map;
  const start=keys[0]!.frame, end=count-1;
  const full=count-readingWindow(keys,count,"").frames;
  if(keys.at(-1)?.frame!==end || full>=end || readFrame>=full ||
     !Number.isInteger(readFrame) || readFrame-start<Math.ceil((full-start)/3) || readFrame<=start ||
     end-readFrame>4*(end-full)) throw Error("请用末帧结束标记，并保留足够抽取和停留帧。");
  for(let i=start;i<=end;i++){
    map[i]=i<readFrame ? start+Math.round((i-start)*(full-start)/(readFrame-start))
      : full+Math.round((i-readFrame)*(end-full)/(end-readFrame));
  }
  return map;
}

// Evaluate only retained output ticks. Geometry and marks do not establish
// readability, contrast, motion blur, glyph identity or human comprehension.
export function inkReading(keys: InkKey[], timeline: number[], text: string, samples: Map<number, InkSample>) {
  const both = keys.every(k => k.page && k.mask.length === 4);
  let clearTicks = "";
  let open = 0, clear = 0, openFrames = 0, clearFrames = 0;
  for (const n of timeline) {
    const k = atFrame(keys, n), s = samples.get(n);
    const full = !!k && (k.reveal ?? 100) >= 99.999;
    open = full ? open + 1 : 0;
    clear = full && s?.visible && !s.occluded ? clear + 1 : 0;
    openFrames = Math.max(openFrames, open);
    clearTicks += clear ? "1" : "0";
    clearFrames = Math.max(clearFrames, clear);
  }
  return { openFrames, clearTicks: both ? clearTicks : undefined, clearFrames: both ? clearFrames : null, targetSec: readingTarget(text) };
}

export function describeInkReading(reading: NonNullable<InkProtection["reading"]>, glass = false) {
  if (glass) return "按袖口与门框标记估算，原速连续无遮挡 " + ((reading.clearFrames ?? 0) / 24).toFixed(2) +
    " 秒，参考阅读时间 " + reading.targetSec.toFixed(1) + " 秒。请在成片中检查反光、字形和袖口边缘。";
  const clear = reading.clearFrames;
  return "按原速，完整展开 " + (reading.openFrames / 24).toFixed(2) + " 秒。" +
    (clear === null ? "缺少指腹或压页遮罩，遮挡未知，仅作对照。" :
      "按双遮罩估算，连续无遮挡 " + (clear / 24).toFixed(2) + " 秒。" +
      (clear / 24 < reading.targetSec ? "留读时间偏短。" : "")) +
    "参考阅读时间 " + reading.targetSec.toFixed(1) + " 秒。清晰度、落款与实际可读性请原速确认。";
}
