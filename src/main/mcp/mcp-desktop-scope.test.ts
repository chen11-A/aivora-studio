import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { IPC_INVOKE_SPEC as bridge } from "../../shared/ipc-bridge-spec";
import { registerDeliveryIpcHandlers } from "../ipc/register-delivery-ipc";
import type { McpServerStatus } from "../../shared/types/v23-features";
import { registerV23FeaturesIpc } from "../ipc/register-v23-ipc";
import { ExportWriteGuard, isAnyExportInProgress } from "../media/export-guard";
import { executeMcpToolCall } from "./mcp-tools";
import { LocalMcpServer } from "./local-mcp-server";
import { ProjectStore } from "../storage/project-store";

type Handler = (event: unknown, input?: unknown) => unknown;
const handlers = vi.hoisted(() => new Map<string, Handler>());
const batch = vi.hoisted(() => vi.fn());
vi.mock("../media/multi-episode-exporter", () => ({
  runOrResumeMultiEpisodeExport: batch,
  loadMultiEpisodeQueue: () => null,
}));
vi.mock("electron", () => ({
  app: { on: vi.fn() },
  ipcMain: {
    removeHandler: (name: string) => handlers.delete(name),
    handle: (name: string, handler: Handler) => handlers.set(name, handler),
  },
}));

async function invoke<T = void>(channel: string, input?: unknown): Promise<T> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`缺少桌面通道 ${channel}`);
  return (await handler({}, input)) as T;
}

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-mcp-desktop-"));
  const projects = new ProjectStore(root);
  registerV23FeaturesIpc({ projects, getWindow: () => null, assertAuthorized: () => {} });
  return {
    projects,
    close: async () => {
      await invoke(bridge.stopMcpServer);
      projects.closeAll();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

it("denies desktop MCP startup without project authorization, including legacy port-only calls", async () => {
  const { projects, close } = setup();
  try {
    projects.createProject({ name: "未授权的作品", aspectRatio: "16:9" });
    for (const input of [undefined, 0, {}, { projectId: "unknown" }]) {
      const result = await invoke<McpServerStatus>(bridge.startMcpServer, input);
      expect(result.running).toBe(false);
      expect(result.endpointUrl).toBeNull();
      expect(result.token).toBeNull();
      expect(result.message).toContain("选择");
    }
  } finally {
    await close();
  }
});

it("fails closed in the dispatcher and refuses overlapping session starts", async () => {
  const { projects, close } = setup();
  const server = new LocalMcpServer(projects);
  try {
    const { project } = projects.createProject({ name: "单作品", aspectRatio: "16:9" });
    const list = { projects, toolName: "list_projects", args: {} };
    expect(() => executeMcpToolCall({ ...list, authorizedProjectId: "", sessionId: "test" })).toThrow(/授权/);
    expect(() => executeMcpToolCall({ ...list, authorizedProjectId: project.id, sessionId: "" })).toThrow(/授权/);
    await expect(server.start()).rejects.toThrow(/选择/);
    const starting = server.start(0, project.id);
    await expect(server.start(0, project.id)).rejects.toThrow(/重复/);
    await starting;
    await expect(server.start(0, project.id, true)).rejects.toThrow(/授权/);
  } finally {
    await server.stop();
    await close();
  }
});

it("applies only reviewed changes to the authorized work, with export lock and durable undo", async () => {
  const { projects, close } = setup();
  try {
    const a = projects.createProject({ name: "授权作品", aspectRatio: "16:9" });
    const b = projects.createProject({ name: "另一个作品", aspectRatio: "16:9" });
    const projectId = a.project.id;
    const status = await invoke<McpServerStatus>(bridge.startMcpServer, { projectId });
    expect(status.projectId).toBe(projectId);
    expect(status.allowSharedLibrary).toBe(false);
    await expect(invoke(bridge.startMcpServer, { projectId: b.project.id })).rejects.toThrow(/另一作品/);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const response = await fetch(status.endpointUrl!, {
        method: "POST",
        headers: { Authorization: `Bearer ${status.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      return (await response.json()) as {
        error?: { message: string; code: number };
        result?: { content: Array<{ text: string }> };
      };
    };
    const listed = JSON.parse((await call("list_projects")).result!.content[0]!.text) as { projects: Array<{ id: string }> };
    expect(listed.projects.map((p) => p.id)).toEqual([projectId]);
    expect((await call("get_project_summary", { projectId: b.project.id })).error?.message).toMatch(/选定/);
    expect((await call("list_shared_assets")).error?.message).toMatch(/尚未允许/);
    const patch = { projectId, shotId: a.shots[0]!.id, subtitle: "作者确认的字幕" };
    expect((await call("update_shot_edit", { ...patch, projectId: b.project.id, shotId: b.shots[0]!.id })).error?.message).toMatch(/选定/);
    const current = () => projects.openProject(projectId).shots[0]!.subtitle;
    const pending = async () => (await invoke<McpServerStatus>(bridge.getMcpServerStatus)).changes;
    expect((await call("update_shot_edit", patch)).error).toBeUndefined();
    expect(current()).toBe(a.shots[0]!.subtitle);
    const [change] = await pending();
    expect(change?.status).toBe("pending");
    const request = { projectId, changeId: change!.id };
    await expect(invoke(bridge.applyMcpChange, { ...request, projectId: b.project.id })).rejects.toThrow(/作品/);
    const guard = new ExportWriteGuard();
    await guard.runGuarded(async () => {
      expect((await call("update_shot_edit", patch)).error?.code).toBe(-32002);
      expect((await call("update_episode_soundscape", { projectId })).error?.code).toBe(-32002);
      expect((await call("list_projects")).error).toBeUndefined();
      await expect(invoke(bridge.applyMcpChange, request)).rejects.toThrow(/导出/);
      await expect(invoke(bridge.rejectMcpChange, request)).rejects.toThrow(/导出/);
    });
    expect(await pending()).toHaveLength(1);
    expect((await call("update_shot_edit", { ...patch, subtitle: "不采纳的字幕" })).error).toBeUndefined();
    const discarded = (await pending()).find((item) => item.id !== request.changeId)!;
    const reject = { projectId, changeId: discarded.id };
    await invoke(bridge.rejectMcpChange, reject);
    await expect(invoke(bridge.applyMcpChange, reject)).rejects.toThrow();
    expect(current()).toBe(a.shots[0]!.subtitle);
    await invoke(bridge.applyMcpChange, request);
    expect(current()).toBe(patch.subtitle);
    expect((await pending())[0]?.status).toBe("applied");
    await guard.runGuarded(async () => {
      await expect(invoke(bridge.undoMcpChange, request)).rejects.toThrow(/导出/);
    });
    await invoke(bridge.stopMcpServer);
    projects.closeAll();
    await invoke(bridge.startMcpServer, { projectId });
    await invoke(bridge.undoMcpChange, request);
    expect(current()).toBe(a.shots[0]!.subtitle);
    expect(await pending()).toHaveLength(0);
    const rows = projects.withProjectDb(projectId, (db) =>
      db.all<{ action: string }>("SELECT action FROM mcp_change_audit WHERE change_id = ? ORDER BY rowid", request.changeId));
    expect(rows.map((row) => row.action)).toEqual(["proposed", "applied", "undone"]);
    expect(projects.openProject(b.project.id).shots[0]!.subtitle).toBe(b.shots[0]!.subtitle);
  } finally {
    await close();
  }
});

it.each(["done", "failure", "abort"])("guards multi-episode desktop delivery and releases on %s", async (outcome) => {
  const { projects, close } = setup();
  try {
    registerDeliveryIpcHandlers({ projects, assertAuthorized: () => {}, allowedRevealPaths: new Set() });
    const ws = projects.createProject({ name: "多集交付", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const status = await invoke<McpServerStatus>(bridge.startMcpServer, { projectId });
    const propose = async () => {
      const response = await fetch(status.endpointUrl!, {
        method: "POST",
        headers: { Authorization: "Bearer " + status.token, "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "update_shot_edit", arguments: { projectId, shotId: ws.shots[0]!.id, subtitle: "多集导出" } },
        }),
      });
      return (await response.json()) as { error?: { code: number }; result?: unknown };
    };
    let blocked: number | undefined;
    batch.mockImplementationOnce(async () => {
      blocked = (await propose()).error?.code;
      if (outcome === "abort") throw Object.assign(new Error("已取消"), { name: "AbortError" });
      if (outcome === "failure") throw new Error("模拟输出失败");
      return { ok: true, queue: { items: [] }, failedEpisodeIds: [], message: "交付完成" };
    });
    const result = await invoke<{ ok: boolean }>(bridge.runMultiEpisodeDelivery, {
      projectId, episodeIds: ws.episodes.map((e) => e.id), exportMode: "preview", mergeAll: true,
    });
    expect(blocked).toBe(-32002);
    expect(result.ok).toBe(outcome === "done");
    expect(isAnyExportInProgress()).toBe(false);
    expect((await propose()).result).toBeDefined();
  } finally {
    await close();
  }
});
