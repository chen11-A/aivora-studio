import {expect,it} from "vitest";
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {createHash,randomUUID} from "node:crypto";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {execFileSync} from "node:child_process";
import {createProject,type ProjectCommand} from "../core";
import {importMedia} from "../media";
import {compileTimeline,type TimelineDocument} from "../timeline";
import {GroupSemanticSession} from "./group-semantics";

// Disabled by default; a local, byte-identified DeepMind Perception Test video
// and an explicitly supplied official GPU bundle. Nothing is downloaded.
const video=process.env.AIVORA_F06_BENCH_VIDEO,bundle=process.env.AIVORA_F06_BENCH_BUNDLE;
const sha=(data:Uint8Array)=>createHash("sha256").update(data).digest("hex");
const sourceSha="3650937f112216580776780a6b3bf8e11587bfe2bc526c5348128383eaec5cd1";
const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
function ff(args:string[]){return execFileSync(tools.ffmpegPath,["-v","error","-nostdin","-threads","1","-filter_threads","1",...args],{timeout:60_000,maxBuffer:8*1024**2});}
function controls(dir:string,source:string){
 expect(sha(readFileSync(source))).toBe(sourceSha);
 // Official labels: clap frames 0–27; pour frames 232–397. Swap blocks, not
 // individual frames: reversing a pour would change the action, not its order.
 const ids=[0,8,16,24,241,275,312,356],size=320*180*3;
 const bytes=ff(["-i",source,"-map","0:v:0","-vf","select='"+ids.map(n=>"eq(n,"+n+")").join("+")+"',scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,setsar=1","-fps_mode","passthrough","-an","-pix_fmt","rgb24","-f","rawvideo","-"]);
 expect(bytes.length).toBe(8*size);
 const frames=ids.map((_,i)=>bytes.subarray(i*size,(i+1)*size));expect(new Set(frames.map(sha)).size).toBe(8);
 return [[...frames],[...frames.slice(4),...frames.slice(0,4)],[...frames.slice(0,4),...Array<Buffer>(4).fill(frames[3]!)]].map(sequence=>{
  const id=randomUUID(),raw=join(dir,id+".rgb"),file=join(dir,id+".mkv");writeFileSync(raw,Buffer.concat(sequence));
  ff(["-f","rawvideo","-pix_fmt","rgb24","-s","320x180","-r","2","-i",raw,"-c:v","ffv1","-pix_fmt","bgr0",file]);
  const decoded=ff(["-i",file,"-map","0:v:0","-pix_fmt","rgb24","-f","rawvideo","-"]);expect(sha(decoded)).toBe(sha(Buffer.concat(sequence)));return file;
 });
}
it.skipIf(!video)("rebuilds three lossless controls from identified, independently annotated real video (not model inference)",()=>{
 const dir=mkdtempSync(join(tmpdir(),"aivora-f06-controls-"));try{expect(controls(dir,video!)).toHaveLength(3);}finally{rmSync(dir,{recursive:true,force:true});}
});
it.skipIf(!video||!bundle)("requires real offline GPU findings on actual actions, reordered blocks and an absent action using the product session",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"aivora-f06-qualify-")),project=join(dir,"project"),out=join(dir,"review");mkdirSync(out);
 const texts=["人拍手。","人从壶向玻璃杯倒水。","狗进入画面。"],script=texts.join("\n");
 const timeline:TimelineDocument={version:1,width:320,height:180,frameRate:{num:30,den:1},audioMode:"tracks",tracks:[]};
 const repo=createProject(project,{title:"独立动作盲测",scriptText:script,episodes:[{id:"e",title:"第一集"}],timeline},compileTimeline);
 const edit=(command:ProjectCommand<TimelineDocument>)=>repo.execute({command,expectedRevision:repo.snapshot().revision,operationId:randomUUID()});
 try{
  const assets=[];for(const file of controls(dir,video!)){const a=await importMedia(file,project,tools);edit({type:"addAsset",asset:a});assets.push(a);}
  const scriptRevision=repo.snapshot().film.scriptRevision;
  const beats=texts.map((text,i)=>({id:"b"+i,kind:"action" as const,sceneId:"s",text,sourceStart:script.indexOf(text),sourceEnd:script.indexOf(text)+text.length}));
  edit({type:"setFilmOutline",outline:{id:"o",scriptRevision,scenes:[{id:"s",episodeId:"e",title:"动作"}],entities:[],beats}});
  const shots=beats.map((b,i)=>({id:"s"+i,sceneId:"s",title:"镜头"+(i+1),beatIds:[b.id],durationTick:240000,lines:[],referenceEntityIds:[]}));
  edit({type:"addDirectorProposal",proposal:{id:"p",scriptRevision,outlineId:"o",shots}});edit({type:"adoptDirectorProposal",proposalId:"p"});
  const session=new GroupSemanticSession(),snapshot=repo.snapshot();
  for(const [i,a] of assets.entries()){
   const {review}=await session.run(repo,{kind:"groupSemantic",projectId:snapshot.project.id,revision:snapshot.revision,episodeId:"e",assetId:a.id,shotIds:shots.map(s=>s.id),requestId:randomUUID(),outputPath:join(out,i+".png"),modelDirectory:bundle!,requireVulkan:true},tools);
   expect(repo.snapshot()).toEqual(snapshot);expect(sha(readFileSync(join(project,a.relativePath)))).toBe(a.sha256);expect(review.model.runtime).toContain("Vulkan");expect(review.sourceSha256).toBe(a.sha256);
   const [clap,pour,dog]=review.findings;expect(dog!.status).not.toBe("match");
   for(const [f,block] of [[clap!,i===1?1:0],[pour!,i===0?1:i===1?0:-1]] as const){
    if(block<0){expect(f.status).not.toBe("match");expect(f.firstSample).toBeNull();continue;}
    expect(f.status).toBe("match");const first=review.samples[f.firstSample!]!.sourceFrame,last=review.samples[f.lastSample!]!.sourceFrame;
    expect(first).toBeGreaterThanOrEqual(4*block);expect(last).toBeGreaterThan(first);expect(last).toBeLessThan(4*block+4);
   }
   expect(review.orderConflicts.some(c=>c.kind==="reverse")).toBe(i===1);
  }
 }finally{repo.close();rmSync(dir,{recursive:true,force:true});}
},780_000);
