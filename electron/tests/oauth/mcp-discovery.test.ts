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

  it('全部候选失败 → discovery_failed，message 逐条列出试过的地址与结果', async () => {
    await expect(resolveMcpAuthorization({ url: `${base}/nothing/here` }, { scope: '', authServerMetadataUrl: '' }))
      .rejects.toMatchObject({ code: 'discovery_failed', message: expect.stringContaining('/.well-known/oauth-protected-resource/nothing/here') });
  });

  it('探测请求不带 Authorization，形状同 HttpMcpClient 的 initialize', async () => {
    await probeMcpChallenge({ url: `${base}/dape/mcp/mcp`, headers: { Authorization: 'Bearer stale', 'X-A': '1' } }, fetch as unknown as FetchLike); // 直接用全局 fetch
    expect(lastProbeHeaders.authorization).toBeUndefined();
    expect(lastProbeHeaders['x-a']).toBe('1');
    expect(JSON.parse(lastProbeBody).method).toBe('initialize');
  });

  it('canonicalResourceUri：去片段与尾斜杠，大写归一；解析失败原样', () => {
    expect(canonicalResourceUri('HTTPS://Example.com:443/mcp/#f')).toBe('https://example.com/mcp');
    expect(canonicalResourceUri('not a url')).toBe('not a url');
  });
});
