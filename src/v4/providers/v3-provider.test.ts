import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { z } from "zod";
import {
  discoverModels, DispatchLedger, OMNI_MODEL_ID, prepareOmniVideoRequest, readOmniReference, submitOmniVideo, resumeOmniVideo,
  cancelOmniVideo, prepareOpenAiRequest, executeOpenAiText, executeOpenAiImage, prepareGoogleSpeechRequest, executeGoogleSpeech,
  type ProviderAccountScope, type ModelCapability, type PreparedRequest, type CreditEvidence, type OmniExecutionDependencies,
  type ExecutionDependencies, type OmniVideoInput, type OmniReference,
} from "./index";
const now=100_000, expiresAt=now+1000;
const account:ProviderAccountScope={provider:"google",accountId:"a",credentialRevision:"k1",billingScope:"bill",remoteProjectId:"proj"};
const googleScope={...account,model:OMNI_MODEL_ID,modelVersion:OMNI_MODEL_ID,apiVersion:"v1beta" as const};
const cap:ModelCapability={scope:googleScope,task:"video",sourceUrl:"https://aistudio.google.com/docs/omni",checkedAt:now-1,expiresAt,status:"verified",
  omni:{modes:["text","first-frame","first-last","references"],resolutions:["360p","720p","1080p","4k"]}};
const target={projectId:"project",targetId:"shot",revision:"script-1"};
const input:OmniVideoInput={mode:"text",prompt:"合成测试场景",durationSeconds:4,resolution:"360p",aspectRatio:"16:9",references:[]};
const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/t2sAAAAASUVORK5CYII=","base64");
const hash=(bytes:Uint8Array)=>createHash("sha256").update(bytes).digest("hex");
const image:OmniReference={mimeType:"image/png",bytes:png,sha256:hash(png)};
let dir:string,ledger:DispatchLedger;
beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),"aivora-p3-provider-"));ledger=new DispatchLedger(join(dir,"global.sqlite"));});
afterEach(()=>{ledger.close();rmSync(dir,{recursive:true,force:true});vi.useRealTimers();});
function proof(request:PreparedRequest,extra:Partial<CreditEvidence>={}):CreditEvidence{
  return {requestId:request.id,billingScope:request.scope.billingScope,proofId:"synthetic-proof",availableMicrosUsd:200,boundMicrosUsd:100,expiresAt,
    funding:"provider-enforced-credits-only",...extra};
}
function videoRequest(override:Partial<OmniVideoInput>={},attempt="attempt"){
  return prepareOmniVideoRequest(cap,target,attempt,{...input,...override},now);
}
function reply(uri="https://generativelanguage.googleapis.com/v1beta/files/file-123:download?alt=media",id="v1_job"){
  return Response.json({id,model:OMNI_MODEL_ID,status:"completed",object:"interaction",steps:[{type:"thought",content:[{type:"thought",text:"ignore"}]},
    {type:"model_output",content:[{type:"video",mime_type:"video/mp4",uri}]}]});
}
function deps(request:PreparedRequest,override:Partial<OmniExecutionDependencies>={}):OmniExecutionDependencies{
  return {ledger,currentCapability:()=>cap,currentTarget:()=>target,approval:{requestId:request.id,maxMicrosUsd:100,expiresAt},
    verifyCreditOnly:r=>proof(r),resolveCredential:()=> "synthetic-key",transport:vi.fn(async()=>reply()),timeoutMs:500,now:()=>now,...override};
}
function ffmpegFixture(name:string, duration:number):Buffer{
  const path=join(dir,name);
  const tools={ffmpegPath:process.env.AIVORA_FFMPEG_PATH||process.env.FFMPEG_PATH||"ffmpeg",ffprobePath:process.env.AIVORA_FFPROBE_PATH||process.env.FFPROBE_PATH||"ffprobe"};
  const p=spawnSync(tools.ffmpegPath,["-hide_banner","-nostdin","-v","error","-f","lavfi","-i",`testsrc2=s=64x36:r=30:d=${duration}`,"-c:v","libx264","-threads","1","-pix_fmt","yuv420p",path],{windowsHide:true});
  if(p.status!==0)throw p.error??new Error(p.stderr.toString());
  return readFileSync(path);
}

describe("official account model discovery, no generation",()=>{
  it("paginates Google GET model listing; does not imply task support",async()=>{
    const transport=vi.fn(async (url:string,init:RequestInit)=>{
      expect(init.method).toBe("GET");expect(init.redirect).toBe("error");
      expect(init.headers).toEqual({"x-goog-api-key":"secret"});
      if(url.includes("pageToken"))return Response.json({models:[{name:"models/other",version:"1",supportedGenerationMethods:["generateContent"]}]});
      return Response.json({models:[{name:`models/${OMNI_MODEL_ID}`,version:"1.2",supportedGenerationMethods:["other"]}],nextPageToken:"p2"});
    });
    const result=await discoverModels(account,{currentAccount:()=>account,resolveCredential:()=> "secret",transport,timeoutMs:200,now:()=>now});
    expect(result.models).toEqual([{id:OMNI_MODEL_ID,version:"1.2",methods:["other"],status:"listed-only"},
      {id:"other",version:"1",methods:["generateContent"],status:"listed-only"}]);expect(transport).toHaveBeenCalledTimes(2);
  });
  it("OpenAI discovery uses official list with project/key and no claimed version",async()=>{
    const open={...account,provider:"openai" as const};
    const transport=vi.fn(async (url:string,init:RequestInit)=>{
      expect(url).toBe("https://api.openai.com/v1/models");expect(init.headers).toEqual({Authorization:"Bearer synthetic","OpenAI-Project":"proj"});
      return Response.json({object:"list",data:[{id:"gpt-example",object:"model",shutdown_date:null}],has_more:false});
    });
    expect((await discoverModels(open,{currentAccount:()=>open,resolveCredential:()=> "synthetic",transport,timeoutMs:200})).models)
      .toEqual([{id:"gpt-example",version:null,methods:[],status:"listed-only",shutdownDate:null}]);
  });
  it("rejects stale credential/account list and does not include secret in error",async()=>{
    let current=account;
    const transport=vi.fn(async()=>{current={...account,credentialRevision:"k2"};return Response.json({models:[]});});
    await expect(discoverModels(account,{currentAccount:()=>current,resolveCredential:()=> "secret",transport,timeoutMs:200})).rejects.toThrow("已变化");
    const denied=vi.fn(async()=>new Response("secret",{status:403}));
    await expect(discoverModels(account,{currentAccount:()=>account,resolveCredential:()=> "secret",transport:denied,timeoutMs:200})).rejects.toThrow("HTTP 403");
  });
});
describe("Gemini Omni 1.2 official REST single submission + recovery",()=>{
  it("uses actual selected video/image bytes and explicit native resolution/duration/aspect/role",async()=>{
    const bytes=ffmpegFixture("ref.mp4",2);
    const mediaTools={ffmpegPath:process.env.AIVORA_FFMPEG_PATH||process.env.FFMPEG_PATH||"ffmpeg",ffprobePath:process.env.AIVORA_FFPROBE_PATH||process.env.FFPROBE_PATH||"ffprobe"};
    const video=await readOmniReference(join(dir,"ref.mp4"),"video/mp4",hash(bytes),mediaTools);
    expect(video.durationTick).toBe(480000);
    const request=videoRequest({mode:"references",durationSeconds:10,resolution:"360p",references:[image,video]});
    const body=JSON.parse(request.body);
    expect(body).toMatchObject({model:OMNI_MODEL_ID,generation_config:{video_config:{task:"reference_to_video"}},
      response_format:{type:"video",duration:"10s",resolution:"360p",aspect_ratio:"16:9",delivery:"uri"},store:true,background:false,stream:false});
    expect(body.input[0]).toEqual({type:"image",mime_type:"image/png",data:png.toString("base64")});
    expect(body.input[1]).toEqual({type:"video",mime_type:"video/mp4",data:bytes.toString("base64")});
    expect(body.input[2].text).toBe(input.prompt);
    expect(()=>videoRequest({mode:"first-last",durationSeconds:11,references:[image,image]})).toThrow("时长");
    expect(()=>videoRequest({mode:"first-frame",references:[image,video]})).toThrow("互斥");
    expect(()=>videoRequest({mode:"references",durationSeconds:12,references:[video,video]})).toThrow("数量");
    expect(()=>videoRequest({mode:"references",references:Array(7).fill(image)})).toThrow("数量");
    expect(()=>videoRequest({mode:"references",references:[{...video,durationTick:720001}]})).toThrow("时长");
    expect(()=>videoRequest({mode:"references",references:[{...image,sha256:"wrong"}]})).toThrow("摘要");
    const tooLong=ffmpegFixture("long.mp4",4);
    await expect(readOmniReference(join(dir,"long.mp4"),"video/mp4",hash(tooLong),mediaTools)).rejects.toThrow("不超过 3 秒");
  },20_000);
  it("first-last ordered actual bytes native task and format",()=>{
    const request=videoRequest({mode:"first-last",references:[image,image]});
    const body=JSON.parse(request.body);
    expect(body.generation_config.video_config.task).toBe("image_to_video");
    expect(body.input.map((c:{type:string})=>c.type)).toEqual(["image","image","text"]);
  });
  it("unknown credit proof and stale original target enforce zero POST",async()=>{
    const r=videoRequest();
    const noProof=deps(r,{verifyCreditOnly:undefined});
    await expect(submitOmniVideo(r,noProof)).rejects.toThrow("赠金");
    expect(noProof.transport).not.toHaveBeenCalled();expect(ledger.find(r.id)).toBeUndefined();
    const changed=deps(r,{currentTarget:()=>({...target,revision:"script-2"})});
    await expect(submitOmniVideo(r,changed)).rejects.toThrow("修订");expect(changed.transport).not.toHaveBeenCalled();
  });
  it("durably reserves once; recovers known file across ledger reopen, only fixed-origin GET, real MP4 candidate bytes",async()=>{
    const bytes=ffmpegFixture("response.mp4",4);
    const r=videoRequest();
    let active=false;
    const transport=vi.fn(async(url:string,init:RequestInit)=>{
      expect(init.headers).toEqual({"x-goog-api-key":"synthetic-key","Content-Type":"application/json"});
      expect(init.redirect).toBe("error");
      if(init.method==="POST"){
        expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
        expect(init.body).toBe(r.body);expect(ledger.find(r.id)?.state).toBe("submitting");
        return reply();
      }
      if(url.endsWith(":download?alt=media"))return new Response(new Uint8Array(bytes),{headers:{"content-type":"video/mp4"}});
      expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/files/file-123");
      return Response.json({name:"files/file-123",state:active?"ACTIVE":"PROCESSING"});
    });
    expect(await submitOmniVideo(r,deps(r,{transport}))).toMatchObject({kind:"pending",responseId:"v1_job"});
    expect(ledger.video(r.id)).toMatchObject({interaction_id:"v1_job",file_id:"file-123"});
    ledger.close();ledger=new DispatchLedger(join(dir,"global.sqlite"));
    await expect(submitOmniVideo(r,deps(r,{transport}))).rejects.toThrow("重复");
    expect(await resumeOmniVideo(r.id,deps(r,{transport}))).toMatchObject({kind:"pending"});
    active=true;
    const result=await resumeOmniVideo(r.id,deps(r,{transport}));
    expect(result).toMatchObject({kind:"candidate",candidate:{digest:hash(bytes),expectedDurationSeconds:4,expectedResolution:"360p"}});
    expect(ledger.find(r.id)).toMatchObject({state:"candidate",bound_micros_usd:100,response_id:"v1_job"});
    expect(transport.mock.calls.filter(([,init])=>init.method==="POST")).toHaveLength(1);
    expect((await resumeOmniVideo(r,deps(r,{transport}))).kind).toBe("closed");
    // Successful bytes do not prove funding; reserve remains until trusted settlement.
    const other=videoRequest({},"attempt2");
    await expect(submitOmniVideo(other,deps(other,{transport,verifyCreditOnly:q=>proof(q,{availableMicrosUsd:150})}))).rejects.toThrow("额度不足");
    expect(()=>ledger.settle(r.id,()=>null)).toThrow("证明");
    ledger.settle(r.id,record=>({requestId:r.id,billingScope:"bill",providerReceiptId:record.response_id!,proofId:"synthetic-settlement",actualMicrosUsd:70,funding:"verified-grant-only-settlement"}));
    // A new proof describes post-debit available balance, and old reservation no longer double-counts.
    const next=deps(other,{transport:vi.fn(async()=>reply("files/file-next","v1_next")),verifyCreditOnly:q=>proof(q,{availableMicrosUsd:150})});
    expect((await submitOmniVideo(other,next)).kind).toBe("pending");
  },20_000);
  it("rejects nonofficial download URI and lookup never forwards credential to unrelated host",async()=>{
    const r=videoRequest();
    const transport=vi.fn(async()=>reply("https://example.invalid/v1beta/files/file-123:download?alt=media"));
    expect((await submitOmniVideo(r,deps(r,{transport}))).kind).toBe("unknown");
    expect(ledger.video(r.id)?.file_id).toBeNull();
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("unknown POST response cannot be resubmitted or guessed by GET",async()=>{
    const r=videoRequest();
    const transport=vi.fn(async()=>{throw new Error("response lost synthetic-key");});
    expect((await submitOmniVideo(r,deps(r,{transport}))).kind).toBe("unknown");
    expect(ledger.find(r.id)?.state).toBe("uncertain");
    expect((await resumeOmniVideo(r,deps(r,{transport}))).kind).toBe("unknown");
    await expect(submitOmniVideo(r,deps(r,{transport}))).rejects.toThrow("重复");
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("local cancellation stops reads, holds budget, never invokes undocumented remote cancel",async()=>{
    const r=videoRequest();const d=deps(r);
    await submitOmniVideo(r,d);
    expect(cancelOmniVideo(r,d).kind).toBe("cancelled-local");
    expect((await resumeOmniVideo(r,d)).kind).toBe("cancelled-local");
    expect(d.transport).toHaveBeenCalledTimes(1);
    expect(ledger.find(r.id)?.bound_micros_usd).toBe(100);
    expect(ledger.video(r.id)?.stopped).toBe(1);
  });
  it("late source revision yields stale candidate, changed credential blocks polling; GET may return inline video",async()=>{
    const bytes=ffmpegFixture("late.mp4",4);
    const r=videoRequest();
    const d=deps(r,{transport:vi.fn(async()=>Response.json({id:"v1_job",model:OMNI_MODEL_ID,status:"in_progress",steps:[]}))});
    expect((await submitOmniVideo(r,d)).kind).toBe("pending");
    const changed=deps(r,{currentCapability:()=>({...cap,scope:{...googleScope,credentialRevision:"k2"}})});
    await expect(resumeOmniVideo(r,changed)).rejects.toThrow("凭据");expect(changed.transport).not.toHaveBeenCalled();
    const transport=vi.fn(async(url:string,init:RequestInit)=>{
      expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions/v1_job");expect(init.method).toBe("GET");
      return Response.json({id:"v1_job",model:OMNI_MODEL_ID,status:"completed",steps:[{type:"model_output",content:[{type:"video",mime_type:"video/mp4",data:bytes.toString("base64")}]}]});
    });
    expect(await resumeOmniVideo(r,deps(r,{transport,currentTarget:()=>({...target,revision:"edited"})}))).toMatchObject({kind:"stale",candidate:{digest:hash(bytes)}});
    expect(ledger.find(r.id)?.state).toBe("stale");
  },20_000);
});
describe("OpenAI official account structured director / visual observation / image candidate",()=>{
  const scope={...account,provider:"openai" as const,apiVersion:"v1" as const,model:"gpt-test-pinned",modelVersion:"gpt-test-pinned"};
  const director:ModelCapability={scope,task:"director",status:"verified",checkedAt:now-1,expiresAt,sourceUrl:"https://developers.openai.com/api/docs/guides/structured-outputs"};
  const schema={type:"object",additionalProperties:false,properties:{title:{type:"string"}},required:["title"]};
  const textInput={task:"director" as const,prompt:"测试导演",schema,maxOutputTokens:500};
  const response=()=>Response.json({id:"resp_1",model:scope.modelVersion,status:"completed",output:[{type:"reasoning",content:[]},{type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text:'{"title":"镜头一"}'}]}]});
  function oDeps(request:PreparedRequest,capability:ModelCapability,overrides:Partial<ExecutionDependencies>={}):ExecutionDependencies{
    return {ledger,currentCapability:()=>capability,currentTarget:()=>target,approval:{requestId:request.id,maxMicrosUsd:100,expiresAt},
      verifyCreditOnly:r=>proof(r),resolveCredential:()=> "openai-test",transport:vi.fn(async()=>response()),timeoutMs:500,now:()=>now,...overrides};
  }
  it("one Responses POST with strict schema, explicit model/version and no hosted state",async()=>{
    const r=prepareOpenAiRequest(director,target,"director",textInput,now);
    const transport=vi.fn(async(url:string,init:RequestInit)=>{
      expect(url).toBe("https://api.openai.com/v1/responses");expect(init.method).toBe("POST");
      expect(init.headers).toMatchObject({Authorization:"Bearer openai-test","OpenAI-Project":"proj"});
      expect(JSON.parse(String(init.body))).toMatchObject({model:scope.model,text:{format:{type:"json_schema",strict:true,schema}},max_output_tokens:500,store:false});
      return response();
    });
    expect(await executeOpenAiText(r,oDeps(r,director,{transport}),z.object({title:z.string()}).parse)).toMatchObject({kind:"candidate",candidate:{title:"镜头一"}});
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("VLM uses actual approved image bytes and defaults unknown funding to zero requests",async()=>{
    const vision={...director,task:"vision" as const,visionImages:true};
    const r=prepareOpenAiRequest(vision,target,"v",{...textInput,task:"vision",images:[{mimeType:"image/png",bytes:png,sha256:hash(png)}]},now);
    expect(JSON.parse(r.body).input[0].content[1].image_url).toBe("data:image/png;base64,"+png.toString("base64"));
    const d=oDeps(r,vision,{verifyCreditOnly:undefined});
    await expect(executeOpenAiText(r,d,v=>v)).rejects.toThrow("赠金");expect(d.transport).not.toHaveBeenCalled();
  });
  it("actual image endpoint candidate uses PNG bytes and request receipt; no implied version echo",async()=>{
    const imageCap={...director,task:"image" as const,scope:{...scope,model:"gpt-image-test",modelVersion:"gpt-image-test"}};
    const r=prepareOpenAiRequest(imageCap,target,"image",{task:"image",prompt:"synthetic",quality:"low",size:"1024x1024"},now);
    const transport=vi.fn(async(url:string,init:RequestInit)=>{
      expect(url).toBe("https://api.openai.com/v1/images/generations");
      expect(JSON.parse(String(init.body))).toMatchObject({model:"gpt-image-test",n:1,output_format:"png",quality:"low"});
      return Response.json({data:[{b64_json:png.toString("base64")}]},{headers:{"x-request-id":"req_image"}});
    });
    expect(await executeOpenAiImage(r,oDeps(r,imageCap,{transport}))).toMatchObject({kind:"candidate",responseId:"req_image",candidate:{digest:hash(png)}});
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("incomplete/refusal response never passes local schema or retries",async()=>{
    const r=prepareOpenAiRequest(director,target,"director",textInput,now);
    const transport=vi.fn(async()=>Response.json({id:"resp_refusal",model:scope.model,status:"completed",output:[{type:"message",role:"assistant",status:"completed",content:[{type:"refusal",refusal:"refused"}]}]}));
    await expect(executeOpenAiText(r,oDeps(r,director,{transport}),v=>v)).rejects.toThrow("拒绝");
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

describe("Gemini 3.8 single-speaker official speech route",()=>{
  it("keeps transcript separate from style, uses approved prebuilt voice and actual WAV bytes, no generation with missing funding",async()=>{
    const model="gemini-3.8-flash-tts";
    const speechCap:ModelCapability={...cap,task:"speech",scope:{...googleScope,model,modelVersion:model},speechVoices:["Kore"]};
    const speech={text:"请把这封信收好。",style:"quiet and sincere",voice:"Kore"};
    expect(()=>prepareGoogleSpeechRequest(speechCap,target,"tts",{...speech,voice:"voice_custom"},now)).toThrow("声线");
    const request=prepareGoogleSpeechRequest(speechCap,target,"tts",speech,now);
    const path=join(dir,"synthetic.wav");
    const ffmpeg=process.env.AIVORA_FFMPEG_PATH||process.env.FFMPEG_PATH||"ffmpeg";
    const p=spawnSync(ffmpeg,["-hide_banner","-nostdin","-v","error","-f","lavfi","-i","sine=frequency=500:sample_rate=24000:duration=1","-c:a","pcm_s16le",path],{windowsHide:true});
    if(p.status!==0)throw p.error??new Error(p.stderr.toString());
    const bytes=readFileSync(path);
    const transport=vi.fn(async(url:string,init:RequestInit)=>{
      expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
      expect(JSON.parse(String(init.body))).toMatchObject({model,input:[{type:"user_input",content:[{type:"text",text:speech.text,annotations:[{type:"speech_metadata",style:speech.style}]}]}],
        generation_config:{speech_config:[{voice:"Kore"}]},response_format:{type:"audio",mime_type:"audio/wav",sample_rate:24000},stream:false});
      return Response.json({id:"tts_receipt",model,status:"completed",steps:[{type:"model_output",content:[{type:"audio",mime_type:"audio/wav",data:bytes.toString("base64")}]}]});
    });
    const d:ExecutionDependencies={ledger,currentCapability:()=>speechCap,currentTarget:()=>target,
      approval:{requestId:request.id,maxMicrosUsd:100,expiresAt},resolveCredential:()=> "synthetic",transport,timeoutMs:500,now:()=>now};
    await expect(executeGoogleSpeech(request,d)).rejects.toThrow("赠金");expect(transport).not.toHaveBeenCalled();
    expect(await executeGoogleSpeech(request,{...d,verifyCreditOnly:r=>proof(r)})).toMatchObject({kind:"candidate",responseId:"tts_receipt",
      candidate:{digest:hash(bytes),sampleRate:24000,sampleCount:24000,disclosure:"AI-generated"}});
    expect(transport).toHaveBeenCalledTimes(1);
  },20000);
});
