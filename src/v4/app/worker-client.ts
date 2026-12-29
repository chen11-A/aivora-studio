import { utilityProcess, type UtilityProcess } from "electron";
import { randomUUID } from "node:crypto";
import type { WorkerReply, WorkerRequest, WorkerResponse } from "./contracts";

type Pending = { resolve(value: WorkerResponse): void; reject(error: Error): void };

export class WorkerClient {
  private child: UtilityProcess | undefined;
  private readonly pending = new Map<string, Pending>();
  private stopping = false;
  constructor(private readonly entry: string, private readonly env: NodeJS.ProcessEnv) {}
  get connected(): boolean { return this.child !== undefined; }

  async request(request: WorkerRequest): Promise<WorkerResponse> {
    if (this.stopping) throw new Error("后端正在关闭。");
    if (!this.child) {
      const child = utilityProcess.fork(this.entry, [], {
        env: this.env, serviceName: "AIVORA v4 local project worker", stdio: "pipe",
      });
      this.child = child;
      child.stdout?.on("data", (chunk: Buffer) => process.stdout.write(chunk));
      child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));
      child.on("message", (reply: WorkerReply) => {
        const pending = this.pending.get(reply.id);
        if (!pending) return;
        this.pending.delete(reply.id);
        if (reply.ok) pending.resolve(reply.response);
        else pending.reject(new Error(reply.error));
      });
      child.on("exit", (code) => {
        if (this.child === child) this.child = undefined;
        for (const pending of this.pending.values()) {
          pending.reject(new Error(`工程后端已经退出（${code}），请从已保存工程恢复。`));
        }
        this.pending.clear();
      });
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.child!.postMessage({ id, request }); }
      catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async shutdown(): Promise<void> {
    if (this.stopping) return;
    const child = this.child;
    if (!child) { this.stopping = true; return; }
    this.stopping = true;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const id = randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        new Promise<void>((resolve, reject) => {
          this.pending.set(id, { resolve: () => resolve(), reject });
          child.postMessage({ id, request: { kind: "close" } });
        }),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 1500); }),
      ]);
    } catch { /* exit is still awaited below */ }
    finally {
      if (timer) clearTimeout(timer);
      if (this.child === child) child.kill();
    }
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([exited, new Promise<void>((resolve) => { exitTimer = setTimeout(resolve, 1500); })]);
    if (exitTimer) clearTimeout(exitTimer);
  }
}
