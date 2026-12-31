import {expect,it,vi} from "vitest";
import {createHash,randomUUID} from "node:crypto";
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
import {createProject,type ProjectCommand} from "../core";
import {importMedia} from "../media";
import {compileTimeline,type TimelineDocument} from "../timeline";
import type {SemanticAdapter} from "./group-semantic-adapter";
import type {WorkerEnvelope,WorkerEvent,WorkerRequest,WorkerResponse} from "./contracts";

// Only the unqualified model inference itself is injected. The production Worker,
// media import, SQLite state, FFmpeg/ffprobe, clip and both contact sheets are real.
const adapter=vi.hoisted(()=>vi.fn<SemanticAdapter>());
vi.mock("./group-semantic-adapter",async original=>({...await original<typeof import("./group-semantic-adapter")>(),runLocalSemantic:adapter}));
const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
const sha=(bytes:Uint8Array)=>createHash("sha256").update(bytes).digest("hex");
const ff=(args:string[])=>{
 const r=spawnSync(tools.ffmpegPath,["-nostdin","-v","error","-threads","1","-filter_threads","1",...args],{maxBuffer:8*1024*1024,windowsHide:true,timeout:60000});
 if(r.status!==0)throw r.error??Error(r.stderr.toString());return r.stdout;
};
async function openTransport(){
 let listener!:(event:{data:WorkerEnvelope})=>void;
 const pending=new Map<string,(r:WorkerEvent)=>void>(),saved=Object.getOwnPropertyDescriptor(process,"parentPort");
 Object.defineProperty(process,"parentPort",{configurable:true,value:{on:(_event:string,fn:typeof listener)=>{listener=fn;},postMessage:(r:WorkerEvent)=>{if(!("ready" in r)){pending.get(r.id)?.(r);pending.delete(r.id);}}}});
 try{await import("./worker");}finally{if(saved)Object.defineProperty(process,"parentPort",saved);else Reflect.deleteProperty(process,"parentPort");}
 return(request:WorkerRequest)=>new Promise<WorkerResponse>((ok,no)=>{const id=randomUUID();pending.set(id,r=>{if("ready" in r)return;if(!r.ok)no(Error(r.error));else ok(r.response);});listener({data:{id,request}});});
}
function encode(root:string,name:string,width:number,sar:string){
 // Both encodings represent the same 192x108 display geometry, including a
 // 24x24 red marker and a true scene change. The coded raster differs.
 const height=108,frames=Array.from({length:6},(_,i)=>{
  const pixels=Buffer.alloc(width*height*3);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
   const cx=x*192/width,offset=(y*width+x)*3,b=(i<3?58:178)+(x+y)%13;
   const marker=cx>=48+i&&cx<72+i&&y>=36&&y<60;
   pixels[offset]=marker?240:b;pixels[offset+1]=marker?15:b;pixels[offset+2]=marker?15:b;
  }
  return pixels;
 });
 const raw=join(root,name+".rgb"),path=join(root,name+".mp4");writeFileSync(raw,Buffer.concat(frames));
 ff(["-f","rawvideo","-pix_fmt","rgb24","-s",width+"x"+height,"-r","2","-i",raw,"-an","-vf","setsar="+sar,"-c:v","libx264rgb","-crf","0","-threads","1","-video_track_timescale","30000",path]);
 rmSync(raw);return path;
}
const rgb=(path:string,filter?:string)=>ff(["-i",path,"-map","0:v:0","-an",...(filter?["-vf",filter]:[]),"-fps_mode","passthrough","-pix_fmt","rgb24","-threads:v","1","-f","rawvideo","-"]);
const oldFit="scale=336:190:force_original_aspect_ratio=decrease,pad=336:190:(ow-iw)/2:(oh-ih)/2,setsar=1,format=rgb24";
function measure(bytes:Buffer,width:number,height:number){
 expect(bytes.length).toBeGreaterThanOrEqual(width*height*3);
 let x0=width,x1=-1,y0=height,y1=-1,redX0=width,redX1=-1,redY0=height,redY1=-1;
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  const j=(y*width+x)*3,r=bytes[j]!,g=bytes[j+1]!,b=bytes[j+2]!;
  if(Math.max(r,g,b)>30){x0=Math.min(x0,x);x1=Math.max(x1,x);y0=Math.min(y0,y);y1=Math.max(y1,y);}
  if(r>150&&g<65&&b<65){redX0=Math.min(redX0,x);redX1=Math.max(redX1,x);redY0=Math.min(redY0,y);redY1=Math.max(redY1,y);}
 }
 expect(redX1).toBeGreaterThan(redX0);expect(redY1).toBeGreaterThan(redY0);
 return {width:x1-x0+1,height:y1-y0+1,markerWidth:redX1-redX0+1,markerHeight:redY1-redY0+1};
}
const checkFit=(m:ReturnType<typeof measure>,width:number,height:number,portrait=false)=>{
 expect(m.width).toBeGreaterThanOrEqual((portrait?height*9/16:width)-2);
 expect(m.width).toBeLessThanOrEqual((portrait?height*9/16:width)+2);
 expect(m.height).toBeGreaterThanOrEqual(height-2);
 expect(Math.abs(m.markerWidth/m.markerHeight-1)).toBeLessThan(0.14);
};

it("actual Worker semantic model clip and published evidence preserve display aspect, including rotated anamorphic sources; square pixels remain identical",async()=>{
 const scratch=mkdtempSync(join(tmpdir(),"aivora-evidence-geometry-")),project=join(scratch,"project"),cache=join(scratch,"cache");mkdirSync(cache);
 const timeline:TimelineDocument={version:1,width:320,height:180,frameRate:{num:30,den:1},audioMode:"tracks",tracks:[]};
 const text="红色方块向右。\n场景亮度变化。",split=text.indexOf("\n");
 const repo=createProject(project,{title:"显示几何证据",scriptText:text,episodes:[{id:"e",title:"第一集"}],timeline},compileTimeline);
 const edit=(command:ProjectCommand<TimelineDocument>)=>repo.execute({command,expectedRevision:repo.snapshot().revision,operationId:randomUUID()});
 let request:Awaited<ReturnType<typeof openTransport>>|undefined;
 try{
  const square=encode(scratch,"square",192,"1/1"),ana=encode(scratch,"anamorphic",144,"4/3"),rotated=join(scratch,"rotation.mp4");
  ff(["-display_rotation:v:0","90","-i",ana,"-map","0:v:0","-c:v","copy",rotated]);
  const paths=[square,ana,rotated],assets=[];
  for(const path of paths){const asset=await importMedia(path,project,tools);edit({type:"addAsset",asset});assets.push(asset);}
  const sourceHashes=paths.map(path=>sha(readFileSync(path))),importedHashes=assets.map(asset=>sha(readFileSync(repo.resolveAssetPath(asset.id))));
  const rev=repo.snapshot().film.scriptRevision;
  edit({type:"setFilmOutline",outline:{id:"o",scriptRevision:rev,scenes:[{id:"s",title:"变化",episodeId:"e"}],entities:[],beats:[{id:"left",kind:"action",sceneId:"s",text:text.slice(0,split),sourceStart:0,sourceEnd:split},{id:"light",kind:"action",sceneId:"s",text:text.slice(split+1),sourceStart:split+1,sourceEnd:text.length}]}});
  edit({type:"addDirectorProposal",proposal:{id:"p",scriptRevision:rev,outlineId:"o",shots:[{id:"A",sceneId:"s",title:"方块",durationTick:240000,beatIds:["left"],lines:[],referenceEntityIds:[]},{id:"B",sceneId:"s",title:"变化",durationTick:240000,beatIds:["light"],lines:[],referenceEntityIds:[]}]}});
  edit({type:"adoptDirectorProposal",proposalId:"p"});const original=repo.snapshot();repo.close();
  request=await openTransport();const opened=await request({kind:"open",directory:project});expect(opened).toMatchObject({kind:"project",snapshot:original});
  let index=0;const measured:unknown[]=[];adapter.mockImplementation(async input=>{
   const actual=rgb(input.clip);expect(input.sampleCount).toBe(6);expect(actual.length).toBe(6*336*190*3);expect(sha(readFileSync(input.clip))).toBe(input.inputSha256);
   if(index===0)expect(sha(actual)).toBe(sha(rgb(square,oldFit)));
   const model=measure(actual,336,190);checkFit(model,336,190,index===2);measured.push({source:index,model});
   return {raw:JSON.stringify({matches:["B1","B2"].map(id=>({id,status:"uncertain",firstSample:-1,lastSample:-1,evidence:"几何测试注入，未调用模型"}))}),model:{id:"not-a-model",revision:"test",runtime:"injected",modelSha256:"a".repeat(64),projectorSha256:"b".repeat(64),inputSha256:input.inputSha256,elapsedMs:1}};
  });
  for(index=0;index<assets.length;index++){
   const asset=assets[index]!,scope={projectId:original.project.id,revision:original.revision,episodeId:"e",assetId:asset.id};
   const sheet=join(cache,"semantic-"+index+".png"),cuts=join(cache,"cuts-"+index+".png");
   const result=await request({kind:"groupSemantic",...scope,requestId:"semantic-"+index,shotIds:["A","B"],modelDirectory:"injected-only",outputPath:sheet});
   if(result.kind!=="groupSemantic")throw Error("semantic response");
   expect(result.review.samples.map(s=>s.projectFrame)).toEqual([0,15,30,45,60,75]);
   expect(result.review.findings.map(f=>f.status)).toEqual(["uncertain","uncertain"]);expect(sha(readFileSync(sheet))).toBe(result.review.sheet.sha256);
   const sampleSheet=measure(rgb(sheet,"crop=168:95:0:0"),168,95);checkFit(sampleSheet,168,95,index===2);
   const mechanical=await request({kind:"groupCuts",...scope,requestId:"cuts-"+index,outputPath:cuts});
   if(mechanical.kind!=="groupCuts"||!mechanical.review.sheet)throw Error("mechanical cut evidence missing");
   expect(mechanical.review.candidates.some(c=>c.sourceFrame===3)).toBe(true);expect(sha(readFileSync(cuts))).toBe(mechanical.review.sheet.sha256);
   const cutSheet=measure(rgb(cuts,"crop=160:90:0:0"),160,90);checkFit(cutSheet,160,90,index===2);
   measured.push({source:index,sampleSheet,cutSheet});
   expect(await request({kind:"snapshot"})).toEqual(opened);
  }
  expect(adapter).toHaveBeenCalledTimes(3);expect(paths.map(path=>sha(readFileSync(path)))).toEqual(sourceHashes);
  expect(assets.map(asset=>sha(readFileSync(join(project,asset.relativePath))))).toEqual(importedHashes);
  console.log(JSON.stringify({actualWorker:true,SQLite:true,realFFmpeg:true,squarePixelHashUnchanged:true,measurements:measured,geometryOnly:true,realModelCalls:0,projectUnchanged:true}));
 }finally{await request?.({kind:"close"}).catch(()=>{});try{repo.close();}catch{/* closed */}rmSync(scratch,{recursive:true,force:true});}
},180000);
