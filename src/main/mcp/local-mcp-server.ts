import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { McpAuditEntry, McpServerStatus } from "../../shared/types/v23-features";
import type { ProjectStore } from "../storage/project-store";
import { SharedAssetLibrary } from "../storage/shared-asset-library";
import { isAnyExportInProgress } from "../media/export-guard";
import {
  executeMcpToolCall,
  MCP_TOOL_DEFINITIONS,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "./mcp-tools";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_AUDIT_ENTRIES = 40;
const MUTATING_MCP_TOOLS = new Set([
  "update_shot_edit",
  "update_episode_soundscape",
  "import_shared_asset_to_project",
]);

function safeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readJsonBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("请求体超过 64KB 安全上限"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

/**
 * Controlled Localhost MCP Server (inspired by WeftCut / Velocut):
 * - Off by default; user explicitly starts/stops from UI.
 * - Strictly bound to 127.0.0.1 with timing-safe per-session Bearer token authentication.
 * - Exposes only the 8 allowlisted safe tools; zero access to secrets, OAuth, or paid budget bypass.
 */
export class LocalMcpServer {
  private server: Server | null = null;
  private port: number | null = null;
  private token: string | null = null;
  private readonly auditLog: McpAuditEntry[] = [];
  private readonly sharedLib: SharedAssetLibrary;

  constructor(
    private readonly projects: ProjectStore,
    private readonly onProjectMutated?: (projectId: string) => void,
    private readonly isExporting: () => boolean = isAnyExportInProgress,
  ) {
    this.sharedLib = new SharedAssetLibrary(projects);
  }

  private pushAudit(entry: Omit<McpAuditEntry, "id" | "timestamp">): void {
    this.auditLog.unshift({
      id: randomUUID().slice(0, 8),
      timestamp: new Date().toISOString(),
      ...entry,
    });
    if (this.auditLog.length > MAX_AUDIT_ENTRIES) {
      this.auditLog.length = MAX_AUDIT_ENTRIES;
    }
  }

  getStatus(message?: string): McpServerStatus {
    const running = Boolean(this.server && this.port !== null && this.token);
    return {
      running,
      host: "127.0.0.1",
      port: running ? this.port : null,
      endpointUrl: running && this.port ? `http://127.0.0.1:${this.port}/mcp` : null,
      token: running ? this.token : null,
      allowedTools: MCP_TOOL_DEFINITIONS.map((t) => t.name),
      auditLog: [...this.auditLog],
      message:
        message ??
        (running
          ? `本地受控 MCP 服务运行中（127.0.0.1:${this.port}）`
          : "本地 MCP 服务默认关闭，需要协同剪辑时可一键启动"),
    };
  }

  async start(preferredPort = 0): Promise<McpServerStatus> {
    if (this.server && this.port !== null) {
      return this.getStatus("本地受控 MCP 服务已在运行中");
    }

    const token = `aivora_mcp_${randomBytes(18).toString("hex")}`;
    const srv = createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    const targetPort =
      Number.isInteger(preferredPort) && preferredPort >= 1024 && preferredPort <= 65535
        ? preferredPort
        : 0;

    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => {
        srv.removeListener("listening", onListen);
        reject(err);
      };
      const onListen = () => {
        srv.removeListener("error", onErr);
        resolve();
      };
      srv.once("error", onErr);
      srv.once("listening", onListen);
      srv.listen(targetPort, "127.0.0.1");
    });

    const addr = srv.address();
    if (!addr || typeof addr === "string") {
      srv.close();
      throw new Error("无法绑定本地回环端口");
    }

    this.server = srv;
    this.port = addr.port;
    this.token = token;
    this.pushAudit({ method: "server/start", ok: true, summary: `启动于 127.0.0.1:${addr.port}` });
    return this.getStatus(`已启动受控 MCP 服务（127.0.0.1:${addr.port}）`);
  }

  async stop(): Promise<McpServerStatus> {
    const srv = this.server;
    this.server = null;
    this.port = null;
    this.token = null;
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      this.pushAudit({ method: "server/stop", ok: true, summary: "已手动停止 MCP 服务" });
    }
    return this.getStatus("已停止本地 MCP 服务");
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
    if (req.method === "GET" && urlPath === "/health") {
      sendJson(res, 200, { ok: true, service: "aivora-studio-mcp", host: "127.0.0.1" });
      return;
    }

    if (req.method !== "POST" || urlPath !== "/mcp") {
      sendJson(res, 404, { error: "仅支持 POST /mcp 与 GET /health" });
      return;
    }

    const auth = req.headers.authorization ?? "";
    const provided = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!this.token || !provided || !safeTokenMatch(provided, this.token)) {
      this.pushAudit({ method: "auth/denied", ok: false, summary: "Bearer Token 无效，已拦截" });
      sendJson(res, 401, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: "未授权：缺少或无效的 Bearer Token" },
      });
      return;
    }

    let parsed: JsonRpcRequest;
    try {
      const raw = await readJsonBody(req);
      parsed = JSON.parse(raw) as JsonRpcRequest;
    } catch (err) {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: err instanceof Error ? err.message : "JSON 解析失败" },
      });
      return;
    }

    const id = parsed.id ?? null;
    const method = String(parsed.method ?? "");

    const reply = (body: JsonRpcResponse) => sendJson(res, 200, body);

    if (method === "initialize") {
      this.pushAudit({ method, ok: true, summary: "外部 Agent 握手成功" });
      reply({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "aivora-studio-local-mcp", version: "3.1.0" },
        },
      });
      return;
    }

    if (method === "notifications/initialized" || method === "ping") {
      reply({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      this.pushAudit({ method, ok: true, summary: `返回 ${MCP_TOOL_DEFINITIONS.length} 项安全工具` });
      reply({
        jsonrpc: "2.0",
        id,
        result: { tools: MCP_TOOL_DEFINITIONS },
      });
      return;
    }

    if (method === "tools/call") {
      const toolName = String(parsed.params?.name ?? "");
      const toolArgs =
        parsed.params?.arguments && typeof parsed.params.arguments === "object"
          ? (parsed.params.arguments as Record<string, unknown>)
          : {};
      if (MUTATING_MCP_TOOLS.has(toolName) && this.isExporting()) {
        const msg = "当前正在导出成片，已暂时锁定外部 MCP 写入（只读查询仍可用），请等待导出完成后重试";
        this.pushAudit({ method, toolName, ok: false, summary: msg });
        reply({
          jsonrpc: "2.0",
          id,
          error: { code: -32004, message: msg },
        });
        return;
      }
      try {
        const resCall = executeMcpToolCall({
          projects: this.projects,
          sharedLib: this.sharedLib,
          onProjectMutated: this.onProjectMutated,
          toolName,
          args: toolArgs,
        });
        this.pushAudit({ method, toolName, ok: true, summary: resCall.summary });
        reply({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(resCall.payload, null, 2) }],
          },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.pushAudit({ method, toolName, ok: false, summary: msg });
        reply({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: msg },
        });
      }
      return;
    }

    this.pushAudit({ method, ok: false, summary: `未知方法：${method}` });
    reply({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `不支持的 MCP 方法：${method}` },
    });
  }
}
