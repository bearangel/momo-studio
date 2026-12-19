// electron/tests/browser/manager.test.ts
//
// BrowserManager 编排语义测试——mock 收窄在 Electron 视图边界（ViewFactory / webContents
// 对象），policy 用真实实现（mock 仅替换 Electron 面，momo-test-rules）。mock 视图的事件
// 注册/触发参数序与真实 Electron 一致（console-message（Electron 33+）：单一 Event 对象
// { level: 'debug'|'info'|'warning'|'error', message, lineNumber, sourceId, frame }；
// render-process-gone: (event, details)；before-input-event: (event, input)）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ABOUT_BLANK, BrowserManager, DEFAULT_AGENT_WAIT_MS } from '../../src/main/browser/manager';
import type { ManagedView, ManagedWebContents, ViewFactory } from '../../src/main/browser/manager';
import { BrowserPolicy } from '../../src/main/browser/policy';
import {
  BrowserDomainBlockedError,
  BrowserFileAccessError,
  BrowserNavigationError,
  BrowserNoViewError,
  BrowserProtocolError,
  BrowserSelectorError,
  BrowserSnapshotError,
  BrowserTakenOverError,
  EvaluateDisabledError,
} from '../../src/main/browser/errors';
import type { BrowserState, WorkspaceBrowserSettings } from '../../src/main/browser/types';

// =================================================================================
// mock 视图（仿真 Electron webContents 事件面）
// =================================================================================

type Handler = (...args: unknown[]) => void;

interface MockView {
  view: ManagedView;
  handlers: Map<string, Handler>;
  inputEvents: Array<Record<string, unknown>>;
  emit: (ev: string, ...args: unknown[]) => void;
  /** 触发 window-open 收编 handler 并返回其结果（真实面：details 对象） */
  emitWindowOpen: (url: string) => unknown;
  setUrl: (u: string) => void;
  setTitle: (t: string) => void;
  readonly url: string;
}

function mkMockView(): MockView {
  const handlers = new Map<string, Handler>();
  let currentUrl = '';
  let currentTitle = '';
  const inputEvents: Array<Record<string, unknown>> = [];

  const webContents: ManagedWebContents = {
    loadURL: vi.fn(async (url: string) => {
      currentUrl = url;
    }),
    on: vi.fn((ev: string, fn: Handler) => {
      handlers.set(ev, fn);
    }),
    executeJavaScript: vi.fn(async () => null),
    sendInputEvent: vi.fn((e: unknown) => {
      if (typeof e === 'object' && e !== null) inputEvents.push(e as Record<string, unknown>);
    }),
    capturePage: vi.fn(async () => ({ toPNG: () => Buffer.from('fake-png') })),
    setWindowOpenHandler: vi.fn((fn: (details: { url: string }) => { action: 'deny' }) => {
      handlers.set('--window-open', fn as unknown as Handler);
    }),
    reload: vi.fn(),
    getURL: () => currentUrl,
    getTitle: () => currentTitle,
    debugger: {
      attach: vi.fn(),
      detach: vi.fn(),
      sendCommand: vi.fn(async () => ({ nodes: [] })),
    },
  };

  const view: ManagedView = {
    webContents,
    bounds: { setBounds: vi.fn() },
  };

  return {
    view,
    handlers,
    inputEvents,
    emit: (ev, ...args) => handlers.get(ev)?.(...args),
    emitWindowOpen: (url) => handlers.get('--window-open')?.({ url }),
    setUrl: (u) => {
      currentUrl = u;
    },
    setTitle: (t) => {
      currentTitle = t;
    },
    get url() {
      return currentUrl;
    },
  };
}

// =================================================================================
// mock ViewFactory
// =================================================================================

interface MockFactory extends ViewFactory {
  views: MockView[];
  /** 已被 destroy 的 view 集合（set 中以 view 对象为键） */
  destroyed: WeakSet<ManagedView>;
  /** create/destroy 以 Mock 面暴露（断言 .mock.calls / toHaveBeenCalled）——Mock 可调用，兼容 ViewFactory 签名 */
  create: Mock;
  destroy: Mock;
  clearData: Mock;
}

function mkFactory(createView: () => MockView = () => mkMockView()): MockFactory {
  const views: MockView[] = [];
  const destroyed = new WeakSet<ManagedView>();
  return {
    views,
    destroyed,
    create: vi.fn((_wsId: string) => {
      const h = createView();
      views.push(h);
      return h.view;
    }),
    destroy: vi.fn((v: ManagedView) => {
      destroyed.add(v);
    }),
    clearData: vi.fn(async (_wsId: string) => undefined),
  };
}

// =================================================================================
// manager 构造助手
// =================================================================================

const baseSettings: WorkspaceBrowserSettings = {
  trust: 'always',
  evaluateEnabled: false,
  blacklist: ['evil.com'],
  whitelist: [],
};

interface Sut {
  manager: BrowserManager;
  factory: MockFactory;
  policy: BrowserPolicy;
  pushState: Mock;
  pushNotice: Mock;
}

function mkManager(
  over: Partial<WorkspaceBrowserSettings> = {},
  opts?: {
    readAgentWaitMs?: (wsId: string) => number;
  },
): Sut {
  const factory = mkFactory();
  const policy = new BrowserPolicy(() => ({ ...baseSettings, ...over }), '/ws/root');
  const pushState = vi.fn();
  const pushNotice = vi.fn();
  const manager = new BrowserManager(factory, policy, { pushState, pushNotice }, {
    readAgentWaitMs: opts?.readAgentWaitMs,
  });
  return { manager, factory, policy, pushState, pushNotice };
}

function lastState(pushState: Mock): BrowserState | undefined {
  const last = pushState.mock.calls.at(-1);
  if (!last || !last[0]) return undefined;
  return last[0] as BrowserState;
}

// =================================================================================
// navigate
// =================================================================================

describe('navigate', () => {
  it('无视图时懒建首 tab；loadURL 后 pushState 携带 tabs/url/title', async () => {
    const { manager, factory, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    const res = await manager.navigate('ws1', 'http://localhost:5173/');
    expect(factory.create).toHaveBeenCalledTimes(1);
    const v0 = factory.views[0]!;
    expect(v0.view.webContents.loadURL).toHaveBeenCalledWith('http://localhost:5173/');
    expect(res).toEqual({ url: 'http://localhost:5173/', title: '' });
    const st = lastState(pushState);
    expect(st?.tabs).toEqual([{ index: 0, url: 'http://localhost:5173/', title: '', owner: 'user' }]);
    expect(st?.url).toBe('http://localhost:5173/');
    expect(st?.current).toBe(0);
    expect(st?.takeover).toBe('agent');
    expect(st?.workspaceId).toBe('ws1');
  });

  it('policy.assertUrl 被 spy 调用；越界 URL 抛错且不建视图', async () => {
    const { manager, factory, policy, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    // 清除 activate 触发的 pushState——本用例断言 navigate 失败路径不推 state
    pushState.mockClear();
    const spy = vi.spyOn(policy, 'assertUrl');
    await expect(manager.navigate('ws1', 'ftp://example.com/f')).rejects.toThrow(BrowserProtocolError);
    expect(spy).toHaveBeenCalledWith('ws1', 'ftp://example.com/f');
    expect(factory.create).not.toHaveBeenCalled();
    expect(pushState).not.toHaveBeenCalled();
  });

  it('已有视图时 navigate 复用当前 tab（不新建视图）', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    await manager.navigate('ws1', 'http://localhost:3000/');
    expect(factory.create).toHaveBeenCalledTimes(1);
    const v0 = factory.views[0]!;
    expect(v0.view.webContents.loadURL).toHaveBeenCalledTimes(2);
    expect(v0.view.webContents.loadURL).toHaveBeenNthCalledWith(2, 'http://localhost:3000/');
  });

  it('loadURL 失败 → BrowserNavigationError（description 透传）', async () => {
    const bad = mkMockView();
    (bad.view.webContents.loadURL as Mock).mockRejectedValue(new Error('ERR_CONNECTION_REFUSED'));
    const factory = mkFactory(() => bad);
    const policy = new BrowserPolicy(() => baseSettings, '/ws/root');
    const manager = new BrowserManager(factory, policy, { pushState: vi.fn(), pushNotice: vi.fn() });
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await expect(manager.navigate('ws1', 'http://localhost:9999/')).rejects.toThrow(BrowserNavigationError);
    await expect(manager.navigate('ws1', 'http://localhost:9999/')).rejects.toThrow(/ERR_CONNECTION_REFUSED/);
  });
});

// =================================================================================
// tabsAction
// =================================================================================

describe('tabsAction', () => {
  it('list 返回 TabInfo 快照，无副作用（不推 state）', async () => {
    const { manager, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const callsBefore = pushState.mock.calls.length;
    const tabs = await manager.tabsAction('ws1', 'list');
    expect(tabs).toEqual([{ index: 0, url: 'http://localhost:5173/', title: '', owner: 'user' }]);
    expect(pushState).toHaveBeenCalledTimes(callsBefore);
  });

  it('open（user 源）建视图，新 tab 成为 current；pushState 携带全部 tabs（agent 源 open 不动可见 tab——spec §6.2）', async () => {
    const { manager, factory, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const tabs = await manager.tabsAction('ws1', 'open', undefined, 'http://localhost:3000/', 'user');
    expect(factory.create).toHaveBeenCalledTimes(2);
    const st = lastState(pushState);
    expect(st?.tabs).toHaveLength(2);
    expect(st?.current).toBe(1);
    expect(st?.tabs[1]).toMatchObject({ index: 1, url: 'http://localhost:3000/' });
    expect(tabs.map((t) => t.url)).toEqual(['http://localhost:5173/', 'http://localhost:3000/']);
  });

  it('open 无 url → ABOUT_BLANK 初始页，不经 policy.assertUrl', async () => {
    const { manager, factory, policy, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const spy = vi.spyOn(policy, 'assertUrl');
    await manager.tabsAction('ws1', 'open');
    expect(spy).not.toHaveBeenCalled();
    const v1 = factory.views[1]!;
    expect(v1.view.webContents.loadURL).toHaveBeenCalledWith(ABOUT_BLANK);
    expect(lastState(pushState)?.tabs[1]).toMatchObject({ url: 'about:blank' });
  });

  // ---- F1 review fix：open 携带 url 必须过 policy.assertUrl（与 navigate 同口径）----
  // 此前 url 裸传 openTabInternal 绕过策略——agent 可经 browser_tabs {action:'open'}
  // 加载 file:///Users/x/.ssh/id_rsa 等任意本地文件，再经 browser_snapshot 读出全文。

  it('open 携带 url → assertUrl 被调用；黑名单域名 → 抛错且不建视图不推 state', async () => {
    const { manager, factory, policy, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    pushState.mockClear();
    const createdBefore = factory.create.mock.calls.length;
    const spy = vi.spyOn(policy, 'assertUrl');
    await expect(
      manager.tabsAction('ws1', 'open', undefined, 'http://evil.com/x'),
    ).rejects.toThrow(BrowserDomainBlockedError);
    expect(spy).toHaveBeenCalledWith('ws1', 'http://evil.com/x');
    // 策略失败零副作用：不建视图、不推 state（与 navigate 失败路径同口径）
    expect(factory.create).toHaveBeenCalledTimes(createdBefore);
    expect(pushState).not.toHaveBeenCalled();
  });

  it('open 携带 workspace 外 file:// → BrowserFileAccessError（F1 攻击链：本地任意文件读取）', async () => {
    const { manager, factory } = mkManager();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'f1-open-ws-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'f1-outside-'));
    try {
      const secret = path.join(outside, 'id_rsa');
      fs.writeFileSync(secret, 'TOP SECRET');
      manager.onWorkspaceActivated('ws1', root);
      await manager.navigate('ws1', 'http://localhost:5173/');
      const createdBefore = factory.create.mock.calls.length;
      await expect(
        manager.tabsAction('ws1', 'open', undefined, pathToFileURL(secret).href),
      ).rejects.toThrow(BrowserFileAccessError);
      expect(factory.create).toHaveBeenCalledTimes(createdBefore);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('open 携带 workspace 内 file:// → 放行并载入归一化 URL（不误伤）', async () => {
    const { manager, factory } = mkManager();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'f1-open-ok-'));
    try {
      const page = path.join(root, 'index.html');
      fs.writeFileSync(page, '<html></html>');
      manager.onWorkspaceActivated('ws1', root);
      await manager.navigate('ws1', 'http://localhost:5173/');
      const tabs = await manager.tabsAction('ws1', 'open', undefined, pathToFileURL(page).href);
      expect(tabs).toHaveLength(2);
      const v1 = factory.views[1]!;
      expect(v1.view.webContents.loadURL).toHaveBeenCalledWith(pathToFileURL(page).href);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('switch 只改 current 并 pushState；不动视图（不重建、不重载）', async () => {
    const { manager, factory, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    await manager.tabsAction('ws1', 'open', undefined, 'http://localhost:3000/', 'user');
    const before = factory.create.mock.calls.length;
    const v0 = factory.views[0]!;
    const v0LoadCount = (v0.view.webContents.loadURL as Mock).mock.calls.length;
    await manager.tabsAction('ws1', 'switch', 0, undefined, 'user');
    expect(factory.create).toHaveBeenCalledTimes(before);
    expect(v0.view.webContents.loadURL).toHaveBeenCalledTimes(v0LoadCount);
    expect(lastState(pushState)?.current).toBe(0);
  });

  it('close 当前唯一 tab → 等同 closeBrowser（销毁视图 + 清 stash + 空态）', async () => {
    const { manager, factory, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const v0 = factory.views[0]!;
    await manager.tabsAction('ws1', 'close');
    expect(factory.destroyed.has(v0.view)).toBe(true);
    const st = lastState(pushState);
    expect(st?.tabs).toEqual([]);
    expect(st?.current).toBe(0);
    // stash 已清：再 deactivate/activate 仍是空态（不重建视图）
    manager.onWorkspaceDeactivated('ws1');
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    expect(factory.create).toHaveBeenCalledTimes(1);
    expect(lastState(pushState)?.tabs).toEqual([]);
  });

  it('close 多 tab 中的非当前 → 销毁视图 + current 调整', async () => {
    const { manager, factory, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/'); // idx 0
    await manager.tabsAction('ws1', 'open', undefined, 'http://localhost:3000/'); // idx 1, current=1
    const v0 = factory.views[0]!;
    await manager.tabsAction('ws1', 'close', 0);
    expect(factory.destroyed.has(v0.view)).toBe(true);
    const st = lastState(pushState);
    expect(st?.tabs).toHaveLength(1);
    expect(st?.current).toBe(0);
  });

  it('index 越界（close / switch）→ RangeError，中文信息', async () => {
    const { manager } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    await expect(manager.tabsAction('ws1', 'close', 9)).rejects.toThrow(/越界|不存在/);
    await expect(manager.tabsAction('ws1', 'switch', 9)).rejects.toThrow(/越界|不存在/);
  });
});

// =================================================================================
// takeover 状态机
// =================================================================================

describe('takeover', () => {
  it('三入口收敛 userTakeover：显式按钮 / userNavigate / before-input-event → 均置 user', async () => {
    const { manager, factory, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const v0 = factory.views[0]!;

    // 入口 1：显式按钮（IPC 调用 manager.userTakeover）
    manager.userTakeover('ws1');
    expect(lastState(pushState)?.takeover).toBe('user');
    manager.releaseTakeover('ws1');
    expect(lastState(pushState)?.takeover).toBe('agent');

    // 入口 2：地址栏回车（userNavigate 隐式接管）
    await manager.userNavigate('ws1', 'http://localhost:3000/');
    expect(lastState(pushState)?.takeover).toBe('user');
    expect(v0.view.webContents.loadURL).toHaveBeenCalledWith('http://localhost:3000/');
    manager.releaseTakeover('ws1');
    expect(lastState(pushState)?.takeover).toBe('agent');

    // 入口 3：页内键盘输入（before-input-event: char 触发接管）
    v0.emit('before-input-event', undefined, { type: 'char', key: 'a' });
    expect(lastState(pushState)?.takeover).toBe('user');
  });

  it('user 态下 browser_* 工具立即抛 BrowserTakenOverError；release 后恢复（readAgentWaitMs=0 注入——立即抛仅存在于该形态）', async () => {
    const { manager } = mkManager({}, { readAgentWaitMs: () => 0 });
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    manager.userTakeover('ws1');
    await expect(manager.navigate('ws1', 'http://localhost:3000/')).rejects.toThrow(BrowserTakenOverError);
    await expect(manager.consoleMessages('ws1')).rejects.toThrow(BrowserTakenOverError);
    await expect(manager.evaluate('ws1', '1+1')).rejects.toThrow(BrowserTakenOverError);
    await expect(manager.tabsAction('ws1', 'open', undefined, 'http://localhost:4000/')).rejects.toThrow(BrowserTakenOverError);
    await expect(manager.closeBrowser('ws1')).rejects.toThrow(BrowserTakenOverError);
    manager.releaseTakeover('ws1');
    await expect(manager.navigate('ws1', 'http://localhost:3000/')).resolves.toBeTruthy();
  });

  // ---- G4 调用方甄别（review fix）：tabs 双方共用，user 源放行 / agent 源（缺省）拦截 ----

  it('user 态下 user 源 tabs 全动作放行（open/switch/close，含关唯一 tab）；同态缺省源 list 仍抛', async () => {
    const { manager, pushState } = mkManager({}, { readAgentWaitMs: () => 0 });
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/'); // 1 tab, current=0
    manager.userTakeover('ws1');
    // 缺省（agent）源——工具语义：user 态任一 browser_* 动作（含 list）抛 TakenOver
    await expect(manager.tabsAction('ws1', 'list')).rejects.toThrow(BrowserTakenOverError);

    // user 源：open 新 tab
    let tabs = await manager.tabsAction('ws1', 'open', undefined, 'http://localhost:3000/', 'user');
    expect(tabs.map((t) => t.url)).toEqual(['http://localhost:5173/', 'http://localhost:3000/']);
    // user 源：switch 回 idx 0
    tabs = await manager.tabsAction('ws1', 'switch', 0, undefined, 'user');
    expect(lastState(pushState)?.current).toBe(0);
    // user 源：close 非 current（idx 1）
    tabs = await manager.tabsAction('ws1', 'close', 1, undefined, 'user');
    expect(tabs).toHaveLength(1);
    // user 源：close 唯一 tab → 等同 closeBrowser（takeover 复位 agent，spec §7 全新仲裁）
    tabs = await manager.tabsAction('ws1', 'close', undefined, undefined, 'user');
    expect(tabs).toEqual([]);
    expect(manager.getState('ws1').takeover).toBe('agent');
    expect(manager.getState('ws1').tabs).toEqual([]);
  });

  it('user 态下 closeBrowser(user 源) 放行（tabs close 唯一 tab 的委托路径）', async () => {
    const { manager } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    manager.userTakeover('ws1');
    await manager.closeBrowser('ws1', 'user');
    expect(manager.getState('ws1').tabs).toEqual([]);
    expect(manager.getState('ws1').takeover).toBe('agent');
  });

  it('before-input-event 修饰键不触发接管（误触发防线）', async () => {
    const { manager, factory, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const v0 = factory.views[0]!;
    // 单独 Shift / Control 不计接管
    v0.emit('before-input-event', undefined, { type: 'keyDown', key: 'Shift' });
    expect(lastState(pushState)?.takeover).toBe('agent');
    v0.emit('before-input-event', undefined, { type: 'keyDown', key: 'Control' });
    expect(lastState(pushState)?.takeover).toBe('agent');
    // rawKeyDown 非主输入事件，不触发（Chromium auto-repeat 内部用）
    v0.emit('before-input-event', undefined, { type: 'rawKeyDown', key: 'a' });
    expect(lastState(pushState)?.takeover).toBe('agent');
    // 字符型输入触发
    v0.emit('before-input-event', undefined, { type: 'char', key: 'a' });
    expect(lastState(pushState)?.takeover).toBe('user');
  });

  it('agent 自身 sendInputEvent 期间 before-input-event 不翻转 takeover（自锁）', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const v0 = factory.views[0]!;
    // 仿真 sendInputEvent 在真实环境可能回流 before-input-event——压栈自锁
    (v0.view.webContents.sendInputEvent as Mock).mockImplementation((e: unknown) => {
      v0.inputEvents.push((typeof e === 'object' && e !== null ? e : {}) as Record<string, unknown>);
      if (typeof e === 'object' && e !== null && (e as Record<string, unknown>).type === 'keyDown') {
        v0.emit('before-input-event', undefined, { type: 'keyDown', key: String((e as Record<string, unknown>).keyCode) });
      }
    });
    await manager.pressKey('ws1', 'Enter');
    // 自锁守住：agent 动作期间回流的事件不计接管
    expect(manager.getState('ws1').takeover).toBe('agent');
  });

  it('userNavigate：策略越界 URL → 抛 BrowserProtocolError 且未接管', async () => {
    const { manager, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await expect(manager.userNavigate('ws1', 'javascript:alert(1)')).rejects.toThrow(BrowserProtocolError);
    expect(lastState(pushState)?.takeover).toBe('agent');
  });

  it('releaseTakeover 对非接管态 / 非活跃 workspace 幂等 no-op', async () => {
    const { manager } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    // agent 态释放 no-op
    manager.releaseTakeover('ws1');
    manager.releaseTakeover('ws1');
    // 不活跃 ws 释放 no-op
    manager.releaseTakeover('ws-none');
  });

  it('user 态下 closeBrowser 抛 BrowserTakenOverError（tool 一律被拦；readAgentWaitMs=0 注入）', async () => {
    const { manager } = mkManager({}, { readAgentWaitMs: () => 0 });
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    manager.userTakeover('ws1');
    await expect(manager.closeBrowser('ws1')).rejects.toThrow(BrowserTakenOverError);
  });
});

// =================================================================================
// workspace 切换
// =================================================================================

describe('workspace 切换', () => {
  it('activate 同步 policy file:// 根到激活 ws 目录（T10 动态根接线）', async () => {
    const { manager } = mkManager();
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-wsroot-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-wsroot-b-'));
    try {
      const fileA = path.join(rootA, 'a.html');
      fs.writeFileSync(fileA, 'a');
      manager.onWorkspaceActivated('ws1', rootA);
      // file:// 边界跟随 ws1 的目录：rootA 内放行
      await expect(manager.navigate('ws1', pathToFileURL(fileA).href)).resolves.toBeTruthy();
      // 切到 ws2（目录 rootB）后：rootA 内文件对当前活跃 ws 越界
      manager.onWorkspaceActivated('ws2', rootB);
      const { BrowserFileAccessError } = await import('../../src/main/browser/errors');
      await expect(manager.navigate('ws2', pathToFileURL(fileA).href)).rejects.toBeInstanceOf(
        BrowserFileAccessError,
      );
    } finally {
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });

  it('deactivate 销毁全部 view 并 stash {urls,current}；activate 按 stash 重建并恢复 current（重建不经策略）', async () => {
    const { manager, factory, policy, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/'); // idx 0
    await manager.tabsAction('ws1', 'open', undefined, 'http://localhost:3000/', 'user'); // current=1（user 源：新 tab 成为可见）
    const v0 = factory.views[0]!;
    const v1 = factory.views[1]!;
    expect(v0.view.webContents.loadURL).toHaveBeenCalledWith('http://localhost:5173/');
    expect(v1.view.webContents.loadURL).toHaveBeenCalledWith('http://localhost:3000/');
    manager.onWorkspaceDeactivated('ws1');
    expect(factory.destroy).toHaveBeenCalledTimes(2);
    expect(factory.destroyed.has(v0.view)).toBe(true);
    expect(factory.destroyed.has(v1.view)).toBe(true);
    const spy = vi.spyOn(policy, 'assertUrl');
    spy.mockClear();
    const createdBefore = factory.create.mock.calls.length;
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    expect(factory.create.mock.calls.length).toBe(createdBefore + 2);
    // 重建视图 loadURL 用 stash urls（火 forget）
    const v2 = factory.views[2]!;
    const v3 = factory.views[3]!;
    expect(v2.view.webContents.loadURL).toHaveBeenCalledWith('http://localhost:5173/');
    expect(v3.view.webContents.loadURL).toHaveBeenCalledWith('http://localhost:3000/');
    // 重建不重过 assertUrl（stash 是内部恢复，非 tool/用户输入）
    expect(spy).not.toHaveBeenCalled();
    const st = lastState(pushState);
    expect(st?.current).toBe(1);
    expect(st?.tabs.map((t) => t.url)).toEqual(['http://localhost:5173/', 'http://localhost:3000/']);
  });

  it('无 stash → activate 推送空态（无视图，地址栏引导）', () => {
    const { manager, factory, pushState } = mkManager();
    manager.onWorkspaceActivated('ws2', '/ws/ws2');
    expect(factory.create).not.toHaveBeenCalled();
    const st = lastState(pushState);
    expect(st?.workspaceId).toBe('ws2');
    expect(st?.tabs).toEqual([]);
    expect(st?.current).toBe(0);
    expect(st?.url).toBe('');
    expect(st?.title).toBe('');
  });

  it('切走后旧 workspace 的工具调用 → BrowserNoViewError（单活跃不变量）', async () => {
    const { manager } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    manager.onWorkspaceDeactivated('ws1');
    await expect(manager.navigate('ws1', 'http://localhost:3000/')).rejects.toThrow(BrowserNoViewError);
    await expect(manager.consoleMessages('ws1')).rejects.toThrow(BrowserNoViewError);
  });

  it('onWorkspaceDeactivated 对非活跃 ws 幂等 no-op', () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceDeactivated('ws-none');
    expect(factory.destroy).not.toHaveBeenCalled();
  });

  it('激活接管态 workspace 后 takeover 复位 agent（全新仲裁）', async () => {
    const { manager, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    manager.userTakeover('ws1');
    expect(lastState(pushState)?.takeover).toBe('user');
    manager.onWorkspaceDeactivated('ws1');
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    expect(lastState(pushState)?.takeover).toBe('agent');
    // 重激活按 stash 重建（v0=5173）
    expect(lastState(pushState)?.tabs.map((t) => t.url)).toEqual(['http://localhost:5173/']);
  });

  // ---- 折叠链路退役锁（spec 2026-09-15 §7.1/§7.4）：激活不投影落库折叠态 ----
  // opts 读取器字段已删（Task 7 终清）——本组锁「激活无折叠分支」的行为面。

  it('激活不投影落库折叠（折叠链路退役）→ 照常按 stash 重建 + 往返不丢 tab', async () => {
    const { manager, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    await manager.tabsAction('ws1', 'open', undefined, 'http://localhost:3000/', 'user'); // current=1（user 源：新 tab 成为可见）
    manager.onWorkspaceDeactivated('ws1');
    pushState.mockClear();

    // 激活照常重建（旧语义：激活即折叠、不建视图、推送 collapsed=true）
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    const st = lastState(pushState);
    expect(st?.tabs.map((t) => t.url)).toEqual(['http://localhost:5173/', 'http://localhost:3000/']);
    expect(st?.current).toBe(1);

    // 再切走再激活：stash 无折叠分支吞清单——往返不丢 tab
    manager.onWorkspaceDeactivated('ws1');
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    expect(lastState(pushState)?.tabs).toHaveLength(2);
  });

  it('切仓往返后 agent navigate → stash 恢复的视图照常复用（无折叠复活语义），归属随清单保留', async () => {
    const { manager, factory, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    await manager.tabsAction('ws1', 'open', undefined, 'http://localhost:3000/', 'user'); // current=1（user 源：新 tab 成为可见）
    manager.onWorkspaceDeactivated('ws1');
    manager.onWorkspaceActivated('ws1', '/ws/ws1'); // 按 stash 重建（2 视图，owners 还原归属）
    expect(lastState(pushState)?.tabs.map((t) => t.owner)).toEqual(['user', 'user']);

    const before = factory.create.mock.calls.length;
    await manager.navigate('ws1', 'http://localhost:8080/'); // owner 光标解析 → 复用 tab1
    expect(factory.create.mock.calls.length).toBe(before); // 不新建（旧语义：折叠复活重建 2 视图）
    const st = manager.getState('ws1');
    expect(st.tabs.map((t) => t.url)).toEqual(['http://localhost:5173/', 'http://localhost:8080/']);
    expect(st.current).toBe(1);
  });
});

// =================================================================================
// workspace 删除收尾（设计 2026-12-19-workspace-delete-teardown §5.2 ①-4）
// 切走（onWorkspaceDeactivated）是「留着等切回」；删除是「不再保留任何东西」——视图、stash、
// 分区数据一并清，被删的是活跃空间时先放行驻留等待中的 agent 工具调用。
// =================================================================================

describe('onWorkspaceDeleted（工作空间删除收尾）', () => {
  // 第一条用例要把 agent 工具调用 park 进驻留等待（fake clock 仿真，与 manager-agent-wait.test.ts
  // 同款）；其余用例不依赖计时器。describe 级统一开关，卸载时还原。
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('onWorkspaceDeleted：被删的是活跃空间 → 放行等待中的 agent、视图销毁、活跃态清空、不推送', async () => {
    const { manager, factory, pushState, pushNotice } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/'); // v0
    await manager.tabsAction('ws1', 'open', undefined, 'http://localhost:3000/', 'user'); // v1
    const v0 = factory.views[0]!;
    const v1 = factory.views[1]!;
    manager.userTakeover('ws1');
    const parked = manager.navigate('ws1', 'http://localhost:8080/'); // user 态 → park 驻留
    void parked.catch(() => {}); // 预挂兜底 handler——rejection 先于断言 attach 时防 unhandled rejection 噪音
    await vi.advanceTimersByTimeAsync(0);
    // 前置：确实 park 中（否则后面的「放行」断言空转）
    expect(pushNotice).toHaveBeenCalledWith('agent-waiting-release', expect.any(String), 'ws1', DEFAULT_AGENT_WAIT_MS);
    let settled = false;
    void parked.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    pushState.mockClear();
    await manager.onWorkspaceDeleted('ws1');
    await vi.advanceTimersByTimeAsync(0); // 让放行后的 gate 复查跑完

    // 放行：park 的 Promise 已 settle——不悬挂
    expect(settled).toBe(true);
    // 不 re-park：没有第二条等待通知（活跃态若晚一步才清空，被放行的调用会重新 park 成无人 settle 的死等）
    expect(pushNotice.mock.calls.filter((c) => c[0] === 'agent-waiting-release')).toHaveLength(1);
    // 放行后的收尾按失活语义：NoViewError（与 onWorkspaceDeactivated / disposeAll 同口径），不是超时拒绝
    await expect(parked).rejects.toBeInstanceOf(BrowserNoViewError);
    // 视图销毁
    expect(factory.destroy).toHaveBeenCalledTimes(2);
    expect(factory.destroyed.has(v0.view)).toBe(true);
    expect(factory.destroyed.has(v1.view)).toBe(true);
    // 活跃态清空
    expect(manager.getState('ws1')).toMatchObject({ workspaceId: 'ws1', tabs: [], current: 0, url: '', title: '' });
    // 不推送（等下一个空间激活时推）
    expect(pushState).not.toHaveBeenCalled();
    // 分区数据清理
    expect(factory.clearData).toHaveBeenCalledTimes(1);
    expect(factory.clearData).toHaveBeenCalledWith('ws1');
    // 删后不能再为该空间建视图：agent 源与用户源都落在失活判定上
    await expect(manager.navigate('ws1', 'http://localhost:8080/')).rejects.toThrow(BrowserNoViewError);
    await expect(manager.userNavigate('ws1', 'http://localhost:8080/')).rejects.toThrow(BrowserNoViewError);
    expect(factory.create).toHaveBeenCalledTimes(2);
    expect(pushState).not.toHaveBeenCalled();
  });

  it('onWorkspaceDeleted：非活跃空间 → 只丢 stash 并清分区数据，活跃空间不受影响', async () => {
    const { manager, factory, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    await manager.tabsAction('ws1', 'open', undefined, 'http://localhost:3000/', 'user');
    manager.onWorkspaceActivated('ws2', '/ws/ws2'); // 切走 → ws1 的 2 个 tab 进 stash、视图已销毁
    await manager.navigate('ws2', 'http://localhost:4000/'); // 活跃空间自己的 tab
    const vActive = factory.views[2]!;
    const destroyCount = factory.destroy.mock.calls.length; // = 2（ws1 切走时销毁）
    pushState.mockClear();

    await manager.onWorkspaceDeleted('ws1');

    // 只清被删空间的分区数据
    expect(factory.clearData).toHaveBeenCalledTimes(1);
    expect(factory.clearData).toHaveBeenCalledWith('ws1');
    // 活跃空间不受影响：视图没销毁、状态照旧、不推送
    expect(factory.destroy).toHaveBeenCalledTimes(destroyCount);
    expect(factory.destroyed.has(vActive.view)).toBe(false);
    expect(manager.getState('ws2')).toMatchObject({
      workspaceId: 'ws2',
      tabs: [{ url: 'http://localhost:4000/', owner: 'user' }],
    });
    expect(pushState).not.toHaveBeenCalled();
    // 活跃空间的工具调用照常落在它自己的视图上
    await manager.navigate('ws2', 'http://localhost:5000/');
    expect(manager.getState('ws2').tabs.map((t) => t.url)).toEqual(['http://localhost:5000/']);
    expect(factory.clearData).toHaveBeenCalledTimes(1);

    // 同 id 空间日后重建（极端情况）：再激活 ws1 不恢复旧标签
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    expect(manager.getState('ws1')).toMatchObject({ workspaceId: 'ws1', tabs: [] });
    expect(factory.create).toHaveBeenCalledTimes(3); // 没有为 ws1 重建视图
  });

  it('onWorkspaceDeleted：既不活跃也没有 stash 的空间 → 照常返回，分区数据清一次，不销毁视图、不推送', async () => {
    const { manager, factory, pushState } = mkManager();
    manager.onWorkspaceActivated('ws2', '/ws/ws2');
    await manager.navigate('ws2', 'http://localhost:4000/'); // 活跃空间有视图——「不受影响」才有牙
    const vActive = factory.views[0]!;
    pushState.mockClear();

    await expect(manager.onWorkspaceDeleted('ws-empty')).resolves.toBeUndefined();

    expect(factory.clearData).toHaveBeenCalledTimes(1);
    expect(factory.clearData).toHaveBeenCalledWith('ws-empty');
    expect(factory.destroy).not.toHaveBeenCalled();
    expect(factory.destroyed.has(vActive.view)).toBe(false);
    expect(manager.getState('ws2').tabs.map((t) => t.url)).toEqual(['http://localhost:4000/']);
    expect(pushState).not.toHaveBeenCalled();

    // 没有任何活跃空间时（删掉活跃空间之后、下一个空间激活之前）同样照常
    manager.disposeAll(); // 销毁 ws2 的视图——之后的删除收尾不得再销毁任何东西
    const destroyAfterDispose = factory.destroy.mock.calls.length;
    expect(destroyAfterDispose).toBe(1);
    await expect(manager.onWorkspaceDeleted('ws-empty-2')).resolves.toBeUndefined();
    expect(factory.clearData).toHaveBeenCalledTimes(2);
    expect(factory.clearData).toHaveBeenLastCalledWith('ws-empty-2');
    expect(factory.destroy).toHaveBeenCalledTimes(destroyAfterDispose);
  });

  it('onWorkspaceDeleted 后被删空间的目录不再是浏览器入口：目录内文件的 file:// 也不能导航、不建视图', async () => {
    // policy 的 file:// 边界根不随删除重置（与 onWorkspaceDeactivated 同口径，等下一个空间激活时
    // 重定标）。锁住它无害：唯一「先过策略门、再判活跃」的入口是 userNavigate——策略门放行后
    // 照样落在失活判定（NoViewError）上，视图建不起来。
    const { manager, factory } = mkManager();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-wsdel-root-'));
    try {
      const file = path.join(root, 'a.html');
      fs.writeFileSync(file, 'a');
      manager.onWorkspaceActivated('ws1', root);
      await expect(manager.navigate('ws1', pathToFileURL(file).href)).resolves.toBeTruthy(); // 前置：空间在时放行

      await manager.onWorkspaceDeleted('ws1');

      expect(fs.existsSync(file)).toBe(true); // 只清浏览器侧状态，磁盘目录保留
      await expect(manager.userNavigate('ws1', pathToFileURL(file).href)).rejects.toThrow(BrowserNoViewError);
      await expect(manager.navigate('ws1', pathToFileURL(file).href)).rejects.toThrow(BrowserNoViewError);
      expect(factory.create).toHaveBeenCalledTimes(1); // 只剩前置那一次
      expect(manager.getState('ws1').tabs).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// =================================================================================
// 硬化接线锁
// =================================================================================

describe('硬化接线：setWindowOpenHandler / render-process-gone / will-download', () => {
  it('每个新建 view 都注册 setWindowOpenHandler；handler 返回 {action:"deny"} 并触发 openTab 收编', async () => {
    const { manager, factory, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    await manager.tabsAction('ws1', 'open');
    for (const h of factory.views) {
      expect(h.view.webContents.setWindowOpenHandler).toHaveBeenCalledTimes(1);
    }
    const v0 = factory.views[0]!;
    const ret = v0.emitWindowOpen('https://good.com/x');
    expect(ret).toEqual({ action: 'deny' });
    const st = lastState(pushState);
    expect(st?.tabs).toHaveLength(3);
    expect(st?.current).toBe(2);
    expect(st?.tabs[2]).toMatchObject({ url: 'https://good.com/x' });
  });

  it('popup URL 命中策略 → 拒收编 + notice（防御纵深）', async () => {
    const { manager, factory, pushNotice } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const v0 = factory.views[0]!;
    const ret = v0.emitWindowOpen('http://evil.com/payload');
    expect(ret).toEqual({ action: 'deny' });
    expect(pushNotice).toHaveBeenCalledWith(
      'popup-blocked',
      expect.stringContaining('evil.com'),
      'ws1',
    );
    // 未收编：仍 1 tab
    expect(manager.getState('ws1').tabs).toHaveLength(1);
  });

  it('render-process-gone → reload() 被调 + notice 推送', async () => {
    const { manager, factory, pushNotice } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const v0 = factory.views[0]!;
    v0.emit('render-process-gone', undefined, { reason: 'oom', exitCode: 5 });
    expect(v0.view.webContents.reload).toHaveBeenCalledTimes(1);
    expect(pushNotice).toHaveBeenCalledWith(
      'crash-reloaded',
      '页面渲染进程崩溃，已自动重载',
      'ws1',
    );
  });

  // will-download 由 view-factory 真实现负责（Electron session 级事件，mock 收不到）；
  // view-factory 头注释契约文档化：factory.create 时对 partition session.on('will-download')
  // 注册 preventDefault + pushNotice('download-blocked', ...)；e2e（T11）兜底覆盖。
});

// =================================================================================
// console buffer
// =================================================================================

describe('console buffer 环形 50', () => {
  it('每 tab 独立环形：注入 60 条 → 保留后 50；首条为第 11 条；切 tab 不串', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    await manager.tabsAction('ws1', 'open');
    const v0 = factory.views[0]!;
    const v1 = factory.views[1]!;
    const levels = ['debug', 'info', 'warning', 'error'] as const;
    for (let i = 1; i <= 60; i++) {
      v0.emit('console-message', { level: levels[i % 4]!, message: `msg-${i}`, lineNumber: i, sourceId: 'src.js' });
    }
    v1.emit('console-message', { level: 'info', message: 'other-tab-line', lineNumber: 1, sourceId: '' });
    await manager.tabsAction('ws1', 'switch', 0);
    const msgs = await manager.consoleMessages('ws1');
    expect(msgs).toHaveLength(50);
    expect(msgs[0]).toContain('msg-11');
    expect(msgs[49]).toContain('msg-60');
    expect(msgs.join('\n')).not.toContain('msg-10');
    expect(msgs[0]).toMatch(/^\[/); // 级别前缀 [debug/info/warning/error]
    await manager.tabsAction('ws1', 'switch', 1);
    const m1 = await manager.consoleMessages('ws1');
    expect(m1).toHaveLength(1);
    expect(m1[0]).toContain('other-tab-line');
  });

  it('close tab 后其 console buffer 随 serial 键释放（不漂移）', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    await manager.tabsAction('ws1', 'open');
    const v0 = factory.views[0]!;
    const v1 = factory.views[1]!;
    v0.emit('console-message', { level: 'info', message: 'tab0-only', lineNumber: 1, sourceId: '' });
    v1.emit('console-message', { level: 'info', message: 'tab1-only', lineNumber: 1, sourceId: '' });
    // 关闭 tab0，tab1 仍有独立缓冲（serial 键控，无数组索引漂移）
    await manager.tabsAction('ws1', 'close', 0);
    const m = await manager.consoleMessages('ws1');
    expect(m).toEqual([expect.stringContaining('tab1-only')]);
    expect(m.join('\n')).not.toContain('tab0-only');
  });

  it('错误路径：level 缺失/非字符串 → 兜底 [log]；message 非字符串 → 空串（Electron 33+ 事件形态防御）', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const v0 = factory.views[0]!;
    v0.emit('console-message', { message: 'no-level', lineNumber: 1, sourceId: '' });
    v0.emit('console-message', { level: 3, message: 'numeric-level-legacy-shape', lineNumber: 1, sourceId: '' });
    v0.emit('console-message', { level: 'warning', message: undefined, lineNumber: 1, sourceId: '' });
    const msgs = await manager.consoleMessages('ws1');
    expect(msgs).toHaveLength(3);
    expect(msgs[0]).toBe('[log] no-level');
    expect(msgs[1]).toBe('[log] numeric-level-legacy-shape');
    expect(msgs[2]).toBe('[warning] ');
  });
});

// =================================================================================
// bounds / 折叠 / 生命周期 / clearBrowsingData
// =================================================================================

describe('sidebar bounds / 折叠 / 生命周期', () => {
  it('setSidebarBounds 透传到当前 view 的 setBounds', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    await manager.tabsAction('ws1', 'open', undefined, undefined, 'user');
    const v0 = factory.views[0]!;
    const v1 = factory.views[1]!;
    const rect = { x: 10, y: 20, width: 380, height: 600 };
    manager.setSidebarBounds(rect);
    // bounds 不变量：非 current 一律清零（旧契约「不动非 current」即切页签/切功能
    // 两症状的根因——残留 rect 的视图按挂载序叠放且恒在 renderer DOM 之上）
    expect(v0.view.bounds.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 0, height: 0 });
    expect(v1.view.bounds.setBounds).toHaveBeenCalledWith(rect);
  });

  it('setSidebarBounds 无视图 → no-op（不抛错）', () => {
    const { manager } = mkManager();
    expect(() => manager.setSidebarBounds({ x: 0, y: 0, width: 380, height: 600 })).not.toThrow();
  });

  // ---- lastRect 缓存回归锁（review fix：新 current 视图不等 renderer 重报，立即套用缓存 rect）----

  it('lastRect 缓存：setSidebarBounds 后 tabsAction open → 新 current 视图立即收到 setBounds(rect)', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/'); // v0 = current
    const rect = { x: 10, y: 20, width: 380, height: 600 };
    manager.setSidebarBounds(rect);
    await manager.tabsAction('ws1', 'open', undefined, 'http://localhost:3000/', 'user'); // v1 成为 current
    const v1 = factory.views[1]!;
    expect(v1.view.bounds.setBounds).toHaveBeenCalledWith(rect);
    expect(v1.view.bounds.setBounds).toHaveBeenCalledTimes(1);
  });

  it('lastRect 缓存：switch 到另一 tab → 该 tab 视图收到 setBounds(rect)', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/'); // idx 0
    await manager.tabsAction('ws1', 'open', undefined, 'http://localhost:3000/', 'user'); // current=1（user 源：新 tab 成为可见）
    const v0 = factory.views[0]!;
    const rect = { x: 5, y: 6, width: 200, height: 100 };
    manager.setSidebarBounds(rect); // 透传到当前 v1；v0 作为非 current 被清零
    expect(v0.view.bounds.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 0, height: 0 });
    await manager.tabsAction('ws1', 'switch', 0, undefined, 'user');
    expect(v0.view.bounds.setBounds).toHaveBeenCalledWith(rect);
    expect(v0.view.bounds.setBounds).toHaveBeenCalledTimes(2); // 清零 → 套用 rect
  });

  it('lastRect 缓存：deactivate → activate（stash 恢复）→ 恢复后的 current 视图收到 setBounds(rect)', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/'); // idx 0
    await manager.tabsAction('ws1', 'open', undefined, 'http://localhost:3000/', 'user'); // current=1（user 源：新 tab 成为可见）
    const rect = { x: 1, y: 2, width: 300, height: 400 };
    manager.setSidebarBounds(rect);
    manager.onWorkspaceDeactivated('ws1');
    manager.onWorkspaceActivated('ws1', '/ws/ws1'); // 恢复 → 新建 v2(5173)/v3(3000)，current=1
    const v2 = factory.views[2]!;
    const v3 = factory.views[3]!;
    expect(v3.view.bounds.setBounds).toHaveBeenCalledWith(rect); // current 视图立即套用
    expect(v2.view.bounds.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 0, height: 0 }); // 非 current 清零（bounds 不变量）
  });

  it('从未 setSidebarBounds → 新建/切换/恢复的视图一律不收 setBounds（null 缓存不误用）', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/'); // 懒建
    await manager.tabsAction('ws1', 'open', undefined, 'http://localhost:3000/'); // open
    await manager.tabsAction('ws1', 'switch', 0); // switch
    manager.onWorkspaceDeactivated('ws1');
    manager.onWorkspaceActivated('ws1', '/ws/ws1'); // stash 恢复
    for (const h of factory.views) {
      expect(h.view.bounds.setBounds).not.toHaveBeenCalled();
    }
  });

  // ---- 症状回归锁（视图 bounds 不变量：仅 current 持非零 rect）----
  // WebContentsView 按 addChildView 附加序叠放（后挂在上）且原生视图层恒在
  // renderer DOM 之上：曾经 current 的视图残留旧 rect 时，会盖住新 current
  // （切页签渲染不切换）或盖住功能视图（切设置后网页仍显示）。

  it('多 tab switch：旧 current 视图 bounds 清零（切页签渲染必须跟随切换）', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/'); // tab0 current=0
    await manager.tabsAction('ws1', 'open', undefined, 'http://localhost:3000/', 'user'); // tab1 current=1
    const v0 = factory.views[0]!;
    const v1 = factory.views[1]!;
    manager.setSidebarBounds({ x: 5, y: 6, width: 200, height: 100 });
    await manager.tabsAction('ws1', 'switch', 0, undefined, 'user'); // 切回 tab0
    expect(v0.view.bounds.setBounds).toHaveBeenLastCalledWith({ x: 5, y: 6, width: 200, height: 100 });
    expect(v1.view.bounds.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 0, height: 0 });
  });

  it('多 tab 卸载零报：setSidebarBounds(零 rect) 清零全部视图（功能视图切换后网页不得残留）', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    await manager.tabsAction('ws1', 'open', undefined, 'http://localhost:3000/', 'user');
    manager.setSidebarBounds({ x: 5, y: 6, width: 200, height: 100 });
    await manager.tabsAction('ws1', 'switch', 0, undefined, 'user'); // 两 tab 都曾任 current（均持过 rect）
    // renderer 卸载路径（BrowserSidebar unmount effect）上报零 rect
    manager.setSidebarBounds({ x: 0, y: 0, width: 0, height: 0 });
    for (const h of factory.views) {
      expect(h.view.bounds.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 0, height: 0 });
    }
  });

  it('setSidebarVisible(false) 隐藏视图（bounds 置零不销毁、不推送）；隐藏期 navigate 落到既有 tab；true 恢复 current bounds', async () => {
    const { manager, factory, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    await manager.tabsAction('ws1', 'open', undefined, 'http://localhost:3000/', 'user'); // current=1（user 源：新 tab 成为可见）
    const v0 = factory.views[0]!;
    const v1 = factory.views[1]!;
    const rect = { x: 10, y: 20, width: 300, height: 200 };
    manager.setSidebarBounds(rect); // 缓存 + current 视图套用

    pushState.mockClear();
    manager.setSidebarVisible('ws1', false);
    expect(pushState).not.toHaveBeenCalled(); // 可见性真相源在 renderer——main 不推送
    expect(factory.destroy).not.toHaveBeenCalled(); // 隐藏 ≠ 销毁
    expect(v0.view.bounds.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 0, height: 0 });
    expect(v1.view.bounds.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 0, height: 0 });
    expect(manager.getState('ws1').tabs).toHaveLength(2); // 视图存活

    // 隐藏期 agent navigate → 落到既有 owner tab（不新建不销毁；旧语义：折叠复活重建）
    const before = factory.create.mock.calls.length;
    await manager.navigate('ws1', 'http://localhost:8080/');
    expect(factory.create.mock.calls.length).toBe(before);
    const st = manager.getState('ws1');
    expect(st.tabs.map((t) => t.url)).toEqual(['http://localhost:5173/', 'http://localhost:8080/']);
    expect(st.current).toBe(1);

    // 显示 → applyLastRect 恢复 current 视图 bounds（隐藏期缓存未丢）
    manager.setSidebarVisible('ws1', true);
    expect(v1.view.bounds.setBounds).toHaveBeenLastCalledWith(rect);
  });

  it('clearBrowsingData 委托 factory.clearData(wsId)，不经接管门（设置页路径）', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    // 用户接管态下仍可清除（设置页调用，非 browser_* 工具）
    manager.userTakeover('ws1');
    await manager.clearBrowsingData('ws1');
    expect(factory.clearData).toHaveBeenCalledWith('ws1');
  });

  it('disposeAll 销毁活跃视图；之后 navigate → NoViewError', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const v0 = factory.views[0]!;
    manager.disposeAll();
    expect(factory.destroyed.has(v0.view)).toBe(true);
    await expect(manager.navigate('ws1', 'http://localhost:3000/')).rejects.toThrow(BrowserNoViewError);
  });
});

// =================================================================================
// 动作原语（T3 起委托 actions.ts——selector 四语法 + trusted 事件序列；此处锁
// manager 编排语义：门控 + 输入自锁 + 事件序列。executeJavaScript mock 返回真实页内
// 脚本输出形态——JSON 字符串，见 actions.test.ts）
// =================================================================================

describe('动作原语（委托 actions.ts——T3 四语法接线）', () => {
  it('click：css 命中 → mouseDown/Up 于元素中心；executeJavaScript 注入解析脚本', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const v0 = factory.views[0]!;
    (v0.view.webContents.executeJavaScript as Mock).mockResolvedValue(
      JSON.stringify({
        rect: { x: 100, y: 200, width: 50, height: 20, description: 'button "Go"' },
        hints: [],
      }),
    );
    await manager.click('ws1', '#go');
    expect(v0.view.webContents.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining('#go'));
    expect(v0.inputEvents[0]).toMatchObject({ type: 'mouseDown', x: 125, y: 210, button: 'left' });
    expect(v0.inputEvents[1]).toMatchObject({ type: 'mouseUp', x: 125, y: 210, button: 'left' });
  });

  it('click：未命中（rect:null）→ BrowserSelectorError，message 含「已匹配 0 个」与页内提示', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const v0 = factory.views[0]!;
    (v0.view.webContents.executeJavaScript as Mock).mockResolvedValue(
      JSON.stringify({ rect: null, hints: ['button "登录" → text=登录'] }),
    );
    await expect(manager.click('ws1', '.missing')).rejects.toThrow(BrowserSelectorError);
    await expect(manager.click('ws1', '.missing')).rejects.toThrow(/已匹配 0 个/);
    await expect(manager.click('ws1', '.missing')).rejects.toThrow(/text=登录/);
  });

  it('type：先 click 聚焦 → char 逐字符 → submit Enter', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const v0 = factory.views[0]!;
    (v0.view.webContents.executeJavaScript as Mock).mockResolvedValue(
      JSON.stringify({
        rect: { x: 0, y: 0, width: 100, height: 24, description: 'input' },
        hints: [],
      }),
    );
    await manager.type('ws1', '#q', 'hi', true);
    // mouseDown/Up 聚焦 + char 'h' + char 'i' + keyDown Enter + keyUp Enter
    const types = v0.inputEvents.map((e) => e['type']);
    expect(types).toEqual(['mouseDown', 'mouseUp', 'char', 'char', 'keyDown', 'keyUp']);
    expect(v0.inputEvents[2]).toMatchObject({ type: 'char', keyCode: 'h' });
    expect(v0.inputEvents[3]).toMatchObject({ type: 'char', keyCode: 'i' });
    expect(v0.inputEvents[4]).toMatchObject({ type: 'keyDown', keyCode: 'Enter' });
  });

  it('pressKey：keyDown + keyUp；scroll：mouseWheel 方向与 amount 缺省', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const v0 = factory.views[0]!;
    await manager.pressKey('ws1', 'Enter');
    expect(v0.inputEvents[0]).toMatchObject({ type: 'keyDown', keyCode: 'Enter' });
    expect(v0.inputEvents[1]).toMatchObject({ type: 'keyUp', keyCode: 'Enter' });
    v0.inputEvents.length = 0;
    await manager.scroll('ws1', 'down');
    expect(v0.inputEvents[0]).toMatchObject({ type: 'mouseWheel', deltaY: 300 }); // 3 格 × 100px
    v0.inputEvents.length = 0;
    await manager.scroll('ws1', 'up', 5);
    expect(v0.inputEvents[0]).toMatchObject({ type: 'mouseWheel', deltaY: -500 });
  });

  it('evaluate：evaluateEnabled false → EvaluateDisabledError；true 透传 executeJavaScript；无视图 NoView', async () => {
    const off = mkManager({ evaluateEnabled: false });
    off.manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await off.manager.navigate('ws1', 'http://localhost:5173/');
    await expect(off.manager.evaluate('ws1', '1+1')).rejects.toThrow(EvaluateDisabledError);

    const on = mkManager({ evaluateEnabled: true });
    on.manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await on.manager.navigate('ws1', 'http://localhost:5173/');
    const v0 = on.factory.views[0]!;
    (v0.view.webContents.executeJavaScript as Mock).mockResolvedValue(42);
    await expect(on.manager.evaluate('ws1', '1+1')).resolves.toBe(42);
    expect(v0.view.webContents.executeJavaScript).toHaveBeenCalledWith('1+1');

    // 无视图 → NoView
    const noView = mkManager({ evaluateEnabled: true });
    await expect(noView.manager.evaluate('ws1', '1+1')).rejects.toThrow(BrowserNoViewError);
  });

  it('snapshot：委托 snapshot.ts——attach("1.3") + getFullAXTree + finally detach；格式化产出提示行；CDP 失败包装 BrowserSnapshotError', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const v0 = factory.views[0]!;
    const dbg = v0.view.webContents.debugger;
    (dbg.sendCommand as Mock).mockResolvedValue({
      nodes: [
        { role: { type: 'role', value: 'button' }, name: { type: 'string', value: '登录' } },
        { role: { type: 'role', value: 'textbox' }, name: { type: 'string', value: '邮箱' } },
      ],
    });
    const out = await manager.snapshot('ws1');
    // 编排契约：懒附加协议版本 + CDP 方法名 + 用完即还；输出含真实格式化器的提示行（委托接线证明）
    expect(dbg.attach).toHaveBeenCalledWith('1.3');
    expect(dbg.sendCommand).toHaveBeenCalledWith('Accessibility.getFullAXTree');
    expect(out).toContain('- button "登录"  → text=登录');
    expect(dbg.detach).toHaveBeenCalledTimes(1);

    // 异常路径：sendCommand reject → BrowserSnapshotError（detail 覆盖见 snapshot.test.ts）+ 仍 detach
    (dbg.sendCommand as Mock).mockRejectedValueOnce(new Error('cdp-fail'));
    await expect(manager.snapshot('ws1')).rejects.toThrow(BrowserSnapshotError);
    expect(dbg.detach).toHaveBeenCalledTimes(2);
  });

  it('snapshot 空树 → 单行引导文案', async () => {
    const { manager, factory } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const v0 = factory.views[0]!;
    (v0.view.webContents.debugger.sendCommand as Mock).mockResolvedValue({ nodes: [] });
    const out = await manager.snapshot('ws1');
    expect(out).toContain('browser_screenshot');
  });

  it('screenshot：capturePage PNG 落盘 + filename 清洗（../../evil.png → evil.png）', async () => {
    const { manager } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const res = await manager.screenshot('ws1', '../../evil.png');
    expect(res.path).toMatch(/evil\.png$/);
    expect(res.path).not.toContain('..');
    expect(fs.readFileSync(res.path).toString()).toBe('fake-png');
    fs.rmSync(path.dirname(res.path), { recursive: true, force: true });
  });

  it('screenshot：构造注入 screenshotDir → 落盘改到注入目录（spec §4 工具 3 字面）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-shot-dir-'));
    const factory = mkFactory();
    const policy = new BrowserPolicy(() => ({ ...baseSettings }), '/ws/root');
    const manager = new BrowserManager(factory, policy, { pushState: vi.fn(), pushNotice: vi.fn() }, {
      screenshotDir: dir,
    });
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const res = await manager.screenshot('ws1', 'shot.png');
    // 落盘必须命中注入目录的 <dir>/<wsId>/ 子路径（而非 tmpdir 缺省）
    expect(res.path.startsWith(path.join(dir, 'ws1') + path.sep)).toBe(true);
    expect(fs.readFileSync(res.path).toString()).toBe('fake-png');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// =================================================================================
// 状态推送（trusted 反映策略；buildState 字段齐）
// =================================================================================

describe('BrowserState 推送', () => {
  it('trusted：trust=always → true；trust=ask 未授权 → false；grantSession 后 → true', () => {
    const { manager, pushState } = mkManager({ trust: 'always' });
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    expect(lastState(pushState)?.trusted).toBe(true);
    pushState.mockClear();
  });

  it('trusted：trust=ask 未授权 → trusted=false；grantSession 后 userTakeover+release 触发 emit → true', async () => {
    const { manager, pushState, policy } = mkManager({ trust: 'ask' });
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    expect(lastState(pushState)?.trusted).toBe(false);
    policy.grantSession('ws1');
    manager.userTakeover('ws1'); // 触发 emit
    manager.releaseTakeover('ws1'); // 触发 emit
    expect(lastState(pushState)?.trusted).toBe(true);
  });

  it('page-title-updated / did-navigate 重新推送 state（地址栏同步）', async () => {
    const { manager, factory, pushState } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const v0 = factory.views[0]!;
    v0.setUrl('http://localhost:5173/sub');
    v0.setTitle('Sub Page');
    v0.emit('did-navigate', undefined, 'http://localhost:5173/sub');
    expect(lastState(pushState)?.url).toBe('http://localhost:5173/sub');
    v0.emit('page-title-updated', undefined, 'Sub Page', true);
    expect(lastState(pushState)?.title).toBe('Sub Page');
  });
});

// =================================================================================
// getState（IPC browser:getState 消费）
// =================================================================================

describe('getState', () => {
  it('活跃 workspace 返回当前 state；非活跃返回空壳（trusted 按策略计算）', async () => {
    const { manager } = mkManager({ trust: 'always' });
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    const st1 = manager.getState('ws1');
    expect(st1.tabs).toHaveLength(1);
    expect(st1.trusted).toBe(true);

    const st2 = manager.getState('ws-other');
    expect(st2.tabs).toEqual([]);
    expect(st2.current).toBe(0);
    expect(st2.trusted).toBe(true);
  });

  it('非活跃 workspace（activate 后 deactivate）getState 返回空壳', async () => {
    const { manager } = mkManager();
    manager.onWorkspaceActivated('ws1', '/ws/ws1');
    await manager.navigate('ws1', 'http://localhost:5173/');
    manager.onWorkspaceDeactivated('ws1');
    const st = manager.getState('ws1');
    expect(st.tabs).toEqual([]);
  });
});

// 兜底：临时文件清理（screenshot 测试产生）
afterEach(() => {
  const tmp = path.join(os.tmpdir(), 'momo-browser-shots');
  if (fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true, force: true });
});
