// electron/tests/browser/browser-notice-listener.test.ts
//
// 浏览器通知漏斗的托盘监听口（spec 2026-12-29-system-tray §5.2.1 #5 / §5.2.3）：
// pushNotice 内、webContents.send 之后发射；**所有 kind 都通知**（信任卡 / 释放卡
// 与死信 toast 一视同仁），过滤留给订阅方（tray-signals，Task 5）。模块自身是纯
// 接线（依赖注入、零 electron import）——不需要库与 electron 桩。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  createBrowserPushHooks,
  addBrowserNoticeListener,
  __clearBrowserNoticeListenersForTest,
  type WebContentsLike,
  type BrowserNotice,
} from '../../src/main/browser/ipc';

function mkWebContents(): { wc: WebContentsLike; send: ReturnType<typeof vi.fn> } {
  const send = vi.fn();
  return { wc: { send }, send };
}

beforeEach(() => {
  __clearBrowserNoticeListenersForTest();
});

describe('addBrowserNoticeListener（spec §5.2.1 #5）', () => {
  it('pushNotice 任意 kind 都送到监听器，且 webContents.send 照常被调', () => {
    const { wc, send } = mkWebContents();
    const hooks = createBrowserPushHooks(wc);
    const listener = vi.fn();
    addBrowserNoticeListener(listener);
    // 信任卡（无 durationMs）与死信 toast（带 durationMs）都通知——过滤留给订阅方
    hooks.pushNotice('trust-request', '要打开 example.com', 'ws1');
    hooks.pushNotice('crash-reloaded', '页面渲染进程崩溃，已自动重载', 'ws1', 500);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener.mock.calls[0]![0]).toEqual({
      kind: 'trust-request',
      text: '要打开 example.com',
      workspaceId: 'ws1',
    });
    expect(listener.mock.calls[1]![0]).toEqual({
      kind: 'crash-reloaded',
      text: '页面渲染进程崩溃，已自动重载',
      workspaceId: 'ws1',
      durationMs: 500,
    });
    expect(send).toHaveBeenCalledTimes(2); // renderer 通知面照常
    // 监听器收到的是同一份载荷（与广播对象一致——durationMs 省略键同形）
    const broadcast = send.mock.calls[0]![1] as BrowserNotice;
    expect(listener.mock.calls[0]![0]).toEqual(broadcast);
  });

  it('退订后不再收到', () => {
    const { wc } = mkWebContents();
    const hooks = createBrowserPushHooks(wc);
    const listener = vi.fn();
    const unsub = addBrowserNoticeListener(listener);
    hooks.pushNotice('trust-request', '第一次', 'ws1');
    expect(listener).toHaveBeenCalledTimes(1);
    unsub();
    hooks.pushNotice('trust-request', '第二次', 'ws1');
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
