import {expect,it} from "vitest";
import {unlinkSync} from "node:fs";
import {mkdtemp,writeFile,readdir,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {GroupCutPreviewSession} from "./group-cut-preview";
import type {GroupCutRequest,GroupCutReview} from "./group-cut-contract";
import type {WorkerRequest,WorkerResponse} from "./contracts";

it("new source cannot receive a late released preview, tampered sheet rejected, no private path in Desktop result",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"aivora-cut-preview-"));
 const pending:{query:Extract<WorkerRequest,{kind:"groupCuts"}>;reply(r:WorkerResponse):void}[]=[];
 const urls=new Map<string,string>(),cancelled:string[]=[];
 const main=new GroupCutPreviewSession({send:async q=>{if(q.kind!=="groupCuts")throw Error("unexpected request");return new Promise(ok=>pending.push({query:q,reply:ok}));},
  cancel:q=>{cancelled.push(q.requestId);return Promise.resolve();},publish:path=>{const url="test:"+path;urls.set(url,path);return url;},
  revoke:url=>{const path=urls.get(url);if(path)unlinkSync(path);urls.delete(url);}});
 const req=(id:string):GroupCutRequest=>({kind:"groupCuts",projectId:"p",revision:1,episodeId:"e",assetId:id,requestId:id});
 const release=(id:string)=>main.release({kind:"releaseGroupCuts",projectId:"p",revision:1,requestId:id});
 async function finish(index:number,content:string,expected=content){
  const entry=pending[index]!,q=entry.query;
  await writeFile(q.outputPath,content,{flag:"wx"});
  const review:GroupCutReview={assetId:q.assetId,sourceSha256:"a".repeat(64),sourceByteLength:100,nativeFrameCount:2,nativeTimeBase:{num:1,den:30},firstPts:"0",method:"ffmpeg-scdet",version:"test",threshold:10,totalCandidates:1,candidates:[{sourceFrame:1,nativePts:"1",relativeTickNumerator:"240000",relativeTickDenominator:"30",score:50,projectFrame:1,beforeTile:0,afterTile:1}],sheet:{sha256:createHash("sha256").update(expected).digest("hex"),byteLength:Buffer.byteLength(content),columns:2,rows:1,tileFrames:[0,1]}};
  entry.reply({kind:"groupCuts",projectId:q.projectId,revision:q.revision,episodeId:q.episodeId,assetId:q.assetId,requestId:q.requestId,path:q.outputPath,review});
 }
 try{
  const old=main.prepare(req("old"),dir);release("old");
  const newer=main.prepare(req("newer"),dir);expect(cancelled).toEqual([pending[0]!.query.requestId]);expect(pending[0]!.query.requestId).not.toBe("old");
  await finish(1,"new bytes");const result=await newer;if(result.kind!=="groupCuts"||!result.url)throw Error("new result");
  expect(result.requestId).toBe("newer");expect(result).not.toHaveProperty("path");
  await finish(0,"late bytes");expect(await old).toEqual({kind:"cancelled"});expect(await readdir(dir)).toHaveLength(1);
  release("old");expect(urls.has(result.url)).toBe(true);release("newer");expect(urls.size).toBe(0);
  const tampered=main.prepare(req("tampered"),dir),failed=expect(tampered).rejects.toThrow("证据实际内容校验");
  await finish(2,"tampered","original");await failed;expect(urls.size).toBe(0);expect(await readdir(dir)).toEqual([]);
 }finally{await rm(dir,{recursive:true,force:true});}
});
