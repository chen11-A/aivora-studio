import { createInterface } from "node:readline";
import { stdin, stdout, stderr, argv } from "node:process";
import { openScopedProject, parseScope } from "./scope";
import { isObject, ProjectTools } from "./tools";

const PROTOCOL = "2025-11-25";
type Id = string | number | null;

function response(id: Id, result: unknown) {
  stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
function rpcError(id: Id, code: number, message: string) {
  stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
}

async function main() {
  const scope = parseScope(argv.slice(2));
  const repo = openScopedProject(scope);
  const tools = new ProjectTools(repo, scope.projectId, scope.allowEdits, scope.output, scope.localCancel,scope.localRecovery);
  let initialized = false;
  let negotiated = false;
  const input = createInterface({ input: stdin, crlfDelay: Infinity, terminal: false });
  try {
    for await (const line of input) {
      // stdin is the only transport; a bounded message protects this local process.
      if (Buffer.byteLength(line, "utf8") > 2_000_000) { rpcError(null, -32600, "Message too large"); continue; }
      let request: unknown;
      try { request = JSON.parse(line); } catch { rpcError(null, -32700, "Parse error"); continue; }
      if (!isObject(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
        rpcError(null, -32600, "Invalid Request"); continue;
      }
      const hasId = Object.hasOwn(request, "id");
      const rawId = request.id;
      if (hasId && typeof rawId !== "string" && !(typeof rawId === "number" && Number.isInteger(rawId))) {
        rpcError(null, -32600, "Invalid Request ID"); continue;
      }
      const id = hasId ? rawId as string | number : null;
      if (!hasId) {
        if (request.method === "notifications/initialized" && negotiated) initialized = true;
        continue; // JSON-RPC notifications never have replies.
      }
      const params = request.params;
      if (request.method === "ping") { response(id, {}); continue; }
      if (request.method === "initialize") {
        if (negotiated) { rpcError(id, -32600, "Already initialized"); continue; }
        if (!isObject(params) || typeof params.protocolVersion !== "string" || !isObject(params.capabilities) ||
            !isObject(params.clientInfo) || typeof params.clientInfo.name !== "string" || typeof params.clientInfo.version !== "string") {
          rpcError(id, -32602, "Invalid initialize parameters"); continue;
        }
        negotiated = true;
        response(id, { protocolVersion: PROTOCOL, capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "aivora-v4-local", version: "4.0.0" },
          instructions: "Only the project explicitly approved by the local launcher is visible; no paid provider dispatch. Only optional explicitly scoped local Comfy cancellation or recovery may make a local request; neither submits a new job." });
        continue;
      }
      if (!initialized) { rpcError(id, -32000, "Initialize and send initialized notification first"); continue; }
      if (request.method === "tools/list") {
        if (params !== undefined && (!isObject(params) || Object.keys(params).length !== 0)) {
          rpcError(id, -32602, "Invalid tool list parameters"); continue;
        }
        response(id, { tools: tools.list() });
      } else if (request.method === "tools/call") {
        if (!isObject(params) || typeof params.name !== "string" || !tools.list().some(tool => tool.name === params.name) ||
            Object.keys(params).some(key => key !== "name" && key !== "arguments" && key !== "_meta")) {
          rpcError(id, -32602, "Unknown tool or invalid call parameters"); continue;
        }
        response(id, await tools.call(params.name, params.arguments));
      } else rpcError(id, -32601, "Method not found");
    }
  } finally { repo.close(); }
}

void main().catch(() => {
  // No raw error stack to stdout or stderr. Launcher knows the explicit selection.
  stderr.write("AIVORA MCP: 无法启动所选工程，请检查批准的路径、工程 ID、权限和版本。\n");
  process.exitCode = 1;
});
