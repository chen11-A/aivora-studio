import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { build } from "vite";
import { createProject, openProject } from "../core";
import type { TimelineDocument } from "../timeline";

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
  constructor(path: string, id: string, edits = false) {
    this.child = spawn(process.execPath, [entry, "--project", path, "--project-id", id, ...(edits ? ["--allow-edits"] : [])],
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

  it("fails startup on scope mismatch and writes no stdout", () => {
    const attempt = spawnSync(process.execPath, [entry, "--project", outside, "--project-id", projectId], { encoding: "utf8", input: "", timeout: 10000 });
    expect(attempt.status).toBe(1);
    expect(attempt.stdout).toBe("");
    expect(attempt.stderr).not.toContain("OUTSIDE_PRIVATE_DATA");
  });
});
