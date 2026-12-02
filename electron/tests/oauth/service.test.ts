// electron/tests/oauth/service.test.ts
//
// OAuth 编排层回归锁：begin / 手动回调完成 / 复用 / 取消 / 断开 / 删除 / 预设表。
// 令牌端点与 userinfo 用真实本地 http server（不打 vi.mock('fetch')，保真测试）。
// DB 重度用例，按仓库规范用 --pool=forks 单目录跑。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { setKeychainImpl, __resetKeychainImplForTest } from '../../src/main/storage/keychain';
import { logger } from '../../src/main/logger';
import {
  beginAuthorization, completeWithManualCallback, listConnectionViews,
  disconnect, removeConnection, setOAuthChangeListener, cancelAuthorization,
  setAuthorizationFailureListener, setOAuthServiceTestHooks,
  __resetOAuthServiceForTest,
} from '../../src/main/oauth/service';
import { getConnection, insertConnection, updateConnection } from '../../src/main/oauth/store';
import { listPresets, loadPreset } from '../../src/main/oauth/presets';
import { saveMcpOAuthClientConfig } from '../../src/main/oauth/mcp-settings';
import { EMPTY_MCP_OAUTH_CLIENT_CONFIG } from '../../src/main/oauth/mcp-client-config';
import { wireMcpOAuth } from '../../src/main/oauth/adapters/mcp';
import { OAuthFailure } from '../../src/main/oauth/types';
import {
  registerMcpDefinition, setMcpOAuthClientConfigJson, deleteMcpDefinitionRow,
} from '../../src/main/mcp/host-manager';

// updateConnection 包成透传 vi.fn（行为不变），供「作废写入抛错」用例单次注入失败；
// 其余用例不受影响（透传）。注意：本文件内所有模块对 store 的调用都走这个 mock。
// actual 实现暂存进 hoisted 容器：afterEach 的 resetUpdateConnectionMock 在 mockReset
// （清调用记录与 once 队列）后用它显式恢复透传实现——不依赖 mockReset 是否恢复
// 原始实现（该行为随 vitest 版本变化）。容器须用 vi.hoisted 创建，vi.mock 工厂才能引用。
const updateConnectionActual = vi.hoisted(() => ({
  impl: null as null | typeof import('../../src/main/oauth/store').updateConnection,
}));

vi.mock('../../src/main/oauth/store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/oauth/store')>();
  updateConnectionActual.impl = actual.updateConnection;
  return { ...actual, updateConnection: vi.fn(actual.updateConnection) };
});

/** 每条用例结束后调用：清空 updateConnection mock 的调用记录与 once 队列，并恢复透传实现 */
function resetUpdateConnectionMock(): void {
  vi.mocked(updateConnection).mockReset();
  vi.mocked(updateConnection).mockImplementation(updateConnectionActual.impl!);
}

const tmpRoot = path.join(os.tmpdir(), `ap-oauth-service-${Date.now()}-${process.pid}`);
const vault = new Map<string, string>();

let server: http.Server;
let base = '';
/** 第二台本地服务器：专供「不支持动态注册」的静态授权服务器（issuer 带路径 /static）。
 *  单服务器做不到——发现层对 `${base}/static` 的根形式候选会撞上主服务器 issuer=base 的
 *  根文档并直接抛「issuer 与来源不一致」（控制器裁定，方案 A）。 */
let server2: http.Server;
let base2 = '';
let lastTokenRequest: { method: string; contentType: string; body: URLSearchParams } | null = null;
let registerHits = 0;
/** /token 路由的可配响应：tokenStatus 缺省 200；tokenError 非 null 时按 tokenStatus 返回错误体 */
let tokenStatus = 200;
let tokenError: { error: string; error_description?: string } | null = null;
/** 授权服务器元数据的 registration_endpoint 覆盖（缺省 null = 用默认夹具 `${base}/register`） */
let registrationEndpointOverride: string | null = null;
/** blockPort 占住的端口：afterEach 统一释放，避免遗留监听器拖住 worker */
const portBlockerCloses: Array<() => Promise<void>> = [];

beforeEach(async () => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  vault.clear();
  lastTokenRequest = null;
  registerHits = 0;
  tokenStatus = 200;
  tokenError = null;
  registrationEndpointOverride = null;
  setKeychainImpl({
    setSecret: async (k, v) => { vault.set(k, v); },
    getSecret: async (k) => vault.get(k) ?? null,
    deleteSecret: async (k) => { vault.delete(k); },
  });
  setOAuthChangeListener(null);

  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    if (url.pathname === '/token') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        lastTokenRequest = {
          method: req.method ?? '',
          contentType: String(req.headers['content-type'] ?? ''),
          body: new URLSearchParams(Buffer.concat(chunks).toString('utf8')),
        };
        res.writeHead(tokenStatus, { 'content-type': 'application/json' });
        if (tokenError !== null) {
          res.end(JSON.stringify({ error: tokenError.error, error_description: tokenError.error_description }));
          return;
        }
        res.end(JSON.stringify({
          access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, token_type: 'Bearer',
        }));
      });
      return;
    }
    if (url.pathname === '/userinfo') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ login: 'bearangel' }));
      return;
    }
    // ── Task 9 夹具（dape / dape2）：401 质询头优先 + 无注册端点的静态授权服务器 ──
    if (url.pathname === '/dape/mcp/mcp' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        res.writeHead(401, {
          'content-type': 'application/json',
          'www-authenticate': `Bearer resource_metadata="${base}/dape/mcp/.well-known/oauth-protected-resource", scope="mcp:access"`,
        });
        res.end('{}');
      });
      return;
    }
    if (url.pathname === '/dape/mcp/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ resource: `${base}/dape/mcp`, authorization_servers: [`${base2}/static`] }));
      return;
    }
    // MCP 发现夹具：资源元数据挂在资源 URL 下（discovery 的候选路径规则）
    if (url.pathname.endsWith('/.well-known/oauth-protected-resource')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ authorization_servers: [base] }));
      return;
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: registrationEndpointOverride ?? `${base}/register`,
        scopes_supported: ['mcp'],
      }));
      return;
    }
    if (url.pathname === '/register' && req.method === 'POST') {
      registerHits += 1;
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ client_id: 'dcr-1' }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // 第二台服务器：静态授权服务器（issuer 带路径 /static，无注册端点）。
  // token_endpoint 指回主服务器的 /token，既有的 lastTokenRequest 捕获照常工作。
  server2 = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    if (url.pathname === '/.well-known/oauth-authorization-server/static') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        issuer: `${base2}/static`,
        authorization_endpoint: `${base2}/static/a`,
        token_endpoint: `${base}/token`,
      }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>((resolve) => server2.listen(0, '127.0.0.1', resolve));
  base2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`;

  // 三条远程 MCP：dape 与 dape2 走静态授权服务器夹具，mcp 走带注册端点的默认夹具
  registerMcpDefinition({ id: 'i-dape', name: 'dape', version: '1.0.0', transport: 'streamable_http', command: '', args: [], url: `${base}/dape/mcp/mcp`, source: 'custom' });
  registerMcpDefinition({ id: 'i-dape2', name: 'dape2', version: '1.0.0', transport: 'streamable_http', command: '', args: [], url: `${base}/dape/mcp/mcp`, source: 'custom' });
  registerMcpDefinition({ id: 'i-mcp', name: 'mcp', version: '1.0.0', transport: 'streamable_http', command: '', args: [], url: `${base}/mcp`, source: 'custom' });
});

afterEach(async () => {
  // 先清内存 pending（含未完成的回环监听）与变更监听，防跨用例泄漏
  __resetOAuthServiceForTest();
  setOAuthServiceTestHooks({});
  tokenStatus = 200;
  tokenError = null;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  server2.closeAllConnections();
  await new Promise<void>((resolve) => server2.close(() => resolve()));
  for (const close of portBlockerCloses.splice(0)) await close();
  __resetKeychainImplForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  resetUpdateConnectionMock();
});

/** 起一个 listen(0) 的服务器读端口后关掉——取一个当前空闲的端口 */
async function freePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** 起一个监听 p 的服务器把端口占住；关闭函数登记进 portBlockerCloses，由 afterEach 释放 */
async function blockPort(p: number): Promise<void> {
  const blocker = http.createServer();
  await new Promise<void>((resolve) => blocker.listen(p, '127.0.0.1', resolve));
  portBlockerCloses.push(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
}

const manual = {
  displayName: 'Local AS',
  authorizationEndpoint: '',
  tokenEndpoint: '',
  clientId: 'cid',
  scopes: 'repo',
  userinfoEndpoint: null as string | null,
  clientAuthMethod: 'none' as const,
  redirectHost: '127.0.0.1',
  redirectPort: null as number | null,
  allowInsecureTls: false,
  extraAuthorizeParams: {},
  extraTokenParams: {},
};

async function createConnection(): Promise<string> {
  const begin = await beginAuthorization({
    manual: {
      ...manual,
      authorizationEndpoint: `${base}/authorize`,
      tokenEndpoint: `${base}/token`,
    },
  });
  const state = new URL(begin.authorizationUrl!).searchParams.get('state')!;
  const view = await completeWithManualCallback({
    pendingId: begin.pendingId!,
    input: `${begin.redirectUri}?code=a&state=${state}`,
  });
  return view.id;
}

describe('manual 授权全链', () => {
  it('begin 返回授权 URL；手动回调完成并落库 + 落密钥 + userinfo 账号名', async () => {
    const begin = await beginAuthorization({
      manual: {
        ...manual,
        authorizationEndpoint: `${base}/authorize`,
        tokenEndpoint: `${base}/token`,
        userinfoEndpoint: `${base}/userinfo`,
      },
    });
    expect(begin.pendingId).toBeTruthy();
    expect(begin.authorizationUrl).toContain('/authorize?');
    expect(begin.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

    const authUrl = new URL(begin.authorizationUrl!);
    const state = authUrl.searchParams.get('state')!;
    expect(authUrl.searchParams.get('code_challenge')).toBeTruthy();
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('state')).toBe(state);
    expect(authUrl.searchParams.get('redirect_uri')).toBe(begin.redirectUri);

    const view = await completeWithManualCallback({
      pendingId: begin.pendingId!,
      input: `${begin.redirectUri}?code=abc&state=${state}`,
    });
    expect(view.displayName).toBe('Local AS');
    expect(view.accountLabel).toBe('bearangel');
    expect(view.status).toBe('connected');
    expect(vault.get(`oauth.${view.id}.access_token`)).toBe('at-1');
    expect(vault.get(`oauth.${view.id}.refresh_token`)).toBe('rt-1');
    expect(listConnectionViews()).toHaveLength(1);
    // 手工分支不走服务端登记：registered_redirect_uri 保持 NULL
    expect(getConnection(view.id)?.registeredRedirectUri).toBeNull();

    // 令牌请求保真断言：方法 / 表单编码 / RFC 6749 参数
    const tokenReq = lastTokenRequest;
    if (!tokenReq) throw new Error('未捕获令牌请求');
    expect(tokenReq.method).toBe('POST');
    expect(tokenReq.contentType).toContain('application/x-www-form-urlencoded');
    expect(tokenReq.body.get('grant_type')).toBe('authorization_code');
    expect(tokenReq.body.get('code')).toBe('abc');
    expect(tokenReq.body.get('code_verifier')).toBeTruthy();
    expect(tokenReq.body.get('redirect_uri')).toBe(begin.redirectUri);
    expect(tokenReq.body.get('client_id')).toBe('cid');
  });

  it('userinfo 端点是非回环 http 时不发请求：账号名为空但授权成功', async () => {
    const begin = await beginAuthorization({
      manual: {
        ...manual,
        authorizationEndpoint: `${base}/authorize`,
        tokenEndpoint: `${base}/token`,
        userinfoEndpoint: 'http://example.com/userinfo',
      },
    });
    const state = new URL(begin.authorizationUrl!).searchParams.get('state')!;
    const view = await completeWithManualCallback({
      pendingId: begin.pendingId!,
      input: `${begin.redirectUri}?code=ok&state=${state}`,
    });
    expect(view.status).toBe('connected');
    expect(view.accountLabel).toBe('');
    expect(vault.get(`oauth.${view.id}.access_token`)).toBe('at-1');
  });

  it('同一 providerKey 第二次授权复用已有连接', async () => {
    const created = await createConnection();
    const second = await beginAuthorization({
      manual: {
        ...manual,
        authorizationEndpoint: `${base}/authorize`,
        tokenEndpoint: `${base}/token`,
      },
    });
    expect(second.existingConnectionId).toBe(created);
    expect(second.pendingId).toBeNull();
    expect(second.authorizationUrl).toBeNull();
  });

  it('state 不匹配不消耗 pending（可重试）', async () => {
    const begin = await beginAuthorization({
      manual: {
        ...manual,
        authorizationEndpoint: `${base}/authorize`,
        tokenEndpoint: `${base}/token`,
      },
    });
    await expect(completeWithManualCallback({
      pendingId: begin.pendingId!,
      input: 'http://127.0.0.1:1/callback?code=x&state=bad',
    })).rejects.toMatchObject({ code: 'authorization_cancelled' });
    const state = new URL(begin.authorizationUrl!).searchParams.get('state')!;
    const view = await completeWithManualCallback({
      pendingId: begin.pendingId!, input: `${begin.redirectUri}?code=ok&state=${state}`,
    });
    expect(view.id).toBeTruthy();
  });

  it('cancel 后 pending 不可再用', async () => {
    const begin = await beginAuthorization({
      manual: {
        ...manual,
        authorizationEndpoint: `${base}/authorize`,
        tokenEndpoint: `${base}/token`,
      },
    });
    await cancelAuthorization(begin.pendingId!);
    await expect(completeWithManualCallback({ pendingId: begin.pendingId!, input: 'abc' }))
      .rejects.toMatchObject({ code: 'authorization_cancelled' });
  });

  it('密钥环写入失败时回滚连接行并报 keychain_unavailable', async () => {
    setKeychainImpl({
      setSecret: async (k) => {
        if (k.endsWith('.access_token')) throw new Error('no secret service');
      },
      getSecret: async (k) => vault.get(k) ?? null,
      deleteSecret: async (k) => { vault.delete(k); },
    });
    const begin = await beginAuthorization({
      manual: {
        ...manual,
        authorizationEndpoint: `${base}/authorize`,
        tokenEndpoint: `${base}/token`,
      },
    });
    const state = new URL(begin.authorizationUrl!).searchParams.get('state')!;
    await expect(completeWithManualCallback({
      pendingId: begin.pendingId!, input: `${begin.redirectUri}?code=x&state=${state}`,
    })).rejects.toMatchObject({ code: 'keychain_unavailable' });
    // 回滚：不得留下无凭据的孤儿连接行
    expect(listConnectionViews()).toHaveLength(0);
  });

  it('manual 空 Client ID 快速失败（不起回环、不弹浏览器）', async () => {
    await expect(beginAuthorization({
      manual: { ...manual, clientId: '', authorizationEndpoint: `${base}/authorize`, tokenEndpoint: `${base}/token` },
    })).rejects.toMatchObject({
      code: 'registration_failed',
      message: expect.stringContaining('必须填写 Client ID'),
    });
    expect(listConnectionViews()).toHaveLength(0);
  });
});

describe('MCP 发现 + 动态注册 + 空 client_id 复用（spec §6.5）', () => {
  it('provider_key 的 client_id 段为空；二次授权复用同一连接', async () => {
    getDb()
      .prepare(`INSERT INTO mcp_definitions (id, name, version, transport, command, args, url)
                VALUES ('mcp-1', 'fixture', '1.0.0', 'streamable_http', '', '[]', ?)`)
      .run(`${base}/mcp`);

    const first = await beginAuthorization({ mcpName: 'fixture' });
    expect(first.pendingId).toBeTruthy();
    const authUrl = new URL(first.authorizationUrl!);
    expect(authUrl.searchParams.get('client_id')).toBe('dcr-1');
    expect(authUrl.searchParams.get('code_challenge')).toBeTruthy();
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    const state = authUrl.searchParams.get('state')!;

    const view = await completeWithManualCallback({
      pendingId: first.pendingId!,
      input: `${first.redirectUri}?code=mcp-code&state=${state}`,
    });
    const stored = getConnection(view.id);
    expect(stored?.source).toBe('mcp');
    expect(stored?.clientId).toBe('dcr-1');
    // identity(issuer) | 空 client_id | resource | scopes
    expect(stored?.providerKey).toBe(`${base}||${base}/mcp|mcp`);

    const second = await beginAuthorization({ mcpName: 'fixture' });
    expect(second.pendingId).toBeNull();
    expect(second.authorizationUrl).toBeNull();
    expect(second.existingConnectionId).toBe(view.id);
  });
});

describe('MCP 注册策略三级（预注册 / 复用 / 动态）', () => {
  it('预注册 + 无动态注册端点：固定回调地址走通全流程，不发注册请求', async () => {
    registerMcpDefinition({ id: 'i-dape', name: 'dape', version: '1.0.0', transport: 'streamable_http', command: '', args: [], url: `${base}/dape/mcp/mcp`, source: 'custom' });
    const port = await freePort();
    setMcpOAuthClientConfigJson('dape', JSON.stringify({ clientId: 'momo-studio', scope: '', redirectUri: `http://127.0.0.1:${port}/callback`, authServerMetadataUrl: '' }));
    registerHits = 0;
    const begin = await beginAuthorization({ mcpName: 'dape' });
    expect(begin.redirectUri).toBe(`http://127.0.0.1:${port}/callback`);
    const authUrl = new URL(begin.authorizationUrl!);
    expect(authUrl.searchParams.get('client_id')).toBe('momo-studio');
    expect(authUrl.searchParams.get('redirect_uri')).toBe(`http://127.0.0.1:${port}/callback`);
    expect(authUrl.searchParams.get('resource')).toBe(`${base}/dape/mcp`);
    expect(authUrl.searchParams.get('scope')).toBe('mcp:access');
    expect(registerHits).toBe(0);
    const view = await completeWithManualCallback({ pendingId: begin.pendingId!, input: `${begin.redirectUri}?code=a&state=${authUrl.searchParams.get('state')}` });
    const conn = getConnection(view.id)!;
    expect(conn.clientId).toBe('momo-studio');
    expect(conn.registeredRedirectUri).toBe(`http://127.0.0.1:${port}/callback`);
    expect(lastTokenRequest!.body.get('resource')).toBe(`${base}/dape/mcp`);
  });
  it('预注册端口被占：不换端口，报 redirect_port_in_use 并指出出口', async () => {
    const blocker = http.createServer(); await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    const port = (blocker.address() as AddressInfo).port;
    setMcpOAuthClientConfigJson('dape', JSON.stringify({ clientId: 'momo-studio', scope: '', redirectUri: `http://127.0.0.1:${port}/callback`, authServerMetadataUrl: '' }));
    const failing = beginAuthorization({ mcpName: 'dape' });
    await expect(failing).rejects.toMatchObject({ code: 'redirect_port_in_use', message: expect.stringContaining('回调地址覆盖') });
    // 经 failWithTrace 抛出：已收集的轨迹（「注册策略」一级结论）不丢
    await expect(failing).rejects.toMatchObject({ message: expect.stringContaining('注册策略') });
    await new Promise<void>((r) => blocker.close(() => r()));
  });
  it('预注册且带 secret：令牌请求体里有 client_secret（client_secret_post）', async () => {
    vault.set('oauth.mcp.dape.client_secret', 'sec');
    setMcpOAuthClientConfigJson('dape', JSON.stringify({ clientId: 'momo-studio', scope: '', redirectUri: `http://127.0.0.1:${await freePort()}/callback`, authServerMetadataUrl: '' }));
    const begin = await beginAuthorization({ mcpName: 'dape' });
    const state = new URL(begin.authorizationUrl!).searchParams.get('state');
    await completeWithManualCallback({ pendingId: begin.pendingId!, input: `${begin.redirectUri}?code=a&state=${state}` });
    expect(lastTokenRequest!.body.get('client_secret')).toBe('sec');
  });
  it('两个预注册授权同时进行：第二个报「本应用另一个授权正在进行」', async () => {
    const cfg = JSON.stringify({ clientId: 'c', scope: '', redirectUri: `http://127.0.0.1:${await freePort()}/callback`, authServerMetadataUrl: '' });
    setMcpOAuthClientConfigJson('dape', cfg);
    setMcpOAuthClientConfigJson('dape2', cfg);
    const first = await beginAuthorization({ mcpName: 'dape' });
    await expect(beginAuthorization({ mcpName: 'dape2' })).rejects.toMatchObject({ code: 'redirect_port_in_use', message: expect.stringContaining('本应用另一个授权正在进行') });
    await cancelAuthorization(first.pendingId!);
  });
  it('复用已注册客户端：不发注册请求，监听上次登记的端口；端口被占则改走动态注册', async () => {
    // 走带 registration_endpoint 的默认授权服务器路由；先插一条 needs_reauth 的旧连接
    const p1 = await freePort();
    const old = insertConnection({ providerKey: 'k-old', displayName: 'dape', authorizationEndpoint: `${base}/authorize`, tokenEndpoint: `${base}/token`, issuer: base, resource: `${base}/mcp`, clientId: 'dcr-old', status: 'needs_reauth', source: 'mcp', registeredRedirectUri: `http://127.0.0.1:${p1}/callback` });
    registerHits = 0;
    const begin = await beginAuthorization({ mcpName: 'mcp' });
    expect(registerHits).toBe(0);
    expect(begin.redirectUri).toBe(`http://127.0.0.1:${p1}/callback`);
    expect(new URL(begin.authorizationUrl!).searchParams.get('client_id')).toBe('dcr-old');
    await cancelAuthorization(begin.pendingId!);
    await blockPort(p1);                                            // 占住 p1
    const again = await beginAuthorization({ mcpName: 'mcp' });
    expect(registerHits).toBe(1);
    expect(again.redirectUri).not.toBe(`http://127.0.0.1:${p1}/callback`);
    await cancelAuthorization(again.pendingId!);
    expect(getConnection(old.id)?.registeredRedirectUri).toBe(`http://127.0.0.1:${p1}/callback`);   // 端口被占不作废旧行
  });
  it('复用已注册客户端完成授权：新连接记 client_origin=dynamic（终审 I-2）', async () => {
    // 复用级（clientMode='reused'）与动态注册同属「客户端是自动获得的」——落库
    // 都必须记 'dynamic'；若映射把非预注册恒记 'preregistered'，复用级对所有
    // 新连接静默失效（store 的排除条件 `client_origin <> 'preregistered'` 永不命中）。
    const p1 = await freePort();
    insertConnection({ providerKey: 'k-reuse-origin', displayName: 'dape', authorizationEndpoint: `${base}/authorize`, tokenEndpoint: `${base}/token`, issuer: base, resource: `${base}/mcp`, clientId: 'dcr-old', status: 'needs_reauth', source: 'mcp', registeredRedirectUri: `http://127.0.0.1:${p1}/callback` });
    const begin = await beginAuthorization({ mcpName: 'mcp' });
    expect(begin.redirectUri).toBe(`http://127.0.0.1:${p1}/callback`); // 确认走的复用级（不发注册请求）
    const state = new URL(begin.authorizationUrl!).searchParams.get('state');
    const view = await completeWithManualCallback({ pendingId: begin.pendingId!, input: `${begin.redirectUri}?code=a&state=${state}` });
    const conn = getConnection(view.id)!;
    expect(conn.clientId).toBe('dcr-old'); // 复用的客户端
    expect(conn.clientOrigin).toBe('dynamic');
  });
  it('预注册授权完成后的连接带 client_origin=preregistered；清空 Client ID 再发起 → 走动态注册，新连接记 dynamic', async () => {
    // dape 的授权服务器无注册端点——换用带注册端点的 mcp，并在设置里填 clientId
    setMcpOAuthClientConfigJson('mcp', JSON.stringify({ clientId: 'pre-mcp', scope: '', redirectUri: `http://127.0.0.1:${await freePort()}/callback`, authServerMetadataUrl: '' }));
    const begin = await beginAuthorization({ mcpName: 'mcp' });
    const state = new URL(begin.authorizationUrl!).searchParams.get('state');
    const view = await completeWithManualCallback({ pendingId: begin.pendingId!, input: `${begin.redirectUri}?code=a&state=${state}` });
    expect(getConnection(view.id)?.clientOrigin).toBe('preregistered');
    setMcpOAuthClientConfigJson('mcp', null);
    registerHits = 0;
    const again = await beginAuthorization({ mcpName: 'mcp' });
    expect(registerHits).toBe(1); // 没有复用 pre-mcp，重新动态注册
    // 终审 I-2：一条用例锁两支——动态注册完成的新连接必须记 'dynamic'
    //（若落库映射把非预注册也恒记 'preregistered'，复用级对所有新连接静默失效）
    const state2 = new URL(again.authorizationUrl!).searchParams.get('state');
    const view2 = await completeWithManualCallback({ pendingId: again.pendingId!, input: `${again.redirectUri}?code=a&state=${state2}` });
    expect(getConnection(view2.id)?.clientOrigin).toBe('dynamic');
  });
  it('无注册端点、未填 Client ID：报错说明该填什么并给出回调地址', async () => {
    setMcpOAuthClientConfigJson('dape', null);
    const failing = beginAuthorization({ mcpName: 'dape' });
    await expect(failing).rejects.toMatchObject({
      code: 'registration_failed',
      message: expect.stringContaining('请向管理员申请预注册的 Client ID'),
    });
    // 指引文案必须带生效的回调地址（设置已清空 → 默认 48484）
    await expect(failing).rejects.toMatchObject({
      message: expect.stringContaining('http://127.0.0.1:48484/callback'),
    });
    // 文案去界面名（2026-12-02 P3）：新建面没有「高级：OAuth 设置」，指向改成「OAuth 设置的 Client ID」
    await expect(failing).rejects.toMatchObject({
      message: expect.stringContaining('填到 OAuth 设置的 Client ID'),
    });
    await expect(failing).rejects.toMatchObject({
      message: expect.not.stringContaining('高级：OAuth 设置'),
    });
  });
  it('填了回调地址覆盖、无注册端点且未填 Client ID：指引给覆盖地址', async () => {
    const port = await freePort();
    setMcpOAuthClientConfigJson('dape', JSON.stringify({ clientId: '', scope: '', redirectUri: `http://127.0.0.1:${port}/callback`, authServerMetadataUrl: '' }));
    const failing = beginAuthorization({ mcpName: 'dape' });
    await expect(failing).rejects.toMatchObject({ code: 'registration_failed' });
    await expect(failing).rejects.toMatchObject({
      message: expect.stringContaining(`http://127.0.0.1:${port}/callback`),
    });
  });
});

describe('presets', () => {
  it('内置三项；loadPreset 命中预设，未知名返回 null', () => {
    expect(listPresets().map((p) => p.key)).toEqual(['github', 'google', 'notion']);
    expect(loadPreset('github')?.authorizationEndpoint)
      .toBe('https://github.com/login/oauth/authorize');
    expect(loadPreset('nope')).toBeNull();
  });

  it('返回值是拷贝：调用方篡改不污染模块常量', () => {
    const presets = listPresets();
    const first = presets[0];
    if (first) {
      first.input.displayName = '被篡改';
      first.input.extraAuthorizeParams = { owner: '被篡改' };
    }
    expect(loadPreset('github')?.displayName).toBe('GitHub');
    expect(loadPreset('github')?.extraAuthorizeParams).toEqual({});
  });
});

describe('disconnect / removeConnection', () => {
  it('disconnect 清密钥、置 revoked、绑定保留、事件触发', async () => {
    const id = await createConnection();
    getDb()
      .prepare(`INSERT INTO mcp_definitions (id, name, version, transport, command, args, oauth_connection_id)
                VALUES ('m1', 'gh', '1.0.0', 'streamable_http', '', '[]', ?)`)
      .run(id);
    const events: string[] = [];
    setOAuthChangeListener((cid, kind) => events.push(`${cid}:${kind}`));
    const result = await disconnect(id);
    expect(result.affectedMcpNames).toEqual(['gh']);
    expect(vault.get(`oauth.${id}.access_token`)).toBeUndefined();
    const [view] = listConnectionViews();
    expect(view?.status).toBe('revoked');
    const row = getDb().prepare('SELECT oauth_connection_id FROM mcp_definitions WHERE id = ?')
      .get('m1') as { oauth_connection_id: string };
    expect(row.oauth_connection_id).toBe(id);
    expect(events).toContain(`${id}:revoked`);
  });

  it('清密钥失败时 disconnect 报 keychain_unavailable，但状态已 revoked 且事件已发', async () => {
    const id = await createConnection();
    setKeychainImpl({
      setSecret: async (k, v) => { vault.set(k, v); },
      getSecret: async (k) => vault.get(k) ?? null,
      deleteSecret: async () => { throw new Error('no secret service'); },
    });
    const events: string[] = [];
    setOAuthChangeListener((cid, kind) => events.push(`${cid}:${kind}`));

    await expect(disconnect(id)).rejects.toMatchObject({ code: 'keychain_unavailable' });
    expect(getConnection(id)?.status).toBe('revoked');
    expect(events).toContain(`${id}:revoked`);
  });

  it('removeConnection 被引用时拒绝（no_connection）', async () => {
    const id = await createConnection();
    getDb()
      .prepare(`INSERT INTO mcp_definitions (id, name, version, transport, command, args, oauth_connection_id)
                VALUES ('m1', 'gh', '1.0.0', 'streamable_http', '', '[]', ?)`)
      .run(id);
    await expect(removeConnection(id)).rejects.toMatchObject({ code: 'no_connection' });
    expect(listConnectionViews()).toHaveLength(1);
  });

  it('removeConnection 无引用时彻底删除、清密钥并通知变更', async () => {
    const id = await createConnection();
    const events: string[] = [];
    setOAuthChangeListener((cid, kind) => events.push(`${cid}:${kind}`));
    expect(await removeConnection(id)).toEqual({ affectedMcpNames: [] });
    expect(listConnectionViews()).toHaveLength(0);
    expect(vault.get(`oauth.${id}.access_token`)).toBeUndefined();
    expect(events).toContain(`${id}:revoked`);
  });
});

describe('浏览器回调路径的失败推送与诊断收口', () => {
  it('回跳 error=invalid_scope：失败监听收到可执行的提示', async () => {
    const seen: OAuthFailure[] = [];
    const ids: string[] = [];
    setAuthorizationFailureListener((id, f) => { ids.push(id); seen.push(f); });
    const begin = await beginAuthorization({ mcpName: 'mcp' });
    const state = new URL(begin.authorizationUrl!).searchParams.get('state');
    await fetch(`${begin.redirectUri}?error=invalid_scope&state=${state}`);
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 3000 });
    // pendingId 是 renderer 的匹配键，传错就是「推送发了、界面不动」
    expect(ids[0]).toBe(begin.pendingId);
    expect(seen[0]).toMatchObject({ code: 'authorization_cancelled', detail: 'invalid_scope' });
    expect(seen[0]!.message).toContain('Scope');
  });
  it('等待超时：authorization_timeout', async () => {
    setOAuthServiceTestHooks({ loopbackTimeoutMs: 30 });
    const seen: OAuthFailure[] = [];
    setAuthorizationFailureListener((_id, f) => seen.push(f));
    await beginAuthorization({ mcpName: 'mcp' });   // 起 30ms 超时的回环服务器（begin 返回值本用例用不到）
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 3000 });
    expect(seen[0]).toMatchObject({ code: 'authorization_timeout' });
    expect(seen[0]!.message).toContain('请重新点授权');
  });
  it('换令牌被拒：token_exchange_failed，带服务端的错误描述', async () => {
    tokenStatus = 400; tokenError = { error: 'invalid_client', error_description: 'client unknown' };
    const seen: OAuthFailure[] = [];
    setAuthorizationFailureListener((_id, f) => seen.push(f));
    const begin = await beginAuthorization({ mcpName: 'mcp' });
    const state = new URL(begin.authorizationUrl!).searchParams.get('state');
    await fetch(`${begin.redirectUri}?code=a&state=${state}`);
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 3000 });
    // invalid_client 有提示表条目：message = <提示>（<服务端原文>）——服务端描述仍在其中
    expect(seen[0]).toMatchObject({ code: 'token_exchange_failed', detail: 'invalid_client' });
    // 终审 T3-55：提示本体也在列（此前只断言服务端原文，提示表失灵这里不红）
    expect(seen[0]!.message).toContain('请核对 Client ID 与 Client Secret');
    expect(seen[0]!.message).toContain('client unknown');
  });
  it('换令牌阶段回 access_denied：不套「授权页取消」的提示，保留服务端原文', async () => {
    tokenStatus = 400; tokenError = { error: 'access_denied', error_description: 'denied by policy' };
    const seen: OAuthFailure[] = [];
    setAuthorizationFailureListener((_id, f) => seen.push(f));
    const begin = await beginAuthorization({ mcpName: 'mcp' });
    const state = new URL(begin.authorizationUrl!).searchParams.get('state');
    await fetch(`${begin.redirectUri}?code=a&state=${state}`);
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 3000 });
    expect(seen[0]!.code).toBe('token_exchange_failed');
    expect(seen[0]!.message).toBe('denied by policy');
  });
  it('换令牌阶段回 invalid_scope：套 Scope 提示', async () => {
    tokenStatus = 400; tokenError = { error: 'invalid_scope', error_description: 'scope not granted' };
    const seen: OAuthFailure[] = [];
    setAuthorizationFailureListener((_id, f) => seen.push(f));
    const begin = await beginAuthorization({ mcpName: 'mcp' });
    const state = new URL(begin.authorizationUrl!).searchParams.get('state');
    await fetch(`${begin.redirectUri}?code=a&state=${state}`);
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 3000 });
    expect(seen[0]!.message).toContain('请在 Scope 里填写');
  });
  // 终审 T3-57：tokenStageHint 未导出（不为测试改生产导出面）——经
  // notifyBrowserPathFailure 的端到端用例覆盖提示表的分支与「取不到返回 null」：
  // invalid_client / invalid_scope 在上有用例，这里补 unauthorized_client（套提示）
  // 与 invalid_request（回跳阶段的提示码，换令牌阶段必须不套）+ 未知码（null）。
  it('换令牌阶段回 unauthorized_client：套客户端提示（与 invalid_client 同文）', async () => {
    tokenStatus = 400; tokenError = { error: 'unauthorized_client', error_description: 'client not allowed' };
    const seen: OAuthFailure[] = [];
    setAuthorizationFailureListener((_id, f) => seen.push(f));
    const begin = await beginAuthorization({ mcpName: 'mcp' });
    const state = new URL(begin.authorizationUrl!).searchParams.get('state');
    await fetch(`${begin.redirectUri}?code=a&state=${state}`);
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 3000 });
    expect(seen[0]).toMatchObject({ code: 'token_exchange_failed', detail: 'unauthorized_client' });
    expect(seen[0]!.message).toContain('请核对 Client ID 与 Client Secret');
    expect(seen[0]!.message).toContain('client not allowed');
  });
  it('换令牌阶段回 invalid_request：不套回跳阶段的提示，保留服务端原文', async () => {
    // invalid_request 在回跳阶段有提示（回调地址核对），换令牌阶段必须取不到——
    // 套过来就是「文不对题」：授权码已正常下发，失败不在授权页
    tokenStatus = 400; tokenError = { error: 'invalid_request', error_description: 'malformed token request' };
    const seen: OAuthFailure[] = [];
    setAuthorizationFailureListener((_id, f) => seen.push(f));
    const begin = await beginAuthorization({ mcpName: 'mcp' });
    const state = new URL(begin.authorizationUrl!).searchParams.get('state');
    await fetch(`${begin.redirectUri}?code=a&state=${state}`);
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 3000 });
    expect(seen[0]!.message).toBe('malformed token request');
    expect(seen[0]!.message).not.toContain('回调地址');
  });
  it('换令牌阶段回未知错误码：无提示，保留服务端原文', async () => {
    tokenStatus = 400; tokenError = { error: 'server_error', error_description: 'upstream exploded' };
    const seen: OAuthFailure[] = [];
    setAuthorizationFailureListener((_id, f) => seen.push(f));
    const begin = await beginAuthorization({ mcpName: 'mcp' });
    const state = new URL(begin.authorizationUrl!).searchParams.get('state');
    await fetch(`${begin.redirectUri}?code=a&state=${state}`);
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 3000 });
    expect(seen[0]!.message).toBe('upstream exploded');
  });
  it('用户取消、手动粘贴失败都不触发失败监听', async () => {
    const seen: OAuthFailure[] = [];
    setAuthorizationFailureListener((_id, f) => seen.push(f));
    const a = await beginAuthorization({ mcpName: 'mcp' });
    await cancelAuthorization(a.pendingId!);
    const b = await beginAuthorization({ mcpName: 'mcp' });
    tokenStatus = 400; tokenError = { error: 'invalid_grant' };
    const state = new URL(b.authorizationUrl!).searchParams.get('state');
    await expect(completeWithManualCallback({ pendingId: b.pendingId!, input: `${b.redirectUri}?code=a&state=${state}` })).rejects.toBeInstanceOf(OAuthFailure);
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toEqual([]);
  });
  it('复用的客户端失效：作废旧行的已登记地址，下次改走动态注册', async () => {
    // 同 Task 9 的复用夹具（旧连接 + p1）
    const p1 = await freePort();
    const old = insertConnection({ providerKey: 'k-old', displayName: 'dape', authorizationEndpoint: `${base}/authorize`, tokenEndpoint: `${base}/token`, issuer: base, resource: `${base}/mcp`, clientId: 'dcr-old', status: 'needs_reauth', source: 'mcp', registeredRedirectUri: `http://127.0.0.1:${p1}/callback` });
    const seen: OAuthFailure[] = [];
    setAuthorizationFailureListener((_id, f) => seen.push(f));
    const begin = await beginAuthorization({ mcpName: 'mcp' });
    const state = new URL(begin.authorizationUrl!).searchParams.get('state');
    await fetch(`${begin.redirectUri}?error=invalid_client&state=${state}`);
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 3000 });
    expect(seen[0]!.message).toContain('已改为重新注册');
    expect(getConnection(old.id)?.registeredRedirectUri).toBeNull();
  });
  it('删除 MCP 定义时清掉它的 client_secret', async () => {
    await saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientId: 'c', clientSecret: 'sec' });
    wireMcpOAuth();
    deleteMcpDefinitionRow('dape');
    await vi.waitFor(() => expect(vault.has('oauth.mcp.dape.client_secret')).toBe(false), { timeout: 3000 });
  });
  it('复用模式 + 换令牌回 invalid_client：给提示，但旧连接行的已登记地址不被作废', async () => {
    // 沿用文件里「复用已注册客户端」的夹具：先插一条 needs_reauth、registeredRedirectUri 指向 freePort() 的旧连接
    const p1 = await freePort();
    const old = insertConnection({ providerKey: 'k-tok-reuse', displayName: 'mcp', authorizationEndpoint: `${base}/authorize`, tokenEndpoint: `${base}/token`, issuer: base, resource: `${base}/mcp`, clientId: 'dcr-old', status: 'needs_reauth', source: 'mcp', registeredRedirectUri: `http://127.0.0.1:${p1}/callback` });
    tokenStatus = 400; tokenError = { error: 'invalid_client', error_description: 'Invalid client' };
    const seen: OAuthFailure[] = [];
    setAuthorizationFailureListener((_id, f) => seen.push(f));
    const begin = await beginAuthorization({ mcpName: 'mcp' });
    expect(begin.redirectUri).toBe(`http://127.0.0.1:${p1}/callback`); // 确认走的是复用
    const state = new URL(begin.authorizationUrl!).searchParams.get('state');
    await fetch(`${begin.redirectUri}?code=a&state=${state}`);
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 3000 });
    expect(seen[0]!.message).toContain('请核对 Client ID 与 Client Secret');
    expect(getConnection(old.id)?.registeredRedirectUri).toBe(`http://127.0.0.1:${p1}/callback`); // 未作废
  });
  it('作废失效复用客户端时数据库写入抛错：仍然推送、仍然告警', async () => {
    // 沿用复用夹具；updateConnection 单次注入抛错——修复前这里会成为未处理 rejection
    const p1 = await freePort();
    const old = insertConnection({ providerKey: 'k-old', displayName: 'dape', authorizationEndpoint: `${base}/authorize`, tokenEndpoint: `${base}/token`, issuer: base, resource: `${base}/mcp`, clientId: 'dcr-old', status: 'needs_reauth', source: 'mcp', registeredRedirectUri: `http://127.0.0.1:${p1}/callback` });
    vi.mocked(updateConnection).mockImplementationOnce(() => { throw new Error('db down'); });
    const warnSpy = vi.spyOn(logger, 'warn');
    const seen: OAuthFailure[] = [];
    setAuthorizationFailureListener((_id, f) => seen.push(f));
    try {
      const begin = await beginAuthorization({ mcpName: 'mcp' });
      const state = new URL(begin.authorizationUrl!).searchParams.get('state');
      await fetch(`${begin.redirectUri}?error=invalid_client&state=${state}`);
      await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 3000 });
      expect(seen[0]!.message).toContain('已改为重新注册');
      expect(warnSpy.mock.calls.some(([msg]) => String(msg).includes('作废失效'))).toBe(true);
    } finally {
      // 断言失败也要还原 spy，避免泄漏到后续用例
      warnSpy.mockRestore();
    }
    expect(getConnection(old.id)?.registeredRedirectUri).toBe(`http://127.0.0.1:${p1}/callback`); // 写入失败，行未动
  });
  it('动态注册网络失败：原因进轨迹', async () => {
    registrationEndpointOverride = 'http://127.0.0.1:1/register';   // 已关闭端口
    const failing = beginAuthorization({ mcpName: 'mcp' });
    await expect(failing).rejects.toMatchObject({ code: 'registration_failed' });
    await expect(failing).rejects.toMatchObject({ message: expect.stringContaining('动态客户端注册请求失败') });
    // 网络失败的原因（原错误 detail）补记成 step「动态注册」的轨迹条目，
    // 不被轨迹单行覆盖——「动态注册 → 」的条目形态只有补记这一条会出现
    await expect(failing).rejects.toMatchObject({ message: expect.stringContaining('「动态注册 →') });
  });
});
