import { validPage, type PagePoint as Point } from "@shared/spatial-calibration";
import { inPicture } from "./contact-projection";

export type GreyFrame = { w:number; h:number; light:Uint8Array };
type Boundary = { slope:number; at:number; votes:number };
const clamp=(n:number,a:number,b:number)=>Math.max(a,Math.min(n,b));

export function sampleFrame(image:HTMLImageElement|HTMLVideoElement,w:number,h:number):GreyFrame {
  const canvas=document.createElement("canvas");
  canvas.width=w; canvas.height=h;
  const ctx=canvas.getContext("2d");
  if(!ctx) throw Error("本机无法读取图像。");
  ctx.drawImage(image,0,0,w,h);
  const pixels=ctx.getImageData(0,0,w,h).data;
  const light=new Uint8Array(w*h);
  for(let i=0;i<light.length;i++) light[i]=(pixels[4*i]!+2*pixels[4*i+1]!+pixels[4*i+2]!)/4;
  return {w,h,light};
}

const read=({light,w,h}:GreyFrame,x:number,y:number)=>
  light[clamp(Math.round(x),0,w-1)+clamp(Math.round(y),0,h-1)*w]!;

// Accumulate brightness transitions along sloping lines. Restrict tilt and require a long,
// continuous boundary. A cropped leaf must be marked by hand on another frame.
function lines(frame:GreyFrame, vertical:boolean) {
  const width=vertical ? frame.w:frame.h, height=vertical ? frame.h:frame.w;
  const value=(x:number,y:number)=>vertical?read(frame,x,y):read(frame,y,x);
  const edges:Point[]=[];
  for(let y=2;y<height-2;y++) for(let x=2;x<width-2;x++) {
    const strength=Math.abs(value(x-1,y)-value(x+1,y));
    if(strength>=32 && strength>Math.abs(value(x,y+1)-value(x,y-1))) edges.push([x,y]);
  }
  const peaks:Boundary[]=[];
  for(let angle=-16;angle<=16;angle++) {
    const slope=angle/32;
    const bins=new Uint16Array(width);
    for(const [x,y] of edges) {
      const bin=Math.round(x-slope*(y-height/2));
      if(bin>=0 && bin<width) bins[bin]=bins[bin]!+1;
    }
    for(let i=2;i<width-2;i++){
      const votes=bins[i-1]!+bins[i]!+bins[i+1]!;
      if(votes>=height*.32) peaks.push({slope,at:i-height*.5*slope,votes});
    }
  }
  const unique:Boundary[]=[];
  for(const line of peaks.sort((a,b)=>b.votes-a.votes)) {
    if(unique.every(x=>Math.abs(x.at-line.at+(x.slope-line.slope)*height/2)>width*.06)) unique.push(line);
    if(unique.length===8) break;
  }
  return unique.sort((a,b)=>a.at-b.at+(a.slope-b.slope)*height/2);
}

function corner(v:Boundary,h:Boundary,frame:GreyFrame):Point {
  const x=(v.at+v.slope*h.at)/(1-v.slope*h.slope);
  return [(x+.5)/frame.w,(h.at+h.slope*x+.5)/frame.h];
}

function support(frame:GreyFrame,[x,y]:Point,[u,v]:Point) {
  const dx=(u-x)*frame.w,dy=(v-y)*frame.h,len=Math.hypot(dx,dy);
  if(len<12) return 0;
  let bright=0,dark=0;
  for(let i=0;i<24;i++) {
    const px=x*frame.w+dx*(i+.5)/24-.5,py=y*frame.h+dy*(i+.5)/24-.5;
    const at=(s:number)=>read(frame,px-dy*s/len,py+dx*s/len);
    const diff=at(2)-at(-2);
    if(diff>26) bright++;
    if(diff<-26) dark++;
  }
  return Math.max(bright,dark)/24;
}

export function suggestPage(frame:GreyFrame) {
  if(Math.min(frame.w,frame.h)<36 || frame.w*frame.h>320*320) return null;
  const vertical=lines(frame,true), horizontal=lines(frame,false);
  let best:null|{page:Point[];quality:number;score:number}=null;
  for(const left of vertical) for(const right of vertical) {
    if(right.at-left.at+(right.slope-left.slope)*frame.h/2<.21*frame.w) continue;
    for(const top of horizontal) for(const bottom of horizontal) {
      if(bottom.at-top.at+(bottom.slope-top.slope)*frame.w/2<.2*frame.h) continue;
      const page=[corner(left,top,frame),corner(right,top,frame),corner(right,bottom,frame),corner(left,bottom,frame)];
      if(!validPage(page) || page.some(([x,y])=>!inPicture([x,y]) || Math.min(x,y,1-x,1-y)<.018)) continue;
      const area=page.reduce((sum,[x,y],i)=>sum+x*page[(i+1)%4]![1]-y*page[(i+1)%4]![0],0)/2;
      if(area<.085) continue;
      const edges=page.map((p,i)=>support(frame,p,page[(i+1)%4]!));
      const quality=edges.reduce((sum,x)=>sum+x,0)/4;
      const score=quality+.3*Math.sqrt(area);
      if(Math.min(...edges)>=.50 && quality>=.68 && (!best || best.score<score)) best={page,quality,score};
    }
  }
  return best;
}

/** Pixel differences at identical normalized positions. Never stabilize a
 * changed shot to make its background look unchanged. */
export function comparePlate(a:GreyFrame,b:GreyFrame,protectedRect?:[Point,Point]) {
  if(a.w!==b.w || a.h!==b.h) return null;
  const [[left,top],[right,bottom]]:[Point,Point]=protectedRect ?? [[0,0],[1,1]];
  let sum=0, changed=0, textured=0, total=0;
  for(let y=Math.ceil(top*a.h);y<Math.floor(bottom*a.h);y++)
    for(let x=Math.ceil(left*a.w);x<Math.floor(right*a.w);x++) {
      const diff=Math.abs(read(a,x,y)-read(b,x,y));
      if(Math.abs(read(a,x-1,y)-read(a,x+1,y))+Math.abs(read(a,x,y-1)-read(a,x,y+1))>30) textured++;
      sum+=diff;
      if(diff>16) changed++;
      total++;
    }
  return total<16?null:{mean:sum/total,changed:changed/total,texture:textured/total};
}
