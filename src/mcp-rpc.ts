// Minimal MCP-over-stdio plumbing: newline-delimited JSON-RPC 2.0, only the
// methods MCP clients actually use (initialize, tools/list, tools/call, ping).
// Zero dependencies; the same shape toriel-git-mcp uses.

export interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface RpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export type RpcHandler = (method: string, params: unknown) => Promise<unknown> | unknown;

const PROTOCOL_VERSION = "2025-06-18";

/** Versions this server speaks; a client's request for one of these is answered in it. */
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);

const ERR_PARSE = -32768;
const ERR_METHOD_NOT_FOUND = -32601;

export interface ServerInfo {
  name: string;
  version: string;
}

export class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
}

function dispatch(request: RpcRequest, handler: RpcHandler, serverInfo: ServerInfo): unknown {
  switch (request.method) {
    case "initialize": {
      // echo the client's protocol version when we know it (the MCP spec asks the server to reply in the client's version when
      // supported); anything unknown gets our own
      const wanted = (request.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      return {
        protocolVersion: typeof wanted === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(wanted) ? wanted : PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: serverInfo.name, version: serverInfo.version },
      };
    }
    case "notifications/initialized":
      return null;
    case "ping":
      return {};
    case "tools/list":
      return handler("tools/list", request.params);
    case "tools/call":
      return handler("tools/call", request.params);
    default:
      throw new RpcError(ERR_METHOD_NOT_FOUND, `method not found: ${request.method}`);
  }
}

/** Parse one stdin line into a response (or null for notifications and unparseable noise without an id). */
export function handleRpcMessage(raw: string, handler: RpcHandler, serverInfo: ServerInfo): Promise<RpcResponse | null> {
  let request: RpcRequest;
  try {
    request = JSON.parse(raw) as RpcRequest;
  } catch {
    return Promise.resolve({
      jsonrpc: "2.0",
      id: null,
      error: { code: ERR_PARSE, message: "parse error" },
    });
  }
  if (typeof request !== "object" || request === null || typeof request.method !== "string") {
    return Promise.resolve({
      jsonrpc: "2.0",
      id: null,
      error: { code: ERR_PARSE, message: "not a JSON-RPC request" },
    });
  }
  const isNotification = request.id === undefined || request.id === null;
  if (isNotification) {
    return Promise.resolve(null);
  }

  return Promise.resolve()
    .then(() => dispatch(request, handler, serverInfo))
    .then((result) => ({ jsonrpc: "2.0" as const, id: request.id!, result }))
    .catch((err: unknown) => {
      if (err instanceof RpcError) {
        return {
          jsonrpc: "2.0" as const,
          id: request.id!,
          error: { code: err.code, message: err.message },
        };
      }
      return {
        jsonrpc: "2.0" as const,
        id: request.id!,
        error: { code: -32603, message: `internal error: ${String(err)}` },
      };
    });
}
