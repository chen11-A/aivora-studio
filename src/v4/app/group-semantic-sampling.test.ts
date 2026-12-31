import {expect,it} from "vitest";
import {createHash,randomUUID} from "node:crypto";
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync,existsSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
import {createProject,type ProjectCommand} from "../core";
import {importMedia} from "../media";
import {compileTimeline,type TimelineDocument} from "../timeline";
import type {Snapshot} from "./contracts";
import type {GroupSemanticRequest} from "./group-semantic-contract";
import {nativeFrames} from "./group-cuts";
import {adaptSemanticEvidence,chooseSemanticSamples,hasRedundantSemanticEvidence,prepareSemanticEvidence,refineSemanticSamples} from "./group-semantic-evidence";
import {GroupSemanticSession} from "./group-semantics";
const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
const signal=new AbortController().signal,width=96,height=64,bytes=width*height*3;
const sha=(value:Uint8Array)=>createHash("sha256").update(value).digest("hex");
const ff=(args:string[])=>{
 const r=spawnSync(tools.ffmpegPath,["-nostdin","-v","error","-threads","2","-filter_threads","1",...args],{maxBuffer:64*1024*1024,windowsHide:true,timeout:60000});
 if(r.status!==0)throw r.error??Error(r.stderr.toString());return r.stdout;
};
const snap={timeline:{frameRate:{num:30,den:1}}} as Snapshot;
const request={kind:"groupSemantic" as const,projectId:"p",revision:0,episodeId:"e",assetId:"v",requestId:"r",shotIds:["A","B"]};
function latch(angle=0){
 const frame=Buffer.alloc(bytes),px=34,py=44,dx=32*Math.cos(angle),dy=-32*Math.sin(angle);
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  const offset=(y*width+x)*3,texture=52+(x*7+y*11)%33;
  frame[offset]=texture;frame[offset+1]=texture+15;frame[offset+2]=texture+20;
  if(x>18&&x<84&&y>38&&y<58){frame[offset]=115;frame[offset+1]=112;frame[offset+2]=110;}
  const t=Math.max(0,Math.min(1,((x-px)*dx+(y-py)*dy)/(dx*dx+dy*dy)));
  if((x-px-t*dx)**2+(y-py-t*dy)**2<=5){frame[offset]=234;frame[offset+1]=30;frame[offset+2]=22;}
 }
 return frame;
}
const still=latch(),action=Array.from({length:12},(_,i)=>latch(Math.min(i+1,12-i)*Math.PI/12));
const actionAt=(i:number,start:number)=>action[i-start]??still;
const active=(i:number)=>i>=94&&i<=105;
function encode(root:string,name:string,frames:Buffer[],fps="30",filters:string[]=[]){
 const raw=join(root,name+".rgb"),path=join(root,name+".mp4");
 writeFileSync(raw,Buffer.concat(frames));
 ff(["-f","rawvideo","-pix_fmt","rgb24","-s",width+"x"+height,"-r",fps,"-i",raw,"-an",...filters,"-c:v","libx264rgb","-crf","0","-video_track_timescale","30000",path]);
 rmSync(raw);return path;
}
const hashes=(path:string,scale=false)=>ff(["-i",path,"-map","0:v:0","-an",...(scale?["-vf","scale=336:190:force_original_aspect_ratio=decrease,pad=336:190:(ow-iw)/2:(oh-ih)/2,setsar=1,format=rgb24"]:[]),"-fps_mode","passthrough","-pix_fmt","rgb24","-f","framehash","-hash","sha256","-"]).toString().split("\n").filter(line=>line&&!line.startsWith("#")).map(line=>line.split(",").at(-1)!.trim());
const maxGap=(indices:number[])=>Math.max(...indices.slice(1).map((v,i)=>v-indices[i]!));
async function compare(path:string,root:string,selected:GroupSemanticRequest=request){
 const native=await nativeFrames(path,tools,signal),baseline=chooseSemanticSamples(native,snap,selected);
 const before=performance.now(),indices=await refineSemanticSamples(path,root,native,baseline,tools,signal);
 expect(indices).toHaveLength(baseline.indices.length);expect(indices).toEqual([...new Set(indices)].sort((a,b)=>a-b));
 expect(indices[0]).toBe(baseline.indices[0]);expect(indices.at(-1)).toBe(baseline.indices.at(-1));expect(maxGap(indices)).toBeLessThanOrEqual(2*maxGap(baseline.indices));
 expect(existsSync(join(root,"visual-rank.rgb"))).toBe(false);
 return {native,baseline,indices,elapsedMs:Math.round(performance.now()-before)};
}
it("actual 8s brief action: same 14 lossless original samples, new coverage through GroupSemanticSession with no real model or project writes",async()=>{
 const root=mkdtempSync(join(tmpdir(),"aivora-sampling-ab-")),project=join(root,"project");
 const timeline:TimelineDocument={version:1,width:320,height:180,frameRate:{num:30,den:1},audioMode:"tracks",tracks:[]};
 const text="抬起门闩。\n关回门闩。",split=text.indexOf("\n");
 const repo=createProject(project,{title:"短动作取样证据",scriptText:text,episodes:[{id:"e",title:"第一集"}],timeline},compileTimeline);
 const edit=(command:ProjectCommand<TimelineDocument>)=>repo.execute({command,expectedRevision:repo.snapshot().revision,operationId:randomUUID()});
 try{
  const path=encode(root,"latch",Array.from({length:240},(_,i)=>actionAt(i,94))),source=sha(readFileSync(path));
  const pixels=hashes(path);expect(pixels.length).toBe(240);expect(pixels.flatMap((h,i)=>h!==pixels[0]?[i]:[])).toEqual(Array.from({length:12},(_,i)=>94+i));
  const {native,baseline,indices,elapsedMs}=await compare(path,root);
  expect(baseline.indices.filter(active)).toEqual([]);expect(indices.filter(active)).toEqual([99,102]);
  const baselineStage=join(root,"baseline");mkdirSync(baselineStage);
  const old=await prepareSemanticEvidence(path,baselineStage,native,snap,baseline.indices,tools,signal);
  const expected=hashes(path,true);expect(hashes(old.clip)).toEqual(baseline.indices.map(i=>expected[i]));
  expect(baseline.indices.every(i=>expected[i]===expected[0])).toBe(true);
  expect(await hasRedundantSemanticEvidence(old.clip,old.samples.length,tools,signal)).toBe(true);
  const missing=join(root,"not-a-source.mp4");
  for(const allowance of [0,1]){
   const expired=await adaptSemanticEvidence(missing,baselineStage,native,snap,baseline,old,tools,signal,allowance);
   expect(expired).toMatchObject({sampleSelection:"uniform-time-limit"});expect(expired.evidence).toBe(old);
   expect(existsSync(join(baselineStage,"visual-rank.rgb"))).toBe(false);expect(existsSync(join(baselineStage,"adapted"))).toBe(false);
  }
  await expect(adaptSemanticEvidence(missing,baselineStage,native,snap,baseline,old,tools,signal,60000)).rejects.toThrow("媒体工具失败");
  const aborted=new AbortController();aborted.abort();
  await expect(adaptSemanticEvidence(path,baselineStage,native,snap,baseline,old,tools,aborted.signal,60000)).rejects.toThrow("取消");
  const asset=await importMedia(path,project,tools);edit({type:"addAsset",asset});
  const scriptRevision=repo.snapshot().film.scriptRevision;
  edit({type:"setFilmOutline",outline:{id:"o",scriptRevision,scenes:[{id:"s",title:"门口",episodeId:"e"}],entities:[],beats:[{id:"up",kind:"action",sceneId:"s",text:text.slice(0,split),sourceStart:0,sourceEnd:split},{id:"down",kind:"action",sceneId:"s",text:text.slice(split+1),sourceStart:split+1,sourceEnd:text.length}]}});
  edit({type:"addDirectorProposal",proposal:{id:"p",scriptRevision,outlineId:"o",shots:[{id:"A",sceneId:"s",title:"抬起",durationTick:960000,beatIds:["up"],lines:[],referenceEntityIds:[]},{id:"B",sceneId:"s",title:"关回",durationTick:960000,beatIds:["down"],lines:[],referenceEntityIds:[]}]}});
  edit({type:"adoptDirectorProposal",proposalId:"p"});
  const before=repo.snapshot(),assetPath=repo.resolveAssetPath(asset.id),assetSha=sha(readFileSync(assetPath));let calls=0;
  const session=new GroupSemanticSession(async input=>{
   calls++;expect(input.sampleCount).toBe(14);expect(hashes(input.clip)).toEqual(indices.map(i=>expected[i]));expect(input.prompt).toContain("未采到");
   // Do not treat deterministic sample changes as model comprehension.
   return {raw:JSON.stringify({matches:["B1","B2"].map(id=>({id,status:"uncertain",firstSample:-1,lastSample:-1,evidence:"合成回归注入：未核实完整动作"}))}),model:{id:"fixture-not-a-model",revision:"test",runtime:"injected",modelSha256:"a".repeat(64),projectorSha256:"b".repeat(64),inputSha256:input.inputSha256,elapsedMs:1}};
  });
  const result=await session.run(repo,{...request,projectId:before.project.id,revision:before.revision,assetId:asset.id,modelDirectory:"never-executed",outputPath:join(root,"contact.png")},tools);
  expect(calls).toBe(1);expect(result.review.sampleSelection).toBe("visual-change-refined");expect(result.review.samples.map(s=>s.sourceFrame)).toEqual(indices);
  expect(result.review.samples.every(s=>s.projectFrame===s.sourceFrame&&s.nativePts===String(native.pts[s.sourceFrame]))).toBe(true);
  expect(result.review.findings.map(f=>f.status)).toEqual(["uncertain","uncertain"]);expect(sha(readFileSync(result.path))).toBe(result.review.sheet.sha256);
  expect(repo.snapshot()).toEqual(before);expect(sha(readFileSync(path))).toBe(source);expect(sha(readFileSync(assetPath))).toBe(assetSha);
  const narrow=await compare(path,root,{...request,startFrame:84,endFrame:111});
  expect(narrow.indices.filter(active).length).toBeGreaterThanOrEqual(6);expect(narrow.indices[0]).toBe(84);expect(narrow.indices.at(-1)).toBe(110);
  const short=await compare(path,root,{...request,startFrame:94,endFrame:106});expect(short.indices).toEqual(Array.from({length:12},(_,i)=>94+i));
  console.log(JSON.stringify({actualFrames:240,modelBudget:14,uniform:baseline.indices,refined:indices,uniformActionFrames:0,refinedActionFrames:indices.filter(active),narrowActionFrames:narrow.indices.filter(active),maxGap:[maxGap(baseline.indices),maxGap(indices)],rankMs:elapsedMs,realModelCalls:0,projectUnchanged:true}));
 }finally{repo.close();rmSync(root,{recursive:true,force:true});}
},120000);

it("actual decoded controls: no redistribution for still, smooth camera, isolated flash, global light pulse or independent noise; adjacent actions and long low contrast example",async()=>{
 const root=mkdtempSync(join(tmpdir(),"aivora-sampling-controls-"));
 try{
  let seed=0x41ab0;
  const noise=(f:Buffer,amp:number)=>Buffer.from(f.map(v=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return Math.max(0,Math.min(255,v+(seed%(2*amp+1))-amp));}));
  const smooth=(i:number)=>{const buf=Buffer.alloc(bytes);for(let y=0;y<height;y++)for(let x=0;x<width;x++){const src=(y*width+(x+Math.floor(i/2))%width)*3;still.copy(buf,(y*width+x)*3,src,src+3);}return buf;};
  const controls={still:()=>still,smooth,flash:(i:number)=>i===98?Buffer.alloc(bytes,255):still,light:(i:number)=>i>=96&&i<=100?Buffer.from(still.map(v=>v+20)):still,noise:(i:number)=>active(i)?noise(still,75):still};
  for(const [name,render] of Object.entries(controls)){
   const path=encode(root,name,Array.from({length:240},(_,i)=>render(i)));
   const {native,baseline,indices,elapsedMs}=await compare(path,root);expect(indices).toEqual(baseline.indices);
   if(name==="smooth"||name==="still"){
    const stage=join(root,name+"-gate");mkdirSync(stage);
    const old=await prepareSemanticEvidence(path,stage,native,snap,baseline.indices,tools,signal);
    // For distinct samples the missing source proves the optional source decode never starts.
    const gated=await adaptSemanticEvidence(name==="smooth"?join(root,"absent-source.mp4"):path,stage,native,snap,baseline,old,tools,signal,60000);
    expect(gated.sampleSelection).toBe(name==="smooth"?"uniform-distinct":"uniform-no-change");
    expect(gated.evidence).toBe(old);expect(existsSync(join(stage,"adapted"))).toBe(false);
   }
   console.log(JSON.stringify({control:name,unchangedUniform:true,rankMs:elapsedMs}));
  }
  const noisy=encode(root,"latch-noisy",Array.from({length:240},(_,i)=>noise(actionAt(i,94),4)));
  const n=await compare(noisy,root);expect(n.baseline.indices.filter(active)).toEqual([]);expect(n.indices.filter(active).length).toBeGreaterThan(0);
  const adjacent=encode(root,"adjacent",Array.from({length:240},(_,i)=>i>=58&&i<70?actionAt(i,58):actionAt(i,71)));
  const a=await compare(adjacent,root);expect(a.baseline.indices.filter(i=>i>=58&&i<70)).toEqual([]);expect(a.indices.some(i=>i>=58&&i<70)).toBe(true);expect(a.indices.some(i=>i>=71&&i<83)).toBe(true);
  const low=(i:number)=>{if(i<750||i>=762)return still;const f=Buffer.from(still),offset=Math.min(i-749,762-i)*2;for(let y=20-offset;y<32-offset;y++)for(let x=70;x<86;x++)for(let c=0;c<3;c++){const index=(y*width+x)*3+c;f[index]=Math.min(255,f[index]!+14);}return f;};
  const long=encode(root,"long-low",Array.from({length:1800},(_,i)=>low(i)));
  const original=hashes(long);expect(original.flatMap((h,i)=>h!==original[0]?[i]:[])).toEqual(Array.from({length:12},(_,i)=>750+i));
  const l=await compare(long,root);expect(l.native.pts).toHaveLength(1800);expect(l.baseline.indices.filter(i=>i>=750&&i<762)).toEqual([]);expect(l.indices.filter(i=>i>=750&&i<762)).toEqual([751]);
  console.log(JSON.stringify({noisy:n.indices.filter(active),adjacent:a.indices.filter(i=>i>=58&&i<83),long:l.indices.filter(i=>i>=750&&i<762),longMaxGap:[maxGap(l.baseline.indices),maxGap(l.indices)],longRankMs:l.elapsedMs,realModels:0}));
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);

it("fractional native PTS and nonzero half-open selection, actual non-CFR still rejects and cancellation leaves no rank file",async()=>{
 const root=mkdtempSync(join(tmpdir(),"aivora-sampling-clock-"));
 try{
  const path=encode(root,"fractional",Array.from({length:240},(_,i)=>actionAt(i,94)),"30000/1001");
  const range={...request,startFrame:75,endFrame:125},c=await compare(path,root,range);
  expect(c.native.base).toEqual({num:1,den:30000});expect(c.native.pts[94]).toBe(94094n);expect(c.indices[0]).toBe(75);expect(c.indices.at(-1)).toBe(124);
  const result=await prepareSemanticEvidence(path,root,c.native,snap,c.indices,tools,signal);
  expect(result.samples.map(s=>s.nativePts)).toEqual(c.indices.map(i=>String(1001*i)));
  expect(result.samples.some(s=>s.projectFrame===null)).toBe(true);const hashesForFractional=hashes(path,true);expect(hashes(result.clip)).toEqual(c.indices.map(i=>hashesForFractional[i]));
  const controller=new AbortController();controller.abort();
  await expect(refineSemanticSamples(path,root,c.native,c.baseline,tools,controller.signal)).rejects.toThrow("取消");
  expect(existsSync(join(root,"visual-rank.rgb"))).toBe(false);
  const pending=new AbortController(),scan=refineSemanticSamples(path,root,c.native,c.baseline,tools,pending.signal);
  pending.abort();await expect(scan).rejects.toThrow("取消");expect(existsSync(join(root,"visual-rank.rgb"))).toBe(false);
  const variable=encode(root,"variable",Array.from({length:20},()=>still),"30",["-vf","setpts=PTS+if(gte(N\\,10)\\,2/(30*TB)\\,0)","-fps_mode","passthrough"]);
  await expect(nativeFrames(variable,tools,signal)).rejects.toThrow("不是连续 CFR");
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
