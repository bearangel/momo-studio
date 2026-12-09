// electron/tests/mcp/http-client-session-recovery.test.ts
//
// 会话失效就地重建（spec 2026-12-09-mcp-session-recovery §6.1 甲，任务 1）：
//   - A1 tools/list 带会话 id 收 404 → 客户端重新握手 → 用新会话 id 重发同一请求体，成功
//   - A4 tools/call 带会话 id 收 404 → 恢复后调用成功，服务器只执行一次
//     （第一次被拒在会话校验、未触达工具；重发的那次才真正执行）
//   - A7/A8 并发两个请求同撞 404：第二个的 404 在重握手进行中到达 → 等握手、只握手一次；
//     在握手完成之后到达 → 不重复握手，直接用新会话重发（任务 2）
//   - A9/A10 握手进行中到达的新请求先等握手完成再发；握手失败时等在它上面的
//     请求直接抛同一个错误（任务 2）
//
// 响应桩用真 Response（真 fetch 语义：headers / status / body 单次消费）；
// fetch 全程 mock（vi.spyOn(globalThis, 'fetch')，夹具照 http-client.test.ts 头部）。
// makeSessionServer 服务器桩任务 1–3 共用（后续并发用例经 hold 延迟应答控制 404 到达先后）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { MockInstance } from 'vitest';
import { HttpMcpClient } from '../../src/main/mcp/http-client';
import type { McpServerConfig } from '../../src/main/mcp/types';

const cfg: McpServerConfig = {
  id: 'r1', name: 'ms', version: '1.0.0',
  transport: 'streamable_http', url: 'https://mcp.test/sse',
  headers: { Authorization: 'Bearer tk' }, command: '', args: [],
};

let fetchSpy: MockInstance<typeof fetch>;

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch');
});

afterEach(() => {
  fetchSpy.mockRestore();
});

interface ReqLog { method: string; session: string | null; body: string }
/** 有会话的服务器桩：记录每个请求的 method 与携带的会话 id；缺会话头回 400、会话不存在回 404 */
function makeSessionServer() {
  const log: ReqLog[] = [];
  const sessions = new Set<string>();
  const hold: { initialize: Promise<void> | null; list: Promise<void> | null } = { initialize: null, list: null };
  let initCount = 0;
  let initStatus = 200;
  // fetch 以 (url, init) 两参调用：首参是请求 url、桩只消费 init——占位首参照既有
  // http-client.test.ts 的 (_input, init) 形态（任务书桩签名的机械补齐，语义不变）
  const respond = async (_url: unknown, init?: RequestInit): Promise<Response> => {
    const msg = JSON.parse(String(init?.body ?? '{}')) as { method: string; id?: number };
    const session = (init?.headers as Record<string, string> | undefined)?.['Mcp-Session-Id'] ?? null;
    log.push({ method: msg.method, session, body: String(init?.body) });
    if (msg.method === 'initialize') {
      initCount += 1;
      if (hold.initialize) await hold.initialize;
      if (initStatus !== 200) return new Response('boom', { status: initStatus });
      const id = `s-${initCount}`;
      sessions.add(id);
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: {}, capabilities: {} } }),
        { status: 200, headers: { 'content-type': 'application/json', 'Mcp-Session-Id': id } },
      );
    }
    if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 });
    let response: Response;
    if (session === null) response = new Response(null, { status: 400 });
    else if (!sessions.has(session)) response = new Response(null, { status: 404 });
    else {
      const result = msg.method === 'tools/list'
        ? { tools: [{ name: 'query', description: 'd', inputSchema: {} }] }
        : { content: [{ type: 'text', text: 'ok' }], isError: false };
      response = new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (hold.list && msg.method === 'tools/list') await hold.list; // 延迟应答，用来控制 404 到达的先后
    return response;
  };
  return {
    log, respond, hold,
    expireAll: () => sessions.clear(),
    setInitStatus: (s: number) => { initStatus = s; },
    methods: () => log.map((r) => r.method),
    sessionsOf: (method: string) => log.filter((r) => r.method === method).map((r) => r.session),
  };
}

describe('HttpMcpClient 会话失效就地重建（规范 Session Management 第 4 款）', () => {
  it('A1 tools/list 带会话 id 收到 404 → 重新握手 → 用新会话 id 重发成功', async () => {
    const srv = makeSessionServer();
    fetchSpy.mockImplementation(srv.respond);
    const client = new HttpMcpClient(cfg);
    await client.connect();
    srv.expireAll();
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['query']);
    expect(client.isConnected).toBe(true);
    expect(srv.methods()).toEqual([
      'initialize', 'notifications/initialized', 'tools/list',
      'initialize', 'notifications/initialized', 'tools/list',
    ]);
    expect(srv.sessionsOf('initialize')).toEqual([null, null]);   // 两次握手都不带会话 id
    expect(srv.sessionsOf('notifications/initialized')).toEqual(['s-1', 's-2']); // 通知各带当次握手的新会话 id
    expect(srv.sessionsOf('tools/list')).toEqual(['s-1', 's-2']);  // 重发带的是新会话 id
    expect(srv.log[2]!.body).toBe(srv.log[5]!.body);                // 同一个请求体（同一个 JSON-RPC id）
  });

  it('A4 tools/call 带会话 id 收到 404 → 恢复后调用成功，服务器只执行一次', async () => {
    const srv = makeSessionServer();
    fetchSpy.mockImplementation(srv.respond);
    const client = new HttpMcpClient(cfg);
    await client.connect();
    srv.expireAll();
    await expect(client.callTool('query', {})).resolves.toEqual({
      content: [{ type: 'text', text: 'ok' }], isError: false,
    });
    expect(srv.methods()).toEqual([
      'initialize', 'notifications/initialized', 'tools/call',
      'initialize', 'notifications/initialized', 'tools/call',
    ]);
    // 第一次调用带旧会话 id，被 404 拒在会话校验；只有重发的那次带新会话 id、真正被执行
    expect(srv.sessionsOf('tools/call')).toEqual(['s-1', 's-2']);
  });

  it('A7 并发：第二个请求的 404 在重握手进行中到达 → 等它换完，只握手一次，两个都用新会话 id 重发', async () => {
    const srv = makeSessionServer();
    fetchSpy.mockImplementation(srv.respond);
    const client = new HttpMcpClient(cfg);
    await client.connect();
    srv.expireAll();
    let release!: () => void;
    srv.hold.initialize = new Promise<void>((r) => { release = r; });
    const a = client.listTools();
    const b = client.listTools();
    // A 的 404 触发重握手并卡在 initialize；B 的 404 此时已到达
    await vi.waitFor(() => expect(srv.methods()).toEqual([
      'initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'initialize',
    ]));
    release();
    expect((await a).length).toBe(1);
    expect((await b).length).toBe(1);
    expect(srv.methods().filter((m) => m === 'initialize')).toHaveLength(2);     // 只重握手一次
    expect(srv.sessionsOf('tools/list')).toEqual(['s-1', 's-1', 's-2', 's-2']);   // 重发都带新会话 id
  });

  it('A8 并发：第二个请求的 404 在重握手完成之后到达 → 不重复握手，直接用新会话重发', async () => {
    const srv = makeSessionServer();
    fetchSpy.mockImplementation(srv.respond);
    const client = new HttpMcpClient(cfg);
    await client.connect();
    srv.expireAll();
    let release!: () => void;
    srv.hold.list = new Promise<void>((r) => { release = r; });   // B 的 404 被扣住
    const b = client.listTools();                                   // B 带旧会话 id 发出
    await vi.waitFor(() => expect(srv.sessionsOf('tools/list')).toEqual(['s-1']));
    srv.hold.list = null;
    expect((await client.listTools()).length).toBe(1);              // A 走完整个恢复
    release();                                                      // B 的 404 这才到达
    expect((await b).length).toBe(1);
    expect(srv.methods().filter((m) => m === 'initialize')).toHaveLength(2);     // 没有第二次重握手
    expect(srv.sessionsOf('tools/list')).toEqual(['s-1', 's-1', 's-2', 's-2']);
  });

  it('A9 握手进行中到达的新请求等握手完成后才发出', async () => {
    const srv = makeSessionServer();
    fetchSpy.mockImplementation(srv.respond);
    const client = new HttpMcpClient(cfg);
    await client.connect();
    srv.expireAll();
    let release!: () => void;
    srv.hold.initialize = new Promise<void>((r) => { release = r; });
    const a = client.listTools();
    // 先等 A 的 404 触发重握手、卡在 initialize，再发新请求——此刻会话 id 已被置空，
    // 新请求若不等握手就会不带会话 id 发出去、被桩回 400
    await vi.waitFor(() => expect(srv.methods()).toEqual([
      'initialize', 'notifications/initialized', 'tools/list', 'initialize',
    ]));
    const callP = client.callTool('query', {});
    expect(srv.sessionsOf('tools/call')).toEqual([]);        // 此刻还没发出去
    release();
    await a;
    await expect(callP).resolves.toEqual({ content: [{ type: 'text', text: 'ok' }], isError: false });
    expect(srv.sessionsOf('tools/call')).toEqual(['s-2']);   // 发出去时带的是新会话 id
  });

  it('A10 握手失败时，等在它上面的请求直接抛同一个错误，不发请求', async () => {
    const srv = makeSessionServer();
    fetchSpy.mockImplementation(srv.respond);
    const client = new HttpMcpClient(cfg);
    await client.connect();
    srv.expireAll();
    srv.setInitStatus(500);
    let release!: () => void;
    srv.hold.initialize = new Promise<void>((r) => { release = r; });
    const a = client.listTools();
    await vi.waitFor(() => expect(srv.methods()).toEqual([
      'initialize', 'notifications/initialized', 'tools/list', 'initialize',
    ]));
    const callP = client.callTool('query', {});
    expect(srv.sessionsOf('tools/call')).toEqual([]);        // 没有发出去
    release();
    await expect(a).rejects.toThrow(/远程 MCP initialize 失败：HTTP 500/);
    await expect(callP).rejects.toThrow(/远程 MCP initialize 失败：HTTP 500/);
    expect(srv.sessionsOf('tools/call')).toEqual([]);        // 没有发出去
    expect(client.isConnected).toBe(false);
    expect(srv.methods().filter((m) => m === 'initialize')).toHaveLength(2); // 没有第二次重握手
  });
});
