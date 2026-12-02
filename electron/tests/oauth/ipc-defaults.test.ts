// electron/tests/oauth/ipc-defaults.test.ts
//
// oauth:getMcpOAuthDefaults handler 回归锁：注册即暴露，调用返回默认回调地址
// http://127.0.0.1:48484/callback（与 defaultMcpCallbackAddress / DEFAULT_MCP_CALLBACK_PORT
// 同源——若端口常量被改，这里按字面量变红）。
// mock 边界（momo-test-rules）：只 mock electron 边界（ipcMain.handle 注册，hoisted Map
// 捕获，照 onboarding/ipc-handlers.test.ts 先例）；OAuth 模块真身，无 DB / 密钥环依赖。
import { describe, it, expect, vi } from 'vitest';

interface IpcHandler {
  (event: unknown, ...args: unknown[]): Promise<unknown> | unknown;
}

/** 用 hoisted 状态捕获 ipcMain.handle 注册的 handler 集合 */
const handlers = vi.hoisted(() => new Map<string, IpcHandler>());
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: IpcHandler): void => {
      handlers.set(channel, fn);
    },
  },
  BrowserWindow: { getAllWindows: () => [] },
}));

import { registerOAuthHandlers } from '../../src/main/oauth/ipc.handlers';

describe('oauth:getMcpOAuthDefaults', () => {
  it('注册即暴露；调用返回默认回调地址（零入参，只读）', () => {
    registerOAuthHandlers();
    const handler = handlers.get('oauth:getMcpOAuthDefaults');
    expect(handler).toBeDefined();
    expect(handler?.(undefined)).toEqual({ defaultCallbackUri: 'http://127.0.0.1:48484/callback' });
  });
});
