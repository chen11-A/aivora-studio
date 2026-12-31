import {expect,it} from "vitest";
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {randomUUID,createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {createProject,type ProjectCommand} from "../core";
import {importMedia} from "../media";
import {compileTimeline,type TimelineDocument} from "../timeline";
import {GroupSemanticSession} from "./group-semantics";
const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
const sha=(value:Uint8Array)=>createHash("sha256").update(value).digest("hex");
const ff=(args:string[])=>{
 const r=spawnSync(tools.ffmpegPath,["-nostdin","-v","error","-threads","1","-filter_threads","1",...args],{maxBuffer:8*1024*1024,windowsHide:true,timeout:60000});
 if(r.status!==0)throw r.error??Error(r.stderr.toString());return r.stdout;
};
/** Original diagnostic texture, movement right then down. Actual images, not one-color cuts. */
function motionFrame(dx:number,dy:number){
 const width=96,height=64,bytes=Buffer.alloc(width*height*3);
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  const i=(y*width+x)*3,b=45+((x*3+y*7)%36);
  const foreground=x>=dx&&x<dx+18&&y>=dy&&y<dy+14;
  const checker=(Math.floor((x-dx)/3)+Math.floor((y-dy)/3))%2===0;
  bytes[i]=foreground?(checker?200:64):b;bytes[i+1]=foreground?(checker?90:190):b+16;bytes[i+2]=foreground?(checker?30:150):b+32;
 }
 return bytes;
}
it("same actual RGB sequence forward/reversed/last action missing, independent source IDs, injected beat protocol warns but never rearranges",async()=>{
 const scratch=mkdtempSync(join(tmpdir(),"aivora-semantic-order-")),project=join(scratch,"project");
 const timeline:TimelineDocument={version:1,width:320,height:180,frameRate:{num:30,den:1},audioMode:"tracks",tracks:[]};
 const text="方格物体向右移动。\n方格物体向下移动。";
 const repo=createProject(project,{title:"真实运动反事实协议",scriptText:text,episodes:[{id:"e",title:"第一集"}],timeline},compileTimeline);
 const edit=(command:ProjectCommand<TimelineDocument>)=>repo.execute({command,expectedRevision:repo.snapshot().revision,operationId:randomUUID()});
 try{
  const frames=[[10,10],[22,10],[34,10],[34,22],[34,34],[34,46]].map(([x,y])=>motionFrame(x!,y!));
  const sequences=[frames,[...frames].reverse(),[...frames.slice(0,3),frames[2]!,frames[2]!,frames[2]!]];
  const assets=[];
  for(let i=0;i<sequences.length;i++){
   const raw=join(scratch,"raw-"+i+".rgb"),path=join(scratch,"opaque-"+randomUUID()+".mkv");
   writeFileSync(raw,Buffer.concat(sequences[i]!));
   ff(["-f","rawvideo","-pix_fmt","rgb24","-s","96x64","-r","2","-i",raw,"-c:v","ffv1","-pix_fmt","bgr0",path]);
   const asset=await importMedia(path,project,tools);edit({type:"addAsset",asset});assets.push(asset);
  }
  expect(new Set(assets.map(a=>a.id)).size).toBe(3);
  const scriptRevision=repo.snapshot().film.scriptRevision,split=text.indexOf("\n");
  edit({type:"setFilmOutline",outline:{id:"o",scriptRevision,scenes:[{id:"s",title:"运动",episodeId:"e"}],entities:[],beats:[{id:"right",kind:"action",sceneId:"s",text:text.slice(0,split),sourceStart:0,sourceEnd:split},{id:"down",kind:"action",sceneId:"s",text:text.slice(split+1),sourceStart:split+1,sourceEnd:text.length}]}});
  edit({type:"addDirectorProposal",proposal:{id:"p",scriptRevision,outlineId:"o",shots:[{id:"A",sceneId:"s",title:"右",durationTick:240000,beatIds:["right"],lines:[],referenceEntityIds:[]},{id:"B",sceneId:"s",title:"下",durationTick:240000,beatIds:["down"],lines:[],referenceEntityIds:[]}]}});
  edit({type:"adoptDirectorProposal",proposalId:"p"});
  const before=repo.snapshot(),hashes:string[][]=[],sourceHashes=assets.map(a=>sha(readFileSync(join(project,a.relativePath))));
  const cases=[
   [{id:"B1",status:"match",firstSample:0,lastSample:2,evidence:"注入：向右"},{id:"B2",status:"match",firstSample:3,lastSample:5,evidence:"注入：向下"}],
   [{id:"B1",status:"match",firstSample:3,lastSample:5,evidence:"注入：后半段证据"},{id:"B2",status:"match",firstSample:0,lastSample:2,evidence:"注入：前半段证据"}],
   [{id:"B1",status:"match",firstSample:0,lastSample:2,evidence:"注入：向右"},{id:"B2",status:"uncertain",firstSample:-1,lastSample:-1,evidence:"注入：后半静态，内容未证"}]
  ];
  let index=0;
  const session=new GroupSemanticSession(async input=>{
   expect(input.sampleCount).toBe(6);expect(input.prompt).toContain("方格物体向右移动。");expect(input.prompt).toContain("方格物体向下移动。");
   hashes.push(ff(["-i",input.clip,"-map","0:v:0","-an","-pix_fmt","rgb24","-f","framehash","-hash","sha256","-"]).toString().split("\n").filter(s=>s&&!s.startsWith("#")).map(s=>s.split(",").at(-1)!.trim()));
   return {raw:JSON.stringify({matches:cases[index]}),model:{id:"explicit-injected-fixture",revision:"test",runtime:"not-a-model",modelSha256:"a".repeat(64),projectorSha256:"b".repeat(64),inputSha256:input.inputSha256,elapsedMs:1}};
  });
  for(index=0;index<assets.length;index++){
   const asset=assets[index]!;
   const result=await session.run(repo,{kind:"groupSemantic",projectId:before.project.id,revision:before.revision,episodeId:"e",assetId:asset.id,requestId:"case-"+index,shotIds:["A","B"],modelDirectory:"never-executed",outputPath:join(scratch,"evidence-"+index+".png")},tools);
   expect(result.review.targets.map(t=>t.beatId)).toEqual(["right","down"]);
   expect(result.review.samples.map(x=>x.projectFrame)).toEqual([0,15,30,45,60,75]);
   expect(result.review.orderConflicts).toEqual(index===1?[{expectedBefore:"B1",expectedAfter:"B2",kind:"reverse"}]:[]);
   expect(result.review.findings[1]!.status).toBe(index===2?"uncertain":"match");
   expect(repo.snapshot()).toEqual(before);
  }
  expect(hashes[1]).toEqual([...hashes[0]!].reverse());
  expect(hashes[2]).toEqual([...hashes[0]!.slice(0,3),hashes[0]![2],hashes[0]![2],hashes[0]![2]]);
  expect(assets.map(a=>sha(readFileSync(join(project,a.relativePath))))).toEqual(sourceHashes);
  console.log(JSON.stringify({actualMotionFrames:6,exactReverse:true,missingSecondMotionStatic:true,independentSources:3,confirmedTargetOrderUnchanged:true,fixtureModelOnly:true,originalProjectUnchanged:true}));
 }finally{repo.close();rmSync(scratch,{recursive:true,force:true});}
},120_000);
