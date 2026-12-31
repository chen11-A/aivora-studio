import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fingerprint, runMedia } from "../media/process";
import { TICKS_PER_SECOND } from "../timeline";
import { RuntimeStore } from "../providers";
import { digest } from "../providers/contracts";
import { ProviderSettingsStore } from "./provider-settings";
import { VisionApprovalSession } from "./vision-review";
import { executeMainCloudRequest, type MainCloudHost } from "./main-cloud";
import type { CloudDecision, SingleCloudRequest, SingleCloudReview, Snapshot } from "./contracts";

const scope = {provider:"google" as const, accountId:"account", credentialRevision:"key-v1",
  billingScope:"pool", remoteProjectId:"project-cloud"};
const models = {director:"gemini-2.5-flash", image:"gemini-2.5-flash-image", voice:"gemini-3.8-flash-tts",
  "speech-alignment":"gemini-transcribe-1", video:"gemini-omni-1.2-flash"};
const tools = {ffmpegPath:process.env.AIVORA_V4_FFMPEG || "ffmpeg", ffprobePath:process.env.AIVORA_V4_FFPROBE || "ffprobe"};
let dir: string, store: RuntimeStore, host: MainCloudHost, snapshot: Snapshot;
const decrypt = vi.fn((value:string) => value);
const post = vi.fn(async (_url:string, _init:RequestInit) => new Response(null,{status:400}));
const target = {projectId:"project", revision:1};
const director = {...target, kind:"cloudDirector"} as const;
const align = {...target, kind:"cloudSpeechAlign", lineId:"line", language:"zh-CN", audioClipId:"audio"} as const;
const video = {...target, kind:"cloudVideo", shotId:"shot1"} as const;
const drafts: SingleCloudRequest[] = [
  {...target, kind:"cloudImage", entityId:"actor", role:"primary", visualDirection:"暖黄灯光"},
  {...target, kind:"cloudVoice", shotId:"shot0", beatId:"beat0"},
  align,
  {...video, shotId:"shot0"},
  {...video, reshootMode:"seam-bridge", nextShotId:"shot2"},
  {...video, reshootMode:"tail-extend", splitAtFrame:20},
  {...video, reshootMode:"shot-endpoints"},
];
const send = (request:SingleCloudRequest | CloudDecision) => executeMainCloudRequest(request,host);
const approve = (review:SingleCloudReview) => ({...target,kind:"confirmCloud",digest:review.digest,consent:true,
  paidLimitMicrosUsd:review.ceilingMicrosUsd} as const);
async function preview(request:SingleCloudRequest = director) {
  const result = await send(request);
  if (result.kind !== "cloudReview") throw Error("未返回本地报价");
  const {review} = result;
  expect(review).toMatchObject({...target,paid:true,action:request.kind,accountId:scope.accountId,
    credentialRevision:scope.credentialRevision,billingScope:scope.billingScope});
  if(request.kind!=="cloudSpeechAlign") expect(review.requestText).not.toBe("");
  expect(review.ceilingMicrosUsd).toBeGreaterThan(0);
  expect(JSON.stringify(review)).not.toMatch(/fixture-fake-key|base64,|iVBORw0KGgo|UklGR/);
  expect(store.ledger.find(review.requestId)).toBeFalsy();
  return review;
}

async function project(endpointSeconds?:number):Promise<Snapshot> {
  // Keep the two-second storyboard estimate. Only the actual displayed cut determines the endpoint request.
  const displayed = [2,endpointSeconds ?? 2,2].map(seconds=>seconds*TICKS_PER_SECOND);
  const source = endpointSeconds === undefined ? "clip.mp4" : "endpoints.mp4";
  const lines = ["你好。","等下。","再见。"];
  const scriptText = lines.map(t=>"甲："+t).join("\n");
  const scenes = [{id:"s",episodeId:"e",title:"店内"}];
  const shots = lines.map((text,i)=>({id:"shot"+i,sceneId:"s",title:text,beatIds:["beat"+i],
    referenceEntityIds:["actor"],durationTick:480000,lines:[{beatId:"beat"+i,text,speakerId:"actor"}]}));
  return {
    schemaVersion:1,canUndo:false,canRedo:false,revision:1,
    project:{id:target.projectId,title:"本地测试",scriptText,characterVoices:[
      {entityId:"actor",voiceName:"Kore",stylePrompt:"低声",audioOwnership:"external_dry_dialogue"}]},
    episodes:[{id:"e",title:"集"}], scenes, shots, stage:{worlds:[],bindings:[]},
    assets:[
      {id:"video",kind:"video",name:"片",relativePath:source,durationTick:(endpointSeconds===undefined?2:11)*TICKS_PER_SECOND,
        ...await fingerprint(join(dir,source))},
      {id:"wav",kind:"audio",name:"声",relativePath:"voice.wav",durationTick:240000,...await fingerprint(join(dir,"voice.wav"))},
    ],
    film:{scriptRevision:"sr",scriptSources:[{id:"sr",text:scriptText,sha256:digest(scriptText)}],
      outline:{id:"o",scriptRevision:"sr",scenes,entities:[{id:"actor",kind:"character",name:"甲"}],
        beats:lines.map((text,i)=>({id:"beat"+i,sceneId:"s",kind:"dialogue",speakerId:"actor",sourceStart:i*6,sourceEnd:i*6+5,text}))},
      previousOutlines:[],adoptedProposalId:"prop",proposals:[{id:"prop",outlineId:"o",scriptRevision:"sr",shots}],
      variants:[],candidates:[],adoptions:[]},
    timeline:{version:1,frameRate:{num:30,den:1},width:320,height:180,audioMode:"tracks",tracks:[
      {id:"v",kind:"video",clips:shots.map((s,i)=>({id:"clip"+i,shotId:s.id,takeId:"take"+i,assetId:"video",
        sourceInTick:0,sourceOutTick:displayed[i]!,timelineStartTick:displayed.slice(0,i).reduce((sum,n)=>sum+n,0)}))},
      {id:"voice",kind:"audio",clips:[{id:"audio",assetId:"wav",sourceInTick:0,sourceOutTick:240000,timelineStartTick:8000}]}]},
    production:{activeEpisodeId:"e",episodeTimelines:[],episodeOverlays:[],jobs:[],
      takes:shots.map((s,i)=>({id:"take"+i,shotId:s.id,assetId:"video",scriptRevision:"sr",outlineId:"o",
        proposalId:"prop",referenceCandidateIds:[],sourceInTick:0,sourceOutTick:displayed[i]!})),
      takeSelections:shots.map((s,i)=>({shotId:s.id,takeId:"take"+i,locked:false})),
      subtitleDocuments:[{episodeId:"e",document:{version:1,language:"zh-CN",lines:[{
        id:"line",beatId:"beat0",shotId:"shot0",takeId:"take0",originClipId:"clip0",videoAssetId:"video",
        sourceInTick:0,sourceOutTick:480000,sourceText:lines[0]!,variants:[{language:"zh-CN",text:lines[0]!,revision:0,manual:true,
          voice:{assetId:"wav",sourceInTick:0,sourceOutTick:240000}}]}]}}]},
  };
}

beforeAll(async()=>{
  dir = await mkdtemp(join(tmpdir(),"aivora-single-review-"));
  await runMedia(tools.ffmpegPath,["-v","error","-nostdin","-f","lavfi","-i","testsrc2=size=320x180:rate=30:duration=2",
    "-c:v","libx264","-threads","2","-pix_fmt","yuv420p",join(dir,"clip.mp4")]);
  await runMedia(tools.ffmpegPath,["-v","error","-nostdin","-f","lavfi","-i","testsrc2=size=320x180:rate=30:duration=11",
    "-c:v","libx264","-preset","ultrafast","-threads","2","-pix_fmt","yuv420p",join(dir,"endpoints.mp4")]);
  await runMedia(tools.ffmpegPath,["-v","error","-nostdin","-f","lavfi","-i","sine=frequency=430:sample_rate=24000:duration=1",
    "-c:a","pcm_s16le",join(dir,"voice.wav")]);
},30000);
afterAll(async()=>{ if(dir) await rm(dir,{recursive:true,force:true}); });
beforeEach(async()=>{
  vi.stubGlobal("fetch",post);
  post.mockClear();
  decrypt.mockClear();
  store = new RuntimeStore(join(dir,randomUUID()+".sqlite"));
  store.setPolicy({grantOnlyMode:false});
  store.saveAccount({scope,label:"离线模拟",fundingTier:"tier3_unverified",grantCeilingMicrosUsd:0,
    keyCipher:"fixture-fake-key",checkedAt:Date.now(),models:Object.values(models).map(id=>({
      id,version:id,methods:["generateContent"],status:"listed-only"}))});
  for(const task of Object.keys(models) as Array<keyof typeof models>) {
    store.setRoute({task,modelId:models[task],accountId:scope.accountId,credentialRevision:scope.credentialRevision});
  }
  const providers = new ProviderSettingsStore(store,{secureStorageAvailable:()=>true,decryptSecret:decrypt,encryptSecret:v=>v,
    transport:async()=>{throw Error("不应发起目录发现");}});
  snapshot = await project();
  host = {runtimeStore:store,providers,vision:new VisionApprovalSession(),instanceKey:"physical",currentInstance:()=>"physical",
    sessionEpoch:1,stagingRoot:dir,mediaTools:()=>tools,getPendingBatch:()=>undefined,setPendingBatch:()=>undefined,
    setActiveController:()=>undefined,send:async request=>{
      if(request.kind==="snapshot") return {kind:"project",snapshot,directory:dir};
      throw Error("不应写入工程");
    }};
});
afterEach(()=>{store.close();vi.restoreAllMocks();vi.unstubAllGlobals();});

describe("桌面单笔核价",()=>{
  it("导演重编的实际正文与批准摘要一致，重复及并发确认至多一次提交",async()=>{
    const review = await preview();
    expect(review.reason).toBeUndefined();
    expect(review.requestText).toContain("你好");
    expect(post).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
    const response = {shots:snapshot.film.proposals[0]!.shots.map(({title,beatIds})=>({title,beatIds,durationFrames:90}))};
    post.mockResolvedValueOnce(Response.json({responseId:"local1",modelVersion:models.director,
      candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify(response)}]}}]}));
    const result = await Promise.allSettled([send(approve(review)),send(approve(review))]);
    expect(result.map(r=>r.status)).toEqual(["fulfilled","rejected"]);
    expect(digest(String(post.mock.calls[0]![1].body))).toBe(review.bodySha256);
    expect(store.ledger.find(review.requestId)).toBeTruthy();
    await expect(send(approve(review))).rejects.toThrow();
    expect(post).toHaveBeenCalledTimes(1);
  });
  for (const draft of drafts) {
    it(draft.kind+" "+(draft.kind==="cloudVideo"? draft.reshootMode ?? "整镜" : "")+" 只在确认后派发，模拟拒绝后不可重放",async()=>{
      const endpoints = draft.kind==="cloudVideo" && draft.reshootMode==="shot-endpoints";
      if(endpoints) snapshot = await project(3);
      const review = await preview(draft);
      expect(review.reason).toBeUndefined();
      expect(post).not.toHaveBeenCalled();
      expect(decrypt).not.toHaveBeenCalled();
      if(draft.kind==="cloudSpeechAlign") expect(review.media.map(r=>r.sha256)).toEqual([snapshot.assets[1]!.sha256]);
      if(draft.kind==="cloudVideo" && draft.reshootMode)
        expect(review.media.map(r=>r.role)).toEqual(draft.reshootMode==="tail-extend"?["首帧"]:["首帧","尾帧"]);
      await expect(send(approve(review))).rejects.toThrow();
      expect(post).toHaveBeenCalledTimes(1);
      expect(digest(String(post.mock.calls[0]![1].body))).toBe(review.bodySha256);
      if(endpoints) {
        expect(review.media[0]!.sha256).not.toBe(review.media[1]!.sha256);
        expect(JSON.parse(String(post.mock.calls[0]![1].body)).response_format.duration).toBe("3s");
      }
      expect(store.ledger.find(review.requestId)).toBeTruthy();
      await expect(send(approve(review))).rejects.toThrow();
      expect(post).toHaveBeenCalledTimes(1);
    },30000);
  }

  it.each([2,3.5,11])("本镜首尾实际显示 %s 秒不在支持的整秒范围，拒绝改时长及派发",async seconds=>{
    snapshot = await project(seconds);
    const usage = store.ledger.scopeUsage(scope.billingScope);
    await expect(send({...video,reshootMode:"shot-endpoints"})).rejects.toThrow("本镜实际长度与模型支持的整数秒范围不符");
    expect(store.ledger.scopeUsage(scope.billingScope)).toEqual(usage);
    expect(post).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
  });

  it("取消、改写上限或确认字段、跨窗口、旧摘要、超时均不解密且零外发",async()=>{
    const first = await preview();
    await send({...target,kind:"cancelCloud",digest:first.digest});
    await expect(send(approve(first))).rejects.toThrow();
    const second = await preview();
    const third = await preview();
    expect(third.requestId).not.toBe(second.requestId);
    await expect(send(approve(second))).rejects.toThrow();
    await expect(executeMainCloudRequest(approve(third),{...host,vision:new VisionApprovalSession()})).rejects.toThrow();
    await expect(send({...approve(third),paidLimitMicrosUsd:third.ceilingMicrosUsd-1})).rejects.toThrow();
    await expect(send(approve(third))).rejects.toThrow();
    const fourth = await preview();
    const altered = {...approve(fourth),model:"other"};
    await expect(send(altered)).rejects.toThrow();
    const fifth = await preview();
    vi.spyOn(Date,"now").mockReturnValue(fifth.expiresAt);
    await expect(send(approve(fifth))).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
  });
  it("账户、目录、项目、目标原文或录入策略变化必须重新核对",async()=>{
    const first = await preview();
    await expect(executeMainCloudRequest(approve(first),{...host,currentInstance:()=>"other"})).rejects.toThrow();
    const second = await preview();
    store.updateAccountModels(scope,store.findAccount(scope.accountId)!.models,Date.now());
    await expect(send(approve(second))).rejects.toThrow();
    const third = await preview();
    snapshot.revision++;
    await expect(send(approve(third))).rejects.toThrow();
    snapshot.revision--;
    const fourth = await preview();
    snapshot.film.outline!.scenes[0]!.title = "另一场次";
    await expect(send(approve(fourth))).rejects.toThrow();
    const fifth = await preview();
    store.setPolicy({grantOnlyMode:true});
    await expect(send(approve(fifth))).rejects.toThrow();
    const blocked = await preview();
    expect(blocked.reason).toContain("仅赠金");
    await expect(send(approve(blocked))).rejects.toThrow();
    store.setPolicy({grantOnlyMode:false});
    const last = await preview();
    store.saveAccount({...store.findAccount(scope.accountId)!,scope:{...scope,credentialRevision:"key-v2"}});
    await expect(send(approve(last))).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
  });
  it("原路径替换音频不提交，不消耗原批准额度",async()=>{
    const review = await preview(align);
    const path = join(dir,"voice.wav");
    const before = await readFile(path);
    try {
      await writeFile(path,Buffer.concat([before,Buffer.from([1])]));
      await expect(send(approve(review))).rejects.toThrow();
      expect(store.ledger.find(review.requestId)).toBeFalsy();
      expect(post).not.toHaveBeenCalled();
    } finally {await writeFile(path,before);}
  });
});
