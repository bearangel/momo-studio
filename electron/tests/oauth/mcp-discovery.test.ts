// electron/tests/oauth/mcp-discovery.test.ts
//
// MCP 授权发现（mcp-discovery.ts）真实链路测试：本地 http.createServer 充当 MCP
// 端点、资源元数据与授权服务器元数据端点，不 mock fetch（测试保真度规则：网络
// 边界也用真实 socket）。夹具照 discovery.test.ts，另记探测请求的头（转小写）
// 与请求体。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  canonicalResourceUri,
  probeMcpChallenge,
  resolveMcpAuthorization,
  resourceMetadataCandidates,
} from '../../src/main/oauth/mcp-discovery';
import type { FetchLike } from '../../src/main/oauth/protocol/http';
import { failWithTrace, formatTrace } from '../../src/main/oauth/trace';
import { OAuthFailure } from '../../src/main/oauth/types';

interface RouteReply {
  status?: number;
  body?: unknown;
  raw?: string;
  headers?: Record<string, string>;
}

let server: http.Server;
let base = '';
let routes: Record<string, RouteReply> = {};
let hits: string[] = [];
// 探测 POST /dape/mcp/mcp 的应答（routes 里的同名条目优先——测试用它覆盖为无质询）
let mcpChallenge: { status: number; headers: Record<string, string> };
// 探测请求记录：头键名转小写 + 原始请求体
let lastProbeHeaders: Record<string, string> = {};
let lastProbeBody = '';

function reply(res: http.ServerResponse, hit: RouteReply): void {
  res.writeHead(hit.status ?? 200, {
    'content-type': 'application/json',
    ...hit.headers,
  });
  res.end(hit.raw ?? JSON.stringify(hit.body ?? {}));
}

beforeEach(async () => {
  routes = {};
  hits = [];
  lastProbeHeaders = {};
  lastProbeBody = '';
  server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    hits.push(url);
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      // 专答探测 POST：记录头与请求体；routes 有同名条目时以条目为准（测试用它覆盖掉质询）
      if (req.method === 'POST' && url === '/dape/mcp/mcp') {
        const lowerHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(req.headers)) {
          lowerHeaders[key.toLowerCase()] = String(value);
        }
        lastProbeHeaders = lowerHeaders;
        lastProbeBody = body;
        const override = routes[url];
        if (override !== undefined) {
          reply(res, override);
          return;
        }
        res.writeHead(mcpChallenge.status, mcpChallenge.headers);
        res.end('{}');
        return;
      }
      const hit = routes[url];
      if (hit === undefined) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      reply(res, hit);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // 默认夹具路由（base 在 listen 之后才可知，故在此登记）
  routes['/dape/mcp/.well-known/oauth-protected-resource'] = {
    body: {
      resource: `${base}/dape/mcp`,
      authorization_servers: [base],
      scopes_supported: ['mcp:access', 'extra'],
    },
  };
  routes['/.well-known/oauth-authorization-server'] = {
    body: {
      issuer: base,
      authorization_endpoint: `${base}/a`,
      token_endpoint: `${base}/t`,
      scopes_supported: ['as1', 'as2'], // 无 registration_endpoint
    },
  };
  mcpChallenge = {
    status: 401,
    headers: {
      'www-authenticate': `Bearer resource_metadata="${base}/dape/mcp/.well-known/oauth-protected-resource", scope="mcp:access"`,
    },
  };
});

afterEach(async () => {
  // 全局 fetch 走 keep-alive，不主动断开会让 server.close 等到 keepAliveTimeout
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('resolveMcpAuthorization / resourceMetadataCandidates / probeMcpChallenge / canonicalResourceUri', () => {
  /** 起一个服务器读端口后关掉，得到一个必然连接失败的回环地址（探测 / 候选全落空用） */
  async function closedLoopbackUrl(): Promise<string> {
    const dead = http.createServer();
    const port = await new Promise<number>((resolve) => {
      dead.listen(0, '127.0.0.1', () => resolve((dead.address() as AddressInfo).port));
    });
    await new Promise<void>((resolve) => dead.close(() => resolve()));
    return `http://127.0.0.1:${port}/mcp`;
  }

  it('401 头优先：只请求头里给的元数据地址；resource 取元数据声明；scope 取头里的', async () => {
    const info = await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: '' });
    expect(hits).toContain('/dape/mcp/.well-known/oauth-protected-resource');
    expect(hits).not.toContain('/.well-known/oauth-protected-resource/dape/mcp/mcp');
    expect(info.resource).toBe(`${base}/dape/mcp`);
    expect(info.scopes).toBe('mcp:access');
    expect(info.scopeSource).toBe('challenge');
    expect(info.authServer.registrationEndpoint).toBeNull();
  });

  it('无 401 头时按候选猜，基路径追加式命中（DAP-E 的形状）', async () => {
    routes['/dape/mcp/mcp'] = { status: 404, body: {} }; // 覆盖：不带 www-authenticate
    const info = await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: '' });
    expect(hits.filter((h) => h.includes('oauth-protected-resource'))).toEqual([
      '/.well-known/oauth-protected-resource/dape/mcp/mcp',
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/dape/mcp',
      '/dape/mcp/.well-known/oauth-protected-resource',
    ]);
    expect(info.scopes).toBe('mcp:access extra');
    expect(info.scopeSource).toBe('resource-metadata');
  });

  it('候选顺序与去重（纯函数）', () => {
    expect(resourceMetadataCandidates('https://h/dape/mcp/mcp', null)).toEqual([
      'https://h/.well-known/oauth-protected-resource/dape/mcp/mcp', 'https://h/.well-known/oauth-protected-resource',
      'https://h/.well-known/oauth-protected-resource/dape/mcp', 'https://h/dape/mcp/.well-known/oauth-protected-resource',
      'https://h/dape/mcp/mcp/.well-known/oauth-protected-resource',
    ]);
    expect(resourceMetadataCandidates('https://h/mcp', 'https://h/x/.well-known/oauth-protected-resource')).toEqual([
      'https://h/x/.well-known/oauth-protected-resource', 'https://h/.well-known/oauth-protected-resource/mcp',
      'https://h/.well-known/oauth-protected-resource', 'https://h/mcp/.well-known/oauth-protected-resource',
    ]);
  });

  it('scope 四级：设置 > 401 头 > 资源元数据 > 授权服务器元数据 > 省略', async () => {
    expect((await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: 'custom', authServerMetadataUrl: '' })).scopeSource).toBe('settings');
    routes['/dape/mcp/.well-known/oauth-protected-resource'] = { status: 200, body: { resource: `${base}/dape/mcp`, authorization_servers: [base] } }; // 无 scopes_supported
    routes['/dape/mcp/mcp'] = { status: 404, body: {} }; // 也无头
    const viaAs = await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: '' });
    expect(viaAs.scopes).toBe('as1 as2');
    expect(viaAs.scopeSource).toBe('authorization-server');
  });

  it('填了元数据地址：不探测 MCP 端点；resource 用规范化端点地址', async () => {
    routes['/dape/oauth/.well-known/oauth-authorization-server'] = { status: 200, body: { issuer: `${base}/dape/oauth`, authorization_endpoint: `${base}/a`, token_endpoint: `${base}/t` } };
    const info = await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: `${base}/dape/oauth/.well-known/oauth-authorization-server` });
    expect(hits).not.toContain('/dape/mcp/mcp');
    expect(info.resource).toBe(`${base}/dape/mcp/mcp`);
    expect(info.scopeSource).toBe('none');
  });

  it('直连失败 → discovery_failed，message 带首行文案', async () => {
    await expect(resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: `${base}/meta/missing` }))
      .rejects.toMatchObject({ code: 'discovery_failed', message: expect.stringContaining('无法读取填写的授权服务器元数据地址') });
  });

  it('直连地址非回环 http → 保留 insecure_endpoint 原错误码（不改码成发现失败）', async () => {
    await expect(resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: 'http://example.com/meta' }))
      .rejects.toMatchObject({ code: 'insecure_endpoint', message: expect.stringContaining('无法读取填写的授权服务器元数据地址') });
    expect(hits).toEqual([]); // 准入在发请求之前拦截，零请求
  });

  it('直连地址带查询串令牌：insecure_endpoint 的 message / detail 不泄露令牌（标题剥查询串，终审 I-3）', async () => {
    // 轨迹与失败标题会进失败消息与 main.log：用户填写的地址可能带查询串令牌（?token=…），
    // 进标题前必须剥掉——否则令牌经诊断文案落进日志（eb1587f4 的回归锁）
    const err = await resolveMcpAuthorization(
      { url: `${base}/dape/mcp/mcp` },
      { scope: '', authServerMetadataUrl: 'http://example.com/meta?token=xyz' },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OAuthFailure);
    const failure = err as OAuthFailure;
    expect(failure.code).toBe('insecure_endpoint'); // 准入零请求即拒，保留原码
    expect(hits).toEqual([]);
    expect(failure.message).not.toContain('xyz');
    expect(failure.detail ?? '').not.toContain('xyz');
    // 标题里仍要有去查询串的地址本体（用户能对上自己填的是什么）
    expect(failure.message).toContain('http://example.com/meta');
  });

  it('全部候选失败 → discovery_failed，message 逐条列出试过的地址与结果', async () => {
    const err = await resolveMcpAuthorization({ url: `${base}/nothing/here` }, { scope: '', authServerMetadataUrl: '' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OAuthFailure);
    const failure = err as OAuthFailure;
    expect(failure.code).toBe('discovery_failed');
    // 首行是给用户的指引文案
    const lines = failure.message.split('\n');
    expect(lines[0]).toContain('无法找到这个服务器的 OAuth 配置信息');
    expect(lines[0]).toContain('OAuth 设置的「授权服务器元数据地址」');
    // 三条候选逐条在列，且各自带结果（HTTP 404）
    expect(lines.filter((line) => line.includes('资源元数据候选')).map((line) => line.replace(base, ''))).toEqual([
      '「资源元数据候选：/.well-known/oauth-protected-resource/nothing/here → HTTP 404」',
      '「资源元数据候选：/.well-known/oauth-protected-resource → HTTP 404」',
      '「资源元数据候选：/nothing/here/.well-known/oauth-protected-resource → HTTP 404」',
    ]);
  });

  it('资源元数据命中但 issuer 不合规 → 透传 insecure_endpoint（不改码）', async () => {
    routes['/dape/mcp/.well-known/oauth-protected-resource'] = { status: 200, body: { resource: `${base}/dape/mcp`, authorization_servers: ['http://example.com/as'] } };
    await expect(resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: '' }))
      .rejects.toMatchObject({ code: 'insecure_endpoint' });
  });

  it('资源元数据命中但 issuer 全都连不上 → 透传最后的 discovery_failed', async () => {
    routes['/dape/mcp/.well-known/oauth-protected-resource'] = { status: 200, body: { authorization_servers: ['http://127.0.0.1:1/dead'] } };
    await expect(resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: '' }))
      .rejects.toMatchObject({ code: 'discovery_failed', message: expect.stringContaining('无法发现授权服务器') });
  });

  it('资源元数据的授权服务器列表为空 / 全非字符串 → 专用 discovery_failed 文案', async () => {
    routes['/dape/mcp/.well-known/oauth-protected-resource'] = { status: 200, body: { resource: `${base}/dape/mcp`, authorization_servers: [] } };
    await expect(resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: '' }))
      .rejects.toMatchObject({ code: 'discovery_failed', message: expect.stringContaining('没有给出可用的授权服务器') });
    routes['/dape/mcp/.well-known/oauth-protected-resource'] = { status: 200, body: { resource: `${base}/dape/mcp`, authorization_servers: [5, ''] } };
    await expect(resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: '' }))
      .rejects.toMatchObject({ code: 'discovery_failed', message: expect.stringContaining('没有给出可用的授权服务器') });
  });

  it('探测请求不带 Authorization，形状同 HttpMcpClient 的 initialize', async () => {
    await probeMcpChallenge({ url: `${base}/dape/mcp/mcp`, headers: { Authorization: 'Bearer stale', 'X-A': '1' } }, fetch as unknown as FetchLike); // 直接用全局 fetch
    expect(lastProbeHeaders.authorization).toBeUndefined();
    expect(lastProbeHeaders['x-a']).toBe('1');
    expect(lastProbeHeaders['content-type']).toBe('application/json');
    expect(lastProbeHeaders.accept).toBe('application/json, text/event-stream');
    const body = JSON.parse(lastProbeBody) as { method: string; params: { protocolVersion: string; clientInfo: { name: string; version: string } } };
    expect(body.method).toBe('initialize');
    expect(body.params.protocolVersion).toBe('2025-03-26');
    expect(body.params.clientInfo).toEqual({ name: 'momo-studio', version: '2.1.0' });
  });

  it('探测网络错误 → 回报「网络错误」并返回 null，不抛', async () => {
    const closedUrl = await closedLoopbackUrl();
    await expect(probeMcpChallenge({ url: closedUrl }, fetch as unknown as FetchLike)).resolves.toBeNull();
  });

  it('探测失败的端点 → discovery_failed，detail 记录探测的网络错误', async () => {
    const closedUrl = await closedLoopbackUrl();
    const err = await resolveMcpAuthorization({ url: closedUrl }, { scope: '', authServerMetadataUrl: '' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OAuthFailure);
    const failure = err as OAuthFailure;
    expect(failure.code).toBe('discovery_failed');
    // detail 是单行轨迹：探测步骤与错误类别绑定在同一条上（「step：url → result」形态，
    // 探测误报「超时」而候选仍是「网络错误」时这条会红）
    expect(failure.detail).toContain(`「探测 MCP 端点：${closedUrl} → 网络错误」`);
  });

  it('发现模式的候选准入被拒：保留 insecure_endpoint，且 message 里有被拒的候选地址', async () => {
    // 401 头把发现引向一个非回环 http 的元数据地址：准入在 onAttempt 之前抛，
    // 被拒地址只存在于原错误的 detail 里——补记进轨迹后不得被 trace 单行覆盖
    mcpChallenge = {
      status: 401,
      headers: {
        'www-authenticate': 'Bearer resource_metadata="http://example.com/.well-known/oauth-protected-resource"',
      },
    };
    const err = await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: '' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OAuthFailure);
    const failure = err as OAuthFailure;
    expect(failure.code).toBe('insecure_endpoint');
    expect(failure.message).toContain('http://example.com/.well-known/oauth-protected-resource');
    expect(failure.message).toContain('资源元数据候选');
  });

  it('候选解析失败退化为追加式一条', () => {
    expect(resourceMetadataCandidates('not a url', null)).toEqual(['not a url/.well-known/oauth-protected-resource']);
  });

  it('formatTrace / failWithTrace：无 url 条目省略中段；空 trace 时只有首行', () => {
    expect(formatTrace([{ step: 's', result: 'r' }])).toBe('「s → r」');
    expect(formatTrace([{ step: 's', url: 'u', result: 'r' }], ' | ')).toBe('「s：u → r」');
    const failure = failWithTrace('discovery_failed', 'h', []);
    expect(failure.message).toBe('h');
    expect(failure.detail).toBeUndefined();
  });

  it('canonicalResourceUri：去片段与尾斜杠，大写归一；解析失败原样', () => {
    expect(canonicalResourceUri('HTTPS://Example.com:443/mcp/#f')).toBe('https://example.com/mcp');
    expect(canonicalResourceUri('not a url')).toBe('not a url');
  });

  it('探测行的轨迹 url 不带查询串：端点地址带 ?token=… 时剥离后再进轨迹', async () => {
    // MCP 端点地址可能带查询串令牌（?token=…）：约定日志不打带令牌的 url
    const info = await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp?token=abc` }, { scope: '', authServerMetadataUrl: '' });
    expect(info.trace.length).toBeGreaterThan(0);
    for (const entry of info.trace) {
      expect(entry.url ?? '').not.toContain('token=abc');
    }
    // 探测行照常存在（剥的是查询串，不是整条轨迹）
    const probe = info.trace.find((e) => e.step === '探测 MCP 端点');
    expect(probe?.url).toBe(`${base}/dape/mcp/mcp`);
  });

  it('端点地址带查询串令牌且资源元数据未声明 resource：轨迹不泄露令牌，resource 原样保留', async () => {
    routes['/dape/mcp/.well-known/oauth-protected-resource'] = { status: 200, body: { authorization_servers: [`${base}/dape/oauth`] } }; // 无 resource
    routes['/dape/oauth/.well-known/oauth-authorization-server'] = { status: 200, body: { issuer: `${base}/dape/oauth`, authorization_endpoint: `${base}/a`, token_endpoint: `${base}/t` } };
    routes['/.well-known/oauth-authorization-server'] = { status: 404, body: {} }; // 压掉默认夹具的根式授权服务器文档（issuer 为无路径 base，不一致会截胡本次发现）
    const info = await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp?token=abc` }, { scope: '', authServerMetadataUrl: '' });
    // RFC 8707：resource 本身原样保留（带查询串发给授权服务器），只剥轨迹
    expect(info.resource).toBe(`${base}/dape/mcp/mcp?token=abc`);
    const traceText = formatTrace(info.trace);
    // 「resource 取值」条目无 url，formatTrace 渲染为「resource 取值 → …」
    expect(traceText).toContain('「resource 取值');
    expect(traceText).not.toContain('token=abc');
    expect(traceText).not.toContain('abc');
  });

  it('DAP-E 形态（nginx 根路径转发开着）：根路径候选回 400 HTML，元数据只在 context 根 → 经 401 头成功', async () => {
    const html400 = { status: 400, raw: '<html><body>400 The plain HTTP request was sent to HTTPS port</body></html>' };
    routes['/.well-known/oauth-protected-resource/dape/mcp/mcp'] = html400;
    routes['/.well-known/oauth-protected-resource'] = html400;
    routes['/.well-known/oauth-authorization-server/dape/oauth'] = html400;
    routes['/.well-known/oauth-authorization-server'] = html400;
    routes['/dape/mcp/.well-known/oauth-protected-resource'] = { status: 200, body: { resource: `${base}/dape/mcp`, authorization_servers: [`${base}/dape/oauth`], scopes_supported: ['mcp:access'] } };
    routes['/dape/oauth/.well-known/oauth-authorization-server'] = { status: 200, body: { issuer: `${base}/dape/oauth`, authorization_endpoint: `${base}/dape/oauth/oauth2/authorize`, token_endpoint: `${base}/dape/oauth/oauth2/token`, code_challenge_methods_supported: ['S256'] } };
    mcpChallenge = { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="${base}/dape/mcp/.well-known/oauth-protected-resource", scope="mcp:access"` } };
    const info = await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: '' });
    expect(info.authServer.registrationEndpoint).toBeNull();
    expect(info.resource).toBe(`${base}/dape/mcp`);
    expect(info.scopes).toBe('mcp:access');
    // 解析以 401 头为准：不探根路径候选（fetchResourceMetadata 按候选顺序首个命中即停）
    expect(hits).not.toContain('/.well-known/oauth-protected-resource/dape/mcp/mcp');
  });

  it('DAP-E 形态（nginx 根路径转发已撤）：无 401 头，根路径候选 400 → 基路径候选命中', async () => {
    // 路由设置与上一条相同；差异只在探测端点：无 401 头（回 404）
    const html400 = { status: 400, raw: '<html><body>400 The plain HTTP request was sent to HTTPS port</body></html>' };
    routes['/.well-known/oauth-protected-resource/dape/mcp/mcp'] = html400;
    routes['/.well-known/oauth-protected-resource'] = html400;
    routes['/.well-known/oauth-authorization-server/dape/oauth'] = html400;
    routes['/.well-known/oauth-authorization-server'] = html400;
    routes['/dape/mcp/.well-known/oauth-protected-resource'] = { status: 200, body: { resource: `${base}/dape/mcp`, authorization_servers: [`${base}/dape/oauth`], scopes_supported: ['mcp:access'] } };
    routes['/dape/oauth/.well-known/oauth-authorization-server'] = { status: 200, body: { issuer: `${base}/dape/oauth`, authorization_endpoint: `${base}/dape/oauth/oauth2/authorize`, token_endpoint: `${base}/dape/oauth/oauth2/token`, code_challenge_methods_supported: ['S256'] } };
    routes['/dape/mcp/mcp'] = { status: 404, body: {} }; // 无 401 头：经 routes 覆盖（mcpChallenge 夹具无 body 字段），同既有「无 401 头」用例
    const info = await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: '' });
    expect(info.authServer.issuer).toBe(`${base}/dape/oauth`);
    expect(info.scopes).toBe('mcp:access');
    // 标题前半句也锁住：完整路径插入式 / 根式候选确实被请求过（400/404 被容忍，逐个跳过），
    // 随后基路径追加式命中即停（候选序照既有「无 401 头」用例的过滤断言写法）
    expect(hits.filter((h) => h.includes('oauth-protected-resource'))).toEqual([
      '/.well-known/oauth-protected-resource/dape/mcp/mcp',
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/dape/mcp',
      '/dape/mcp/.well-known/oauth-protected-resource',
    ]);
  });

  it('直连地址带查询串令牌且读取失败：失败消息与轨迹不泄露令牌，地址本体仍在', async () => {
    const err = await resolveMcpAuthorization(
      { url: `${base}/dape/mcp/mcp` },
      { scope: '', authServerMetadataUrl: `${base}/dape/oauth/.well-known/oauth-authorization-server?token=xyz` },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OAuthFailure);
    const failure = err as OAuthFailure;
    expect(failure.code).toBe('discovery_failed');
    // 失败消息（首行 + 内嵌多行轨迹）与单行轨迹 detail 都不带令牌
    expect(failure.message).not.toContain('token=xyz');
    expect(failure.message).not.toContain('xyz');
    expect(failure.detail).not.toContain('token=xyz');
    expect(failure.detail).not.toContain('xyz');
    // 剥的是查询串，不是把地址删掉：首行与轨迹行仍带去掉查询串的地址
    expect(failure.message).toContain(`${base}/dape/oauth/.well-known/oauth-authorization-server`);
    expect(failure.detail).toContain(`${base}/dape/oauth/.well-known/oauth-authorization-server`);
  });

  it('直连地址带查询串令牌且读取成功：轨迹不泄露令牌', async () => {
    // 路由键带查询串：成功本身就证明实际请求仍打到带查询串的原地址（剥查询串只影响日志面）
    routes['/dape/oauth/.well-known/oauth-authorization-server?token=xyz'] = { status: 200, body: { issuer: `${base}/dape/oauth`, authorization_endpoint: `${base}/a`, token_endpoint: `${base}/t` } };
    const info = await resolveMcpAuthorization(
      { url: `${base}/dape/mcp/mcp` },
      { scope: '', authServerMetadataUrl: `${base}/dape/oauth/.well-known/oauth-authorization-server?token=xyz` },
    );
    expect(info.authServer.issuer).toBe(`${base}/dape/oauth`);
    expect(formatTrace(info.trace)).not.toContain('xyz');
  });
});
