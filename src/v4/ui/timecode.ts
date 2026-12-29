import type { FrameRate } from "../timeline";
export function formatTimecode(frame:number,rate:FrameRate):string {
  const nominal=Math.round(rate.num/rate.den);
  const f=frame%nominal;const seconds=Math.floor(frame/nominal);
  return [Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60,f].map(n=>String(n).padStart(2,"0")).join(":");
}
export function parseTimecode(value:string,rate:FrameRate,totalFrames:number):number|null {
  const match=/^(\d{2,}):(\d{2}):(\d{2}):(\d{2})$/.exec(value.trim());
  if(!match)return null;
  const [h,m,s,f]=match.slice(1).map(Number) as [number,number,number,number];
  const nominal=Math.round(rate.num/rate.den);
  const frame=((h*60+m)*60+s)*nominal+f;
  return m<60&&s<60&&f<nominal&&Number.isSafeInteger(frame)&&frame>=0&&frame<totalFrames?frame:null;
}
