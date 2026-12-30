import {randomUUID} from "node:crypto";
import {spawnSync} from "node:child_process";
import {join} from "node:path";
import {expect} from "vitest";
import type {Snapshot,WorkerRequest,WorkerEvent,WorkerEnvelope,WorkerResponse,RevisionEdit} from "../../app/contracts";
import type {TimelineDocument} from "../../timeline";
import type {ShotTake} from "../../production/types";

/** Production worker messages; only Electron's transport is substituted. Requests are serial. */
async function openTransport(){
 let onRequest!:(event:{data:WorkerEnvelope})=>void, answer!:(r:WorkerEvent)=>void;
 const key=Object.getOwnPropertyDescriptor(process,"parentPort");
 Object.defineProperty(process,"parentPort",{configurable:true,value:{on:(_event:string,fn:typeof onRequest)=>{onRequest=fn;},postMessage:(r:WorkerEvent)=>{if(!("ready" in r))answer(r);}}});
 try{await import("../../app/worker");}finally{if(key)Object.defineProperty(process,"parentPort",key);else Reflect.deleteProperty(process,"parentPort");}
 function request(request:WorkerRequest){const id=randomUUID();return new Promise<WorkerResponse>((resolve,reject)=>{answer=r=>{
  if("ready" in r||r.id!==id)reject(Error("unexpected worker reply"));
  else if(!r.ok)reject(Error(r.error));else resolve(r.response);
 };onRequest({data:{id,request}});});}
 return request;
}
let transport:ReturnType<typeof openTransport>|undefined;
export async function verifyAdoption(directory:string,dir:string,original:TimelineDocument,take:ShotTake,frames:number,expectAudioBlock=false){
 const request=await (transport??=openTransport());
 async function project(req:WorkerRequest){const r=await request(req);if(r.kind!=="project")throw Error("expected project response");return r.snapshot;}
 let s:Snapshot=await project({kind:"open",directory});
 const scope=()=>({projectId:s.project.id,revision:s.revision});
 const edit=async(edit:RevisionEdit)=>{s=await project({kind:"edit",...scope(),edit,operationId:randomUUID()});};
 const render=async(name:string)=>{const p=join(dir,name+".mp4");const r=await request({kind:"export",...scope(),outputPath:p});expect(r.kind).toBe("export");return p;};
 function ff(args:string[]){const r=spawnSync(process.env.AIVORA_FFMPEG_PATH||process.env.FFMPEG_PATH||"ffmpeg",["-nostdin","-v","error","-threads","1","-filter_threads","1",...args],{windowsHide:true});if(r.status!==0)throw r.error??Error(r.stderr.toString());return r.stdout;}
 const pixels=(p:string,n:number)=>ff(["-i",p,"-vf",`select=eq(n\\,${n}),scale=1:1`,"-frames:v","1","-threads","1","-pix_fmt","rgb24","-f","rawvideo","-"]);
 const pcm=(p:string)=>ff(["-i",p,"-map","0:a:0","-c:a","pcm_s16le","-f","s16le","-"]);
 try{
  if(expectAudioBlock){
   await expect(edit({type:"adoptShotTake",takeId:take.id})).rejects.toThrow("回片没有音轨");
   expect((await project({kind:"snapshot"})).timeline).toEqual(original);return;
  }
  const originalCut=await render("before-adopt");
  await edit({type:"adoptShotTake",takeId:take.id});
  const expected={...original,tracks:original.tracks.map(t=>t.kind!=="video"?t:{...t,clips:t.clips.map(c=>c.id!=="clip"?c:{...c,assetId:take.assetId,takeId:take.id,sourceInTick:0,sourceOutTick:frames*10000})})};
  expect(s.timeline).toEqual(expected);
  expect(s.production.takeSelections.find(t=>t.shotId===take.shotId)?.takeId).toBe(take.id);
  const adopted=await render("after-adopt"),before=pcm(originalCut),after=pcm(adopted);
  expect(before.some(v=>v!==0)).toBe(true);expect(after.equals(before)).toBe(true);
  const last=pixels(adopted,frames-1),next=pixels(adopted,frames);
  expect(last[0]).toBeLessThan(22);expect(last[2]).toBeGreaterThan(180); // blue, not magenta generation-only tail
  expect(next[1]).toBeGreaterThan(90);expect(next[0]).toBeLessThan(22);expect(next[2]).toBeLessThan(22); // green neighbour
  expect((s.assets.find(a=>a.id===take.assetId)?.durationTick??0)>take.sourceOutTick).toBe(true);
  await request({kind:"close"});s=await project({kind:"open",directory});
  expect(s.timeline).toEqual(expected);
  await edit({type:"undo"});expect(s.timeline).toEqual(original);expect(s.production.takeSelections[0]?.takeId).toBe("manual");
  await edit({type:"redo"});expect(s.timeline).toEqual(expected);
  await edit({type:"undo"});expect(s.timeline).toEqual(original);
 }finally{await request({kind:"close"});}
}
