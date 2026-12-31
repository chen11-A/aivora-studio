import {expect,it} from "vitest";
import {unlinkSync} from "node:fs";
import {mkdtemp,writeFile,readFile,readdir,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {SpeechAuditionPreviewSession} from "./speech-audition-preview";
import type {SpeechAuditionRequest} from "./speech-audition-contract";
import type {WorkerRequest,WorkerResponse} from "./contracts";

it("old cancelled reply cannot publish or revoke a newer private audio URL; actual bytes must match Worker receipt",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"aivora-audition-preview-"));
 const pending:{query:Extract<WorkerRequest,{kind:"speechAudition"}>;reply(r:WorkerResponse):void}[]=[];
 const urls=new Map<string,string>(),cancelled:string[]=[];
 const main=new SpeechAuditionPreviewSession({
  send:async q=>{if(q.kind!=="speechAudition")throw Error("unexpected");return new Promise(ok=>pending.push({query:q,reply:ok}));},
  cancel:q=>{cancelled.push(q.requestId);return Promise.resolve();},
  publish:path=>{const url="test:"+path;urls.set(url,path);return url;},
  revoke:url=>{const path=urls.get(url);urls.delete(url);if(path)unlinkSync(path);}
 });
 const req=(id:string):SpeechAuditionRequest=>({kind:"speechAudition",projectId:"p",revision:1,requestId:id,selection:{episodeId:"e",lineId:"l",language:"zh",mode:"bound"}});
 async function finish(index:number,content:string,expected=content){
  const entry=pending[index]!,q=entry.query;
  await writeFile(q.outputPath,content,{flag:"wx"});
  entry.reply({kind:"speechAudition",projectId:q.projectId,revision:q.revision,requestId:q.requestId,path:q.outputPath,
   audio:{assetId:"a",name:"source",sourceSha256:"a".repeat(64),sourceInTick:0,sourceOutTick:10,sampleRate:24000,channels:1,sampleCount:1,sha256:createHash("sha256").update(expected).digest("hex"),byteLength:Buffer.byteLength(content)}});
 }
 try{
  const old=main.prepare(req("old"),dir);main.release({...req("old"),kind:"releaseSpeechAudition"});
  const newer=main.prepare(req("newer"),dir);expect(cancelled).toEqual([pending[0]!.query.requestId]);expect(pending[0]!.query.requestId).not.toBe("old");
  await finish(1,"new local bytes");const result=await newer;if(result.kind!=="speechAudition")throw Error("new result");
  expect(result.requestId).toBe("newer");expect(result).not.toHaveProperty("path");expect(result).not.toHaveProperty("bytes");
  await finish(0,"late old bytes");expect(await old).toEqual({kind:"cancelled"});expect(await readdir(dir)).toHaveLength(1);
  expect(await readFile(urls.get(result.url)!,"utf8")).toBe("new local bytes");
  main.release({...req("old"),kind:"releaseSpeechAudition"});expect(urls.has(result.url)).toBe(true);
  main.release({...req("newer"),kind:"releaseSpeechAudition"});expect(urls.size).toBe(0);
  const tampered=main.prepare(req("tampered"),dir);const failed=expect(tampered).rejects.toThrow("缓存内容校验");
  await finish(2,"changed","original");await failed;expect(urls.size).toBe(0);
  expect(await readdir(dir)).toEqual([]);
 }finally{await rm(dir,{recursive:true,force:true});}
});
