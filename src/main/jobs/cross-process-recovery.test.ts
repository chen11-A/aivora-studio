import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { GenerationJobQueue } from "./job-queue";
import { ProviderRateLimiter } from "./provider-rate-limiter";

it.each(["waiting", "sent"] as const)("prevents a second process from reconciling an approved %s request", async (stage) => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-queue-lock-"));
  const alternateTemp = path.join(root, "alternate-temp"); mkdirSync(alternateTemp);
  const store = new ProjectStore(root);
  const limiter = new ProviderRateLimiter();
  const holds = stage === "waiting" ? await Promise.all(Array.from({ length: 4 }, () => limiter.acquire("openai-image:mock", 4))) : [];
  let releaseResponse!: () => void;
  let signalSent!: () => void;
  const responseGate = new Promise<void>((resolve) => { releaseResponse = resolve; });
  const sent = new Promise<void>((resolve) => { signalSent = resolve; });
  try {
    const ws = store.createProject({ name: "test", aspectRatio: "16:9", initialScript: "test" });
    const view = { id: "mock", name: "mock", protocol: "openai-image", baseUrl: "https://mock.invalid/v1", enabled: true, hasSecret: true, models: ["gpt-image-1"] };
    const config = { getSnapshot: () => ({ providers: [view], oauthAccounts: [], routing: { image: { source: "provider", sourceId: "mock", modelId: "gpt-image-1" } } }), getProviderCredentials: () => ({ apiKey: "fake", view }) };
    let posts = 0;
    const fetcher = async (_url: unknown, req?: RequestInit) => {
      if (req?.method === "POST") { posts++; signalSent(); if (stage === "sent") await responseGate; }
      return Response.json({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" }] });
    };
    const queue = new GenerationJobQueue(store, config as never, {} as never, fetcher as typeof fetch, 1, 5, limiter);
    const plan = queue.preparePlan({ projectId: ws.project.id, shotId: ws.shots[0]!.id, kind: "image" });
    expect(plan.canRun).toBe(true);
    const running = queue.confirmAndRun(plan);
    if (stage === "sent") await sent;
    expect(queue.listJobs(ws.project.id).some((job) => job.status === "running")).toBe(true);
    const script = `const fs=require('node:fs'),p=require('node:path'),ts=require('typescript');
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8').replaceAll('from "@shared/','from "'+p.join(process.cwd(),'src/shared').replaceAll('\\\\','/')+'/'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText,f);
const {ProjectStore}=require('./src/main/storage/project-store.ts'); const {GenerationJobQueue}=require('./src/main/jobs/job-queue.ts');
const store=new ProjectStore(process.argv[1]); try { new GenerationJobQueue(store,{},{}).listJobs(process.argv[2]); process.stdout.write('UNEXPECTED'); } catch(e) { process.stdout.write(String(e.message)); } finally {store.closeAll()}`;
    const child = spawnSync(process.execPath, ["-e", script, root, ws.project.id], { cwd: process.cwd(), encoding: "utf8", timeout: 20000, env: { ...process.env, TEMP: alternateTemp, TMP: alternateTemp, TMPDIR: alternateTemp, HOME: path.join(root, "fake-home"), USERPROFILE: path.join(root, "fake-home") } });
    expect(child.status).toBe(0);
    expect(child.stdout).toContain("另一个进程使用");
    holds.forEach((release) => release());
    releaseResponse();
    const result = await running;
    expect(result.ok).toBe(true);
    expect(posts).toBe(1);
  } finally {
    releaseResponse();
    holds.forEach((release) => release());
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
