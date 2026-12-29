import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { build } from "vite";
import { createProject, openProject, type ProjectCommand } from "../core";
import { appendVideoClip, compileTimeline, type TimelineDocument } from "../timeline";
import { importMedia, probeMedia, exportMp4 } from "../media";
import { compileVoiceTracks, type SubtitleDocument } from "../subtitles";
import { overlayTimelineBasis } from "../overlay/domain";
import { prepareProductionComposition } from "../app/production-composition";
import { prepareBatchReview } from "../production/batch-review";
import { measureLoudness } from "../media/loudness";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { ComfyLedger } from "../comfy";
import { prepareShotComfy, dispatchShotComfy, recoverShotComfy } from "../production/comfy-shot-job";

type Rpc = { id?: number; result?: {
  protocolVersion?: string; tools?: { name: string }[];
  structuredContent?: Record<string, unknown>; isError?: boolean;
}; error?: { code: number } };

const timeline: TimelineDocument = {
  version: 1, frameRate: { num: 30, den: 1 }, width: 320, height: 180,
  audioMode: "native", tracks: [],
};
const projectId = "synthetic-approved-project";
let folder: string;
let entry: string;
let project: string;
let outside: string;

class Client {
  private nextId = 1;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { resolveValue: (r: Rpc) => void; rejectValue: (e: Error) => void }>();
  private readonly errors: string[] = [];
  constructor(path: string, id: string, edits = false, output?: string, subtitleFontPath?: string, cancel?:{profile:string;jobId:string}) {
    this.child = spawn(process.execPath, [entry, "--project", path, "--project-id", id, ...(edits ? ["--allow-edits"] : []), ...(output ? ["--output-directory", output] : []), ...(cancel?["--comfy-user-data-directory",cancel.profile,"--allow-local-comfy-cancel-job",cancel.jobId]:[])],
      { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, AIVORA_MCP_TEST_SECRET: "never-send-this-synthetic-secret", AIVORA_V4_SUBTITLE_FONT: subtitleFontPath ?? "" } });
    this.child.stderr.on("data", data => this.errors.push(String(data)));
    this.child.on("error", error => { for (const pending of this.pending.values()) pending.rejectValue(error); });
    this.child.on("exit", code => {
      for (const pending of this.pending.values()) pending.rejectValue(new Error("Child exited: " + code));
    });
    createInterface({ input: this.child.stdout, crlfDelay: Infinity }).on("line", line => {
      try {
        const value = JSON.parse(line) as Rpc;
        const pending = value.id === undefined ? undefined : this.pending.get(value.id);
        if (!pending) throw new Error("Unexpected stdout");
        // Every stdout line must be a JSON-RPC response, not a log or notification reply.
        if (JSON.stringify(value).includes("never-send-this-synthetic-secret")) throw new Error("Synthetic secret leaked");
        this.pending.delete(value.id!);
        pending.resolveValue(value);
      } catch (error) {
        for (const pending of this.pending.values()) pending.rejectValue(error as Error);
      }
    });
  }
  request(method: string, params?: Record<string, unknown>): Promise<Rpc> {
    const id = this.nextId++;
    const wait = new Promise<Rpc>((resolveValue, rejectValue) => {
      this.pending.set(id, { resolveValue, rejectValue });
    });
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
    return wait;
  }
  notify(method: string) { this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n"); }
  async initialize() {
    const result = await this.request("initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test-host", version: "1" },
    });
    expect(result.result?.protocolVersion).toBe("2025-11-25");
    this.notify("notifications/initialized");
  }
  call(name: string, args: Record<string, unknown> = {}) { return this.request("tools/call", { name, arguments: args }); }
  async close() {
    const closed = new Promise<void>((done) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) done();
      else this.child.once("close", () => done());
    });
    this.child.stdin.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([closed, new Promise<void>((_, reject) => {
        timer = setTimeout(() => { this.child.kill(); reject(new Error("MCP did not exit after EOF")); }, 5000);
      })]);
    } finally { if (timer) clearTimeout(timer); }
    expect(this.errors.join("")).not.toContain("never-send-this-synthetic-secret");
  }
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "v4-mcp-real-"));
  project = join(folder, "approved");
  outside = join(folder, "unapproved");
  createProject(project, { title: "MCP original", projectId, timeline, scriptText: "Synthetic story.",
    episodes: [{ id: "e1", title: "第一集" }] }).close();
  createProject(outside, { title: "OUTSIDE_PRIVATE_DATA", projectId: "other", timeline }).close();
  const outDir = join(folder, "bundle");
  await build({ configFile: false, logLevel: "silent", ssr: { noExternal: ["zod"] }, build: {
    ssr: resolve("src/v4/mcp/cli.ts"), target: "node22", outDir,
    rollupOptions: { external: ["node:sqlite"], output: { format: "cjs", entryFileNames: "entry.cjs" } },
  } });
  entry = join(outDir, "entry.cjs");
}, 30000);
afterAll(async () => { if (folder) await rm(folder, { recursive: true, force: true }); });

describe("actual local MCP child transport", () => {
  it("negotiates, reads only scoped projection; no path, generation, raw shell or unchecked edit", async () => {
    const client = new Client(project, projectId);
    try {
      expect((await client.request("tools/list")).error?.code).toBe(-32000);
      await client.initialize();
      expect((await client.request("tools/list")).result?.tools?.map(t => t.name)).toEqual(["read_project","prepare_generation","job_status"]);
      const result = await client.call("read_project");
      expect(result.result?.structuredContent).toMatchObject({ revision: 0, project: { id: projectId, title: "MCP original" }, providerDispatch: "unavailable_in_stdio", activeEpisodeId: "e1", jobs: [] });
      const wire = JSON.stringify(result);
      expect(wire).not.toContain(outside);
      expect(wire).not.toContain("OUTSIDE_PRIVATE_DATA");
      expect(wire).not.toContain("relativePath");
      expect(wire).not.toContain("projectDir");
      expect((await client.call("read_project", { projectPath: outside })).result?.isError).toBe(true);
      expect((await client.call("prepare_edit", {})).error?.code).toBe(-32602);
      expect((await client.call("prepare_generation", {})).result?.isError).toBe(true);
      expect((await client.request("shell/execute")).error?.code).toBe(-32601);
    } finally { await client.close(); }
  });

  it("prepares, rejects wrong scope/unknown fields, applies exactly once, rejects stale GUI edit and supports undo", async () => {
    const client = new Client(project, projectId, true);
    try {
      await client.initialize();
      expect((await client.request("tools/list")).result?.tools?.map(t => t.name)).toEqual(["read_project", "prepare_generation", "job_status", "prepare_edit", "apply_edit"]);
      const request = { projectId, expectedRevision: 0, command: { type: "renameProject", title: "Approved rename" } };
      expect((await client.call("prepare_edit", { ...request, projectId: "other" })).result?.isError).toBe(true);
      expect((await client.call("prepare_edit", { ...request, command: { ...request.command, file: outside } })).result?.isError).toBe(true);
      expect((await client.call("prepare_edit", { ...request, command: { type: "addShot", shot: { id: "bad", sceneId: "missing", title: "invalid" } } })).result?.isError).toBe(true);
      const prepared = await client.call("prepare_edit", request);
      expect(prepared.result?.structuredContent).toMatchObject({ committed: false, expectedRevision: 0 });
      const id = prepared.result?.structuredContent?.preparationId;
      expect(typeof id).toBe("string");
      expect((await client.call("read_project")).result?.structuredContent).toMatchObject({ revision: 0 });
      expect((await client.call("apply_edit", { projectId, expectedRevision: 0, preparationId: "not-prepared" })).result?.isError).toBe(true);
      expect((await client.call("apply_edit", { projectId, expectedRevision: 0, preparationId: id, command: { type: "editScript" } })).result?.isError).toBe(true);
      expect((await client.call("apply_edit", { projectId, expectedRevision: 0, preparationId: id })).result?.structuredContent).toMatchObject({ committed: true, revision: 1 });
      expect((await client.call("apply_edit", { projectId, expectedRevision: 1, preparationId: id })).result?.isError).toBe(true);
      const stale = await client.call("prepare_edit", { projectId, expectedRevision: 1, command: { type: "editScript", scriptText: "stale" } });
      const otherConnection = openProject<TimelineDocument>(project);
      try { otherConnection.execute({ expectedRevision: 1, operationId: "gui-1", command: { type: "renameProject", title: "New GUI change" } }); }
      finally { otherConnection.close(); }
      expect((await client.call("apply_edit", { projectId, expectedRevision: 1, preparationId: stale.result?.structuredContent?.preparationId })).result?.isError).toBe(true);
      const undo = await client.call("prepare_edit", { projectId, expectedRevision: 2, command: { type: "undo" } });
      expect((await client.call("apply_edit", { projectId, expectedRevision: 2, preparationId: undo.result?.structuredContent?.preparationId })).result?.structuredContent).toMatchObject({ committed: true, revision: 3 });
      expect((await client.call("read_project")).result?.structuredContent).toMatchObject({ revision: 3, project: { title: "Approved rename", scriptText: "Synthetic story." } });
    } finally { await client.close(); }
    const reopened = openProject<TimelineDocument>(project);
    try { expect(reopened.snapshot().revision).toBe(3); expect(reopened.snapshot().project.title).toBe("Approved rename"); }
    finally { reopened.close(); }
    const untouched = openProject<TimelineDocument>(outside);
    try { expect(untouched.snapshot().revision).toBe(0); }
    finally { untouched.close(); }
  });

  it("accepts strict external outline/proposal edits, rejects wrong speaker and stale authorization", async () => {
    const path=join(folder,"byoa-project"), source="阿宁：走。";
    const repo=createProject(path,{projectId,title:"BYOA fixture",scriptText:source,timeline,episodes:[{id:"e",title:"第一集"}]});
    const scriptRevision=repo.snapshot().film.scriptRevision; repo.close();
    const client=new Client(path,projectId,true);
    try {
      await client.initialize();
      const outline={id:"outline",scriptRevision,scenes:[{id:"s",episodeId:"e",title:"站台",locationId:"station"}],entities:[{id:"a",name:"阿宁",kind:"character"},{id:"b",name:"小路",kind:"character"},{id:"station",name:"站台",kind:"location"}],beats:[{id:"beat",sceneId:"s",kind:"dialogue",text:"走。",sourceStart:0,sourceEnd:source.length,speakerId:"a"}]};
      const prep=async (expectedRevision:number,command:Record<string,unknown>)=>client.call("prepare_edit",{projectId,expectedRevision,command});
      const apply=async (expectedRevision:number,r:Rpc)=>client.call("apply_edit",{projectId,expectedRevision,preparationId:r.result?.structuredContent?.preparationId});
      expect((await prep(0,{type:"setFilmOutline",outline:{...outline,arbitraryPath:outside}})).result?.isError).toBe(true);
      expect((await apply(0,await prep(0,{type:"setFilmOutline",outline}))).result?.structuredContent).toMatchObject({revision:1});
      const proposal={id:"proposal",scriptRevision,outlineId:"outline",shots:[{id:"shot",sceneId:"s",title:"走",beatIds:["beat"],lines:[{beatId:"beat",speakerId:"a",text:"走。"}],durationTick:240000,referenceEntityIds:["a","station"]}]};
      expect((await prep(1,{type:"addDirectorProposal",proposal:{...proposal,shots:[{...proposal.shots[0],lines:[{beatId:"beat",speakerId:"b",text:"走。"}]}]}})).result?.isError).toBe(true);
      expect((await apply(1,await prep(1,{type:"addDirectorProposal",proposal}))).result?.structuredContent).toMatchObject({revision:2});
      const adoption=await prep(2,{type:"adoptDirectorProposal",proposalId:"proposal"});
      expect((await apply(2,await prep(2,{type:"renameProject",title:"Edited"}))).result?.structuredContent).toMatchObject({revision:3});
      expect((await apply(2,adoption)).result?.isError).toBe(true);
      expect((await apply(3,await prep(3,{type:"adoptDirectorProposal",proposalId:"proposal"}))).result?.structuredContent).toMatchObject({revision:4});
      expect((await client.call("read_project")).result?.structuredContent).toMatchObject({activePlan:{adoptedProposalId:"proposal"},shots:[{id:"shot",sceneId:"s"}]});
    } finally {await client.close();}
  });

  it("shared generation review is deterministic, project-scoped, has no queue or dispatch authority; job status never fakes cancel", async () => {
    const path=join(folder,"generation-review");
    const repo=createProject(path,{projectId,title:"Review fixture",scriptText:"甲。乙。丙。",timeline,episodes:[{id:"e1",title:"第一集"},{id:"e2",title:"第二集"}]});
    let serial=0;const run=(command:ProjectCommand<TimelineDocument>)=>repo.execute({expectedRevision:repo.snapshot().revision,operationId:`review-fixture-${++serial}`,command});
    const scriptRevision=repo.snapshot().film.scriptRevision;
    run({type:"setFilmOutline",outline:{id:"outline",scriptRevision,entities:[],scenes:[{id:"s1",episodeId:"e1",title:"一"},{id:"s2",episodeId:"e2",title:"二"}],beats:[
      {id:"b1",kind:"action",sceneId:"s1",text:"甲。",sourceStart:0,sourceEnd:2},{id:"b2",kind:"action",sceneId:"s1",text:"乙。",sourceStart:2,sourceEnd:4},{id:"b3",kind:"action",sceneId:"s2",text:"丙。",sourceStart:4,sourceEnd:6}]}});
    run({type:"addDirectorProposal",proposal:{id:"proposal",scriptRevision,outlineId:"outline",shots:[1,2,3].map(i=>({id:`shot-${i}`,sceneId:i===3?"s2":"s1",title:`镜头${i}`,beatIds:[`b${i}`],lines:[],durationTick:240000,referenceEntityIds:[]}))}});
    run({type:"adoptDirectorProposal",proposalId:"proposal"});
    const basis={scriptRevision,outlineId:"outline",proposalId:"proposal",referenceCandidateIds:[]};
    run({type:"queueShotJobs",jobs:[{...basis,id:"queued",shotId:"shot-1"},{...basis,id:"running",shotId:"shot-2"},{...basis,id:"unknown",shotId:"shot-2"}]});
    run({type:"markShotJobRunning",jobId:"running",providerReceiptId:"SYNTHETIC_PRIVATE_RECEIPT"});
    run({type:"markShotJobRunning",jobId:"unknown",providerReceiptId:"SYNTHETIC_UNKNOWN_RECEIPT"});
    run({type:"finishShotJob",jobId:"unknown",outcome:"unknown",error:"SYNTHETIC_PRIVATE_PROVIDER_ERROR"});
    const original=repo.snapshot(), expected=prepareBatchReview(original,["shot-1","shot-2"]);
    repo.close();
    const client=new Client(path,projectId,true);try{
      await client.initialize();const request={projectId,expectedRevision:original.revision,shotIds:["shot-2","shot-1"]};
      const p=(await client.call("prepare_generation",request)).result?.structuredContent;
      expect(p).toEqual({...expected,queued:false,dispatched:false,reviewOnly:true});
      expect((await client.call("prepare_generation",{...request,shotIds:["shot-1","shot-2"]})).result?.structuredContent).toEqual(p);
      for(const args of [{...request,projectId:"other"},{...request,shotIds:["shot-3"]},{...request,shotIds:["shot-1","shot-1"]},{...request,shotIds:["missing"]},{...request,expectedRevision:original.revision-1},{...request,approval:true}])expect((await client.call("prepare_generation",args)).result?.isError).toBe(true);
      for(const [jobId,status,receipt] of [["queued","queued",false],["running","running",true],["unknown","unknown",true]] as const){
        const result=await client.call("job_status",{projectId,jobId});expect(result.result?.structuredContent).toMatchObject({status,providerReceiptPresent:receipt,providerStatus:"unverified",funding:"unverified",canCancel:false,cancellationReason:"ledger_authority_unavailable"});
        expect(JSON.stringify(result)).not.toContain("SYNTHETIC_PRIVATE");
        expect((await client.call("cancel_job",{projectId,jobId})).error?.code).toBe(-32602);
        expect((await client.call("prepare_edit",{projectId,expectedRevision:original.revision,command:{type:"finishShotJob",jobId,outcome:"cancelled"}})).result?.isError).toBe(true);
      }
      expect((await client.call("job_status",{projectId,jobId:"missing"})).result?.isError).toBe(true);
      expect((await client.call("job_status",{projectId:"other",jobId:"running"})).result?.isError).toBe(true);
      expect((await client.call("authorize_generation",{projectId,reviewDigest:expected.digest})).error?.code).toBe(-32602);
      const verify=openProject<TimelineDocument>(path);try{expect(verify.snapshot()).toEqual(original);verify.execute({expectedRevision:original.revision,operationId:"locked",command:{type:"setShotLock",shotId:"shot-1",locked:true}});}finally{verify.close();}
      expect((await client.call("prepare_generation",{...request,expectedRevision:original.revision+1})).result?.isError).toBe(true);
    }finally{await client.close();}
  });

  it("cancels exactly one launcher-owned accepted local job via actual stdio and existing durable Worker ledger",async()=>{
    const path=join(folder,"cancel-project"),profile=join(folder,"cancel-profile");await mkdir(profile);
    const ledger=new ComfyLedger(join(profile,"comfy-jobs.v1.sqlite"));
    const repo=createProject(path,{projectId,title:"Local cancel fixture",scriptText:"走。",timeline,episodes:[{id:"e1",title:"第一集"}]});
    let sequence=0;
    const edit=(command:ProjectCommand<TimelineDocument>)=>repo.execute({expectedRevision:repo.snapshot().revision,operationId:"cancel-fixture-"+(++sequence),command});
    const scriptRevision=repo.snapshot().film.scriptRevision;
    edit({type:"setFilmOutline",outline:{id:"o",scriptRevision,entities:[],scenes:[{id:"s",episodeId:"e1",title:"一"}],beats:[{id:"b",kind:"action",sceneId:"s",text:"走。",sourceStart:0,sourceEnd:2}]}});
    edit({type:"addDirectorProposal",proposal:{id:"p",scriptRevision,outlineId:"o",shots:[{id:"shot",sceneId:"s",title:"走",beatIds:["b"],lines:[],durationTick:240000,referenceEntityIds:[]}]}});
    edit({type:"adoptDirectorProposal",proposalId:"p"});
    const graph={
      "1":{class_type:"CheckpointLoaderSimple",inputs:{ckpt_name:"test.safetensors"}},
      "2":{class_type:"EmptyLatentImage",inputs:{width:64,height:64,batch_size:1}},
      "3":{class_type:"VAEDecode",inputs:{samples:["2",0],vae:["1",2]}},
      "4":{class_type:"CreateVideo",inputs:{images:["3",0],fps:24}},
      "5":{class_type:"SaveVideo",inputs:{video:["4",0],filename_prefix:"fixture",format:"mp4",codec:"h264"}},
    };
    const meta=(python_module:string,required:Record<string,unknown>,output:string[],output_node=false)=>({python_module,input:{required},output,output_node});
    const video="comfy_extras.nodes_video",metadata={
      CheckpointLoaderSimple:meta("nodes",{ckpt_name:[["test.safetensors"]]},["MODEL","CLIP","VAE"]),
      EmptyLatentImage:meta("nodes",{width:["INT"],height:["INT"],batch_size:["INT"]},["LATENT"]),
      VAEDecode:meta("nodes",{samples:["LATENT"],vae:["VAE"]},["IMAGE"]),
      CreateVideo:meta(video,{images:["IMAGE"],fps:["FLOAT"]},["VIDEO"]),
      SaveVideo:meta(video,{video:["VIDEO"],filename_prefix:["STRING"],format:[["mp4"]],codec:[["h264"]]},["VIDEO"],true),
    };
    const posts:string[]=[],accepted=new Map<string,unknown>(),stopped=new Set<string>();
    const server=createServer((req,res)=>{void(async()=>{
      const url=req.url??"";
      const json=(value:unknown,status=200)=>{res.writeHead(status,{"Content-Type":"application/json"});res.end(JSON.stringify(value));};
      if(url==="/system_stats"){json({system:{comfyui_version:"synthetic"},devices:[]});return;}
      if(url==="/object_info"){json(metadata);return;}
      if(req.method==="POST"){
        posts.push(url);
        if(url==="/prompt"){
          const parts:Buffer[]=[];for await(const chunk of req)parts.push(Buffer.from(chunk));
          const payload=JSON.parse(Buffer.concat(parts).toString("utf8"));accepted.set(payload.prompt_id,payload.prompt);json({prompt_id:payload.prompt_id});return;
        }
        const match=/^\/api\/jobs\/([^/]+)\/cancel$/.exec(url);
        if(match&&accepted.has(match[1]!)){stopped.add(match[1]!);json({cancelled:true});return;}
      }
      if(url.startsWith("/history/")){
        const native=url.slice("/history/".length);
        if(stopped.has(native)){json({[native]:{prompt:[1,native,accepted.get(native)],status:{status_str:"error",completed:false,messages:[["execution_interrupted",{}]]},outputs:{}}});return;}
        json({});return;
      }
      json({},404);
    })().catch(()=>res.destroy());});
    await new Promise<void>((done,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",done);});
    let client:Client|undefined;
    try{
      const address=server.address();if(!address||typeof address==="string")throw Error("fixture listener");
      const instance={origin:"http://127.0.0.1:"+address.port,instanceId:"fixture-local",revision:"1"};
      const tools={ffmpegPath:"ffmpeg",ffprobePath:"ffprobe"};
      const prepare=()=>prepareShotComfy(repo,instance,{shotId:"shot",referenceSlots:[],workflow:graph,outputNodeId:"5"},tools);
      const deps=(id:string)=>({ledger,currentInstance:()=>instance,approvedJobId:id,mediaTools:tools,timeoutMs:2000});
      const job=await prepare(), other=await prepare();
      expect((await dispatchShotComfy(repo,job,deps(job.id))).kind).toBe("pending");
      expect((await dispatchShotComfy(repo,other,deps(other.id))).kind).toBe("pending");
      const native=ledger.find(job.id)!.native_id!,otherNative=ledger.find(other.id)!.native_id!;
      const revision=repo.snapshot().revision,args={projectId,expectedRevision:revision,jobId:job.target.targetId};
      const defaultClient=new Client(path,projectId,true);
      try{await defaultClient.initialize();expect((await defaultClient.call("prepare_cancel_job",args)).error?.code).toBe(-32602);}
      finally{await defaultClient.close();}
      client=new Client(path,projectId,false,undefined,undefined,{profile,jobId:job.target.targetId});
      await client.initialize();
      expect((await client.call("job_status",{projectId,jobId:job.target.targetId})).result?.structuredContent).toMatchObject({canCancel:true,providerStatus:"unverified"});
      expect((await client.call("job_status",{projectId,jobId:other.target.targetId})).result?.structuredContent).toMatchObject({canCancel:false});
      for(const invalid of [{...args,projectId:"another-project"},{...args,jobId:other.target.targetId},{...args,expectedRevision:revision-1},{...args,origin:instance.origin}])
        expect((await client.call("prepare_cancel_job",invalid)).result?.isError).toBe(true);
      expect((await client.call("cancel_job",{...args,preparationId:"not-prepared"})).result?.isError).toBe(true);
      expect(posts).toEqual(["/prompt","/prompt"]);
      const stale=(await client.call("prepare_cancel_job",args)).result?.structuredContent;if(!stale)throw Error("missing stale preparation");
      edit({type:"renameProject",title:"Host revision changed"});
      expect((await client.call("cancel_job",{...args,preparationId:stale.preparationId})).result?.isError).toBe(true);
      args.expectedRevision=repo.snapshot().revision;
      const prep=(await client.call("prepare_cancel_job",args)).result?.structuredContent;if(!prep)throw Error("missing cancellation preparation");
      expect(prep).toMatchObject({requested:false,jobId:args.jobId});
      expect(JSON.stringify(prep)).not.toContain(native);expect(JSON.stringify(prep)).not.toContain(instance.origin);
      expect((await client.call("cancel_job",{...args,jobId:other.target.targetId,preparationId:prep.preparationId})).result?.isError).toBe(true);
      expect(posts).toEqual(["/prompt","/prompt"]);
      const applied=await client.call("cancel_job",{...args,preparationId:prep.preparationId});
      expect(applied.result?.structuredContent).toMatchObject({cancellation:"requested",confirmed:false,canCancel:false});
      expect((await client.call("cancel_job",{...args,preparationId:prep.preparationId})).result?.isError).toBe(true);
      expect((await client.call("prepare_cancel_job",args)).result?.isError).toBe(true);
      expect(posts).toEqual(["/prompt","/prompt","/api/jobs/"+native+"/cancel"]);
      expect(ledger.find(job.id)?.state).toBe("cancel-requested");expect(ledger.find(other.id)?.state).toBe("accepted");
      expect(stopped.has(otherNative)).toBe(false);
      expect(repo.snapshot().production.jobs.find(j=>j.id===args.jobId)?.status).toBe("running");
      expect((await recoverShotComfy(repo,job.id,deps(job.id))).kind).toBe("cancelled");
      expect(repo.snapshot().production.jobs.find(j=>j.id===args.jobId)?.status).toBe("cancelled");
      expect(posts).toEqual(["/prompt","/prompt","/api/jobs/"+native+"/cancel"]);
    }finally{await client?.close();repo.close();ledger.close();server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));}
  },30000);

  it("exports a real isolated film with explicit output scope and single-use approval", async () => {
    const p = join(folder, "export-project"), out = join(folder, "approved-output");
    await mkdir(out);
    const source = join(folder, "original.mp4");
    const mediaTools = { ffmpegPath: process.env.AIVORA_V4_FFMPEG || "ffmpeg", ffprobePath: process.env.AIVORA_V4_FFPROBE || "ffprobe" };
    const created = spawnSync(mediaTools.ffmpegPath, ["-v", "error", "-f", "lavfi", "-i", "color=red:s=320x180:r=30:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", source]);
    expect(created.status).toBe(0);
    const repo = createProject(p, { title:"Export fixture", projectId, timeline });
    const asset = await importMedia(source, p, mediaTools);
    repo.execute({expectedRevision:0, operationId:"asset", command:{type:"addAsset",asset}});
    repo.execute({expectedRevision:1, operationId:"timeline", command:{type:"replaceTimeline",timeline:appendVideoClip(timeline,"video-main",{id:"clip",assetId:asset.id,sourceInTick:0,sourceOutTick:240000})}});
    repo.close();
    const client = new Client(p,projectId,false,out);
    let exportId: unknown;
    try {
      await client.initialize();
      const request = {projectId,expectedRevision:2};
      expect((await client.call("prepare_export", { ...request, path:outside })).result?.isError).toBe(true);
      const collision=(await client.call("prepare_export",request)).result?.structuredContent ?? {};
      await writeFile(join(out,String(collision.fileName)),"existing");
      expect((await client.call("apply_export", {...request,exportId:collision.exportId})).result?.isError).toBe(true);
      expect(await readFile(join(out,String(collision.fileName)),"utf8")).toBe("existing");
      const stale=(await client.call("prepare_export",request)).result?.structuredContent ?? {};
      const other=openProject<TimelineDocument>(p);
      other.execute({expectedRevision:2,operationId:"rename",command:{type:"renameProject",title:"Changed"}}); other.close();
      expect((await client.call("apply_export", {...request,exportId:stale.exportId})).result?.isError).toBe(true);
      const next={projectId,expectedRevision:3};
      const prepared=(await client.call("prepare_export",next)).result?.structuredContent ?? {};
      exportId=prepared.exportId;
      expect(prepared).toMatchObject({status:"prepared",frames:30});
      const result=(await client.call("apply_export", {...next,exportId})).result?.structuredContent ?? {};
      expect(result).toMatchObject({status:"completed",frames:30});
      const path=join(out,String(result.fileName));
      expect((await probeMedia(path,mediaTools)).video?.frameCount).toBe(30);
      expect(createHash("sha256").update(await readFile(path)).digest("hex")).toBe(result.sha256);
      expect((await client.call("apply_export", {...next,exportId})).result?.isError).toBe(true);
      expect((await client.call("export_status",{projectId,exportId})).result?.structuredContent).toMatchObject({status:"completed"});
    } finally { await client.close(); }
    const restarted=new Client(p,projectId,false,out);
    try { await restarted.initialize(); expect((await restarted.call("export_status",{projectId,exportId})).result?.isError).toBe(true); }
    finally {await restarted.close();}
  },30000);

  it("explicit normalization is bound in preparation and measured on actual decoded AAC; default preserves source mix", async () => {
    const p=join(folder,"normalize-project"),out=join(folder,"normalize-output");await mkdir(out);
    const mediaTools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
    const source=join(folder,"normalize-tone.mov");
    const generated=spawnSync(mediaTools.ffmpegPath,["-v","error","-f","lavfi","-i","color=blue:s=320x180:r=30:d=4","-f","lavfi","-i","aevalsrc=0.05*sin(2*PI*1000*t)|0.05*sin(2*PI*1000*t):s=48000:d=4:c=stereo","-c:v","libx264","-pix_fmt","yuv420p","-c:a","pcm_f32le",source]);expect(generated.status).toBe(0);
    const repo=createProject(p,{projectId,title:"Normalize fixture",timeline});const asset=await importMedia(source,p,mediaTools);
    repo.execute({expectedRevision:0,operationId:"asset",command:{type:"addAsset",asset}});
    repo.execute({expectedRevision:1,operationId:"timeline",command:{type:"replaceTimeline",timeline:appendVideoClip(timeline,"video-main",{id:"clip",assetId:asset.id,sourceInTick:0,sourceOutTick:960000})}});repo.close();
    const client=new Client(p,projectId,false,out);try{
      await client.initialize();const request={projectId,expectedRevision:2};
      expect((await client.call("prepare_export",{...request,normalizeAudio:"true"})).result?.isError).toBe(true);
      expect((await client.call("prepare_export",{...request,normalizeAudio:true,targetLufs:-7})).result?.isError).toBe(true);
      const plain=(await client.call("prepare_export",request)).result?.structuredContent??{};expect(plain).toMatchObject({normalizeAudio:false});expect(plain).not.toHaveProperty("loudnessTarget");
      const prepared=(await client.call("prepare_export",{...request,normalizeAudio:true})).result?.structuredContent??{};
      const target={targetLufs:-16,truePeakDb:-1.5,lra:11};expect(prepared).toMatchObject({normalizeAudio:true,loudnessTarget:target});expect(prepared).not.toHaveProperty("loudness");
      expect((await client.call("apply_export",{...request,exportId:prepared.exportId,normalizeAudio:false})).result?.isError).toBe(true);
      const a=(await client.call("apply_export",{...request,exportId:plain.exportId})).result?.structuredContent??{};
      const b=(await client.call("apply_export",{...request,exportId:prepared.exportId})).result?.structuredContent??{};
      expect(a).toMatchObject({status:"completed",normalizeAudio:false,frames:120});expect(a).not.toHaveProperty("loudness");
      expect(b).toMatchObject({status:"completed",normalizeAudio:true,frames:120,loudness:{status:"normalized",target,withinTargets:true}});
      const aPath=join(out,String(a.fileName)),bPath=join(out,String(b.fileName));
      const baseline=await measureLoudness(aPath,target,mediaTools),actual=await measureLoudness(bPath,target,mediaTools);
      expect(baseline.integratedLufs).toBeLessThan(-24);expect(Math.abs(actual.integratedLufs!+16)).toBeLessThan(1);expect(actual.truePeakDb).toBeLessThanOrEqual(-1.5);
      expect(b).toMatchObject({loudness:{delivery:actual}});
      expect((await client.call("export_status",{projectId,exportId:prepared.exportId})).result?.structuredContent).toEqual(b);
      const picture=(file:string)=>spawnSync(mediaTools.ffmpegPath,["-v","error","-i",file,"-map","0:v","-f","hash","-hash","sha256","-"],{encoding:"utf8"});const aPicture=picture(aPath),bPicture=picture(bPath);expect(aPicture.status).toBe(0);expect(bPicture.status).toBe(0);expect(aPicture.stdout).toEqual(bPicture.stdout);
      expect((await probeMedia(bPath,mediaTools)).audio?.durationTick).toBe(960000);
    }finally{await client.close();}
  },60000);

  it("MCP and desktop preparation share actual dissolve, V2, subtitle pixels and explicit voice PCM", async () => {
    const p=join(folder,"composite-project"), out=join(folder,"composite-output"); await mkdir(out);
    const mediaTools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
    const font=resolve("resources/fonts/NotoSansCJK-Regular.ttc");
    const ffmpeg=(args:string[])=>{const r=spawnSync(mediaTools.ffmpegPath,["-v","error","-threads","1","-filter_threads","1",...args],{maxBuffer:32*1024*1024});if(r.status!==0)throw Error(r.stderr.toString());return r.stdout;};
    const blank:TimelineDocument={...timeline,width:640,height:360,audioMode:"mixed"};
    const repo=createProject(p,{projectId,title:"Composite fixture",timeline:blank,episodes:[{id:"e",title:"第一集"}],scenes:[{id:"s",episodeId:"e",title:"站台"}],shots:[{id:"a",sceneId:"s",title:"A"},{id:"b",sceneId:"s",title:"B"}]});
    let serial=0;const run=(command:ProjectCommand<TimelineDocument>)=>repo.execute({expectedRevision:repo.snapshot().revision,operationId:`fixture-${++serial}`,command});
    const aPath=join(folder,"composite-a.mov"),bPath=join(folder,"composite-b.mov"),overlayPath=join(folder,"composite-overlay.mov"),voicePath=join(folder,"composite-voice.wav");
    for(const [path,color,level] of [[aPath,"0x303030",.03],[bPath,"0x909090",.07],[overlayPath,"red",.5]] as const){
      ffmpeg(["-f","lavfi","-i",`color=${color}:s=320x180:r=30:d=3`,"-f","lavfi","-i",`aevalsrc=${level}|${level}:s=48000:d=3:c=stereo`,"-c:v","libx264","-pix_fmt","yuv420p","-c:a","pcm_f32le",path]);
    }
    ffmpeg(["-f","lavfi","-i","aevalsrc=0.25|0.25:s=48000:d=0.2:c=stereo","-c:a","pcm_f32le",voicePath]);
    const a=await importMedia(aPath,p,mediaTools),b=await importMedia(bPath,p,mediaTools),overlay=await importMedia(overlayPath,p,mediaTools),voice=await importMedia(voicePath,p,mediaTools);
    for(const asset of [a,b,overlay,voice])run({type:"addAsset",asset});
    const doc:TimelineDocument={...blank,tracks:[{id:"v",kind:"video",clips:[
      {id:"a",assetId:a.id,sourceInTick:0,sourceOutTick:480000,timelineStartTick:0,audio:{participation:"clean-ambient",gain:1}},
      {id:"b",assetId:b.id,sourceInTick:120000,sourceOutTick:600000,timelineStartTick:480000,audio:{participation:"clean-ambient",gain:1},transitionIn:{kind:"dissolve",leftClipId:"a",frames:4}},
    ]}]};
    run({type:"replaceTimeline",timeline:doc});
    const subtitles:SubtitleDocument={version:1,language:"zh-CN",lines:[{id:"line",beatId:"line",shotId:"b",originClipId:"b",videoAssetId:b.id,sourceInTick:120000,sourceOutTick:216000,sourceText:"继续往前走。",variants:[{language:"zh-CN",text:"继续往前走。",revision:0,manual:true,voice:{assetId:voice.id,sourceInTick:0,sourceOutTick:48000}}]}]};
    run({type:"setEpisodeSubtitles",episodeId:"e",document:subtitles});
    run({type:"replaceTimeline",timeline:{...doc,tracks:[...doc.tracks,...compileVoiceTracks(subtitles,compileTimeline(doc),repo.snapshot().assets)]}});
    run({type:"setEpisodeOverlay",episodeId:"e",timelineBasis:overlayTimelineBasis(compileTimeline(repo.snapshot().timeline)),document:{version:1,clips:[{id:"pip",assetId:overlay.id,sha256:overlay.sha256,kind:"video",sourceInTick:0,sourceOutTick:96000,timelineStartTick:432000,timelineEndTick:528000,width:1,height:.5,keyframes:[{frameOffset:0,x:0,y:.5,opacity:1}]}]}});
    const snap=repo.snapshot(), request={projectId,expectedRevision:snap.revision};
    const c=prepareProductionComposition(snap,{subtitleFontPath:font}),control=join(folder,"composite-desktop-control.mp4");
    await exportMp4(c.plan,id=>repo.resolveAssetPath(id),control,mediaTools,undefined,c.options);repo.close();
    const noFont=new Client(p,projectId,false,out);
    try{await noFont.initialize();expect((await noFont.call("prepare_export",request)).result?.isError).toBe(true);}finally{await noFont.close();}
    const client=new Client(p,projectId,false,out,font);
    try{
      await client.initialize();const prep=(await client.call("prepare_export",request)).result?.structuredContent??{};
      expect(prep).toMatchObject({status:"prepared",frames:120,subtitleCues:1,overlayClips:1,transitionCount:1});
      expect(JSON.stringify(prep)).not.toContain(font);
      const done=(await client.call("apply_export",{...request,exportId:prep.exportId})).result?.structuredContent??{};
      expect(done).toMatchObject({status:"completed",frames:120});const path=join(out,String(done.fileName));
      expect((await probeMedia(path,mediaTools)).audio?.durationTick).toBe(960000);
      const decode=(file:string)=>ffmpeg(["-i",file,"-map","0:v","-vf","select=eq(n\\,56)+eq(n\\,57)+eq(n\\,60)+eq(n\\,66)","-fps_mode","passthrough","-pix_fmt","rgb24","-f","rawvideo","pipe:1"]);
      const pixels=decode(path);expect(pixels.equals(decode(control))).toBe(true);const pitch=640*360*3;
      expect(pixels.length).toBe(4*pitch);
      const pixel=(frame:number,x:number,y:number)=>pixels.subarray(frame*pitch+(y*640+x)*3,frame*pitch+(y*640+x)*3+3);
      expect(pixel(1,10,10)[0]).toBeGreaterThan(pixel(0,10,10)[0]!+10); // actual dissolve
      expect(pixel(2,320,200)[0]).toBeGreaterThan(220);expect(pixel(2,320,200)[1]).toBeLessThan(25); // actual V2
      expect(pixel(3,320,200)[0]).toBeLessThan(200); // V2 ends half-open
      let white=0;for(let y=220;y<360;y++)for(let x=0;x<640;x++){const px=pixel(2,x,y);if(px[0]!>210&&px[1]!>210&&px[2]!>210)white++;}expect(white).toBeGreaterThan(20);
      const pcm=(file:string)=>ffmpeg(["-i",file,"-map","0:a","-c:a","pcm_f32le","-ar","48000","-ac","2","-f","f32le","pipe:1"]);
      const actual=pcm(path);expect(actual.equals(pcm(control))).toBe(true);
      const mean=(at:number)=>{let sum=0;for(let i=at;i<at+1000;i++)sum+=Math.abs(actual.readFloatLE(i*8));return sum/1000;};expect(mean(100000)).toBeGreaterThan(mean(48000)+.12);expect(mean(100000)).toBeGreaterThan(mean(120000)+.12);
    }finally{await client.close();}
    const change=openProject<TimelineDocument>(p);const current=change.snapshot().timeline;const shorter={...current,tracks:current.tracks.map(track=>({...track,clips:track.clips.map(clip=>clip.id==="b"?{...clip,sourceOutTick:clip.sourceOutTick-8000}:clip)}))};change.execute({expectedRevision:request.expectedRevision,operationId:"trim",command:{type:"replaceTimeline",timeline:shorter}});change.close();
    const stale=new Client(p,projectId,false,out,font);try{await stale.initialize();expect((await stale.call("prepare_export",{projectId,expectedRevision:request.expectedRevision+1})).result?.isError).toBe(true);}finally{await stale.close();}
  },60000);

  it("fails startup on scope mismatch and writes no stdout", () => {
    const attempt = spawnSync(process.execPath, [entry, "--project", outside, "--project-id", projectId], { encoding: "utf8", input: "", timeout: 10000 });
    expect(attempt.status).toBe(1);
    expect(attempt.stdout).toBe("");
    expect(attempt.stderr).not.toContain("OUTSIDE_PRIVATE_DATA");
  });
});
