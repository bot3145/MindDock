// MCP 服务（Streamable HTTP 传输）：让本机其它 Agent（Claude Code / Cursor / DSH 等）经 MCP 读写 MindDock 的笔记。
// 只监听 127.0.0.1；每个请求必须带访问令牌（Authorization: Bearer <token>，令牌见 设置 → MCP）；校验 Host 防 DNS 重绑定。
// 不依赖 electron —— 鉴权用的令牌经 getter 取（可随时重置），笔记库经 backend 取（随时可能是 null：未初始化）。
// 端点：
//   POST /mcp            JSON-RPC 2.0（单条或批量）：initialize / tools/list / tools/call / ping …；通知回 202
//   GET  /mcp            405（本服务不主动向客户端推消息，不需要 SSE 通道）
//   DELETE /mcp          结束会话（Mcp-Session-Id）
//   GET  /               健康检查（不带令牌也能看：只有服务名，不含任何数据）
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { MCP_LATEST_VERSION, handleMcpMessage, rpcError, type McpBackend } from './mcpRpc';

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_SESSIONS = 128;

export interface McpHttpServerOptions {
  /** 首选端口（被占用时依次往后试） */
  port: number;
  /** 当前访问令牌（getter：重置后立即生效） */
  token: () => string;
  backend: McpBackend;
  log?: (msg: string) => void;
}

function header(req: http.IncomingMessage, name: string): string {
  const v = req.headers[name];
  return Array.isArray(v) ? (v[0] ?? '') : String(v ?? '');
}

/** 常量时间比较（令牌比对不泄露前缀匹配长度） */
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) {
    // 长度不同也要走一次比较，保持耗时与长度无关
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export class McpHttpServer {
  private server: http.Server | null = null;
  private port = 0;
  private sessions = new Map<string, number>(); // sessionId → 创建时间
  private readonly opts: McpHttpServerOptions;

  constructor(opts: McpHttpServerOptions) {
    this.opts = opts;
  }

  get listeningPort(): number {
    return this.port;
  }

  get isRunning(): boolean {
    return this.server !== null;
  }

  async start(): Promise<number> {
    if (this.server) return this.port;
    const server = http.createServer((req, res) => void this.handle(req, res));
    server.requestTimeout = 120_000;
    server.headersTimeout = 30_000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.opts.port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    return this.port;
  }

  async stop(): Promise<void> {
    const s = this.server;
    if (!s) return;
    this.server = null;
    this.sessions.clear();
    await new Promise<void>((resolve) => {
      s.close(() => resolve());
      s.closeAllConnections?.();
    });
  }

  private rememberSession(id: string): void {
    if (this.sessions.size >= MAX_SESSIONS) {
      // 淘汰最老的会话
      const oldest = [...this.sessions.entries()].sort((a, b) => a[1] - b[1])[0]?.[0];
      if (oldest) this.sessions.delete(oldest);
    }
    this.sessions.set(id, Date.now());
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = (req.url ?? '/').split('?')[0];
    const send = (status: number, body?: unknown, extra: Record<string, string> = {}): void => {
      const data = body === undefined ? '' : JSON.stringify(body);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(data)),
        'Cache-Control': 'no-store',
        ...extra,
      });
      res.end(data);
    };
    try {
      // DNS 重绑定防护：Host 必须是本机回环地址 + 本端口
      const host = header(req, 'host').toLowerCase();
      if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) {
        send(403, { error: 'forbidden: host not allowed' });
        return;
      }
      if (req.method === 'GET' && (url === '/' || url === '/health')) {
        send(200, { service: 'minddock-mcp', protocolVersion: MCP_LATEST_VERSION, auth: 'Authorization: Bearer <token（MindDock 设置 → MCP）>' });
        return;
      }
      if (url !== '/mcp') {
        send(404, { error: 'not found' });
        return;
      }
      if (!safeEqual(header(req, 'authorization'), `Bearer ${this.opts.token()}`)) {
        send(401, { error: 'unauthorized: missing or invalid bearer token' }, { 'WWW-Authenticate': 'Bearer realm="minddock-mcp"' });
        return;
      }
      if (req.method === 'GET') {
        res.writeHead(405, { Allow: 'POST, DELETE' });
        res.end();
        return;
      }
      if (req.method === 'DELETE') {
        const sid = header(req, 'mcp-session-id');
        if (sid) this.sessions.delete(sid);
        send(200, { ok: true });
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST, DELETE' });
        res.end();
        return;
      }
      if (!header(req, 'content-type').toLowerCase().includes('application/json')) {
        send(415, { error: 'unsupported media type: send application/json' });
        return;
      }
      const sid = header(req, 'mcp-session-id');
      if (sid && !this.sessions.has(sid)) {
        send(404, { error: 'session not found or terminated: send initialize again' });
        return;
      }
      const raw = await readBody(req);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString('utf8'));
      } catch {
        send(400, rpcError(null, -32700, 'Parse error'));
        return;
      }
      const batch = Array.isArray(parsed);
      const messages: unknown[] = batch ? (parsed as unknown[]) : [parsed];
      if (messages.length === 0) {
        send(400, rpcError(null, -32600, 'Invalid Request: empty batch'));
        return;
      }
      const responses: unknown[] = [];
      let newSession: string | null = null;
      for (const m of messages) {
        const r = await handleMcpMessage(m, this.opts.backend);
        if (!r) continue;
        if (m && typeof m === 'object' && (m as { method?: unknown }).method === 'initialize' && r.result) newSession = crypto.randomUUID();
        responses.push(r);
      }
      if (newSession) this.rememberSession(newSession);
      if (responses.length === 0) {
        res.writeHead(202);
        res.end();
        return;
      }
      send(200, batch ? responses : responses[0], newSession ? { 'Mcp-Session-Id': newSession } : {});
    } catch (e) {
      const status = (e as { statusCode?: unknown }).statusCode;
      if (status === 413) {
        send(413, { error: 'payload too large' });
        return;
      }
      this.opts.log?.(`[mcp] request failed: ${(e as Error).message}`);
      try {
        send(500, rpcError(null, -32603, 'Internal error'));
      } catch {
        /* 响应已发出 */
      }
    }
  }
}
