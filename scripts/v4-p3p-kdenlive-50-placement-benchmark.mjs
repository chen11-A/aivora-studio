// Isolated benchmark for exact independently reviewed P3P backend 54553303...; no product changes or provider calls.
// All images are local FFmpeg synthetic test patterns, all sources and proxies are silent.
// 2 GiB/5 GiB thresholds are TEST-ONLY resource safety limits, not application limits.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createReadStream,existsSync,lstatSync,readdirSync,statfsSync} from "node:fs";
import {mkdir,readFile,writeFile,rm,stat} from "node:fs/promises";
import {join,resolve,relative} from "node:path";
import {performance} from "node:perf_hooks";
import {createServer} from "vite";
const mode=process.argv[2];
assert.ok(mode==="--pilot"||mode==="--full","Specify --pilot or --full");
const root=resolve("benchmark-media"),pilotFile=resolve("P3P-performance-pilot.json"),reportFile=resolve("P3P-performance-full.json");
const MiB=1024**2,GiB=1024**3;
const maxBytes=2*GiB,minFree=5*GiB,noise=8,frameCount=840,framesPerClip=72,frameTick=8000,width=1280,height=720,fps=30;
const tools={ffmpegPath:"ffmpeg",ffprobePath:"ffprobe"};
const options={name:"P3P 50 placement synthetic benchmark",revision:1,purpose:"production"};
const sourcePath=i=>join(root,"source-"+i+".mp4");
const controls=new AbortController();
let stage="preflight",stopReason,mediaPeak={logical:0,allocated:0,free:Infinity},stagePeaks={},sampleCount=0,sampled=[];
const sizes=path=>{
 const seen=new Set();let logical=0,allocated=0,files=0;
 function walk(p){let item;try{item=lstatSync(p);}catch(error){if(error.code==="ENOENT")return;throw error;}
  if(item.isDirectory()){let entries;try{entries=readdirSync(p);}catch(error){if(error.code==="ENOENT")return;throw error;}for(const e of entries)walk(join(p,e));}
  else if(item.isFile()){const key=item.dev+":"+item.ino;if(!seen.has(key)){seen.add(key);logical+=item.size;allocated+=item.blocks*512;files++;}}
  else throw Error("Unexpected non-regular benchmark file "+p);
 }
 walk(path);return{logical,allocated,files};
};
function freeBytes(){const d=statfsSync(process.cwd());return d.bavail*d.bsize;}
function sample(){
 const b=sizes(root),free=freeBytes();sampleCount++;
 const peak=stagePeaks[stage]??={logical:0,allocated:0,free:Infinity};
 peak.logical=Math.max(peak.logical,b.logical);peak.allocated=Math.max(peak.allocated,b.allocated);peak.free=Math.min(peak.free,free);
 mediaPeak.logical=Math.max(mediaPeak.logical,b.logical);mediaPeak.allocated=Math.max(mediaPeak.allocated,b.allocated);mediaPeak.free=Math.min(mediaPeak.free,free);
 if(sampleCount%25===1)sampled.push({stage,t:Math.round(performance.now()),logical:b.logical,allocated:b.allocated,free});
 if((Math.max(b.logical,b.allocated)>maxBytes||free<minFree)&&!controls.signal.aborted){
  stopReason={stage,reason:"benchmark test resource guard",logical:b.logical,allocated:b.allocated,free};controls.abort();
 }
 return {...b,free};
}
const phaseTimes={};
const progressFile=resolve(mode==="--pilot"?"P3P-pilot-progress.json":"P3P-full-progress.json");
let reportedProgress=0;
function logProgress(){
  const active=stage==="50-placement-export"?join(root,"final-package","proxies"):
    stage==="cancel-second-export-at-midpoint"?join(root,"cancelled-package","proxies"):undefined;
  if(!active||!existsSync(active))return;
  let names;try{names=readdirSync(active);}catch(error){if(error.code==="ENOENT")return;throw error;}
  const completed=names.filter(x=>/^\d{6}\.mp4$/.test(x)).length;
  const tag=stage+":"+Math.floor(completed/5);
  if(tag===reportedProgress)return;reportedProgress=tag;
  console.log("[progress]",JSON.stringify({stage,completed,disk:sizes(root),free:freeBytes()}));
}
async function phase(name,fn){
 stage=name;sample();const start=performance.now(),usage=process.resourceUsage();
 try{if(controls.signal.aborted)throw Error("benchmark resource guard");return await fn();}
 finally{
   const end=process.resourceUsage();phaseTimes[name]={elapsedSeconds:(performance.now()-start)/1000,nodeUserSeconds:(end.userCPUTime-usage.userCPUTime)/1e6,nodeSystemSeconds:(end.systemCPUTime-usage.systemCPUTime)/1e6};
   const measured=sample();await writeFile(progressFile,JSON.stringify({mode,stage,phaseTimes,stagePeaks,peak:mediaPeak,measured,stopReason},null,2)+"\n");
   console.log("[phase]",JSON.stringify({name,...phaseTimes[name],measured}));
 }
}
const hashBytes=bytes=>createHash("sha256").update(bytes).digest("hex");
async function fingerprint(path){const hash=createHash("sha256");let bytes=0;for await(const chunk of createReadStream(path,{signal:controls.signal})){hash.update(chunk);bytes+=chunk.length;}return{bytes,sha256:hash.digest("hex")};}
async function treeFingerprints(path){
 const rows=[];async function walk(p){for(const name of readdirSync(p).sort()){if(controls.signal.aborted)throw Error("benchmark guard");const child=join(p,name),s=lstatSync(child);if(s.isDirectory())await walk(child);else{assert.ok(s.isFile());rows.push({path:relative(path,child),...await fingerprint(child)});}}}
 await walk(path);return rows;
}
const registry=new Map();
let server,runMedia,compileTimeline,exportExact,verifyExact;
async function tool(bin,args,signal=controls.signal,onLine){return await runMedia(bin,args,signal,onLine);}
function resolveMedia(id){const p=registry.get(id);assert.ok(p,"Missing synthetic source "+id);return p;}
const norm=v=>!v||v==="unknown"||v==="N/A"?"unspecified":v;
async function description(path){
 const j=JSON.parse(await tool(tools.ffprobePath,["-v","error","-show_streams","-of","json",path]));assert.equal(j.streams.length,1);
 const v=j.streams[0];assert.equal(v.codec_type,"video");assert.equal(v.pix_fmt,"yuv420p");assert.equal(v.width,width);assert.equal(v.height,height);
 assert.equal(v.r_frame_rate,"30/1");assert.equal(v.avg_frame_rate,"30/1");assert.equal(Number(v.start_time),0);
 assert.equal(v.field_order,"progressive");assert.ok(["1:1","unspecified"].includes(norm(v.sample_aspect_ratio)));
 return{width:v.width,height:v.height,rFrameRate:v.r_frame_rate,avgFrameRate:v.avg_frame_rate,start:Number(v.start_time),pixFmt:v.pix_fmt,fieldOrder:v.field_order,
   range:norm(v.color_range),space:norm(v.color_space),primaries:norm(v.color_primaries),transfer:norm(v.color_transfer),chroma:norm(v.chroma_location),sampleAspect:norm(v.sample_aspect_ratio)};
}
async function prepareSource(i){
 const path=sourcePath(i);assert.equal(existsSync(path),false);
 // The pattern is dynamically changing with deterministic low-amplitude temporal texture.
 // Source color annotation alternates, and each source is unique in hue/seed.
 const filter=`hue=h=${i*23},noise=alls=${noise}:all_seed=${12345+i}:allf=t+u,setsar=1`;
 await tool(tools.ffmpegPath,["-v","error","-nostdin","-n","-filter_threads","2","-f","lavfi","-i",`testsrc2=size=${width}x${height}:rate=${fps}`,
  "-vf",filter,"-frames:v",String(frameCount),"-an","-c:v","libx264","-preset","veryfast","-crf","20","-g","60","-keyint_min","60","-sc_threshold","0","-threads","2","-pix_fmt","yuv420p",
  ...(i%2?["-color_range","tv","-colorspace","bt709","-color_primaries","bt709","-color_trc","bt709"]:[]),path]);
 const actual=await description(path);if(i%2)assert.equal(actual.space,"bt709");else assert.equal(actual.range,"unspecified");
 registry.set("asset-"+i,path);
 return{assetId:"asset-"+i,...await fingerprint(path),description:actual};
}
const ranges=[12,660,120,750,240,660,12,720,120,750];
function makePlan(pilot=false){
 const clips=pilot?[{id:"pilot-late",assetId:"asset-0",sourceInTick:750*frameTick,sourceOutTick:(750+framesPerClip)*frameTick,timelineStartTick:0}]:
  Array.from({length:50},(_,i)=>{const source=i%5,start=ranges[Math.floor(i/5)];return{id:`placement-${i+1}`,assetId:"asset-"+source,sourceInTick:start*frameTick,sourceOutTick:(start+framesPerClip)*frameTick,timelineStartTick:i*framesPerClip*frameTick};});
 const plan=compileTimeline({version:1,frameRate:{num:fps,den:1},width,height,audioMode:"tracks",tracks:[{id:"V1",kind:"video",clips}]});
 assert.equal(plan.totalFrames,pilot?framesPerClip:3600);assert.equal(plan.videoSpans.length,clips.length);
 return{plan,clips};
}
async function decodedFrames(path){
 const rows=[];let timebase;
 // Independently decode actual full source/proxy pixel hashes with the timestamp
 // columns, rather than trusting the package's own stored decoded digest.
 await tool(tools.ffmpegPath,["-v","error","-nostdin","-i",path,"-map","0:v:0","-fps_mode","passthrough","-c:v","rawvideo","-pix_fmt","yuv420p","-threads","1","-f","framemd5","-"],controls.signal,line=>{
  if(line.startsWith("#tb")){timebase=line.split(":").at(-1).trim();return;}
  if(!line.trim()||line.startsWith("#"))return;
  const fields=line.split(",").map(x=>x.trim());assert.equal(fields.length,6);const [stream,dts,pts,duration,size,md5]=fields;
  assert.equal(Number(stream),0);assert.equal(Number(dts),rows.length);assert.equal(Number(pts),rows.length);assert.equal(Number(duration),1);
  assert.equal(Number(size),width*height*1.5);assert.match(md5,/^[a-f0-9]{32}$/i);
  rows.push({size:Number(size),md5:md5.toLowerCase()});
 });
 assert.equal(timebase,"1/30");return rows;
}
const orderedDigest=rows=>hashBytes(rows.map(f=>f.size+":"+f.md5+"\n").join(""));
async function actualPresentation(path,expectedCount){
 const j=JSON.parse(await tool(tools.ffprobePath,["-v","error","-select_streams","v:0","-show_entries","stream=time_base,start_pts,duration_ts","-of","json",path])).streams[0];
 const [n,d]=j.time_base.split("/").map(Number),step=d/(fps*n);
 assert.ok(Number.isSafeInteger(step)&&step>0);assert.equal(Number(j.start_pts),0);assert.equal(Number(j.duration_ts),step*expectedCount);
 let frames=0,packets=0;
 const field=(line,name)=>new RegExp("(?:^|\\|)"+name+"=([^|\\r]+)").exec(line)?.[1];
 await tool(tools.ffprobePath,["-v","error","-select_streams","v:0","-show_frames","-show_entries","frame=best_effort_timestamp,duration,pkt_duration","-of","compact=p=0:nk=0",path],controls.signal,line=>{
  const pts=field(line,"best_effort_timestamp");if(pts===undefined)return;
  assert.equal(Number(pts),frames*step);assert.equal(Number(field(line,"duration")??field(line,"pkt_duration")),step);frames++;
 });
 await tool(tools.ffprobePath,["-v","error","-select_streams","v:0","-show_packets","-show_entries","packet=pts,dts,duration","-of","compact=p=0:nk=0",path],controls.signal,line=>{
  const pts=field(line,"pts");if(pts===undefined)return;
  assert.equal(Number(pts),packets*step);assert.equal(Number(field(line,"dts")),packets*step);assert.equal(Number(field(line,"duration")),step);packets++;
 });
 assert.equal(frames,expectedCount);assert.equal(packets,expectedCount);
 return{timeBase:j.time_base,startPts:Number(j.start_pts),frameDurationTs:step,durationTs:Number(j.duration_ts),frameCount:frames};
}
async function independentVerify(result,clips,sources){
 const m=JSON.parse(await readFile(result.manifestPath,"utf8")),standard=JSON.parse(await readFile(join(result.originalPackagePath,"manifest.json"),"utf8"));
 const otio=JSON.parse(await readFile(result.timelinePath,"utf8"));
 assert.equal(m.schema,"aivora-kdenlive-exact-video-v2");assert.equal(m.occurrences.length,clips.length);assert.equal(m.originalMediaBytes,sources.reduce((n,s)=>n+s.bytes,0));
 assert.equal(new Set(standard.media.map(x=>x.path)).size,sources.length);
 const records=[],sourceFrames=new Map();
 for(const s of sources){
  const full=await decodedFrames(resolveMedia(s.assetId));assert.equal(full.length,frameCount);assert.equal(new Set(full.map(f=>f.md5)).size,frameCount,"Synthetic source is not frame-distinct");
  sourceFrames.set(s.assetId,full);
  const packaged=standard.media.find(x=>x.assetId===s.assetId);assert.ok(packaged);
  assert.deepEqual(await fingerprint(join(result.originalPackagePath,packaged.path)),{bytes:s.bytes,sha256:s.sha256});
 }
 for(const [i,p] of m.occurrences.entries()){
  const clip=clips[i],source=sources.find(s=>s.assetId===clip.assetId),start=clip.sourceInTick/frameTick,end=start+framesPerClip;
  assert.equal(p.clipId,clip.id);assert.equal(p.assetId,clip.assetId);assert.equal(p.sourceInFrame,start);assert.equal(p.sourceOutFrameExclusive,end);
  assert.equal(p.timelineStartFrame,i*framesPerClip);assert.equal(p.frameCount,framesPerClip);assert.equal(p.originalSha256,source.sha256);
  const proxy=join(result.directory,p.path),hash=await fingerprint(proxy);assert.equal(hash.bytes,p.byteLength);assert.equal(hash.sha256,p.sha256);
  const actual=await decodedFrames(proxy);assert.equal(actual.length,framesPerClip);
  const expect=sourceFrames.get(clip.assetId).slice(start,end);assert.deepEqual(actual,expect);
  assert.equal(orderedDigest(actual),p.decoded.orderedFrameMd5Sha256);assert.equal(p.decoded.count,framesPerClip);
  const picture=await description(proxy);assert.deepEqual(picture,source.description);
  const presentation=await actualPresentation(proxy,framesPerClip);assert.deepEqual(presentation,p.presentation);
  const cut=otio.tracks.children[0].children[i];assert.equal(cut.source_range.start_time.value,0);assert.equal(cut.source_range.duration.value,framesPerClip);
  assert.equal(cut.media_references.DEFAULT_MEDIA.target_url,p.path);
  records.push({placement:i+1,assetId:p.assetId,sourceIn:start,sourceOut:end,outputStart:p.timelineStartFrame,frames:actual.length,
   bytes:p.byteLength,proxySha256:p.sha256,frameDigest:orderedDigest(actual),metadataEqual:true,zeroInPoint:true,presentation,actualPacketAndFrameDurationsMatch:true});
 }
 assert.equal(m.proxyBytes,records.reduce((n,r)=>n+r.bytes,0));
 return{records,originalMediaBytes:m.originalMediaBytes,proxyBytes:m.proxyBytes,totalFrames:records.reduce((n,r)=>n+r.frames,0),packageSize:sizes(result.directory),
   metadataBytes:sizes(result.directory).logical-m.originalMediaBytes-m.proxyBytes,receivingClient:m.receivingClient};
}
function writeReport(path,data){return writeFile(path,JSON.stringify(data,null,2)+"\n");}
let sampler;
const begin=performance.now();
try{
 const free=freeBytes();assert.ok(free>minFree,"Insufficient free test disk");
 if(mode==="--pilot"){assert.equal(existsSync(root),false);await mkdir(root,{mode:0o700});}
 else assert.deepEqual(readdirSync(root),["source-0.mp4"]);
 sampler=setInterval(()=>{try{sample();logProgress();}catch(error){stopReason={stage,reason:String(error)};controls.abort();}},100);
 server=await createServer({configFile:false,server:{middlewareMode:true,hmr:false,watch:null},cacheDir:resolve(".vite-benchmark-cache")});
 const [media,timeline,delivery]=await Promise.all(["/src/v4/media/process.ts","/src/v4/timeline/index.ts","/src/v4/delivery/kdenlive-exact.ts"].map(p=>server.ssrLoadModule(p)));
 ({runMedia}=media);({compileTimeline}=timeline);({exportKdenliveExactVideoPackage:exportExact,verifyKdenliveExactVideoPackage:verifyExact}=delivery);
 if(mode==="--pilot"){
  const source=await phase("pilot-source",()=>prepareSource(0));
  const {plan,clips}=makePlan(true);
  const result=await phase("pilot-2.4-second-export",()=>exportExact(plan,resolveMedia,join(root,"pilot-pack"),tools,options,controls.signal));
  const verified=await phase("pilot-independent-verify",()=>independentVerify(result,clips,[source]));
  const projectedBytes=15*source.bytes+75*verified.proxyBytes+16*MiB;
  const report={mode,ok:true,backendBlob:"54553303b941aaa38610047928bec6646548ef24",source,verified,projectedFullPlusHalfCancelBytes:projectedBytes,budgetBytes:maxBytes,freeAtStart:free,peak:mediaPeak,stagePeaks,phaseTimes,
   instructions:"If projected exceeds resource comfort, do not run full without choosing a smaller texture or exact reported scope. Sources and pilot output are test-only."};
  await writeReport(pilotFile,report);console.log(JSON.stringify(report));
  // Preserve only the actual pilot source for reuse. Full run validates its bytes.
  await rm(result.directory,{recursive:true,force:true});
 } else {
  const pilot=JSON.parse(await readFile(pilotFile,"utf8"));assert.equal(pilot.ok,true);
  assert.ok(pilot.projectedFullPlusHalfCancelBytes<maxBytes*0.82,"Pilot exceeds comfort margin; do not run full");
  assert.deepEqual(await fingerprint(sourcePath(0)),{bytes:pilot.source.bytes,sha256:pilot.source.sha256});
  registry.set("asset-0",sourcePath(0));
  const sources=[pilot.source];
  await phase("four-more-sources",async()=>{for(let i=1;i<5;i++)sources.push(await prepareSource(i));});
  const actualSources=sources.reduce((n,s)=>n+s.bytes,0),sourceDisk=sizes(root);
  assert.ok(3*actualSources+75*pilot.verified.proxyBytes+16*MiB<maxBytes*0.88,"Actual sources exceed safe projected full+cancel");
  const {plan,clips}=makePlan(),destination=join(root,"final-package");
  const result=await phase("50-placement-export",()=>exportExact(plan,resolveMedia,destination,tools,options,controls.signal));
  const verified=await phase("50-placement-independent-verify",()=>independentVerify(result,clips,sources));
  assert.equal(verified.totalFrames,3600);assert.equal(verified.records.length,50);
  const before=await phase("fingerprint-published-package",()=>treeFingerprints(destination));
  const ordinary=await verifyExact(destination,controls.signal);assert.equal(ordinary.proxyCount,50);
  await phase("existing-destination-rejected",async()=>{
   await assert.rejects(exportExact(plan,resolveMedia,destination,tools,options,controls.signal),/EEXIST/);
   assert.deepEqual(await treeFingerprints(destination),before);
  });
  const cancelled=join(root,"cancelled-package"),cancel=new AbortController();let atCancel;
  const cancelDiskEstimate=actualSources+25*Math.max(...verified.records.map(x=>x.bytes))+16*MiB;
  assert.ok(Math.max(sizes(root).logical,sizes(root).allocated)+cancelDiskEstimate<maxBytes*.93,"Actual package too large to safely start half-way cancellation");
  await phase("cancel-second-export-at-midpoint",async()=>{
   const signal=AbortSignal.any([controls.signal,cancel.signal]);
   const observer=setInterval(()=>{
    const dir=join(cancelled,"proxies");
    if(!existsSync(dir)||cancel.signal.aborted)return;
    try{
     const names=readdirSync(dir),completed=names.filter(n=>/^\d{6}\.mp4$/.test(n)).length;
     if(completed>=25&&names.some(n=>n.startsWith(".aivora-media-"))){
      atCancel={completed,temporaryActive:true,manifestPublished:existsSync(join(cancelled,"manifest.json"))};assert.equal(atCancel.manifestPublished,false);cancel.abort();
     }
    }catch(error){if(error.code!=="ENOENT"){stopReason={stage,error:String(error)};controls.abort();}}
   },35);
   try{await assert.rejects(exportExact(plan,resolveMedia,cancelled,tools,options,signal),/取消|abort/i);}
   finally{clearInterval(observer);}
   assert.ok(atCancel&&atCancel.completed>=25&&atCancel.completed<50&&!controls.signal.aborted,"Did not cancel during a real active proxy");
   assert.equal(existsSync(cancelled),false,"Cancelled directory left behind");
  });
  await phase("verify-originals-and-no-residues",async()=>{
   assert.deepEqual(await treeFingerprints(destination),before);
   for(const s of sources)assert.deepEqual(await fingerprint(resolveMedia(s.assetId)),{bytes:s.bytes,sha256:s.sha256});
   assert.deepEqual(readdirSync(root).sort(),["final-package",...Array.from({length:5},(_,i)=>`source-${i}.mp4`)].sort());
   assert.ok(before.every(x=>!x.path.includes(".aivora-media-")));
   assert.equal((await verifyExact(destination,controls.signal)).proxyCount,50);
  });
  const report={mode,ok:true,backendBlob:"54553303b941aaa38610047928bec6646548ef24",synthetic:true,frames:3600,seconds:120,placements:50,resolution:[width,height],fps,
   sourceCount:5,sourceSeconds:28,sourceNoiseStrength:noise,sources,sourceBytes:actualSources,sourceDisk,verified,
   cancelled:atCancel,cancelledOutputAbsent:true,originalsAndExistingPackageUnchanged:true,noTempResidues:true,
   peak:mediaPeak,peakExtraAllocatedBytes:Math.max(0,mediaPeak.allocated-sourceDisk.allocated),stagePeaks,sampleCount,samples:sampled,phaseTimes,budgetBytes:maxBytes,minFreeBytes:minFree,freeAtStart:free,
   elapsedSeconds:(performance.now()-begin)/1000,nodeMaxRssKiB:process.resourceUsage().maxRSS,providerGeneration:false,nativeNleTested:false};
  // Data is synthetic and intentionally not retained as large unnecessary artifacts.
  await rm(root,{recursive:true,force:true});assert.equal(existsSync(root),false);
  report.cleanedSyntheticBenchmarkDirectory=true;
  await writeReport(reportFile,report);console.log(JSON.stringify({...report,verified:{...verified,records:verified.records.length},samples:sampled.length}));
 }
}catch(error){
 const result={mode,ok:false,stage,error:String(error.stack??error),stopReason,phaseTimes,peak:mediaPeak,stagePeaks,sampleCount,elapsedSeconds:(performance.now()-begin)/1000};
 if(mode==="--full"){await rm(root,{recursive:true,force:true});result.cleanedSyntheticBenchmarkDirectory=!existsSync(root);}
 await writeReport(mode==="--pilot"?pilotFile:reportFile,result);console.error(JSON.stringify(result));throw error;
} finally{clearInterval(sampler);await server?.close();}
