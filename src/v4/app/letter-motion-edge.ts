// Work in 640-wide source coordinates, never in padded output coordinates.
export const bandWidth = 275;
export const bandHeight = 82;
export const bandBytes = bandWidth * bandHeight;
const median = (a:number[]) => a.sort((x,y)=>x-y)[Math.floor(a.length/2)]!;
const spread = (a:number[]) => Math.max(...a)-Math.min(...a);

function edge(raw:Uint8Array, offset:number, threshold:number) {
  const rows:number[]=[];
  for(let y=0;y<bandHeight;y++){
    const base=offset+y*bandWidth;
    let bright=0;
    for(let x=0;x<bandWidth;x++){
      bright=raw[base+x]!>threshold?bright+1:0;
      if(bright===5){
        if(x>=8) rows.push(x-4);
        break;
      }
    }
  }
  if(rows.length<bandHeight*.68) return;
  const center=median(rows);
  if(rows.filter(x=>Math.abs(x-center)<=12).length<bandHeight*.56) return;
  return center;
}
type Hit={start:number; stable:number; from:number; to:number};
function phase(xs:number[],hold:number,startPx:number,endPx:number):Hit|undefined{
  const head=xs.slice(0,hold), tail=xs.slice(-hold);
  const from=median(head),to=median(tail);
  if(spread(head)>5||spread(tail)>5||from-to<16)return;
  const start=xs.findIndex(x=>from-x>=startPx);
  let stable=xs.length;
  while(stable>0 && Math.abs(xs[stable-1]!-to)<=endPx)stable--;
  if(start<hold || stable-start<3 || xs.length-stable<hold)return;
  let left=from;
  for(let i=start;i<xs.length;i++){
    const x=xs[i]!;
    if(x>left+7 || x<to-7 || Math.abs(x-xs[i-1]!)>Math.max(14,(from-to)*.38))return;
    left=Math.min(left,x);
  }
  return {start,stable,from,to};
}
export function measureLetterBand(raw:Uint8Array,fps:number){
  const n=raw.length/bandBytes, hold=Math.max(4,Math.ceil(fps*.18));
  const unknown=(reason:string)=>({status:"unknown" as const,reason});
  if(!Number.isSafeInteger(n)||!Number.isFinite(fps)||fps<=0||n<2*hold+3)
    return unknown("可观察源帧不足，无法核实起止静止段。");
  const hits:Hit[]=[],tracks:number[][]=[];
  for(const threshold of [110,125,140]){
    const xs:number[]=[];
    for(let i=0;i<n;i++){
      const x=edge(raw,i*bandBytes,threshold);
      if(x===undefined)return unknown("纸边被遮挡、超出测量带或亮暗边界不清。");
      xs.push(x);
    }
    tracks.push(xs);
    for(const start of [3,5,8])for(const stop of [2,4]){
      const hit=phase(xs,hold,start,stop);
      if(!hit)return unknown("未找到连续左移及前后稳定段，可能有遮挡、回摆或切点截断。");
      hits.push(hit);
    }
  }
  const starts=hits.map(h=>h.start),stops=hits.map(h=>h.stable);
  const tolerance=Math.max(2,Math.ceil(fps*.2));
  if(spread(starts)>tolerance||spread(stops)>tolerance||
     tracks[0]!.some((x,i)=>Math.abs(x-tracks[2]![i]!)>10))
    return unknown("多组亮度和位移阈值结果分歧，无法可靠判定。");
  const central=hits[8]!; // luma 125, departure 5 px, settling 2 px
  return {status:"measured" as const,...central, startRange:[Math.min(...starts),Math.max(...starts)],
    stableRange:[Math.min(...stops),Math.max(...stops)],holdFrames:n-central.stable};
}
