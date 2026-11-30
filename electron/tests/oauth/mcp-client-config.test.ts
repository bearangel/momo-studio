// electron/tests/oauth/mcp-client-config.test.ts
//
// MCP OAuth 设置块纯函数回归锁：trim 校验 / 回环回调地址解析 / 容错 JSON 读取 / 入参形状守卫。
// 纯函数层，不需要 DB 与密钥环。
import { describe, it, expect, vi } from 'vitest';
import { logger } from '../../src/main/logger';
import {
  EMPTY_MCP_OAUTH_CLIENT_CONFIG,
  isMcpOAuthClientConfigInput,
  parseLoopbackRedirectUri,
  parseMcpOAuthClientConfigJson,
  validateMcpOAuthClientConfig,
} from '../../src/main/oauth/mcp-client-config';

describe('mcp-client-config：设置块纯函数', () => {
  it('校验：trim、空串即未设置', () => {
    expect(validateMcpOAuthClientConfig({ clientId: '  momo-studio ', scope: ' a  b ', redirectUri: '', authServerMetadataUrl: '' }))
      .toEqual({ clientId: 'momo-studio', scope: 'a b', redirectUri: '', authServerMetadataUrl: '' });
    expect(() => validateMcpOAuthClientConfig({ ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientId: 'c'.repeat(513) })).toThrow(/clientId/);
    expect(validateMcpOAuthClientConfig({ ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientId: 'c'.repeat(512) }).clientId).toHaveLength(512);
  });
  it('校验：回调地址覆盖只接受回环地址', () => {
    for (const bad of ['https://127.0.0.1:8484/callback', 'http://evil.com:8484/callback', 'http://127.0.0.1/callback', 'http://127.0.0.1:8484/callback?x=1', 'http://127.0.0.1:8484/callback#f', 'http://u:p@127.0.0.1:8484/callback', '127.0.0.1:8484/callback']) {
      expect(() => validateMcpOAuthClientConfig({ ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, redirectUri: bad })).toThrow(/回调地址覆盖/);
    }
    expect(parseLoopbackRedirectUri('http://LOCALHOST:8484')).toEqual({ host: 'localhost', port: 8484, path: '/' });
    expect(parseLoopbackRedirectUri('http://127.0.0.1:8484/oauth/callback')).toEqual({ host: '127.0.0.1', port: 8484, path: '/oauth/callback' });
  });
  it('校验：元数据地址须 https 或回环 http；Scope 折叠空白、超长拒绝', () => {
    expect(() => validateMcpOAuthClientConfig({ ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, authServerMetadataUrl: 'http://example.com/meta' })).toThrow(/元数据地址/);
    expect(validateMcpOAuthClientConfig({ ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, scope: 'a   ' }).scope).toBe('a');
    expect(() => validateMcpOAuthClientConfig({ ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, scope: 'x'.repeat(1025) })).toThrow(/Scope/);
    expect(validateMcpOAuthClientConfig({ ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, authServerMetadataUrl: 'http://127.0.0.1:9/meta' }).authServerMetadataUrl).toBe('http://127.0.0.1:9/meta');
  });
  it('容错读取：NULL / 坏 JSON / 非对象 → 全空；缺键按空串；坏值各 warn 一条', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      expect(parseMcpOAuthClientConfigJson(null)).toEqual(EMPTY_MCP_OAUTH_CLIENT_CONFIG);
      expect(warnSpy).not.toHaveBeenCalled(); // NULL 是「未设置」，不是坏值，不 warn
      expect(parseMcpOAuthClientConfigJson('{oops')).toEqual(EMPTY_MCP_OAUTH_CLIENT_CONFIG);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(typeof warnSpy.mock.calls[0]?.[0]).toBe('string');
      expect(parseMcpOAuthClientConfigJson('[1]')).toEqual(EMPTY_MCP_OAUTH_CLIENT_CONFIG);
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(typeof warnSpy.mock.calls[1]?.[0]).toBe('string');
      expect(parseMcpOAuthClientConfigJson('{"clientId":"c"}')).toEqual({ clientId: 'c', scope: '', redirectUri: '', authServerMetadataUrl: '' });
      expect(warnSpy).toHaveBeenCalledTimes(2); // 合法 JSON 不触发告警
    } finally {
      warnSpy.mockRestore();
    }
  });
  it('入参守卫：非对象、字段类型错、clientSecret 类型错都拒绝', () => {
    expect(isMcpOAuthClientConfigInput(null)).toBe(false);
    expect(isMcpOAuthClientConfigInput({ clientId: 1 })).toBe(false);
    expect(isMcpOAuthClientConfigInput({ ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientSecret: 5 })).toBe(false);
    expect(isMcpOAuthClientConfigInput({ ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientSecret: null })).toBe(true);
  });
});
