import {spawn,type ChildProcessWithoutNullStreams} from "node:child_process";
import {createInterface} from "node:readline";
import {expect} from "vitest";

export type Rpc = { id?: number; result?: {
  protocolVersion?: string; tools?: { name: string }[];
  structuredContent?: Record<string, unknown>; isError?: boolean;
}; error?: { code: number } };

export class StdioFixtureClient {
  private nextId = 1;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { resolveValue: (r: Rpc) => void; rejectValue: (e: Error) => void }>();
  private readonly errors: string[] = [];
  constructor(entry:string,path: string, id: string, edits = false, output?: string, subtitleFontPath?: string, cancel?:{profile:string;jobId:string},recovery?:{profile:string;jobId:string}) {
    const profile=cancel?.profile??recovery?.profile;
    this.child = spawn(process.execPath, [entry, "--project", path, "--project-id", id, ...(edits ? ["--allow-edits"] : []),
      ...(output ? ["--output-directory", output] : []), ...(profile?["--comfy-user-data-directory",profile]:[]),
      ...(cancel?["--allow-local-comfy-cancel-job",cancel.jobId]:[]),...(recovery?["--allow-local-comfy-recover-job",recovery.jobId]:[])],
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

