import {expect,it,vi} from "vitest";
import {mkdtemp,rm,readdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {GroupSemanticPreviewSession} from "./group-semantic-preview";
import type {GroupSemanticRequest} from "./group-semantic-contract";
import type {WorkerRequest,WorkerResponse} from "./contracts";
it("cancelled native picker never dispatches, explicit fresh selection owns the path; renderer path is ignored",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"aivora-semantic-main-"));
 const waiting:((path:string|undefined)=>void)[]=[];
 const send=vi.fn<(request:WorkerRequest)=>Promise<WorkerResponse>>(async()=>{throw Error("fixture failure");});
 const cancel=vi.fn();
 const main=new GroupSemanticPreviewSession({chooseModel:()=>new Promise(ok=>waiting.push(ok)),send,cancel,publish:()=>{throw Error("must not publish");},revoke:()=>{}});
 const req=(requestId:string):GroupSemanticRequest=>({kind:"groupSemantic",projectId:"p",revision:2,episodeId:"e",assetId:"v",shotIds:["a","b"],requestId});
 try{
  const old=main.prepare(req("old"),dir);
  main.release({kind:"releaseGroupSemantic",projectId:"p",revision:2,requestId:"old"});
  const fresh=main.prepare({...req("new"),modelDirectory:"/forged",outputPath:"/forged"} as GroupSemanticRequest,dir);
  waiting[0]!("/cancelled");expect(await old).toEqual({kind:"cancelled"});expect(send).not.toHaveBeenCalled();
  waiting[1]!("/native");await expect(fresh).rejects.toThrow("fixture failure");
  expect(send).toHaveBeenCalledTimes(1);expect(send.mock.calls[0]![0]).toMatchObject({kind:"groupSemantic",modelDirectory:"/native"});
  expect(send.mock.calls[0]![0]).not.toMatchObject({outputPath:"/forged",requestId:"new"});
  expect(cancel).not.toHaveBeenCalled();expect(await readdir(dir)).toEqual([]);
 }finally{await rm(dir,{recursive:true,force:true});}
});
