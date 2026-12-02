// electron/tests/ipc/preload-oauth-channel-contract.test.ts
//
// 契约锁：oauth:* 通道在 main handler 与 preload 两侧必须一一对应。
// 与 preload-hub-channel-contract 同手法（源码文本机械比对，无需起 Electron）。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

function read(rel: string): string {
  return fs.readFileSync(path.join(__dirname, '../../..', rel), 'utf-8');
}

function extractChannels(source: string): string[] {
  const matches = source.match(/'oauth:[A-Za-z]+'/g) ?? [];
  return [...new Set(matches.map((m) => m.slice(1, -1)))].sort();
}

describe('oauth 通道契约', () => {
  it('main handler 与 preload 两侧通道集完全一致', () => {
    const main = extractChannels(read('electron/src/main/oauth/ipc.handlers.ts'));
    const preload = extractChannels(read('electron/src/preload/index.ts'));
    expect(main.length).toBeGreaterThan(0);
    expect(preload).toEqual(main);
  });

  it('renderer 类型面声明了 oauth 命名空间', () => {
    const types = read('renderer/src/ipc/types.d.ts');
    expect(types).toContain('OAuthApiSurface');
    expect(types).toContain('oauth: OAuthApiSurface');
  });

  it('设置读写的两个通道两侧都有，且 renderer 类型面声明了对应方法', () => {
    const main = extractChannels(read('electron/src/main/oauth/ipc.handlers.ts'));
    expect(main).toContain('oauth:getMcpClientConfig');
    expect(main).toContain('oauth:setMcpClientConfig');
    const types = read('renderer/src/ipc/types.d.ts');
    expect(types).toContain('getMcpClientConfig(mcpName: string): Promise<McpOAuthClientConfigView>');
    expect(types).toContain('setMcpClientConfig(mcpName: string, input: McpOAuthClientConfigInput): Promise<McpOAuthClientConfigView>');
    expect(types).toContain('interface McpOAuthClientConfigView extends McpOAuthClientConfig');
  });

  it('默认回调地址只读通道两侧都有，且 renderer 类型面声明了对应方法', () => {
    const main = extractChannels(read('electron/src/main/oauth/ipc.handlers.ts'));
    expect(main).toContain('oauth:getMcpOAuthDefaults');
    const preload = read('electron/src/preload/index.ts');
    expect(preload).toContain('oauth:getMcpOAuthDefaults');
    const types = read('renderer/src/ipc/types.d.ts');
    expect(types).toContain('getMcpOAuthDefaults(): Promise<McpOAuthDefaults>');
    expect(types).toContain('interface McpOAuthDefaults');
  });

  it('IPC 层注册了授权失败监听，且失败载荷带 detail', () => {
    const src = read('electron/src/main/oauth/ipc.handlers.ts');
    expect(src).toContain('setAuthorizationFailureListener(');
    expect((src.match(/toFailurePayload\(/g) ?? []).length).toBeGreaterThanOrEqual(3);   // 定义 + 失败监听 + 绑定失败两处使用
    expect(src).toContain('detail: failure.detail');
  });

  it('pendingMcpIntent 的清理覆盖完成、取消与失败三路', () => {
    const src = read('electron/src/main/oauth/ipc.handlers.ts');
    // 完成监听与 cancel 通道各一处；失败监听漏清会让 intent 条目随失败授权累积
    expect((src.match(/pendingMcpIntent\.delete\(/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });
});
