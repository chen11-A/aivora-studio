import type {OperatorWorkerRequest} from "./operator-worker";
import { utilityProcess, type UtilityProcess } from "electron";
import { randomUUID } from "node:crypto";
import type { WorkerEvent, WorkerRequest, WorkerResponse } from "./contracts";

type Pending = { resolve(value: WorkerResponse): void; reject(error: Error): void };

export class WorkerClient {
  private child: UtilityProcess | undefined;
  private ready: Promise<void> | undefined;
  private readonly pending = new Map<string, Pending>();
  private stopping = false;
  constructor(private readonly entry: string, private readonly env: NodeJS.ProcessEnv) {}
  get connected(): boolean { return this.child !== undefined; }

  private start(): Promise<void> {
    const child = utilityProcess.fork(this.entry, [], {
      env: this.env, serviceName: "AIVORA v4 local project worker", stdio: "pipe",
    });
    this.child = child;
    child.stdout?.on("data", (chunk: Buffer) => process.stdout.write(chunk));
    child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill();
        reject(new Error("工程后端启动超时，请重新打开工程。"));
      }, 10000);
      child.on("message", (event: WorkerEvent) => {
        if ("ready" in event) {
          clearTimeout(timeout);
          resolve();
          return;
        }
        const pending = this.pending.get(event.id);
        if (!pending) return;
        this.pending.delete(event.id);
        if (event.ok) pending.resolve(event.response);
        else pending.reject(new Error(event.error));
      });
      child.on("exit", (code) => {
        clearTimeout(timeout);
        const error = new Error(`工程后端已经退出（${code}），请从已保存工程恢复。`);
        reject(error);
        if (this.child === child) {
          this.child = undefined;
          this.ready = undefined;
        }
        for (const pending of this.pending.values()) pending.reject(error);
        this.pending.clear();
      });
    });
  }

  request(request:WorkerRequest){return this.send({request});}
  /** The desktop main dispatcher never accepts this envelope from renderer IPC. */
  operator(request:OperatorWorkerRequest){return this.send({operator:request});}
  private async send(envelope:{request:WorkerRequest}|{operator:OperatorWorkerRequest}):Promise<WorkerResponse>{
    if (this.stopping) throw new Error("后端正在关闭。");
    if (!this.child) this.ready = this.start();
    await this.ready;
    if (!this.child || this.stopping) throw new Error("后端未就绪。");
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.child!.postMessage({ id, ...envelope }); }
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
