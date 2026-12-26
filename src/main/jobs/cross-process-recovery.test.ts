import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { GenerationJobQueue } from "./job-queue";
import { ProviderRateLimiter } from "./provider-rate-limiter";
import { openRecoveryConfig, seedRecoveryProvider } from "./__fixtures__/recovery-config";

it.each(["waiting", "sent"] as const)("prevents a second process from reconciling an approved %s request", async (stage) => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-queue-lock-"));
  const alternateTemp = path.join(root, "alternate-temp"); mkdirSync(alternateTemp);
  const store = new ProjectStore(root);
  const limiter = new ProviderRateLimiter();
  const config = openRecoveryConfig(root);
  const holds: Array<() => void> = [];
  let running: ReturnType<GenerationJobQueue["confirmAndRun"]> | undefined;
  let releaseResponse!: () => void;
  let signalSent!: () => void;
  const responseGate = new Promise<void>((resolve) => { releaseResponse = resolve; });
  const sent = new Promise<void>((resolve) => { signalSent = resolve; });
  try {
    const ws = store.createProject({ name: "test", aspectRatio: "16:9", initialScript: "test" });
    const providerId = seedRecoveryProvider(config, false);
    if (stage === "waiting") {
      for (let n = 0; n < 4; n++) holds.push(await limiter.acquire(`openai-image:${providerId}`, 4));
    }
    let posts = 0;
    const fetcher = async (_url: unknown, req?: RequestInit) => {
      if (req?.method === "POST") { posts++; signalSent(); if (stage === "sent") await responseGate; }
      return Response.json({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" }] });
    };
    const queue = new GenerationJobQueue(store, config, {} as never, fetcher as typeof fetch, 1, 5, limiter);
    const plan = queue.preparePlan({ projectId: ws.project.id, shotId: ws.shots[0]!.id, kind: "image" });
    expect(plan.canRun, plan.blockingReason ?? "").toBe(true);
    running = queue.confirmAndRun(plan);
    if (stage === "sent") await Promise.race([sent, running.then(result => { throw Error(result.message); })]);
    expect(posts).toBe(stage === "waiting" ? 0 : 1);
    expect(queue.listJobs(ws.project.id).some((job) => job.status === "running")).toBe(true);
    const script = `const fs=require('node:fs'),p=require('node:path'),ts=require('typescript');
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8').replaceAll('from "@shared/','from "'+p.join(process.cwd(),'src/shared').replaceAll('\\\\','/')+'/'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText,f);
const {ProjectStore}=require('./src/main/storage/project-store.ts'); const {GenerationJobQueue}=require('./src/main/jobs/job-queue.ts');
const store=new ProjectStore(process.argv[1]); try { new GenerationJobQueue(store,{},{}).listJobs(process.argv[2]); process.stdout.write('UNEXPECTED'); } catch(e) { process.stdout.write(String(e.message)); } finally {store.closeAll()}`;
    const child = spawnSync(process.execPath, ["-e", script, root, ws.project.id], { cwd: process.cwd(), encoding: "utf8", timeout: 20000, env: { ...process.env, TEMP: alternateTemp, TMP: alternateTemp, TMPDIR: alternateTemp, HOME: path.join(root, "fake-home"), USERPROFILE: path.join(root, "fake-home") } });
    expect(child.status, child.error?.message ?? child.stderr).toBe(0);
    expect(child.stdout).toContain("另一个进程使用");
    expect(queue.listJobs(ws.project.id).map(job => job.status)).toEqual(["running"]);
    expect(store.withProjectDb(ws.project.id, db => db.all("SELECT status, dispatched_to_network FROM budget_ledger")))
      .toEqual([{ status: "reserved", dispatched_to_network: stage === "waiting" ? 0 : 1 }]);
    holds.splice(0).forEach((release) => release());
    releaseResponse();
    const result = await running;
    expect(result.ok, result.message).toBe(true);
    expect(posts).toBe(1);
  } finally {
    releaseResponse();
    holds.forEach((release) => release());
    await running?.catch(() => undefined);
    store.closeAll();
    config.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 30000);
