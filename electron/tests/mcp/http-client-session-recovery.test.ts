// electron/tests/mcp/http-client-session-recovery.test.ts
//
// 会话失效就地重建（spec 2026-12-09-mcp-session-recovery §6.1 甲，任务 1–3）：
//   - A1 tools/list 带会话 id 收 404 → 客户端重新握手 → 用新会话 id 重发同一请求体，成功（任务 1）
//   - A4 tools/call 带会话 id 收 404 → 恢复后调用成功，服务器只执行一次
//     （第一次被拒在会话校验、未触达工具；重发的那次才真正执行）（任务 1）
//   - A7/A8 并发两个请求同撞 404：第二个的 404 在重握手进行中到达 → 等握手、只握手一次；
//     在握手完成之后到达 → 不重复握手，直接用新会话重发（任务 2）
//   - A9/A10 握手进行中到达的新请求先等握手完成再发；握手失败时等在它上面的
//     请求直接抛同一个错误（任务 2）
//   - A2/A3 不带会话 id 的 404（握手自己的 initialize / 无状态服务器）不重试，走现行
//     错误路径；A11 其它状态码不触发恢复；A5/A5b 握手失败不吞、置断开；A6 重发仍 404
//     只恢复一次；A12 恢复日志与 A14 404 响应体取消（任务 3）
//   - A15 握手失败后才到达的并发 404：不再无会话重发，以它自己的 404 走错误路径
//     （整分支评审修复波）；A16 服务器重启后变成无状态：恢复握手不再签发会话 id、
//     重发的请求不带会话头也成功（A1 修法的回归保护）
//
// 响应桩用真 Response（真 fetch 语义：headers / status / body 单次消费；A14 形态二的
// 「无 body 假对象」是任务书明确要求的例外）；
// fetch 全程 mock（vi.spyOn(globalThis, 'fetch')，夹具照 http-client.test.ts 头部）。
// makeSessionServer 服务器桩任务 1–3 共用（后续并发用例经 hold 延迟应答控制 404 到达先后）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { MockInstance } from 'vitest';
import { HttpMcpClient, McpHttpError } from '../../src/main/mcp/http-client';
import { logger } from '../../src/main/logger';
import type { McpServerConfig } from '../../src/main/mcp/types';

const cfg: McpServerConfig = {
  id: 'r1', name: 'ms', version: '1.0.0',
  transport: 'streamable_http', url: 'https://mcp.test/sse',
  headers: { Authorization: 'Bearer tk' }, command: '', args: [],
};

let fetchSpy: MockInstance<typeof fetch>;
let infoSpy: MockInstance<typeof logger.info>;

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch');
  // 静音并记录 info——A12 断言恢复日志的内容与不带 url / 凭据；其余用例输出保持干净
  infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
});

afterEach(() => {
  fetchSpy.mockRestore();
  infoSpy.mockRestore();
});

interface ReqLog { method: string; session: string | null; body: string }
/** 有会话的服务器桩：记录每个请求的 method 与携带的会话 id；缺会话头回 400、会话不存在回 404 */
function makeSessionServer() {
  const log: ReqLog[] = [];
  const sessions = new Set<string>();
  const hold: { initialize: Promise<void> | null; list: Promise<void> | null; notify: Promise<void> | null; secondList: Promise<void> | null } =
    { initialize: null, list: null, notify: null, secondList: null };
  let initCount = 0;
  let initStatus = 200;
  let listStatus: number | null = null; // 非 null：tools/list 一律回这个状态（A3 / A11）
  let sendSessionHeader = true;         // false：initialize 响应不发 Mcp-Session-Id（A3 无状态服务器；A16 重启成无状态）
  let listSeen = 0;                     // tools/list 计数（secondList 只扣第二条）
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
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            ...(sendSessionHeader ? { 'Mcp-Session-Id': id } : {}),
          },
        },
      );
    }
    if (msg.method === 'notifications/initialized') {
      if (hold.notify) await hold.notify; // 延迟应答（A6：把「重发」扣在握手落定之前）
      return new Response(null, { status: 202 });
    }
    const ok = (m: { method: string }): unknown =>
      m.method === 'tools/list'
        ? { tools: [{ name: 'query', description: 'd', inputSchema: {} }] }
        : { content: [{ type: 'text', text: 'ok' }], isError: false };
    let response: Response;
    if (listStatus !== null && msg.method === 'tools/list') response = new Response(null, { status: listStatus });
    else if (session === null && sendSessionHeader) response = new Response(null, { status: 400 });
    else if (session !== null && !sessions.has(session)) response = new Response(null, { status: 404 });
    else {
      // 有效会话；或无状态服务器上不带会话头的请求（无状态服务器不要求会话头，A16）
      response = new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: ok(msg) }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (msg.method === 'tools/list') {
      listSeen += 1;
      if (hold.list) await hold.list; // 延迟应答，用来控制 404 到达的先后
      else if (hold.secondList && listSeen === 2) await hold.secondList; // 只扣第二条（A15：迟到的并发 404 要晚于握手失败到达）
    }
    return response;
  };
  return {
    log, respond, hold,
    expireAll: () => sessions.clear(),
    setInitStatus: (s: number) => { initStatus = s; },
    setListStatus: (s: number | null) => { listStatus = s; },
    setSessionHeader: (send: boolean) => { sendSessionHeader = send; },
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
    expect(srv.methods()).toEqual([
      'initialize', 'notifications/initialized', 'tools/list',
      'initialize', 'notifications/initialized', 'tools/list', 'tools/call',
    ]); // tools/call 排在第二个 notifications/initialized 之后（中间的 tools/list 是 A 自己的重发）——等的确实是「握手完成」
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
    const [reasonA, reasonCall] = await Promise.all([
      a.then(() => undefined, (e: unknown) => e),
      callP.then(() => undefined, (e: unknown) => e),
    ]);
    expect(reasonA).toBe(reasonCall); // R6 的「同一个错误」：同一个对象，不只是同文案
  });

  it('A2 握手自己的 initialize 收 404（此时还没有会话 id）→ 不重试，走现行错误路径', async () => {
    const srv = makeSessionServer();
    fetchSpy.mockImplementation(srv.respond);
    srv.setInitStatus(404);
    const client = new HttpMcpClient(cfg);
    const err = await client.connect().then(() => { throw new Error('不应成功'); }, (e: unknown) => e);
    expect(err).toBeInstanceOf(McpHttpError);
    expect((err as McpHttpError).status).toBe(404);
    expect(client.isConnected).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1); // 没有为重试发出的第二次请求
  });

  it('A3 无状态服务器（initialize 不发会话头）上 tools/list 回 404 → 不重试', async () => {
    const srv = makeSessionServer();
    srv.setSessionHeader(false);
    srv.setListStatus(404);
    fetchSpy.mockImplementation(srv.respond);
    const client = new HttpMcpClient(cfg);
    await client.connect();
    await expect(client.listTools()).rejects.toThrow(/远程 MCP tools\/list 失败：HTTP 404/);
    expect(client.isConnected).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(3); // 握手 2 次 + tools/list 1 次——没有重试
    expect(srv.methods().filter((m) => m === 'initialize')).toHaveLength(1); // 没有第二次 initialize
    expect(srv.sessionsOf('tools/list')).toEqual([null]); // 请求本就不带会话 id（R1：缺一不重试）
  });

  it('A5 恢复中的 initialize 失败（500 / 401 / 网络错误）→ 抛握手自己的错误、置断开、总请求数恰为 4', async () => {
    // —— HTTP 500
    {
      const srv = makeSessionServer();
      fetchSpy.mockImplementation(srv.respond);
      fetchSpy.mockClear();
      const client = new HttpMcpClient(cfg);
      await client.connect();
      srv.expireAll();
      srv.setInitStatus(500);
      await expect(client.listTools()).rejects.toThrow(/远程 MCP initialize 失败：HTTP 500/);
      expect(client.isConnected).toBe(false);
      expect(fetchSpy).toHaveBeenCalledTimes(4); // 握手 2 + tools/list 404 + 重握手的 initialize
    }
    // —— HTTP 401
    {
      const srv = makeSessionServer();
      fetchSpy.mockImplementation(srv.respond);
      fetchSpy.mockClear();
      const client = new HttpMcpClient(cfg);
      await client.connect();
      srv.expireAll();
      srv.setInitStatus(401);
      await expect(client.listTools()).rejects.toThrow(/远程 MCP initialize 失败：HTTP 401/);
      expect(client.isConnected).toBe(false);
      expect(fetchSpy).toHaveBeenCalledTimes(4);
    }
    // —— 网络错误（fetch 拒绝）：R6 的 connected = false 兜底正是为这条路准备的
    {
      const srv = makeSessionServer();
      fetchSpy.mockImplementation(srv.respond);
      fetchSpy.mockClear();
      const client = new HttpMcpClient(cfg);
      await client.connect();
      srv.expireAll();
      // 一次性实现按 FIFO 排队：第 3 次 fetch（tools/list）放行给桩回 404，
      // 第 4 次（重握手的 initialize）才拒绝——保证网络错误打在恢复握手自己的 send 上
      fetchSpy.mockImplementationOnce(srv.respond);
      fetchSpy.mockImplementationOnce(() => Promise.reject(new TypeError('fetch failed')));
      await expect(client.listTools()).rejects.toThrow('fetch failed');
      expect(client.isConnected).toBe(false); // 兜底：fetch 拒绝不经过 rpc 自己的 !ok 分支
      expect(fetchSpy).toHaveBeenCalledTimes(4);
    }
  });

  it('A5b 并发：两个请求带同一旧会话 id 同撞 404，重握手回 500 → 两个都抛同一个握手错误，谁都不重发', async () => {
    const srv = makeSessionServer();
    fetchSpy.mockImplementation(srv.respond);
    const client = new HttpMcpClient(cfg);
    await client.connect();
    srv.expireAll();
    srv.setInitStatus(500);
    let release!: () => void;
    srv.hold.initialize = new Promise<void>((r) => { release = r; });
    const a = client.listTools();
    const b = client.listTools();
    // A 的 404 触发重握手并卡在 initialize；B 的 404 此时已到达、正等在握手上
    await vi.waitFor(() => expect(srv.methods()).toEqual([
      'initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'initialize',
    ]));
    release();
    await expect(a).rejects.toThrow(/远程 MCP initialize 失败：HTTP 500/);
    await expect(b).rejects.toThrow(/远程 MCP initialize 失败：HTTP 500/);
    expect(srv.sessionsOf('tools/list')).toEqual(['s-1', 's-1']); // 等在握手上的那个没有重发
    expect(srv.methods().filter((m) => m === 'initialize')).toHaveLength(2); // 只重握手一次
    expect(client.isConnected).toBe(false);
  });

  it('A6 恢复成功但重发仍 404 → 只恢复一次，走现行错误路径（R5）', async () => {
    const srv = makeSessionServer();
    fetchSpy.mockImplementation(srv.respond);
    const client = new HttpMcpClient(cfg);
    await client.connect();
    srv.expireAll();                                 // 旧会话失效 → tools/list 404 → 触发恢复
    let releaseInit!: () => void;
    srv.hold.initialize = new Promise<void>((r) => { releaseInit = r; });
    let releaseNotify!: () => void;
    srv.hold.notify = new Promise<void>((r) => { releaseNotify = r; });
    const p = client.listTools();
    await vi.waitFor(() => expect(srv.methods()).toEqual([
      'initialize', 'notifications/initialized', 'tools/list', 'initialize',
    ]));                                             // 重握手卡在 initialize
    releaseInit();                                   // initialize 放行（签发 s-2），通知随后被扣住
    await vi.waitFor(() => expect(srv.methods()).toEqual([
      'initialize', 'notifications/initialized', 'tools/list', 'initialize', 'notifications/initialized',
    ]));                                             // 重握手到最后一步——客户端还没重发（它等握手落定）
    srv.expireAll();                                 // 时点：重握手的 initialize 已完成（s-2 已签发）、通知尚未应答——新会话 s-2 就此失效
    releaseNotify();                                 // 通知放行 → 握手落定 → 用已失效的 s-2 重发 → 404
    const err = await p.then(() => { throw new Error('不应成功'); }, (e: unknown) => e);
    expect(err).toBeInstanceOf(McpHttpError);
    expect((err as McpHttpError).status).toBe(404);
    expect(client.isConnected).toBe(false);
    expect(srv.methods().filter((m) => m === 'initialize')).toHaveLength(2); // 没有第二次恢复
    expect(srv.sessionsOf('tools/list')).toEqual(['s-1', 's-2']); // 重发带的正是刚失效的新会话 id
  });

  it('A11 带会话 id 的 tools/list 回 400 / 401 / 403 / 500 → 各自抛错、不触发恢复', async () => {
    for (const status of [400, 401, 403, 500]) {
      const srv = makeSessionServer();
      fetchSpy.mockImplementation(srv.respond);
      fetchSpy.mockClear(); // 每个状态各自数：握手 2 次 + tools/list 1 次 = 3
      srv.setListStatus(status);
      const client = new HttpMcpClient(cfg);
      await client.connect();
      await expect(client.listTools()).rejects.toThrow(`远程 MCP tools/list 失败：HTTP ${status}`);
      expect(client.isConnected).toBe(false);
      expect(fetchSpy).toHaveBeenCalledTimes(3); // 没有重试
    }
  });

  it('A12 恢复成功记一条 info 日志；日志不带 url 与 Authorization（R8）', async () => {
    const srv = makeSessionServer();
    fetchSpy.mockImplementation(srv.respond);
    const client = new HttpMcpClient(cfg);
    await client.connect();
    srv.expireAll();
    await client.listTools();
    const messages = infoSpy.mock.calls.map((call) => call[0]);
    expect(messages).toContain('远程 MCP 会话已失效，已重建会话');
    for (const call of infoSpy.mock.calls) {
      const s = JSON.stringify(call);
      expect(s).not.toContain(cfg.url!);                  // 不带地址
      expect(s).not.toContain(cfg.headers!.Authorization); // 不带凭据（token 不进日志）
    }
  });

  it('A14 404 的两种响应形态都触发恢复；真 Response 的 body 在重试决定后立即 cancel（R7）', async () => {
    // 形态一：真 Response，body 是带 cancel spy 的 ReadableStream
    {
      const srv = makeSessionServer();
      fetchSpy.mockImplementation(srv.respond);
      const client = new HttpMcpClient(cfg);
      await client.connect();
      srv.expireAll();
      const cancel = vi.fn();
      fetchSpy.mockImplementationOnce(
        () => Promise.resolve(new Response(new ReadableStream({ cancel }), { status: 404 })),
      );
      const tools = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(['query']); // 恢复成功
      expect(cancel).toHaveBeenCalled();                    // 404 响应体被取消、释放连接
    }
    // 形态二：无 body 的假对象（任务书明确要求的例外：非真 Response）——没有 body 也不碍恢复
    {
      const srv = makeSessionServer();
      fetchSpy.mockImplementation(srv.respond);
      const client = new HttpMcpClient(cfg);
      await client.connect();
      srv.expireAll();
      const fake = { ok: false, status: 404, headers: new Headers() } as unknown as Response;
      fetchSpy.mockImplementationOnce(() => Promise.resolve(fake));
      const tools = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(['query']);
      expect(client.isConnected).toBe(true);
    }
  });

  it('A15 握手失败后才到达的并发 404：不再无会话重发，以它自己的 404 走错误路径', async () => {
    // 评审查明：请求 A、B 都带旧会话 id 发出；A 的 404 触发重握手、握手失败
    // （connected 置 false、sessionId 置空、reestablishing 清空）；B 的 404 这才
    // 到达——落进「会话已换好」分支不带会话 id 重发，被要求会话的服务器回 400，
    // 误导真实原因。修法：握手已失败（connected=false）时不重发，让它以自己的
    // 404 走现行错误路径。
    const srv = makeSessionServer();
    fetchSpy.mockImplementation(srv.respond);
    const client = new HttpMcpClient(cfg);
    await client.connect();
    srv.expireAll();
    srv.setInitStatus(500);
    let releaseInit!: () => void;
    srv.hold.initialize = new Promise<void>((r) => { releaseInit = r; });
    let releaseSecond!: () => void;
    srv.hold.secondList = new Promise<void>((r) => { releaseSecond = r; });
    const a = client.listTools();
    const b = client.listTools();
    // A 的 404 触发重握手并卡在 initialize；B 的请求已到达、应答被扣住
    await vi.waitFor(() => expect(srv.methods()).toEqual([
      'initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'initialize',
    ]));
    releaseInit(); // 握手失败（500）：connected 置 false、reestablishing 清空
    await expect(a).rejects.toThrow(/远程 MCP initialize 失败：HTTP 500/);
    releaseSecond(); // B 的 404 这才到达（握手已失败、没有在途握手可等）
    const err = await b.then(() => { throw new Error('不应成功'); }, (e: unknown) => e);
    expect(err).toBeInstanceOf(McpHttpError);
    expect((err as McpHttpError).status).toBe(404);                 // 它自己的 404，不是误导性的 400
    expect(srv.sessionsOf('tools/list')).toEqual(['s-1', 's-1']);   // B 没有重发
    expect(client.isConnected).toBe(false);
    expect(srv.methods().filter((m) => m === 'initialize')).toHaveLength(2); // 没有第二次重握手
  });

  it('A16 服务器重启后变成无状态：恢复握手不再签发会话 id，重发的请求不带会话头也成功', async () => {
    // A1 修法的回归保护：「已经换好 → 重发」分支（第三分支）靠的是握手成功这个
    // 事实而不是会话 id 非空——服务器重启成无状态（不再签发会话 id、旧会话全部
    // 失效）时握手成功但 sessionId 为 null，分支必须仍然成立。B 的 404 经
    // secondList 扣到 A 的整个恢复落定之后到达，走的正是第三分支（变异验证：
    // `sessionRestored` 恒 false → 本用例红）。
    const srv = makeSessionServer();
    fetchSpy.mockImplementation(srv.respond);
    const client = new HttpMcpClient(cfg);
    await client.connect();       // s-1
    srv.setSessionHeader(false);  // 服务器「重启」：不再签发会话 id（无状态）
    srv.expireAll();              // 旧会话全部失效
    let releaseSecond!: () => void;
    srv.hold.secondList = new Promise<void>((r) => { releaseSecond = r; });
    const a = client.listTools(); // A 的 404 触发重握手（不扣住）
    const b = client.listTools(); // B 带旧会话 id 发出，应答被扣住（secondList 只扣第二条）
    expect((await a).length).toBe(1); // A 走完整个恢复：握手成功（不签发会话 id）、重发成功
    releaseSecond();                  // B 的 404 这才到达——握手已完成、会话 id 为 null
    expect((await b).length).toBe(1); // 「已经换好」分支：照常重发、无状态服务器受理
    expect(srv.methods().filter((m) => m === 'initialize')).toHaveLength(2); // 只重握手一次
    expect(srv.sessionsOf('tools/list')).toEqual(['s-1', 's-1', null, null]); // 重发不带会话头
    expect(client.isConnected).toBe(true);
  });
});
