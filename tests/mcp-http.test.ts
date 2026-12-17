// MCP 传输层单测：JSON-RPC 分派（纯函数）+ 真实回环 HTTP 服务（McpHttpServer：鉴权 / Host 校验 / 会话 / 批量 / 通知）。
// 后端用假的工具实现（不碰笔记库），只验协议与边界；工具语义见 mcp-tools.test.ts。
import { describe, it, expect, afterAll } from 'vitest';
import http from 'node:http';
import { MCP_LATEST_VERSION, handleMcpMessage, rpcError, type McpBackend } from '../electron/services/mcpRpc';
import { McpHttpServer } from '../electron/services/mcpServer';

const backend: McpBackend = {
  serverInfo: { name: 'minddock-test', version: '0.0.1' },
  instructions: '测试说明',
  listTools: () => [{ name: 'echo', description: '回显', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }],
  callTool: async (name, args) => {
    if (name === 'echo') return { ok: true, text: String(args.text ?? '') };
    if (name === 'boom') throw new Error('炸了');
    throw new Error(`未知工具: ${name}`);
  },
};

describe('MCP JSON-RPC 分派', () => {
  it('initialize：回客户端请求的协议版本；不认识的版本回最新；带上能力与服务信息', async () => {
    const a = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } }, backend);
    expect(a).toMatchObject({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', serverInfo: { name: 'minddock-test' } } });
    expect((a!.result as { capabilities: unknown }).capabilities).toEqual({ tools: { listChanged: false } });
    const b = await handleMcpMessage({ jsonrpc: '2.0', id: 'x', method: 'initialize', params: { protocolVersion: '1999-01-01' } }, backend);
    expect((b!.result as { protocolVersion: string }).protocolVersion).toBe(MCP_LATEST_VERSION);
    const c = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'initialize' }, backend);
    expect((c!.result as { protocolVersion: string }).protocolVersion).toBe(MCP_LATEST_VERSION);
  });

  it('ping / tools/list / tools/call：成功结果同时给文本内容与 structuredContent；工具抛错 → isError 而不是协议错误', async () => {
    expect(await handleMcpMessage({ jsonrpc: '2.0', id: 3, method: 'ping' }, backend)).toEqual({ jsonrpc: '2.0', id: 3, result: {} });
    const list = await handleMcpMessage({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, backend);
    expect((list!.result as { tools: { name: string }[] }).tools.map((t) => t.name)).toEqual(['echo']);
    const call = await handleMcpMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'echo', arguments: { text: '你好' } } }, backend);
    const r = call!.result as { content: { type: string; text: string }[]; isError: boolean; structuredContent: { text: string } };
    expect(r.isError).toBe(false);
    expect(r.content[0]).toEqual({ type: 'text', text: JSON.stringify({ ok: true, text: '你好' }, null, 2) });
    expect(r.structuredContent).toEqual({ ok: true, text: '你好' });
    const fail = await handleMcpMessage({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'boom' } }, backend);
    expect(fail!.error).toBeUndefined();
    expect((fail!.result as { isError: boolean }).isError).toBe(true);
    expect((fail!.result as { content: { text: string }[] }).content[0].text).toContain('炸了');
    // 参数不是对象 / 缺 arguments：按空参数处理，不崩
    const weird = await handleMcpMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'echo', arguments: 'not-an-object' } }, backend);
    expect((weird!.result as { isError: boolean }).isError).toBe(false);
  });

  it('通知不回应；未知方法 → -32601；结构非法 → -32600；未实现的能力回空清单', async () => {
    expect(await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, backend)).toBeNull();
    expect(await handleMcpMessage({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'echo' } }, backend)).toBeNull();
    const unknown = await handleMcpMessage({ jsonrpc: '2.0', id: 8, method: 'sampling/createMessage' }, backend);
    expect(unknown!.error!.code).toBe(-32601);
    expect((await handleMcpMessage('garbage', backend))!.error!.code).toBe(-32600);
    expect((await handleMcpMessage([], backend))!.error!.code).toBe(-32600);
    expect((await handleMcpMessage({ jsonrpc: '2.0', id: 9 }, backend))!.error!.code).toBe(-32600);
    // 没有 method 的对象不算通知：一律回 Invalid Request，id 置 null
    expect(await handleMcpMessage({}, backend)).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32600, message: expect.any(String) } });
    expect((await handleMcpMessage({ jsonrpc: '2.0', id: true, method: 'ping' }, backend))!.error!.code).toBe(-32600);
    expect((await handleMcpMessage({ jsonrpc: '2.0', id: 10, method: 'resources/list' }, backend))!.result).toEqual({ resources: [] });
    expect((await handleMcpMessage({ jsonrpc: '2.0', id: 11, method: 'prompts/list' }, backend))!.result).toEqual({ prompts: [] });
  });

  it('rpcError：有 data 时带上，没有时不带 data 字段', () => {
    expect(rpcError(1, -32603, 'x')).toEqual({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'x' } });
    expect(rpcError(null, -32700, 'y', 3)).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'y', data: 3 } });
  });
});

describe('MCP Streamable HTTP 服务', () => {
  const TOKEN = 't'.repeat(64);
  let token = TOKEN;
  const server = new McpHttpServer({ port: 0, token: () => token, backend });
  let base = '';
  let port = 0;
  afterAll(async () => {
    await server.stop();
  });

  const post = async (body: string, headers: Record<string, string> = {}) => {
    const r = await fetch(base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, ...headers }, body });
    const text = await r.text();
    return { status: r.status, headers: r.headers, body: text ? JSON.parse(text) : null };
  };

  // fetch 不允许改写 Host 头（会按实际目标补上），伪造 Host 只能用原生 http.request
  const rawStatus = (headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
    });

  it('鉴权与 Host：无令牌 401、错令牌 401、非本机 Host 403、健康检查不带令牌可访问但不泄露数据', async () => {
    port = await server.start();
    expect(port).toBeGreaterThan(0);
    base = `http://127.0.0.1:${port}`;
    const health = await fetch(base + '/');
    expect(health.status).toBe(200);
    expect(((await health.json()) as { service: string }).service).toBe('minddock-mcp');
    expect(await (await fetch(base + '/mcp')).text()).toContain('unauthorized');
    expect((await fetch(base + '/mcp')).status).toBe(401);
    expect((await post('{}', { Authorization: 'Bearer wrong' })).status).toBe(401);
    expect(await rawStatus({ Host: 'evil.example:4444', Authorization: `Bearer ${TOKEN}` })).toBe(403);
    expect(await rawStatus({ Host: `localhost:${port}`, Authorization: `Bearer ${TOKEN}` })).toBe(200);
    expect((await fetch(base + '/nope', { headers: { Authorization: `Bearer ${TOKEN}` } })).status).toBe(404);
    expect((await fetch(base + '/mcp', { method: 'GET', headers: { Authorization: `Bearer ${TOKEN}` } })).status).toBe(405);
    expect((await post('not json')).status).toBe(400);
    expect((await post('[]')).status).toBe(400);
    expect((await post('{}', { 'Content-Type': 'text/plain' })).status).toBe(415);
  });

  it('握手 → 列工具 → 调工具 → 通知 202 → 批量 → 会话：带失效会话 id 404；令牌重置后旧令牌立即失效', async () => {
    const init = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }));
    expect(init.status).toBe(200);
    expect(init.body.result.protocolVersion).toBe('2025-06-18');
    const sid = init.headers.get('mcp-session-id');
    expect(sid).toBeTruthy();
    expect(init.headers.get('content-type')).toContain('application/json');

    const H = { 'Mcp-Session-Id': sid!, 'MCP-Protocol-Version': '2025-06-18' };
    expect((await post(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), H)).status).toBe(202);
    const list = await post(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), H);
    expect(list.body.result.tools[0].name).toBe('echo');
    const call = await post(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' } } }), H);
    expect(call.body.result.structuredContent).toEqual({ ok: true, text: 'hi' });
    const batch = await post(JSON.stringify([{ jsonrpc: '2.0', id: 4, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/cancelled' }, { jsonrpc: '2.0', id: 5, method: 'nope' }]), H);
    expect(Array.isArray(batch.body)).toBe(true);
    expect(batch.body.map((x: { id: number }) => x.id)).toEqual([4, 5]);
    expect(batch.body[1].error.code).toBe(-32601);
    // 不带会话 id 也放行（宽松：简化客户端）；带一个已失效的会话 id → 404
    expect((await post(JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' }))).status).toBe(200);
    expect((await post('{}', { 'Mcp-Session-Id': 'gone' })).status).toBe(404);
    const del = await fetch(base + '/mcp', { method: 'DELETE', headers: { Authorization: `Bearer ${TOKEN}`, 'Mcp-Session-Id': sid! } });
    expect(del.status).toBe(200);
    expect((await post('{}', { 'Mcp-Session-Id': sid! })).status).toBe(404);

    // 重置令牌：旧令牌立刻 401，新令牌可用
    token = 'n'.repeat(64);
    expect((await post(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' }))).status).toBe(401);
    const ok = await fetch(base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'ping' }) });
    expect((await ok.json()).result).toEqual({});
    token = TOKEN;
    // start 幂等：已在监听时再次 start 返回同一端口
    expect(await server.start()).toBe(port);
  });
});
