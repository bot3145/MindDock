// MCP 消息层（JSON-RPC 2.0）：把一条 MCP 消息分派到后端（工具清单 / 工具执行），产出响应对象。
// 纯逻辑、不依赖 electron / http —— 可单测。HTTP、会话、鉴权在 mcpServer.ts。
// 协议版本：支持 2025-06-18 / 2025-03-26 / 2024-11-05；initialize 时按客户端请求的版本回应（不认识就回最新）。
import type { McpToolDef } from './mcpTools';

export interface McpBackend {
  serverInfo: { name: string; version: string };
  /** 给 Agent 看的使用说明（initialize 时返回） */
  instructions: string;
  listTools(): McpToolDef[];
  callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export const MCP_PROTOCOL_VERSIONS: readonly string[] = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const MCP_LATEST_VERSION = '2025-06-18';

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function ok(id: number | string | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

export function rpcError(id: number | string | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } };
}

type RawMessage = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };

/** 处理一条消息：请求 → 响应对象；通知（notifications/*）→ null（不回应）；结构非法的请求 → 错误响应 */
export async function handleMcpMessage(message: unknown, backend: McpBackend): Promise<JsonRpcResponse | null> {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return rpcError(null, -32600, 'Invalid Request');
  const msg = message as RawMessage;
  const id = msg.id;
  const hasId = id !== undefined && id !== null;
  if (hasId && typeof id !== 'number' && typeof id !== 'string') return rpcError(null, -32600, 'Invalid Request: id must be a string or number');
  // 没有 method 的对象不是合法通知：按协议回 Invalid Request（id 置 null，不回显不可信的 id）
  if (typeof msg.method !== 'string' || !msg.method) return rpcError(null, -32600, 'Invalid Request: missing method');
  const params = (msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? msg.params : {}) as Record<string, unknown>;

  switch (msg.method) {
    case 'initialize': {
      if (!hasId) return null;
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_LATEST_VERSION;
      return ok(id as number | string, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: backend.serverInfo,
        instructions: backend.instructions,
      });
    }
    case 'ping':
      return hasId ? ok(id as number | string, {}) : null;
    case 'tools/list':
      return hasId ? ok(id as number | string, { tools: backend.listTools() }) : null;
    case 'tools/call': {
      if (!hasId) return null;
      const name = typeof params.name === 'string' ? params.name : '';
      const rawArgs = params.arguments;
      const args = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}) as Record<string, unknown>;
      try {
        const result = await backend.callTool(name, args);
        // 文本内容给所有客户端；structuredContent 给支持结构化输出的客户端（内容相同）
        return ok(id as number | string, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: false, structuredContent: result });
      } catch (e) {
        return ok(id as number | string, {
          content: [{ type: 'text', text: `工具执行失败：${(e as Error).message}` }],
          isError: true,
        });
      }
    }
    // 没有实现的能力：按协议回空清单（而不是 Method not found），客户端不至于报错
    case 'resources/list':
      return hasId ? ok(id as number | string, { resources: [] }) : null;
    case 'resources/templates/list':
      return hasId ? ok(id as number | string, { resourceTemplates: [] }) : null;
    case 'prompts/list':
      return hasId ? ok(id as number | string, { prompts: [] }) : null;
    default:
      // notifications/initialized、notifications/cancelled 等：通知不回应
      if (!hasId) return null;
      return rpcError(id as number | string, -32601, `Method not found: ${msg.method}`);
  }
}
