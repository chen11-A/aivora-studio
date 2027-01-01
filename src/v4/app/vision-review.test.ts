import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fingerprint, runMedia } from "../media/process";
import { createObservationEvidence, type ObservationManifest } from "../observations";
import { buildStoredObservation, type StoredObservation } from "../core/observation-state";
import { RuntimeStore } from "../providers";
import { ProviderSettingsStore } from "./provider-settings";
import { executeMainCloudRequest, type MainCloudHost } from "./main-cloud";
import type { Snapshot, VisionRequest, VisionReview } from "./contracts";
import type { StagedReceiptPayload } from "./receipt-ingestor";
import { VisionApprovalSession } from "./vision-review";

let dir: string, manifest: ObservationManifest, snapshot: Snapshot;
let host: MainCloudHost, store: RuntimeStore, observed: StoredObservation[];
const tools = { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" };
const src = () => join(dir, "take.mp4");
const question = "只审手和纸的位移，能否看清夹层？";
const request = { kind:"cloudVision" as const, phase:"prepare" as const, observationId:"local",
  projectId:"p", revision:1, frameIds:["frame-01", "frame-03"], question };
const digest = (body: string | Buffer) => createHash("sha256").update(body).digest("hex");
function send(item: VisionRequest) { return executeMainCloudRequest(item, host); }
async function prepare() {
  const res = await send(request);
  if (res.kind !== "visionReview") throw Error("未返回核对信息");
  return res.review;
}
function confirm(review: VisionReview) {
  return { ...request, phase:"confirm" as const, consent:true as const,
    digest:review.digest, paidLimitMicrosUsd: review.ceilingMicrosUsd };
}
const reply = async (_url: string, _init: RequestInit) => Response.json({
  id:"resp_mock", model:"gpt-4.1-mini", status:"completed", output:[{type:"message",role:"assistant",
    status:"completed", content:[{type:"output_text", text:JSON.stringify({outcome:"findings", findings:[
      {kind:"fact", text:"颜色发生变化。", frameIds:request.frameIds, confidence:0.7},
      {kind:"suggestion", text:"仅统一曝光。", frameIds:["frame-03"], confidence:0.6},
    ]})}]}],
});
const transport = vi.fn(reply);

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "v4-vision-only-"));
  await runMedia(tools.ffmpegPath, ["-hide_banner","-y","-f","lavfi","-i","testsrc2=size=160x90:rate=24:duration=1",
    "-c:v","libx264","-preset","ultrafast",src()]);
  const media = await fingerprint(src());
  const target = { ...media, takeId:"take", shotId:"shot", assetId:"a", role:"adopted" as const, sourceInTick:0, sourceOutTick:240000 };
  manifest = await createObservationEvidence({projectId:"p", revision:1, purpose:"take-review", targets:[target]},
    src, join(dir,"evidence"), tools);
  snapshot = {project:{id:"p"}, revision:1, assets:[{id:"a",kind:"video",relativePath:"take.mp4",...media}],
    production:{takes:[{...target,id:"take"}],takeSelections:[{takeId:"take",shotId:"shot"}]}} as unknown as Snapshot;
}, 30000);
afterAll(async () => { if (dir) await rm(dir, {recursive:true, force:true}); });

beforeEach(async () => {
  vi.stubGlobal("fetch", transport);
  transport.mockClear();
  store = new RuntimeStore(join(dir, randomUUID()+".sqlite"));
  observed = [];
  const providers = new ProviderSettingsStore(store, {
    secureStorageAvailable: () => true, encryptSecret: v => "test:"+v, decryptSecret: c => c.slice(5),
    transport: async () => Response.json({object:"list", data:[{id:"gpt-4.1-mini", object:"model"}]}),
  });
  const accounts = await providers.request({kind:"saveProviderAccount", provider:"openai", label:"离线模拟",
    remoteProjectId:"proj_fixture", apiKey:"sk-fake-vision-only"});
  const accountId = accounts.accounts[0]!.scope.accountId;
  await providers.request({kind:"discoverProviderModels",accountId});
  await providers.request({kind:"chooseProviderRoute",task:"vision",accountId,modelId:"gpt-4.1-mini"});
  store.setPolicy({grantOnlyMode:false});
  host = { runtimeStore:store, providers, vision:new VisionApprovalSession(), stagingRoot:dir, mediaTools:()=>tools,
    getPendingBatch:()=>undefined, setPendingBatch:()=>undefined, setActiveController:()=>undefined,
    send:async message => {
      if (message.kind === "snapshot") return {kind:"project",directory:dir,snapshot};
      if (message.kind === "observationSession" && message.observationId === "local")
        return {kind:"observationSession", directory:join(dir,"evidence"), manifest, existing:observed};
      throw Error("错误的请求");
    },
  };
});
afterEach(() => { store.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("Desktop vision approval", () => {
  it("retains the prior unresolved take in full and permits one separately approved, different two-sided review only", async()=>{
    const original=manifest.basis.targets[0]!;
    const next={...original,clipId:"right"};
    const old=await createObservationEvidence({...manifest.basis,targets:[next]},src,join(dir,"prior"),tools);
    const beforePath=join(dir,"previous.mp4");
    await runMedia(tools.ffmpegPath,["-v","error","-f","lavfi","-i","color=cyan:size=160x90:rate=24:duration=1",
      "-c:v","libx264","-preset","ultrafast",beforePath]);
    const previous={...await fingerprint(beforePath),assetId:"b",shotId:"lead",takeId:"first",role:"previous" as const,
      sourceInTick:0,sourceOutTick:240000,clipId:"left"};
    const pair=await createObservationEvidence({...manifest.basis,purpose:"seam",targets:[previous,{...next,role:"next"}]},
      id=>id==="a"?src():beforePath,join(dir,"pair"),tools);
    const snap={...snapshot,assets:[...snapshot.assets,{...previous,id:"b",relativePath:"previous.mp4",kind:"video"}],
      production:{takes:[...snapshot.production.takes,{...previous,id:"first"}],
        takeSelections:[...snapshot.production.takeSelections,{takeId:"first",shotId:"lead"}]},
      timeline:{tracks:[{kind:"video",clips:[previous,next]}]}} as unknown as Snapshot;
    let showing=old, owner=false;
    host={...host,ownsRequest:()=>owner,send:async message=> {
      if(message.kind==="snapshot")return {kind:"project",directory:dir,snapshot:snap};
      if(message.kind==="observationSession")return {kind:"observationSession",
        directory:join(dir,showing===old?"prior":"pair"),manifest:showing,existing:[]};
      throw Error("unexpected");
    }};
    transport.mockResolvedValueOnce(Response.json({id:"resp_previous",model:"gpt-4.1-mini",status:"incomplete",
      incomplete_details:{reason:"max_output_tokens"},output:[]},{headers:{"x-request-id":"req_oldvision1"}}));
    const previousReview=await prepare();
    await expect(send(confirm(previousReview))).rejects.toThrow("输出上限");
    const prior=store.ledger.find(previousReview.requestId)!;
    showing=pair;
    const both={...request,frameIds:pair.frames.map(f=>f.id)};
    await expect(send(both)).resolves.toMatchObject({review:{reason:expect.stringContaining("未核销")}});
    owner=true;
    await expect(send(request)).resolves.toMatchObject({review:{reason:expect.stringContaining("未核销")}});
    const newQuote=async()=>{
      const res=await send(both);
      if(res.kind!=="visionReview"||!res.review.heldReview)throw Error("两侧核对缺少旧预占");
      const review=res.review;
      return {...confirm(review),frameIds:both.frameIds,paidLimitMicrosUsd:res.review.heldReview.totalMicrosUsd,
        acknowledgeHeldRequestId:prior.request_id};
    };
    await expect(send({...await newQuote(),acknowledgeHeldRequestId:"wrong"})).rejects.toThrow("原单");
    await expect(send({...await newQuote(),paidLimitMicrosUsd:prior.bound_micros_usd})).rejects.toThrow("上限");
    expect(transport).toHaveBeenCalledTimes(1);
    const approved=await newQuote();
    await send(approved);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(store.ledger.find(prior.request_id)).toEqual(prior);
    expect(store.ledger.scopeUsage(prior.billing_scope)).toEqual({heldMicrosUsd:approved.paidLimitMicrosUsd,settledMicrosUsd:0});
    expect(store.ledger.database.prepare("SELECT previous_id, combined_micros_usd FROM provider_seam_approval").all())
      .toEqual([{previous_id:prior.request_id,combined_micros_usd:approved.paidLimitMicrosUsd}]);
    await expect(send(approved)).rejects.toThrow();
    await expect(send(both)).rejects.toThrow("禁止重复提交");
    await expect(send({...both,question:"重新判断"})).resolves.toMatchObject({review:{reason:expect.stringContaining("未核销")}});
    expect(transport).toHaveBeenCalledTimes(2);
  },20000);
  it("leaves an incomplete visual response unadopted, retains the request receipt and blocks another submission",async()=>{
    const preview=await prepare();
    transport.mockResolvedValueOnce(Response.json({id:"resp_partial",model:"gpt-4.1-mini",status:"incomplete",
      incomplete_details:{reason:"max_output_tokens"},output:[]},{headers:{"x-request-id":"req_partial"}}));
    await expect(send(confirm(preview))).rejects.toThrow("输出上限");
    expect(store.ledger.find(preview.requestId)).toMatchObject({state:"uncertain",response_id:"req_partial"});
    expect(store.listUnclaimedReceipts("p")).toHaveLength(0);
    await expect(send(request)).rejects.toThrow("禁止重复提交");
    const other=await send({...request,question:"聚焦接缝"});
    expect(other).toMatchObject({kind:"visionReview",review:{reason:expect.stringContaining("未核销")}});
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("sends precisely the approved frames and text once and reuses only the matching receipt", async () => {
    const preview = await prepare();
    expect(preview.paid).toBe(true);
    expect(preview.images.map(i=>i.id)).toEqual(request.frameIds);
    expect(preview.prompt).toContain(question);
    expect(preview.prompt).toContain("最多四条事实和两条建议");
    expect(JSON.stringify(preview)).not.toMatch(/sk-fake|base64,/);
    expect(transport).not.toHaveBeenCalled();
    expect(store.ledger.find(preview.requestId)).toBeUndefined();
    const attempts = await Promise.allSettled([send(confirm(preview)),send(confirm(preview))]);
    expect(attempts.map(a=>a.status)).toEqual(["fulfilled","rejected"]);
    expect(transport).toHaveBeenCalledTimes(1);
    const [url,init] = transport.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/responses");
    const body = String(init.body);
    expect(digest(body)).toBe(preview.bodySha256);
    const {content} = JSON.parse(body).input[0];
    expect(content).toHaveLength(3);
    expect(content[0].text).toBe(preview.prompt);
    expect(content.slice(1).map((item:{image_url:string}) => digest(Buffer.from(item.image_url.split(",")[1]!,"base64"))))
      .toEqual(preview.images.map(i=>i.sha256));
    expect(store.ledger.find(preview.requestId)).toMatchObject({
      state:"candidate",funding_kind:"explicit-paid-once",bound_micros_usd:preview.ceilingMicrosUsd,
    });
    const payload = JSON.parse(store.listUnclaimedReceipts("p")[0]!.payloadJson) as StagedReceiptPayload;
    if (payload.kind!=="vision-observation") throw Error("回执不匹配");
    observed.push(buildStoredObservation(snapshot,payload.manifest,payload.response,payload.current,payload.verification));
    expect(observed[0]!.record).toMatchObject({status:"current",observer:{approvedFrameIds:request.frameIds},
      findings:[{kind:"fact"},{kind:"suggestion"}]});
    expect(await send(request)).toMatchObject({kind:"visionCached"});
    expect(await send({...request,question:"改查曝光"})).toMatchObject({kind:"visionReview",review:{reason:expect.stringContaining("未核销")}});
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("requires an explicit selection, opt-in and sufficient ceiling, never falls through the grant guard", async () => {
    await expect(send({...request,frameIds:[]})).rejects.toThrow("明确选择");
    await expect(send({...request,useContactSheet:true})).rejects.toThrow("混选");
    await expect(send({...request,frameIds:["frame-99"]})).rejects.toThrow("批准");
    const sheet = await send({...request,frameIds:undefined,useContactSheet:true});
    expect(sheet).toMatchObject({kind:"visionReview",review:{images:[{sha256:manifest.sheet.sha256}]}});
    const preview = await prepare();
    await expect(send({...confirm(preview),paidLimitMicrosUsd:preview.ceilingMicrosUsd-1})).rejects.toThrow("上限");
    await expect(send(confirm(preview))).rejects.toThrow("已使用");
    await expect(send({...confirm(await prepare()),consent:false} as unknown as VisionRequest)).rejects.toThrow("未同意");
    store.setPolicy({grantOnlyMode:true});
    const blocked = await prepare();
    expect(blocked.reason).toContain("仅赠金");
    await expect(send(confirm(blocked))).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
  });

  it("rejects a changed question, frame order, route epoch, expired or cancelled authorization", async () => {
    await expect(send({...confirm(await prepare()),question:"另一个问题"})).rejects.toThrow("变化");
    await expect(send({...confirm(await prepare()),frameIds:[...request.frameIds].reverse()})).rejects.toThrow("变化");
    const changed = await prepare();
    store.setRoute(store.listRoutes()[0]!);
    await expect(send(confirm(changed))).rejects.toThrow("变化");
    const expired = await prepare();
    const clock = vi.spyOn(Date,"now").mockReturnValue(expired.expiresAt);
    await expect(send(confirm(expired))).rejects.toThrow("过期");
    clock.mockRestore();
    const cancelled = await prepare();
    await send({...request,phase:"cancel",digest:cancelled.digest});
    await expect(send(confirm(cancelled))).rejects.toThrow("已使用");
    expect(transport).not.toHaveBeenCalled();
  });

  it("rechecks actual sources and PNG bytes before authorization", async () => {
    for (const file of [src(),join(dir,"evidence","frame-03.png")]) {
      const preview = await prepare();
      const original = await readFile(file);
      try {
        await writeFile(file,Buffer.alloc(original.length));
        await expect(send(confirm(preview))).rejects.toThrow(/已变化|已改变/);
        expect(store.ledger.find(preview.requestId)).toBeUndefined();
      } finally { await writeFile(file,original); }
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it("keeps a late reply historical when the original video changes during submission", async () => {
    const preview = await prepare();
    const original = await readFile(src());
    transport.mockImplementationOnce(async (...args) => {
      await writeFile(src(),Buffer.alloc(original.length));
      return reply(...args);
    });
    try {
      await send(confirm(preview));
      const payload = JSON.parse(store.listUnclaimedReceipts("p")[0]!.payloadJson) as StagedReceiptPayload;
      if (payload.kind !== "vision-observation") throw Error("回执不匹配");
      expect(buildStoredObservation(snapshot,payload.manifest,payload.response,payload.current,payload.verification).record.status).toBe("stale");
    } finally { await writeFile(src(),original); }
  });

  it("blocks replay if the submission is uncertain", async () => {
    const preview = await prepare();
    transport.mockRejectedValueOnce(Error("模拟断线"));
    await expect(send(confirm(preview))).rejects.toThrow();
    expect(store.ledger.find(preview.requestId)?.state).toBe("uncertain");
    const path = store.path;
    store.close();
    store = new RuntimeStore(path);
    host = { ...host, runtimeStore: store, vision: new VisionApprovalSession() };
    await expect(send(confirm(preview))).rejects.toThrow("已使用");
    await expect(send(request)).rejects.toThrow("原单");
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
