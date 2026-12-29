// electron/tests/agent/agent-op-confirm-listener.test.ts
//
// 扩权确认卡的托盘监听口（spec 2026-12-29-system-tray §5.2.1 #3 / §5.2.3）：
// 只在卡确实弹出（winCount > 0 且登记进 pending）之后发射——无可用窗口被立即
// 拒绝的路径不通知。electron 桩注入方式沿用 resource-op-confirm.test.ts
//（vi.mock 拦不到 electron-access 内部的 raw require → __setElectronApisForTest）。
import { describe, it, expect, vi, beforeEach, afterAll, beforeAll } from 'vitest';

const windows: Array<{ isDestroyed: () => boolean; webContents: { send: ReturnType<typeof vi.fn> } }> = [];
import { __setElectronApisForTest } from '../../src/main/electron-access';

// 捕获 ipcMain.handle 注册的 listener（桩形状与既有文件一致；本文件不触 reply 通道）
const ipcMainHandleMock = vi.fn();

beforeAll(() => {
  __setElectronApisForTest({
    BrowserWindow: { getAllWindows: () => windows },
    ipcMain: { handle: ipcMainHandleMock },
  });
});
afterAll(() => { __setElectronApisForTest(null); });

import {
  requestAgentOpConfirm,
  __resolveForTest,
  __resetPendingForTest,
  addAgentOpConfirmListener,
  __clearAgentOpConfirmListenersForTest,
  type AgentOpConfirmPayload,
} from '../../src/main/agent/agent-op-confirm';

beforeEach(() => {
  windows.length = 0;
  __resetPendingForTest();
  __clearAgentOpConfirmListenersForTest();
});

const base = {
  workspaceId: 'ws',
  requester: { agentName: 'Momo', op: 'updateCapabilities', toolName: 'update_agent_capabilities' },
  diff: { target: { kind: 'member' as const, name: 'A' }, adds: [{ field: 'skills' as const, ref: 'weather' }], removes: [] },
};

describe('addAgentOpConfirmListener（spec §5.2.1 #3）', () => {
  it('有可用窗口 → 监听器收到 payload（requestId 与广播的一致）', async () => {
    windows.push({ isDestroyed: () => false, webContents: { send: vi.fn() } });
    const listener = vi.fn();
    addAgentOpConfirmListener(listener);
    const p = requestAgentOpConfirm(base, 'child-1');
    // 广播与监听器用的是同一个 payload（requestId 一致）
    const payload = windows[0]!.webContents.send.mock.calls[0]![1] as AgentOpConfirmPayload;
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]![0].requestId).toBe(payload.requestId);
    expect(listener.mock.calls[0]![0].requester).toEqual(payload.requester);
    // 卡在途：结算照常（监听口不改变主路径）
    await __resolveForTest(payload.requestId, true);
    await expect(p).resolves.toEqual({ allowed: true, reason: '' });
  });

  it('无可用窗口被立即拒绝 → 不通知', async () => {
    const listener = vi.fn();
    addAgentOpConfirmListener(listener);
    await expect(requestAgentOpConfirm(base, 'child-1')).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining('无可用窗口'),
    });
    expect(listener).not.toHaveBeenCalled(); // 卡没弹出，不通知
  });

  it('监听器抛错不改变 requestAgentOpConfirm 的返回', async () => {
    windows.push({ isDestroyed: () => false, webContents: { send: vi.fn() } });
    addAgentOpConfirmListener(() => {
      throw new Error('监听器坏了');
    });
    const good = vi.fn();
    addAgentOpConfirmListener(good);
    // emit 的异常被隔离——调用本身不抛，Promise 正常创建（实现漏 try/catch 时这里会变成 rejection，await 才红）
    const p = requestAgentOpConfirm(base, 'child-1');
    const payload = windows[0]!.webContents.send.mock.calls[0]![1] as AgentOpConfirmPayload;
    expect(good).toHaveBeenCalledTimes(1); // 坏监听器不拖累其它监听器
    // 结算路径照常：请求仍在 pending，可正常裁决
    await __resolveForTest(payload.requestId, true);
    await expect(p).resolves.toEqual({ allowed: true, reason: '' });
  });
});
