import type {OperatorWorkerRequest} from "./operator-worker";
import { utilityProcess, type UtilityProcess } from "electron";
import { randomUUID } from "node:crypto";
import type { WorkerEvent, WorkerRequest, WorkerResponse } from "./contracts";

type Pending = { resolve(value: WorkerResponse): void; reject(error: Error): void };

export interface WorkerSupervisorOptions {
  readonly maxRestarts?: number;
  readonly windowMs?: number;
  readonly now?: () => number;
  readonly onUnexpectedExit?: (code: number, restartsInWindow: number, tripped: boolean) => void;
  readonly fork?: (entry: string, args: string[], options: { env: NodeJS.ProcessEnv; serviceName: string; stdio: "pipe" }) => UtilityProcess;
}

export class WorkerClient {
  private child: UtilityProcess | undefined;
  private ready: Promise<void> | undefined;
  private readonly pending = new Map<string, Pending>();
  private stopping = false;
  private readonly crashTimestamps: number[] = [];
  private circuitOpen = false;
  private readonly maxRestarts: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly forkImpl: NonNullable<WorkerSupervisorOptions["fork"]>;

  constructor(
    private readonly entry: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly options: WorkerSupervisorOptions = {},
  ) {
    this.maxRestarts = options.maxRestarts ?? 3;
    this.windowMs = options.windowMs ?? 30_000;
    this.now = options.now ?? Date.now;
    this.forkImpl = options.fork ?? ((script, args, opts) => utilityProcess.fork(script, args, opts));
  }

  get connected(): boolean { return this.child !== undefined; }
  get supervisorTripped(): boolean { return this.circuitOpen; }

  resetSupervisor(): void {
    this.crashTimestamps.length = 0;
    this.circuitOpen = false;
  }

  private recordUnexpectedExit(code: number): void {
    const timestamp = this.now();
    while (this.crashTimestamps.length > 0 && timestamp - this.crashTimestamps[0]! > this.windowMs) {
      this.crashTimestamps.shift();
    }
    this.crashTimestamps.push(timestamp);
    if (this.crashTimestamps.length > this.maxRestarts) {
      this.circuitOpen = true;
    }
    this.options.onUnexpectedExit?.(code, this.crashTimestamps.length, this.circuitOpen);
  }

  private start(): Promise<void> {
    if (this.circuitOpen) {
      return Promise.reject(new Error(
        `工程后端在 ${Math.round(this.windowMs / 1000)} 秒内连续异常退出超过 ${this.maxRestarts} 次，已暂停自动拉起；已保存工程与账本安全，请检查媒体工具后点击「重新打开」恢复。`,
      ));
    }
    const child = this.forkImpl(this.entry, [], {
      env: this.env, serviceName: "AIVORA v4 local project worker", stdio: "pipe",
    });
    this.child = child;
    child.stdout?.on("data", (chunk: Buffer) => process.stdout.write(chunk));
    child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        child.kill();
        if (!settled) {
          settled = true;
          reject(new Error("工程后端启动超时，请重新打开工程。"));
        }
      }, 10000);
      child.on("message", (event: WorkerEvent) => {
        if ("ready" in event) {
          clearTimeout(timeout);
          if (!settled) {
            settled = true;
            resolve();
          }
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
        const unexpected = !this.stopping;
        if (this.child === child) {
          this.child = undefined;
          this.ready = undefined;
        }
        if (unexpected) this.recordUnexpectedExit(code);
        const error = new Error(this.circuitOpen
          ? `工程后端异常退出（${code}），连续崩溃已触发重启熔断，请检查后手动重新打开已保存工程。`
          : `工程后端已经退出（${code}），已保存工程将在下次操作自动恢复。`);
        if (!settled) {
          settled = true;
          reject(error);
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
    if (this.circuitOpen) {
      throw new Error(
        `工程后端在 ${Math.round(this.windowMs / 1000)} 秒内连续异常退出超过 ${this.maxRestarts} 次，已暂停自动拉起；已保存工程与账本安全，请点击「重新打开」恢复。`,
      );
    }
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
