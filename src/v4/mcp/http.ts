import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ProjectRepository } from "../core";
import type { TimelineDocument } from "../timeline";
import type { OutputScope } from "./export";
import type { LocalCancelScope } from "./local-cancel";
import { isObject, ProjectTools } from "./tools";

const PROTOCOL = "2025-11-25";
const MAX_BODY_BYTES = 2_000_000;

export interface LoopbackMcpHttpOptions {
  readonly repo: ProjectRepository<TimelineDocument>;
  readonly projectId: string;
  readonly allowEdits: boolean;
  readonly bearerToken?: string;
  readonly port?: number;
  readonly output?: OutputScope;
  readonly cancelScope?: LocalCancelScope;
}

export interface LoopbackMcpHttpHandle {
  readonly origin: string;
  readonly port: number;
  readonly bearerToken: string;
  revoke(): void;
  close(): Promise<void>;
}

function validBearer(header: string | undefined, expected: string): boolean {
  if (!header || !header.startsWith("Bearer ")) return false;
  const candidate = Buffer.from(header.slice("Bearer ".length), "utf8");
  const target = Buffer.from(expected, "utf8");
  if (candidate.length !== target.length) return false;
  return timingSafeEqual(candidate, target);
}

function validLoopbackHost(hostHeader: string | undefined, expectedPort: number): boolean {
  if (!hostHeader) return false;
  return hostHeader === `127.0.0.1:${expectedPort}` || hostHeader === `localhost:${expectedPort}`;
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(payload);
}

async function readBoundedJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new Error("TOO_LARGE");
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
}

/**
 * Loopback-only (`127.0.0.1`) authenticated HTTP JSON-RPC MCP transport (R3 F14):
 * - Binds strictly to `127.0.0.1` (never `0.0.0.0`).
 * - Rejects any request with a browser `Origin` header or non-loopback `Host` header (anti-DNS-rebinding & CSRF).
 * - Enforces constant-time `Authorization: Bearer <token>` authentication.
 * - Supports instant project-scope revocation (`revoke()`) and request-abort propagation on client disconnect.
 */
export async function startLoopbackMcpHttpServer(options: LoopbackMcpHttpOptions): Promise<LoopbackMcpHttpHandle> {
  const bearerToken = options.bearerToken?.trim() || randomBytes(32).toString("hex");
  const tools = new ProjectTools(
    options.repo,
    options.projectId,
    options.allowEdits,
    options.output,
    options.cancelScope,
  );
  let revoked = false;
  let negotiated = false;
  let initialized = false;
  let boundPort = options.port ?? 0;
  const activeControllers = new Set<AbortController>();

  const server: Server = createServer(async (req, res) => {
    if (revoked) {
      writeJson(res, 403, { error: "MCP project authorization has been revoked." });
      return;
    }
    if (req.headers.origin !== undefined) {
      writeJson(res, 403, { error: "Browser Origin headers are forbidden on local MCP loopback." });
      return;
    }
    if (!validLoopbackHost(req.headers.host, boundPort)) {
      writeJson(res, 403, { error: "Invalid Host header for loopback MCP endpoint." });
      return;
    }
    if (!validBearer(req.headers.authorization, bearerToken)) {
      writeJson(res, 401, { error: "Missing or invalid Bearer token." });
      return;
    }
    if (req.method !== "POST" || (req.url !== "/mcp" && req.url !== "/")) {
      writeJson(res, 405, { error: "POST /mcp required." });
      return;
    }

    let request: unknown;
    try {
      request = await readBoundedJson(req);
    } catch (err) {
      const tooLarge = err instanceof Error && err.message === "TOO_LARGE";
      writeJson(res, tooLarge ? 413 : 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: tooLarge ? -32600 : -32700, message: tooLarge ? "Message too large" : "Parse error" },
      });
      return;
    }

    if (!isObject(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
      writeJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      return;
    }

    const hasId = Object.hasOwn(request, "id");
    const rawId = request.id;
    if (hasId && typeof rawId !== "string" && !(typeof rawId === "number" && Number.isInteger(rawId))) {
      writeJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request ID" } });
      return;
    }
    if (!hasId) {
      if (request.method === "notifications/initialized" && negotiated) initialized = true;
      res.writeHead(202).end();
      return;
    }
    const id = rawId as string | number;
    const params = request.params;

    if (request.method === "ping") {
      writeJson(res, 200, { jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (request.method === "initialize") {
      if (!isObject(params) || typeof params.protocolVersion !== "string" || !isObject(params.capabilities) ||
          !isObject(params.clientInfo) || typeof params.clientInfo.name !== "string" || typeof params.clientInfo.version !== "string") {
        writeJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid initialize parameters" } });
        return;
      }
      negotiated = true;
      writeJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "aivora-v4-local-http", version: "4.0.0" },
          instructions: "Loopback-only authenticated MCP session scoped to a single explicitly authorized project.",
        },
      });
      return;
    }
    if (!initialized) {
      writeJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32000, message: "Initialize and send initialized notification first" } });
      return;
    }
    if (request.method === "tools/list") {
      writeJson(res, 200, { jsonrpc: "2.0", id, result: { tools: tools.list() } });
      return;
    }
    if (request.method === "tools/call") {
      if (!isObject(params) || typeof params.name !== "string" || !tools.list().some((t) => t.name === params.name)) {
        writeJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown tool or invalid call parameters" } });
        return;
      }
      const ctrl = new AbortController();
      activeControllers.add(ctrl);
      res.on("close", () => {
        if (!res.writableEnded) ctrl.abort();
      });
      try {
        const result = await tools.call(params.name, params.arguments, ctrl.signal);
        writeJson(res, 200, { jsonrpc: "2.0", id, result });
      } finally {
        activeControllers.delete(ctrl);
      }
      return;
    }

    writeJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address() as AddressInfo;
      boundPort = addr.port;
      resolve();
    });
  });

  return {
    origin: `http://127.0.0.1:${boundPort}`,
    port: boundPort,
    bearerToken,
    revoke() {
      revoked = true;
      for (const ctrl of activeControllers) ctrl.abort();
      activeControllers.clear();
    },
    async close() {
      revoked = true;
      for (const ctrl of activeControllers) ctrl.abort();
      activeControllers.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
