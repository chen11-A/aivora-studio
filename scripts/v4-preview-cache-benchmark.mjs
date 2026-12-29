// Optional no-GUI exact cache A/B. Measures the actual media preview API, not desktop input,
// compositor feedback or continuous-playback latency. Same fixed synthetic 60s fixture.
import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp,mkdir,readFile,writeFile,rm } from "node:fs/promises";
import { tmpdir,cpus,totalmem,platform,arch,release } from "node:os";
import { join,resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { createServer } from "vite";

const root=await mkdtemp(join(tmpdir(),"aivora-v4-worker-bench-"));
const evidence=resolve("artifacts/v4-benchmark");
await mkdir(evidence,{recursive:true});
const ffmpeg=process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobe=process.env.AIVORA_V4_FFPROBE||"ffprobe";
const tools={ffmpegPath:ffmpeg,ffprobePath:ffprobe};
const fps=30,clipFrames=225,width=160,height=90,frameTick=8000;
const rates=Array.from({length:8},(_,i)=>i%3===0?{num:30,den:1}:i%3===1?{num:24000,den:1001}:{num:30000,den:1001});
const targets=[112,224,225,449,450,674,675,899,900,1124,1125,1349,1350,1574,1575,1799];
const count=rate=>Math.ceil(clipFrames*rate.num/(fps*rate.den));
const report={version:1,mode:"real-media-exact-cache-comparison",status:"running",machine:{platform:platform(),arch:arch(),release:release(),cpu:cpus()[0]?.model,logicalCpus:cpus().length,totalMemoryBytes:totalmem()},
 fixture:{durationSeconds:60,outputRate:{num:fps,den:1},shotFrames:clipFrames,shots:8,sourceRates:rates,sourceWidth:width,sourceHeight:height,outputWidth:640,outputHeight:360},rows:[],samples:[],
 definitions:{sequence:"Uncached first/repeat, then empty LRU first/repeat on the same source and machine; no controlled OS cache eviction or randomization.",cold:"First requested source frames, after synthetic fixture creation; not an evicted OS cache.",warm:"Second pass same real media preview API; no assumed cache hit.",
 settled:"Wall time from previewFrame invocation until verified PNG publication; excludes independent marker decoding.",inputToFeedback:"Unavailable without GUI.",
 cpuRss:"Node benchmark process, excludes FFmpeg subprocesses; system machine info reported.",limits:"Not Electron GUI, playback, audio or absolute performance threshold."}};
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
function run(bin,args,input,raw=false){
 const result=spawnSync(bin,args,{input,encoding:raw?null:"utf8",windowsHide:true,timeout:180000,maxBuffer:32*1024*1024});
 if(result.status!==0)throw Error(`${bin}: ${result.error??result.stderr??result.status}`);return result.stdout;
}
function syntheticFrames(shot,rate){
 const frames=Buffer.alloc(width*height*3*count(rate));
 for(let f=0;f<count(rate);f++){
  const code=shot*256+f+1;
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
   const block=y>=15&&y<55&&x>=8&&x<140?Math.floor((x-8)/12):-1;
   const bright=block>=0?((code>>block)&1)?235:16:60+shot*16;
   const i=((f*height+y)*width+x)*3;frames[i]=bright;frames[i+1]=bright;frames[i+2]=bright;
  }
 }return frames;
}
function decodeMarker(path){
 const image=run(ffmpeg,["-v","error","-i",path,"-vf","scale=160:90:flags=neighbor","-frames:v","1","-f","rawvideo","-pix_fmt","rgb24","-"],undefined,true);
 let code=0;for(let bit=0;bit<11;bit++)if(image[(35*width+14+bit*12)*3]>128)code|=1<<bit;return code;
}
const expected=frame=>{const shot=Math.floor(frame/clipFrames),local=frame%clipFrames,rate=rates[shot];
 const source=Math.floor(local*rate.num/(fps*rate.den));return{shot,source,code:shot*256+source+1};};
function dist(values){const a=[...values].sort((x,y)=>x-y);return{count:a.length,p50Ms:a[Math.ceil(a.length*.5)-1],p95Ms:a[Math.ceil(a.length*.95)-1],minMs:a[0],maxMs:a.at(-1)};}
let vite;
try {
 report.source={gitCommit:run("git",["rev-parse","HEAD"]).trim(),gitTree:run("git",["rev-parse","HEAD^{tree}"]).trim(),trackedChanges:run("git",["status","--short","--untracked-files=no"]).trim(),
 scriptSha256:sha(await readFile(new URL(import.meta.url))),node:process.version,ffmpeg:run(ffmpeg,["-version"]).split("\n")[0],ffprobe:run(ffprobe,["-version"]).split("\n")[0]};
 vite=await createServer({configFile:false,server:{middlewareMode:true,hmr:false,watch:null},appType:"custom",logLevel:"error"});
 const {compileTimeline}=await vite.ssrLoadModule("/src/v4/timeline/index.ts");
 const {previewFrame,ExactFramePreviewCache}=await vite.ssrLoadModule("/src/v4/media/index.ts");
 const lru=new ExactFramePreviewCache();
 const paths=new Map(),sources=[],assets=[];
 for(let shot=0;shot<8;shot++){
  const rate=rates[shot],path=join(root,`bench-shot-${shot+1}.mp4`);
  run(ffmpeg,["-v","error","-f","rawvideo","-pix_fmt","rgb24","-s",`${width}x${height}`,"-r",`${rate.num}/${rate.den}`,"-i","-","-an","-c:v","libx264","-threads","2","-pix_fmt","yuv420p",path],syntheticFrames(shot,rate));
  const probe=JSON.parse(run(ffprobe,["-v","error","-count_frames","-select_streams","v:0","-show_streams","-of","json",path])).streams[0];
  assert.equal(Number(probe.nb_read_frames),count(rate));paths.set(`asset-${shot}`,path);
  const bytes=await readFile(path);assets.push({id:`asset-${shot}`,sha256:sha(bytes),byteLength:bytes.length});
  sources.push({name:`bench-shot-${shot+1}.mp4`,sha256:sha(bytes),frames:Number(probe.nb_read_frames),rate:probe.avg_frame_rate});
 }
 report.fixture.sources=sources;
 const plan=compileTimeline({version:1,width:640,height:360,frameRate:{num:fps,den:1},audioMode:"native",tracks:[{id:"v",kind:"video",clips:rates.map((_rate,i)=>({id:`clip-${i}`,assetId:`asset-${i}`,sourceInTick:0,sourceOutTick:clipFrames*frameTick,timelineStartTick:i*clipFrames*frameTick}))}]});
 assert.equal(plan.totalFrames,1800);assert.equal(plan.totalTicks,14400000);
 for(const pass of ["uncached-cold","uncached-warm","cached-cold","cached-warm"]){
  report.samples.push({label:`${pass}-begin`,rssBytes:process.memoryUsage().rss,cpuMicros:process.cpuUsage()});
  for(const frame of targets){
   const output=join(root,`${pass}-${frame}.png`),start=performance.now();
   const result=pass.startsWith("cached-")?await lru.preview({projectId:"synthetic",revision:1,plan,frame,resolveMedia:id=>paths.get(id),assets,outputPath:output,tools}):(await previewFrame(plan,frame,id=>paths.get(id),output,tools),{cache:"bypass"});
   const settledMs=performance.now()-start,wanted=expected(frame),actual=decodeMarker(output);
   report.rows.push({pass,cache:result.cache,requestedFrame:frame,expectedShot:wanted.shot,expectedSourceFrame:wanted.source,expectedMarker:wanted.code,actualMarker:actual,settledMs});
   assert.equal(actual,wanted.code,"decoded frame identity");
   if(pass==="cached-warm")assert.equal(result.cache,"hit");
   if(pass==="cached-cold")assert.equal(result.cache,"miss");
  }
  report.samples.push({label:`${pass}-end`,rssBytes:process.memoryUsage().rss,cpuMicros:process.cpuUsage()});
 }
 report.summary=Object.fromEntries(["uncached-cold","uncached-warm","cached-cold","cached-warm"].map(pass=>[pass,dist(report.rows.filter(row=>row.pass===pass).map(row=>row.settledMs))]));
 report.cacheStats=lru.stats();report.status="pass";
}catch(error){report.status="fail";report.error=String(error?.stack??error);throw error;}
finally{await vite?.close();const path=join(evidence,`exact-cache-seek-${Date.now()}.json`);await writeFile(path,JSON.stringify(report,null,2));console.log(JSON.stringify({status:report.status,report:path,summary:report.summary}));await rm(root,{recursive:true,force:true});}
