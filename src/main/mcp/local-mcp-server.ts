import { assertOutboundRights, getOutboundPolicy } from "../storage/outbound-rights";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
declare const __AIVORA_PACKAGE_VERSION__: string;
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { McpAuditEntry, McpServerStatus } from "../../shared/types/v23-features";
import type { ProjectStore } from "../storage/project-store";
import { isAnyExportInProgress } from "../media/export-guard";
import {
  applyMcpChange,
  listMcpChanges,
  rejectMcpChange,
  undoMcpChange,
} from "./mcp-change-review";
import {
  applyMcpSharedImport,
  getMcpSharedThumbnail,
  undoMcpSharedImport,
} from "./mcp-shared-review";
import {
  executeMcpToolCall,
  isMcpLibraryTool,
  MCP_TOOL_DEFINITIONS,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "./mcp-tools";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_AUDIT_ENTRIES = 40;

const MCP_MUTATING_TOOLS = new Set(["update_shot_edit", "update_episode_soundscape", "import_shared_asset_to_project"]);
const MCP_EXPORT_LOCK_MSG = "正在导出成片，请在导出完成后再修改作品或处理 MCP 提案。";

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
 * Controlled Localhost MCP Server:
 * - Off by default; user explicitly starts/stops from UI.
 * - Strictly bound to 127.0.0.1 with timing-safe per-session Bearer token authentication.
 * - Enforces strict single-project scoping, shared-library
 *   disclosure gate, review-before-apply staging (`mcp_change_reviews`), and immutable audit logging.
 */
export class LocalMcpServer {
  private server: Server | null = null;
  private port: number | null = null;
  private token: string | null = null;
  private projectId: string | null = null;
  private sessionId: string | null = null;
  private allowSharedLibrary = false;
  private scope: { dir: string; revision: number } | null = null;

  private checkScope(projectId: string, outbound = false) {
    const scope = this.scope;
    if (!scope || projectId !== this.projectId) throw Error("MCP 会话或选定作品已变化。");
    this.projects.withProjectDb(projectId, (db, dir) => {
      if (dir !== scope.dir) throw Error("作品目录已变化，请停止后重新授权。");
      if (outbound) assertOutboundRights(db, projectId, { kinds: ["text"] }, scope.revision);
    });
  }
  private readonly auditLog: McpAuditEntry[] = [];
  private starting: Server | null = null;

  constructor(
    private readonly projects: ProjectStore,
    private readonly onProjectMutated?: (projectId: string) => void,
    private readonly isExporting: () => boolean = isAnyExportInProgress,
  ) {}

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

  private allowedTools() {
    return MCP_TOOL_DEFINITIONS.filter((tool) => this.allowSharedLibrary || !isMcpLibraryTool(tool.name));
  }

  getStatus(message?: string): McpServerStatus {
    const running = Boolean(this.server && this.port !== null && this.token);
    return {
      running,
      host: "127.0.0.1",
      port: running ? this.port : null,
      endpointUrl: running && this.port ? `http://127.0.0.1:${this.port}/mcp` : null,
      token: running ? this.token : null,
      allowedTools: running ? this.allowedTools().map((t) => t.name) : [],
      auditLog: [...this.auditLog],
      projectId: running ? this.projectId : null,
      allowSharedLibrary: running && this.allowSharedLibrary,
      changes:
        running && this.projectId && this.sessionId && this.scope?.dir === this.projects.resolveProjectDir(this.projectId)
          ? listMcpChanges(this.projects, this.projectId, this.sessionId)
          : [],
      message:
        message ??
        (running
          ? `本地受控 MCP 服务运行中（127.0.0.1:${this.port}）`
          : "本地 MCP 服务默认关闭，需要协同剪辑时可一键启动"),
    };
  }

  async start(
    preferredPort = 0,
    projectId?: string,
    allowSharedLibrary = false,
  ): Promise<McpServerStatus> {
    if (typeof projectId !== "string" || !projectId.trim() || !this.projects.resolveProjectDir(projectId)) {
      throw new Error("请先选择要授权的作品。");
    }
    if (this.starting) throw new Error("MCP 正在启动，请勿重复启动。");
    if (this.server && this.port !== null) {
      if (projectId !== this.projectId) {
        throw new Error("MCP 已绑定另一作品，请先停止服务。");
      }
      if (allowSharedLibrary !== this.allowSharedLibrary) {
        throw new Error("共享库授权已变化，请先停止服务再重新授权。");
      }
      return this.getStatus("本地受控 MCP 服务已在运行中");
    }

    const dir = this.projects.openProject(projectId).dirPath;
    const revision = this.projects.withProjectDb(projectId, db => getOutboundPolicy(db, projectId).revision);
    const history = this.projects.withProjectDb(projectId, db =>
      db.all<{ id: string; created_at: string; action: string }>(
        "SELECT id,created_at,action FROM mcp_change_audit WHERE origin_project_id=? AND action IN ('scope_denied','library_denied') ORDER BY rowid DESC LIMIT 39",
        projectId));
    const token = `aivora_mcp_${randomBytes(18).toString("hex")}`;
    const srv = createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    const targetPort =
      Number.isInteger(preferredPort) && preferredPort >= 1024 && preferredPort <= 65535
        ? preferredPort
        : 0;

    this.starting = srv;
    try {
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
      if (this.starting !== srv) {
        srv.close();
        throw new Error("已取消本次 MCP 启动。");
      }
    } finally {
      if (this.starting === srv) this.starting = null;
    }

    const addr = srv.address();
    if (!addr || typeof addr === "string") {
      srv.close();
      throw new Error("无法绑定本地回环端口");
    }

    this.scope = { dir, revision };
    this.server = srv;
    this.auditLog.length = 0;
    for (const row of history) this.auditLog.push({
      id: row.id, timestamp: row.created_at, method: "历史", ok: false,
      summary: row.action === "scope_denied" ? "阻止越界访问" : "阻止未授权共享库访问",
    });
    this.port = addr.port;
    this.token = token;
    this.projectId = projectId;
    this.sessionId = randomUUID();
    this.allowSharedLibrary = allowSharedLibrary === true;
    this.pushAudit({ method: "server/start", ok: true, summary: `启动于 127.0.0.1:${addr.port}` });
    return this.getStatus(`已启动受控 MCP 服务（127.0.0.1:${addr.port}）`);
  }

  async stop(): Promise<McpServerStatus> {
    this.starting = null;
    const srv = this.server;
    this.server = null;
    this.port = null;
    this.token = null;
    this.projectId = null;
    this.scope = null;
    this.sessionId = null;
    this.allowSharedLibrary = false;
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      this.pushAudit({ method: "server/stop", ok: true, summary: "已手动停止 MCP 服务" });
    }
    return this.getStatus("已停止本地 MCP 服务");
  }

  applyChange(projectId: string, changeId: string): void {
    if (this.isExporting()) throw new Error(MCP_EXPORT_LOCK_MSG);
    if (!this.server || !this.sessionId || projectId !== this.projectId) {
      throw new Error("MCP 会话或选定作品已变化。");
    }
    this.checkScope(projectId, true);
    const row = this.projects.withProjectDb(projectId, (db) =>
      db.get<{ kind: string }>(
        "SELECT kind FROM mcp_change_reviews WHERE id = ? AND origin_project_id = ? AND session_id = ? AND status = 'pending'",
        changeId,
        projectId,
        this.sessionId!,
      ),
    );
    if (!row || !["shot", "soundscape", "shared_asset"].includes(row.kind))
      throw Error("提案不存在、类型不支持或会话已变化。");
    if (row.kind === "shared_asset") {
      if (!this.allowSharedLibrary) throw new Error("共享库授权已失效。");
      applyMcpSharedImport(this.projects, projectId, this.sessionId, changeId);
    } else {
      applyMcpChange(this.projects, projectId, this.sessionId, changeId);
    }
    this.onProjectMutated?.(projectId);
  }

  undoChange(projectId: string, changeId: string): void {
    if (this.isExporting()) throw new Error(MCP_EXPORT_LOCK_MSG);
    if (!this.server || projectId !== this.projectId) {
      throw new Error("MCP 会话或选定作品已变化。");
    }
    this.checkScope(projectId);
    const row = this.projects.withProjectDb(projectId, (db) =>
      db.get<{ kind: string }>(
        "SELECT kind FROM mcp_change_reviews WHERE id = ? AND origin_project_id = ? AND session_id NOT LIKE 'astra:%' AND session_id NOT LIKE 'desktop-shared:%'",
        changeId,
        projectId,
      ),
    );
    if (!row) {
      throw new Error("该变更不属于 MCP，请使用原工具入口撤销。");
    }
    if (row.kind === "shared_asset") {
      undoMcpSharedImport(this.projects, projectId, changeId);
    } else {
      undoMcpChange(this.projects, projectId, changeId);
    }
    this.onProjectMutated?.(projectId);
  }

  sharedThumbnail(projectId: string, changeId: string): string | null {
    if (
      !this.server ||
      !this.sessionId ||
      projectId !== this.projectId ||
      !this.allowSharedLibrary
    ) {
      throw new Error("MCP 会话或共享库授权已失效。");
    }
    this.checkScope(projectId, true);
    return getMcpSharedThumbnail(this.projects, projectId, this.sessionId, changeId);
  }

  rejectChange(projectId: string, changeId: string): void {
    if (this.isExporting()) throw new Error(MCP_EXPORT_LOCK_MSG);
    if (!this.server || !this.sessionId || projectId !== this.projectId) {
      throw new Error("MCP 会话或选定作品已变化。");
    }
    this.checkScope(projectId);
    rejectMcpChange(this.projects, projectId, this.sessionId, changeId);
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
    } catch {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "JSON 解析失败" },
      });
      return;
    }

    // A stopped or replaced session must not dispatch a body that finished arriving late.
    if (!this.token || !safeTokenMatch(provided, this.token) || !this.projectId || !this.sessionId) {
      sendJson(res, 401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "本次授权已失效" } });
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "请求格式无效" } });
      return;
    }
    const id = parsed.id ?? null;
    const method = typeof parsed.method === "string" ? parsed.method : "";

    const reply = (body: JsonRpcResponse) => sendJson(res, 200, body);

    if (method === "initialize") {
      this.pushAudit({ method, ok: true, summary: "外部 Agent 握手成功" });
      reply({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: {
            name: "aivora-studio-local-mcp",
            version: typeof __AIVORA_PACKAGE_VERSION__ === "string" ? __AIVORA_PACKAGE_VERSION__ : "development",
          },
        },
      });
      return;
    }

    if (method === "notifications/initialized" || method === "ping") {
      reply({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      const tools = this.allowedTools();
      this.pushAudit({ method, ok: true, summary: `返回 ${tools.length} 项安全工具` });
      reply({
        jsonrpc: "2.0",
        id,
        result: { tools },
      });
      return;
    }

    if (method === "tools/call") {
      const toolName = MCP_TOOL_DEFINITIONS.find(t => t.name === parsed.params?.name)?.name ?? "unknown";
      const toolArgs =
        parsed.params?.arguments && typeof parsed.params.arguments === "object"
          ? (parsed.params.arguments as Record<string, unknown>)
          : {};
      if (MCP_MUTATING_TOOLS.has(toolName) && this.isExporting()) {
        this.pushAudit({ method, toolName, ok: false, summary: MCP_EXPORT_LOCK_MSG });
        reply({ jsonrpc: "2.0", id, error: { code: -32002, message: MCP_EXPORT_LOCK_MSG } });
        return;
      }
      try {
        this.checkScope(this.projectId, true);
        const resCall = executeMcpToolCall({
          projects: this.projects,
          authorizedProjectId: this.projectId,
          sessionId: this.sessionId,
          allowSharedLibrary: this.allowSharedLibrary,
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
        const reason = err instanceof Error ? err.message : "";
        const denied = reason === "本次 MCP 会话只允许访问启动时选定的作品。" ? "scope_denied"
          : reason === "作者尚未允许本会话读取共享素材库。" ? "library_denied" : null;
        let msg = denied ? reason : /链接|路径/.test(reason) ? "素材链接或路径不安全" : "请求已拒绝，请在桌面核对外发权限与作品状态。";
        if (denied) {
          const projectId = this.projectId;
          try {
            this.projects.withProjectDb(projectId, db => db.run(
              "INSERT INTO mcp_change_audit (id,origin_project_id,change_id,action,details_json,created_at) VALUES (?,?,?,?,?,?)",
              randomUUID(), projectId, "scope:" + randomUUID(), denied, JSON.stringify({ toolName }), new Date().toISOString()));
          } catch { msg = "请求已拒绝，作品审计写入失败。"; }
        }
        this.pushAudit({ method, toolName, ok: false, summary: msg });
        reply({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: msg },
        });
      }
      return;
    }

    this.pushAudit({ method: "unknown", ok: false, summary: "未知方法" });
    reply({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: "不支持的 MCP 方法" },
    });
  }
}
