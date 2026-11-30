// electron/tests/oauth/mcp-settings.test.ts
//
// MCP OAuth 设置块编排读写回归锁：库 JSON 整体替换 + secret 三态 + 校验失败不落库 +
// 未注册守卫 + 清除幂等。DB + vault 样板照抄 tests/oauth/store.test.ts。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMigrations, closeDb } from '../../src/main/storage/db';
import { setKeychainImpl, __resetKeychainImplForTest } from '../../src/main/storage/keychain';
import { registerMcpDefinition, getMcpOAuthClientConfigJson } from '../../src/main/mcp/host-manager';
import {
  saveMcpOAuthClientConfig,
  loadMcpOAuthClientConfigView,
  readMcpOAuthClientConfig,
  clearMcpOAuthClientSecret,
  getMcpOAuthClientSecret,
} from '../../src/main/oauth/mcp-settings';
import { EMPTY_MCP_OAUTH_CLIENT_CONFIG } from '../../src/main/oauth/mcp-client-config';

const tmpRoot = path.join(os.tmpdir(), `ap-mcp-oauth-settings-${Date.now()}-${process.pid}`);
const vault = new Map<string, string>();

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  // 注册一条远程 MCP 供设置块读写（url 允许 http:// 开头，见 isAllowedRemoteUrl）
  registerMcpDefinition({
    id: 'mcp-dape',
    name: 'dape',
    version: '1.0.0',
    transport: 'streamable_http',
    command: '',
    args: [],
    url: 'http://127.0.0.1:9/mcp',
    source: 'custom',
  });
  vault.clear();
  setKeychainImpl({
    setSecret: async (k, v) => {
      vault.set(k, v);
    },
    getSecret: async (k) => vault.get(k) ?? null,
    deleteSecret: async (k) => {
      vault.delete(k);
    },
  });
});

afterEach(() => {
  __resetKeychainImplForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('mcp-settings：设置块编排读写', () => {
  it('保存即整体替换非密四项；secret 三态；读视图不带 secret', async () => {
    const v1 = await saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientId: 'c1', clientSecret: 's3cret' });
    expect(v1).toEqual({ clientId: 'c1', scope: '', redirectUri: '', authServerMetadataUrl: '', hasClientSecret: true });
    expect(JSON.stringify(await loadMcpOAuthClientConfigView('dape'))).not.toContain('s3cret');
    expect(vault.get('oauth.mcp.dape.client_secret')).toBe('s3cret');
    await saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientId: 'c2' });          // undefined = 保留
    expect(vault.get('oauth.mcp.dape.client_secret')).toBe('s3cret');
    await saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientId: 'c2', clientSecret: null });     // null = 清除 secret；四个字段原样回传，不被扰动
    expect(vault.has('oauth.mcp.dape.client_secret')).toBe(false);
    expect(readMcpOAuthClientConfig('dape').clientId).toBe('c2');
    await saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientId: 'c3', scope: 's1', redirectUri: 'http://127.0.0.1:8484/callback', authServerMetadataUrl: '' });
    expect(readMcpOAuthClientConfig('dape')).toEqual({ clientId: 'c3', scope: 's1', redirectUri: 'http://127.0.0.1:8484/callback', authServerMetadataUrl: '' });
    // 全空（除 clientId）保存 = 把其余字段替换回空串——区分「整体替换」与「按字段合并」
    await saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientId: 'c4' });
    expect(readMcpOAuthClientConfig('dape')).toEqual({ clientId: 'c4', scope: '', redirectUri: '', authServerMetadataUrl: '' });
  });
  it('校验失败不落库、不碰密钥环；未注册的 MCP 抛错；清除 secret 幂等', async () => {
    await expect(saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, redirectUri: 'http://evil.com/x', clientSecret: 'x' })).rejects.toMatchObject({ code: 'invalid_oauth_config' });
    expect(getMcpOAuthClientConfigJson('dape')).toBeNull();
    expect(vault.size).toBe(0);
    await expect(loadMcpOAuthClientConfigView('ghost')).rejects.toThrow(/MCP ghost 未注册/);
    await clearMcpOAuthClientSecret('ghost');
  });
  it('密钥环写入失败：设置回滚到保存前的值', async () => {
    await saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientId: 'c1' });
    setKeychainImpl({
      setSecret: async () => {
        throw new Error('kdown');
      },
      getSecret: async (k) => vault.get(k) ?? null,
      deleteSecret: async (k) => {
        vault.delete(k);
      },
    });
    try {
      await expect(saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientId: 'c2', clientSecret: 's' })).rejects.toMatchObject({ code: 'keychain_unavailable' });
      expect(readMcpOAuthClientConfig('dape').clientId).toBe('c1');
      expect(vault.get('oauth.mcp.dape.client_secret')).toBeUndefined();
    } finally {
      // 换回正常 vault 实现，不污染后面的用例
      setKeychainImpl({
        setSecret: async (k, v) => {
          vault.set(k, v);
        },
        getSecret: async (k) => vault.get(k) ?? null,
        deleteSecret: async (k) => {
          vault.delete(k);
        },
      });
    }
  });
  it('密钥环读取失败（保留现值）：库未动', async () => {
    await saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientId: 'c1' });
    const before = getMcpOAuthClientConfigJson('dape');
    setKeychainImpl({
      setSecret: async (k, v) => {
        vault.set(k, v);
      },
      getSecret: async () => {
        throw new Error('kdown');
      },
      deleteSecret: async (k) => {
        vault.delete(k);
      },
    });
    try {
      await expect(saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientId: 'c2' })).rejects.toMatchObject({ code: 'keychain_unavailable' });
      expect(getMcpOAuthClientConfigJson('dape')).toBe(before);
    } finally {
      // 换回正常 vault 实现，不污染后面的用例
      setKeychainImpl({
        setSecret: async (k, v) => {
          vault.set(k, v);
        },
        getSecret: async (k) => vault.get(k) ?? null,
        deleteSecret: async (k) => {
          vault.delete(k);
        },
      });
    }
  });
  it('clientSecret 先 trim 再处理：尾随空白剥掉写入；纯空白视为清除', async () => {
    // 从网页复制带尾随换行的 secret：trim 后的值进密钥环
    const v1 = await saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientId: 'c1', clientSecret: '  sec\n' });
    expect(v1.hasClientSecret).toBe(true);
    expect(vault.get('oauth.mcp.dape.client_secret')).toBe('sec');
    // 纯空白 = 清除（删除密钥环里的键）
    const v2 = await saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientId: 'c1', clientSecret: '   ' });
    expect(v2.hasClientSecret).toBe(false);
    expect(vault.has('oauth.mcp.dape.client_secret')).toBe(false);
  });
  it('getMcpOAuthClientSecret 密钥环读取失败 → keychain_unavailable（注册策略层不再拿到裸 Error）', async () => {
    setKeychainImpl({
      setSecret: async (k, v) => {
        vault.set(k, v);
      },
      getSecret: async () => {
        throw new Error('kdown');
      },
      deleteSecret: async (k) => {
        vault.delete(k);
      },
    });
    await expect(getMcpOAuthClientSecret('dape')).rejects.toMatchObject({ code: 'keychain_unavailable' });
  });
});
