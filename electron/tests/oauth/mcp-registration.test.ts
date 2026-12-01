// electron/tests/oauth/mcp-registration.test.ts
//
// 注册策略三级（预注册 → 复用已注册 → 动态注册）回归锁：
// 纯函数（默认回调地址 / 端口占用文案）与预注册分支不需要 DB；
// 复用分支依赖 oauth_connections 表与密钥环（内存 vault）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMigrations, closeDb } from '../../src/main/storage/db';
import { setKeychainImpl, __resetKeychainImplForTest } from '../../src/main/storage/keychain';
import { insertConnection } from '../../src/main/oauth/store';
import {
  defaultMcpCallbackAddress,
  effectiveCallbackUri,
  portInUseMessage,
  planMcpClientRegistration,
} from '../../src/main/oauth/mcp-registration';
import { EMPTY_MCP_OAUTH_CLIENT_CONFIG } from '../../src/main/oauth/mcp-client-config';
import type { OAuthTrace } from '../../src/main/oauth/types';

const tmpRoot = path.join(os.tmpdir(), `ap-oauth-mcp-registration-${Date.now()}-${process.pid}`);
const vault = new Map<string, string>();

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  vault.clear();
  setKeychainImpl({
    setSecret: async (k, v) => { vault.set(k, v); },
    getSecret: async (k) => vault.get(k) ?? null,
    deleteSecret: async (k) => { vault.delete(k); },
  });
});

afterEach(() => {
  __resetKeychainImplForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('注册策略三级', () => {
  it('默认回调地址与端口占用文案', () => {
    expect(defaultMcpCallbackAddress()).toEqual({ host: '127.0.0.1', port: 48484, path: '/callback' });
    expect(portInUseMessage(48484, false, 'preregistered')).toContain('被其他程序占用');
    expect(portInUseMessage(48484, true, 'preregistered')).toContain('本应用另一个授权正在进行');
    expect(portInUseMessage(48484, false, 'preregistered')).toContain('回调地址覆盖');
    expect(portInUseMessage(8484, false, 'manual')).not.toContain('回调地址覆盖');
  });
  it('effectiveCallbackUri：覆盖归一优先，缺省 / 拆不出 → 默认地址', () => {
    expect(effectiveCallbackUri({ redirectUri: '' })).toBe('http://127.0.0.1:48484/callback');
    expect(effectiveCallbackUri({ redirectUri: 'http://LOCALHOST:8484/OAuth/Call Back' })).toBe('http://localhost:8484/OAuth/Call%20Back');
    expect(effectiveCallbackUri({ redirectUri: 'https://example.com/cb' })).toBe('http://127.0.0.1:48484/callback');
  });
  it('预注册：clientId 非空即用；有 secret 走 client_secret_post；覆盖地址被拆成 host/port/path', async () => {
    vault.set('oauth.mcp.dape.client_secret', 'sec');
    const plan = await planMcpClientRegistration({ mcpName: 'dape', settings: { clientId: 'momo-studio', scope: '', redirectUri: 'http://localhost:8484/oauth/callback', authServerMetadataUrl: '' }, issuer: 'https://as', resource: 'https://rs/mcp', trace: [] });
    expect(plan).toMatchObject({ mode: 'preregistered', clientId: 'momo-studio', clientSecret: 'sec', clientAuthMethod: 'client_secret_post', callback: { host: 'localhost', port: 8484, path: '/oauth/callback' } });
  });
  it('预注册：覆盖地址为空 → 默认回调地址（48484）', async () => {
    const plan = await planMcpClientRegistration({ mcpName: 'dape', settings: { clientId: 'momo-studio', scope: '', redirectUri: '', authServerMetadataUrl: '' }, issuer: 'https://as', resource: 'https://rs/mcp', trace: [] });
    expect(plan.mode).toBe('preregistered');
    expect(plan.callback).toEqual({ host: '127.0.0.1', port: 48484, path: '/callback' });
  });
  it('预注册：覆盖地址拆不出（库里坏值绕过校验）→ 退默认并在轨迹里说明', async () => {
    const trace: OAuthTrace = [];
    const plan = await planMcpClientRegistration({ mcpName: 'dape', settings: { clientId: 'momo-studio', scope: '', redirectUri: 'https://example.com/cb', authServerMetadataUrl: '' }, issuer: 'https://as', resource: 'https://rs/mcp', trace });
    expect(plan.mode).toBe('preregistered');
    expect(plan.callback).toEqual({ host: '127.0.0.1', port: 48484, path: '/callback' });
    expect(trace.some((e) => e.step === '注册策略' && e.result.includes('不是合法的回环地址'))).toBe(true);
  });
  it('复用：取旧连接的客户端与已登记回调地址，secret 从旧连接的键取；端口被占不在这一层处理', async () => {
    const old = insertConnection({ providerKey: 'k', displayName: 'd', authorizationEndpoint: 'https://as/a', tokenEndpoint: 'https://as/t', issuer: 'https://as', resource: 'https://rs/mcp', clientId: 'dcr-9', clientAuthMethod: 'client_secret_basic', status: 'needs_reauth', source: 'mcp', registeredRedirectUri: 'http://127.0.0.1:40009/callback' });
    vault.set(`oauth.${old.id}.client_secret`, 'dcr-secret');
    const plan = await planMcpClientRegistration({ mcpName: 'dape', settings: EMPTY_MCP_OAUTH_CLIENT_CONFIG, issuer: 'https://as', resource: 'https://rs/mcp', trace: [] });
    expect(plan).toMatchObject({ mode: 'reused', clientId: 'dcr-9', clientSecret: 'dcr-secret', clientAuthMethod: 'client_secret_basic', reusedConnectionId: old.id, callback: { port: 40009 } });
  });
  it('已登记地址解析不出（非回环）→ 动态注册', async () => {
    insertConnection({ providerKey: 'k2', displayName: 'd', authorizationEndpoint: 'https://as/a', tokenEndpoint: 'https://as/t', issuer: 'https://as', resource: 'https://rs/mcp', clientId: 'dcr-x', status: 'needs_reauth', source: 'mcp', registeredRedirectUri: 'http://example.com/cb' });
    const trace: OAuthTrace = [];
    const plan = await planMcpClientRegistration({ mcpName: 'x', settings: EMPTY_MCP_OAUTH_CLIENT_CONFIG, issuer: 'https://as', resource: 'https://rs/mcp', trace });
    expect(plan.mode).toBe('dynamic');
    expect(plan.callback).toEqual({ host: '127.0.0.1', port: null, path: '/callback' });
    expect(trace.some((e) => e.step === '注册策略' && e.result.includes('解析不出'))).toBe(true);
  });
  it('issuer 为 null：跳过复用直接动态，轨迹里有说明', async () => {
    insertConnection({ providerKey: 'k-null', displayName: 'd', authorizationEndpoint: 'https://as/a', tokenEndpoint: 'https://as/t', issuer: 'https://as', resource: 'https://rs/mcp', clientId: 'dcr-8', status: 'needs_reauth', source: 'mcp', registeredRedirectUri: 'http://127.0.0.1:40010/callback' });
    const trace: OAuthTrace = [];
    const plan = await planMcpClientRegistration({ mcpName: 'x', settings: EMPTY_MCP_OAUTH_CLIENT_CONFIG, issuer: null, resource: 'https://rs/mcp', trace });
    expect(plan.mode).toBe('dynamic');
    expect(trace.some((e) => e.step === '注册策略' && e.result === '元数据无 issuer，不复用已注册客户端')).toBe(true);
  });
  it('只有预注册连接可复用时：Client ID 已清空 → 不复用，落到动态注册并记轨迹', async () => {
    const old = insertConnection({ providerKey: 'k', displayName: 'd', authorizationEndpoint: 'https://as/a', tokenEndpoint: 'https://as/t', issuer: 'https://as', resource: 'https://rs/mcp', clientId: 'pre-1', status: 'needs_reauth', source: 'mcp', registeredRedirectUri: 'http://127.0.0.1:40012/callback', clientOrigin: 'preregistered' });
    const trace: OAuthTrace = [];
    const plan = await planMcpClientRegistration({ mcpName: 'x', settings: EMPTY_MCP_OAUTH_CLIENT_CONFIG, issuer: 'https://as', resource: 'https://rs/mcp', trace });
    expect(plan.mode).toBe('dynamic');
    expect(trace.some((e) => e.step === '注册策略' && e.result.includes('预注册来源的连接不参与复用'))).toBe(true);
    expect(old.id).toBeTruthy();
  });
  it('无可复用 → 动态注册（系统分配端口）', async () => {
    expect((await planMcpClientRegistration({ mcpName: 'x', settings: EMPTY_MCP_OAUTH_CLIENT_CONFIG, issuer: 'https://as', resource: 'https://rs/none', trace: [] })).mode).toBe('dynamic');
  });
  it('契约：回调地址覆盖里的主机与路径经 WHATWG 规范化后才是回环服务器的比对路径', async () => {
    // 大小写与空格：回环服务器逐字比对 pathname，这里锁住「传下去的是规范化形态」
    const plan = await planMcpClientRegistration({ mcpName: 'dape', settings: { clientId: 'momo-studio', scope: '', redirectUri: 'http://LOCALHOST:8484/OAuth/Call Back', authServerMetadataUrl: '' }, issuer: 'https://as', resource: 'https://rs/mcp', trace: [] });
    expect(plan.callback).toEqual({ host: 'localhost', port: 8484, path: '/OAuth/Call%20Back' });
  });
});
