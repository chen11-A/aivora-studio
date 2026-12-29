import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { build } from "vite";
import { createProject, openProject } from "../core";
import { appendVideoClip, type TimelineDocument } from "../timeline";
import { importMedia, probeMedia } from "../media";
import { createHash } from "node:crypto";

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
  constructor(path: string, id: string, edits = false, output?: string) {
    this.child = spawn(process.execPath, [entry, "--project", path, "--project-id", id, ...(edits ? ["--allow-edits"] : []), ...(output ? ["--output-directory", output] : [])],
      { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, AIVORA_MCP_TEST_SECRET: "never-send-this-synthetic-secret" } });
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
      expect((await client.request("tools/list")).result?.tools?.map(t => t.name)).toEqual(["read_project"]);
      const result = await client.call("read_project");
      expect(result.result?.structuredContent).toMatchObject({ revision: 0, project: { id: projectId, title: "MCP original" }, providerDispatch: "unavailable_in_stdio", activeEpisodeId: "e1", jobs: [] });
      const wire = JSON.stringify(result);
      expect(wire).not.toContain(outside);
      expect(wire).not.toContain("OUTSIDE_PRIVATE_DATA");
      expect(wire).not.toContain("relativePath");
      expect(wire).not.toContain("projectDir");
      expect((await client.call("read_project", { projectPath: outside })).result?.isError).toBe(true);
      expect((await client.call("prepare_edit", {})).error?.code).toBe(-32602);
      expect((await client.call("prepare_generation", {})).error?.code).toBe(-32602);
      expect((await client.request("shell/execute")).error?.code).toBe(-32601);
    } finally { await client.close(); }
  });

  it("prepares, rejects wrong scope/unknown fields, applies exactly once, rejects stale GUI edit and supports undo", async () => {
    const client = new Client(project, projectId, true);
    try {
      await client.initialize();
      expect((await client.request("tools/list")).result?.tools?.map(t => t.name)).toEqual(["read_project", "prepare_edit", "apply_edit"]);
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

  it("fails startup on scope mismatch and writes no stdout", () => {
    const attempt = spawnSync(process.execPath, [entry, "--project", outside, "--project-id", projectId], { encoding: "utf8", input: "", timeout: 10000 });
    expect(attempt.status).toBe(1);
    expect(attempt.stdout).toBe("");
    expect(attempt.stderr).not.toContain("OUTSIDE_PRIVATE_DATA");
  });
});
