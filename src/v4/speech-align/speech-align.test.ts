import { mkdtemp,readFile,rm,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { beforeAll,afterAll,beforeEach,afterEach,describe,it,expect,vi } from "vitest";
import { DispatchLedger,type CreditEvidence,type PreparedRequest } from "../providers";
import { readApprovedSpeechAudio,prepareTranscription,executeTranscription,parseSpeechEvidence,TRANSCRIBE_MODEL,type ApprovedSpeechAudio,type TranscriptionCapability,type PreparedTranscription,type TranscriptionDependencies } from "./index";
const tools={ffmpegPath:process.env.AIVORA_FFMPEG_PATH||process.env.FFMPEG_PATH||"ffmpeg",ffprobePath:process.env.AIVORA_FFPROBE_PATH||process.env.FFPROBE_PATH||"ffprobe"};
const t=240_000, now=123_000, expiresAt=now+10_000;
const scope={provider:"google" as const,accountId:"synthetic",credentialRevision:"rev-key",billingScope:"bill",remoteProjectId:"test",model:TRANSCRIBE_MODEL,modelVersion:TRANSCRIBE_MODEL,apiVersion:"v1beta" as const};
const cap:TranscriptionCapability={scope,task:"transcription",sourceUrl:"https://aistudio.google.com/docs/transcribe",status:"verified",checkedAt:now-1,expiresAt,wordTimestamps:true,diarization:true};
const target={projectId:"project",targetId:"clip",revision:"script-1"};
const expectedTurns=[{lineId:"line-1",characterId:"Character-A",text:"你好"},{lineId:"line-2",characterId:"Character-B",text:"世界"}];
let root:string,clip:string,bytes:Buffer,audio:ApprovedSpeechAudio;
let ledger:DispatchLedger,work:string;
const hash=(data:Uint8Array)=>createHash("sha256").update(data).digest("hex");
beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),"aivora-asr-fixtures-"));clip=join(root,"selected clip.wav");
  // Non-speech, non-musical synthetic test signal. Recognition response below
  // is an injected fixture testing the protocol, not actual signal interpretation.
  const p=spawnSync(tools.ffmpegPath,["-hide_banner","-nostdin","-v","error","-f","lavfi","-i","sine=frequency=1000:sample_rate=24000:duration=1.5","-c:a","pcm_s16le",clip],{windowsHide:true});
  if(p.status!==0)throw p.error??new Error(p.stderr.toString());
  bytes=await readFile(clip);
  audio=await readApprovedSpeechAudio(clip,hash(bytes),tools);
},20000);
afterAll(async()=>{if(root)await rm(root,{recursive:true,force:true});});
beforeEach(async()=>{work=await mkdtemp(join(tmpdir(),"aivora-asr-ledger-"));ledger=new DispatchLedger(join(work,"global.sqlite"));});
afterEach(async()=>{ledger.close();await rm(work,{recursive:true,force:true});vi.useRealTimers();});
const placement={timelineStartTick:3*t,clipDurationTick:1.5*t,sourceInTick:8*t};
function makeRequest(attempt="asr-1"){
  return prepareTranscription(cap,target,attempt,{audio,placement,expectedTurns,diarization:true,languageCodes:["cmn-Hans-CN"]},now);
}
function proof(r:PreparedRequest,extras:Partial<CreditEvidence>={}):CreditEvidence{return{
  requestId:r.id,billingScope:r.scope.billingScope,proofId:"synthetic-grant",availableMicrosUsd:150,boundMicrosUsd:100,expiresAt,funding:"provider-enforced-credits-only",...extras,
};}
function annotations(){return [
  {type:"word_info",text:"你好",speaker:"spk:1",language_code:"zh",start_offset:"0.250s",end_offset:"0.800s",start_index:0,end_index:6},
  {type:"word_info",text:"世界",speaker:"spk:0",language_code:"zh",start_offset:"0.900s",end_offset:"1.200s",start_index:9,end_index:15},
];}
function raw(annotationsValue:unknown[]=annotations(),text="你好，世界",extra:object={}){
  return {id:"interactions/abc123",status:"completed",steps:[
    {type:"user_input",content:[{type:"text",text:"never use this as result",annotations:[]}]},
    {type:"thought",content:[{type:"text",text:"ignore thought"}]},
    {type:"model_output",content:[{type:"text",text,annotations:annotationsValue}]},
  ],...extra};
}
function deps(p:PreparedTranscription,overrides:Partial<TranscriptionDependencies>={}):TranscriptionDependencies{return{
  ledger,currentCapability:()=>cap,currentTarget:()=>target,currentBasis:()=>true,approval:{requestId:p.request.id,maxMicrosUsd:100,expiresAt},
  verifyCreditOnly:r=>proof(r),resolveCredential:()=> "synthetic-key",transport:vi.fn(async()=>Response.json(raw())),now:()=>now,timeoutMs:500,...overrides,
};}
function evidenceBasis(){return {...makeRequest().basis,requestedModel:TRANSCRIBE_MODEL};}

describe("verified selected clip + actual Gemini Transcribe REST wire",()=>{
  it("proves exact decoded WAV duration and rejects wrong digest/trim/forged source",async()=>{
    expect(audio).toMatchObject({sampleRate:24000,sampleCount:36000,durationTick:360000,channels:1,sha256:hash(bytes)});
    await expect(readApprovedSpeechAudio(clip,"0".repeat(64),tools)).rejects.toThrow("已改变");
    const truncated=join(work,"truncated.wav");const broken=bytes.subarray(0,bytes.length-2);
    await writeFile(truncated,broken);
    await expect(readApprovedSpeechAudio(truncated,hash(broken),tools)).rejects.toThrow("完整 WAV");
    expect(()=>prepareTranscription(cap,target,"bad",{audio,placement:{...placement,clipDurationTick:t},expectedTurns,diarization:true},now)).toThrow("完全一致");
    expect(()=>prepareTranscription(cap,target,"bad",{audio:{...audio},placement,expectedTurns,diarization:true},now)).toThrow("未通过");
  });
  it("sends only exact selected audio in official verbatim mode with word timing and diarization, not source text",async()=>{
    const p=makeRequest();
    const transport=vi.fn(async(url:string,init:RequestInit)=>{
      expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
      expect(init.method).toBe("POST");expect(init.redirect).toBe("error");
      expect(init.headers).toEqual({"x-goog-api-key":"synthetic-key","Content-Type":"application/json"});
      const body=JSON.parse(String(init.body));
      expect(body).toEqual({model:TRANSCRIBE_MODEL,input:[{type:"audio",data:bytes.toString("base64"),mime_type:"audio/wav"}],
        generation_config:{transcription_config:{mode:{type:"verbatim",timestamp_granularities:["word"],diarization_mode:"speaker"},language_codes:["cmn-Hans-CN"]}},
        store:false,stream:false,background:false});
      expect(String(init.body)).not.toContain("Character-A");expect(String(init.body)).not.toContain("你好");
      expect(ledger.find(p.request.id)?.state).toBe("submitting");
      return Response.json(raw());
    });
    const result=await executeTranscription(p,deps(p,{transport}));
    expect(result).toMatchObject({kind:"candidate",responseId:"interactions/abc123"});
    const e=result.evidence;
    expect(e).toMatchObject({audioSha256:hash(bytes),sampleCount:36000,requestedModel:TRANSCRIBE_MODEL,returnedModel:null,
      timingStatus:"word-evidence",timingCoverage:"complete-text",speakerIdentity:"unverified",providerConfidence:null,review:"unreviewed",
      comparison:{status:"format-only",speakerIdentity:"unverified"}});
    expect(e.words[0]).toMatchObject({text:"你好",startTick:3*t+60000,endTick:3*t+192000,clipStartTick:60000,sourceStartTick:8*t+60000,speakerLabel:"spk:1",textByteRange:{start:0,end:6,contentIndex:0}});
    expect(e.words[1]).toMatchObject({text:"世界",startTick:3*t+216000,endTick:3*t+288000,speakerLabel:"spk:0",textByteRange:{start:9,end:15}});
    expect(e.segments).toHaveLength(2);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(ledger.find(p.request.id)?.state).toBe("candidate");
    await expect(executeTranscription(p,deps(p,{transport}))).rejects.toThrow("重复");
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["unknown", {verifyCreditOnly:undefined}],
    ["expired grant", {verifyCreditOnly:(r:PreparedRequest)=>proof(r,{expiresAt:now})}],
    ["edited target",{currentTarget:()=>({...target,revision:"edit"})}],
    ["changed audio basis",{currentBasis:()=>false}],
    ["expired capability",{currentCapability:()=>({...cap,expiresAt:now})}],
    ["changed credential",{currentCapability:()=>({...cap,scope:{...scope,credentialRevision:"other"}})}],
  ] as const)("blocks %s with zero POST and no reserve",async(_label,overrides)=>{
    const p=makeRequest(),d=deps(p,overrides);
    await expect(executeTranscription(p,d)).rejects.toThrow();
    expect(d.transport).not.toHaveBeenCalled();expect(ledger.find(p.request.id)).toBeUndefined();
  });
  it("binds source comparison/placement separately to request identity, no arbitrary prepared replacement",async()=>{
    const p=makeRequest();
    const other=prepareTranscription(cap,target,"asr-1",{audio,placement:{...placement,timelineStartTick:4*t},expectedTurns,diarization:true,languageCodes:["cmn-Hans-CN"]},now);
    expect(other.request.body).toBe(p.request.body);
    expect(other.request.id).not.toBe(p.request.id);
    const d=deps(p);
    await expect(executeTranscription({...p,basis:{...p.basis,expectedTurns:[]}},d)).rejects.toThrow("后台");
    expect(d.transport).not.toHaveBeenCalled();
  });
  it("late changed script or audio never becomes candidate current; retains stale evidence",async()=>{
    const p=makeRequest();let revision=target.revision;
    const transport=vi.fn(async()=>{revision="new";return Response.json(raw());});
    expect(await executeTranscription(p,deps(p,{transport,currentTarget:()=>({...target,revision})}))).toMatchObject({kind:"stale",evidence:{review:"unreviewed"}});
    expect(ledger.find(p.request.id)?.state).toBe("stale");
  });
  it("unknown/refused/malformed response retains reserve; no retry",async()=>{
    const p=makeRequest();const transport=vi.fn(async()=>Response.json(raw(undefined,undefined,{status:"incomplete"})));
    await expect(executeTranscription(p,deps(p,{transport}))).rejects.toThrow("未正常完成");
    expect(ledger.find(p.request.id)).toMatchObject({state:"uncertain",bound_micros_usd:100});
    await expect(executeTranscription(p,deps(p,{transport}))).rejects.toThrow("重复");
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

describe("provider annotation time contract independent of text expectations",()=>{
  it("recognition without word times never invents word or segment timing",()=>{
    const e=parseSpeechEvidence(raw([{type:"word_info",text:"你好，世界",speaker:"spk:0"}]),evidenceBasis());
    expect(e.timingStatus).toBe("unavailable");
    expect(e.words).toMatchObject([{text:"你好，世界",startTick:null,endTick:null,speakerLabel:"spk:0",confidence:null}]);
    expect(e.segments).toEqual([]);
  });
  it("partial timed text remains partial, no inferred gap word timing",()=>{
    const e=parseSpeechEvidence(raw([annotations()[0]!,{type:"word_info",text:"世界",speaker:"spk:1"}]),evidenceBasis());
    expect(e.timingStatus).toBe("partial");expect(e.words[1]?.startTick).toBeNull();
    expect(e.segments).toHaveLength(1);
  });
  it("optional UTF-8 indices absent: use only supplied times, not inferred byte indexes",()=>{
    const e=parseSpeechEvidence(raw([{type:"word_info",text:"Hello",start_offset:"0.100s",end_offset:"0.400s"},{type:"word_info",text:"world",start_offset:"0.500s",end_offset:"0.800s"}],"Hello world"),evidenceBasis());
    expect(e.timingStatus).toBe("word-evidence");expect(e.words[0]?.textByteRange).toBeNull();
    expect(e.comparison.status).toBe("different");expect(e.providerConfidence).toBeNull();
  });
  it.each([
    [{...annotations()[0]!,start_index:0,end_index:2},"UTF-8"],
    [{...annotations()[0]!,start_offset:"-0.1s"},"偏移"],
    [{...annotations()[0]!,end_offset:"1.500000001s"},"区间"],
    [{...annotations()[0]!,start_offset:"0.9s",end_offset:"0.8s"},"逆序"],
    [{...annotations()[0]!,end_offset:undefined},"一端"],
  ])("rejects malformed or out-of-clip evidence without truncation %o", (bad,error)=>{
    expect(()=>parseSpeechEvidence(raw([bad]),evidenceBasis())).toThrow(error);
  });
  it("rejects overlapping or reversed word times rather than silently repairing",()=>{
    expect(()=>parseSpeechEvidence(raw([annotations()[1]!,annotations()[0]!]),evidenceBasis())).toThrow();
    expect(()=>parseSpeechEvidence(raw([annotations()[0]!,{...annotations()[1]!,start_offset:"0.7s"}]),evidenceBasis())).toThrow("重叠");
  });
  it("real empty recognized text is no-speech evidence, not completion or character proof",()=>{
    const e=parseSpeechEvidence(raw([],""),evidenceBasis());
    expect(e.comparison.status).toBe("no-speech");expect(e.timingStatus).toBe("unavailable");
    expect(e.review).toBe("unreviewed");expect(e.words).toEqual([]);
  });
});
