// Original deterministic moving, textured film-like geometry, no model, audio or downloaded media.
// Ground truth: cuts at native 120,240; flash 210 is not a cut.
import {spawnSync} from "node:child_process";
export function makeCutMotionFixture(ffmpeg,path,{rate="30",vfr=false,repeat=false,rapid=false}={}){
 const W=320,H=180,N=288,sz=W*H*3;
 const raw=Buffer.alloc(sz*N);
 const backgrounds=[0,1,2].map(scene=>{
  const w=640,b=Buffer.alloc(w*H*3);
  for(let y=0;y<H;y++)for(let x=0;x<w;x++){
   const off=(y*w+x)*3,texture=((x*17+y*7)%13)-6;
   const panel=(Math.floor(x/24)+Math.floor(y/18))%3;
   // Three separate spaces: warm patterned room, blue exterior/street and dark shelves.
   let p=scene===0?[123+panel*16,85+panel*8,53+panel*4]:scene===1?[44+panel*8,115+panel*12,168+panel*8]:[49+panel*8,34+panel*5,70+panel*10];
   if(scene===0&&y>110)p=[100+panel*11,54+panel*9,28];
   if(scene===0&&y<105&&x%145<76&&x%145>12&&y>12)p=(x%20<3||y%20<3)?[224,195,125]:[31,75,96];
   if(scene===1&&y>112)p=y>145&&x%48<26?[234,210,112]:[86,89,83];
   if(scene===1&&y>25+(x%92)*.4&&y<110)p=(x%14<3||y%13<3)?[32,64,83]:[171,201,207];
   if(scene===2&&y%42>6&&y%42<35)p=[(x*9)%145+42,(x*5)%130+34,(x*7)%125+38];
   if(scene===2&&y%42<6)p=[208,128,53];
   for(let c=0;c<3;c++)b[off+c]=p[c]+texture;
  }
  return b;
 });
 function frame(scene,n){
  const b=Buffer.alloc(sz),pan=scene===0?(n<48?n:n<72?Math.min(288,48+(n-48)*10):288):0;
  for(let y=0;y<H;y++)backgrounds[scene].copy(b,y*W*3,(y*640+pan)*3,(y*640+pan+W)*3);
  function rect(x,y,w,h,p){
   for(let a=Math.max(0,y);a<Math.min(H,y+h);a++)for(let z=Math.max(0,x);z<Math.min(W,x+w);z++){const o=(a*W+z)*3;b[o]=p[0];b[o+1]=p[1];b[o+2]=p[2];}
  }
  const x=40+(n*3)%200,y=scene===1?70:93;
  rect(x,y-20,20,20,[221,174,132]);rect(x-5,y,30,32,scene===0?[28,97,177]:[167,45,64]);
  const stride=n%12;rect(x+stride,y+32,6,24,[27,36,40]);rect(x+14-stride,y+32,6,24,[27,36,40]);
  rect(x+17,y+7,22,5,[221,174,132]);rect(x+38,y+5,11,11,[237,193,60]);
  if(scene===1){const car=(n*6)%270;rect(car,124,56,15,[166,37,46]);rect(car+10,114,32,10,[167,220,220]);rect(car+8,138,9,7,[24,24,30]);rect(car+40,138,9,7,[24,24,30]);}
  return b;
 }
 let previous;
 for(let n=0;n<N;n++){
  let b;
  if(rapid){b=frame(n%12===8?1:n%12===9?2:0,n);if(n%12===9||n===15)for(let i=0;i<sz;i++)b[i]=Math.round(b[i]*.1+245*.9);if(n===16)for(let i=0;i<sz;i++)b[i]=Math.round(b[i]*.05);}
  else if(repeat&&previous)b=previous;
  else if(n<96){b=frame(0,n);if(n>=72)for(let i=0;i<sz;i++)b[i]=Math.min(255,Math.round(b[i]*(1+(n-71)*.018)));}
  else if(n<120)b=previous;
  else if(n<168)b=frame(1,n);
  else if(n<192){b=frame(1,n);const c=frame(2,n),a=(n-168)/23;for(let i=0;i<sz;i++)b[i]=Math.round(b[i]*(1-a)+c[i]*a);}
  else if(n<240){b=frame(2,n);if(n===210)for(let i=0;i<sz;i++)b[i]=Math.round(b[i]*.15+245*.85);}
  else b=frame(0,n-240);
  b.copy(raw,n*sz);previous=b;
 }
 const filter=vfr?"settb=1/24000,setpts=N*1000+floor(N/7)*500+48000":"setpts=PTS+48";
 const result=spawnSync(ffmpeg,["-nostdin","-v","error","-f","rawvideo","-pix_fmt","rgb24","-s",`${W}x${H}`,"-r",rate,"-i","pipe:0","-an","-vf",filter,"-fps_mode","passthrough","-enc_time_base",vfr?"1/24000":rate==="30"?"1/30":"1001/24000","-video_track_timescale","24000","-c:v","libx264","-threads","1","-preset","veryfast","-crf","16","-pix_fmt","yuv420p","-g","48",path],{input:raw,windowsHide:true,maxBuffer:8*1024*1024,timeout:60000});
 if(result.status!==0)throw result.error??Error(result.stderr.toString());
}
