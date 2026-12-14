// electron/tests/single-instance.test.ts
//
// 单实例锁 boot 接线测试（v2.10 Windows 全平台化 Task 4）。
//
// SUT = src/main/index.ts（模块顶层副作用即 boot 编排）——经 vi.resetModules +
// 动态 import 逐用例重放模块加载。mock 面刻意全量收窄在「进程边界 + boot 依赖」：
//   - electron：app / BrowserWindow 静态 / ipcMain / protocol 全捕获桩
//   - index.ts 的 19 个 boot 依赖模块：vi.fn() 桩（本测试锁的是接线，不是子系统行为）
//
// 锁定契约（摘掉任一分支必红）：
//   1. 无锁（requestSingleInstanceLock → false）：app.quit() 被调 + boot 链零进入
//      （whenReady 即便已 resolve，runMigrations / registerIpcHandlers /
//       initTaskRuntime / createMainWindow 等一律零调用）
//   2. 有锁：app.on('second-instance', cb) 注册；quit 零调用
//   3. second-instance 回调 → 取第一个可见窗口：最小化 → show + focus（恢复）；
//      未最小化 → 仅 focus（不重复 show）；无可见窗口 → 安静返回不抛错
//
// whenReady mock 语义（momo-test-rules 铁律 1）：
//   - 无锁用例返回已 resolve 的 Promise——真实 Electron 里无锁进程会在 ready 前
//     退出，whenReady 永不 resolve；此处故意 resolve 以暴露「摘掉 else 守卫后 boot
//     仍然进入」的接线回归（守卫缺失必红，这正是本测试要锁的分支）。
//   - 有锁用例返回永不 resolve 的 Promise——boot body 不执行，测试只关注模块
//     顶层同步完成的锁注册与 second-instance 回调行为。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const h = vi.hoisted(() => {
  // app.on 捕获（真实语义：同步注册、可多次、事件名字符串）
  const onCalls: Array<{ event: string; cb: (...args: unknown[]) => void }> = [];
  const appMock = {
    requestSingleInstanceLock: vi.fn((): boolean => true),
    quit: vi.fn(),
    exit: vi.fn(),
    whenReady: vi.fn((): Promise<void> => new Promise(() => {})),
    on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      onCalls.push({ event, cb });
    }),
    getVersion: vi.fn((): string => '0.0.0-test'),
    getPath: vi.fn((): string => '/tmp/ap-fake-userData'),
  };
  // BrowserWindow 静态面：getAllWindows 返回数组（真实返回 BrowserWindow[]）
  const getAllWindows = vi.fn((): unknown[] => []);
  const browserWindowMock = { getAllWindows };
  return { onCalls, appMock, getAllWindows, browserWindowMock };
});

vi.mock('electron', () => ({
  app: h.appMock,
  BrowserWindow: h.browserWindowMock,
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
}));

// ---- index.ts boot 依赖全量桩（接线测试不触达真实子系统）--------------------

const b = vi.hoisted(() => ({
  createMainWindow: vi.fn(),
  registerIpcHandlers: vi.fn(),
  runMigrations: vi.fn(),
  runLegacyUpgradeIfNeeded: vi.fn(async (): Promise<string | null> => null),
  writeLegacyUpgradeNotice: vi.fn(),
  broadcastRuntimeChanged: vi.fn(),
  initTaskRuntime: vi.fn(),
  stopTaskRuntime: vi.fn(),
  destroyAllTaskDrivenRuntimes: vi.fn(),
  initTaskDrivenRuntime: vi.fn(async (): Promise<void> => undefined),
  destroyRouterService: vi.fn(),
  tokenizeForIndex: vi.fn(),
  reprobeSandbox: vi.fn(async (): Promise<void> => undefined),
  enforceQuota: vi.fn(),
  listWorkspaces: vi.fn((): Array<{ id: string; directoryPath: string }> => []),
  sweepStaleStreaming: vi.fn((): number => 0),
  assembleBrowserSubsystem: vi.fn(() => ({
    switchWorkspace: vi.fn(),
    factory: { setMountTarget: vi.fn() },
    attachToWindow: vi.fn(),
    bindLifecycle: vi.fn(),
  })),
  initRealViewFactory: vi.fn(),
  closeFileIoForQuit: vi.fn(),
  fileIndexActivateWorkspace: vi.fn(),
  fileIndexShutdown: vi.fn(async (): Promise<void> => undefined),
  fileIndexForceKill: vi.fn(),
  sweepTaggedOrphans: vi.fn((): { scanned: number; killed: number } => ({ scanned: 0, killed: 0 })),
  winEngine: vi.fn((): { sweep: (reason: 'quit' | 'boot') => Promise<unknown> } | null => null),
  stopAllPluginServices: vi.fn(async (): Promise<void> => undefined),
}));

vi.mock('../src/main/window', () => ({ createMainWindow: b.createMainWindow }));
vi.mock('../src/main/ipc', () => ({ registerIpcHandlers: b.registerIpcHandlers }));
vi.mock('../src/main/storage/db', () => ({ runMigrations: b.runMigrations }));
vi.mock('../src/main/upgrade/legacy-upgrade', () => ({
  runLegacyUpgradeIfNeeded: b.runLegacyUpgradeIfNeeded,
  writeLegacyUpgradeNotice: b.writeLegacyUpgradeNotice,
}));
vi.mock('../src/main/im/session-service', () => ({
  broadcastRuntimeChanged: b.broadcastRuntimeChanged,
}));
vi.mock('../src/main/task/runtime-init', () => ({
  initTaskRuntime: b.initTaskRuntime,
  stopTaskRuntime: b.stopTaskRuntime,
}));
vi.mock('../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/main/agent/runtime-registry', () => ({
  destroyAllTaskDrivenRuntimes: b.destroyAllTaskDrivenRuntimes,
  // delegation-runner 消费（T3 P2-1 注册反转）：无 runner 广播恒 false，贴真实签名
  broadcastWriteGrantDenied: vi.fn((): boolean => false),
}));
vi.mock('../src/main/agent/init-runtime', () => ({
  initTaskDrivenRuntime: b.initTaskDrivenRuntime,
}));
vi.mock('../src/main/agent/router-bootstrap', () => ({
  destroyRouterService: b.destroyRouterService,
}));
vi.mock('../src/main/storage/memories/tokenize', () => ({
  tokenizeForIndex: b.tokenizeForIndex,
}));
// sandbox/probe 工厂桩：除 reprobeSandbox（index.ts boot 接线）外，还需 getSandboxState
// ——ShellTools.getDefs() 会读实测 win32 shell 生成描述（sandbox/index.ts 透传）。
// 返回 null = 「尚未探测」这一真实状态，正好覆盖描述的中性/回退文案分支；
// 刻意不用 importOriginal 透传（那会让本测试真的 spawn 探测命令）。
vi.mock('../src/main/sandbox/probe', () => ({
  reprobeSandbox: b.reprobeSandbox,
  getSandboxState: (): null => null,
}));
vi.mock('../src/main/journal/quota', () => ({ enforceQuota: b.enforceQuota }));
vi.mock('../src/main/workspace/crud', () => ({ listWorkspaces: b.listWorkspaces }));
vi.mock('../src/main/task/resume', () => ({ sweepStaleStreaming: b.sweepStaleStreaming }));
vi.mock('../src/main/browser/boot', () => ({
  assembleBrowserSubsystem: b.assembleBrowserSubsystem,
}));
vi.mock('../src/main/browser/view-factory', () => ({
  initRealViewFactory: b.initRealViewFactory,
}));
vi.mock('../src/main/browser/protocol', () => ({ BROWSER_SHOT_SCHEME: 'browser-shot' }));
vi.mock('../src/main/files/file-io', () => ({
  closeFileIoForQuit: b.closeFileIoForQuit,
}));
vi.mock('../src/main/files/index/file-index-manager', () => ({
  getFileIndexManager: () => ({
    activateWorkspace: b.fileIndexActivateWorkspace,
    shutdown: b.fileIndexShutdown,
    forceKill: b.fileIndexForceKill,
  }),
}));
vi.mock('../src/main/sandbox/process-registry', () => ({
  sweepTaggedOrphans: b.sweepTaggedOrphans,
  winEngine: b.winEngine,
}));
vi.mock('../src/main/plugin/service-manager', () => ({
  stopAllPluginServices: b.stopAllPluginServices,
}));

// =================================================================================
// 工具
// =================================================================================

/** 每用例重放 index.ts 模块加载（顶层副作用 = boot 编排） */
async function loadMain(): Promise<void> {
  vi.resetModules();
  h.onCalls.length = 0;
  await import('../src/main/index');
}

/** 刷新微任务 + 宏任务各一轮，让已 resolve 的 whenReady boot body 跑完 */
async function flushBoot(): Promise<void> {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}

/** 结构仿真实 BrowserWindow 实例子集（second-instance 回调消费的面） */
function mkWindow(opts: { visible: boolean; minimized: boolean }) {
  return {
    isVisible: vi.fn((): boolean => opts.visible),
    isMinimized: vi.fn((): boolean => opts.minimized),
    show: vi.fn(),
    focus: vi.fn(),
  };
}

/** 从 app.on 捕获里取 second-instance 回调 */
function getSecondInstanceCb(): () => void {
  const hit = h.onCalls.find((c) => c.event === 'second-instance');
  if (!hit) throw new Error('second-instance 未注册');
  return hit.cb;
}

/** 从 app.on 捕获里取 activate 回调（macOS 关窗 → dock 重开的窗口重建路径） */
function getActivateCb(): () => void {
  const hit = h.onCalls.find((c) => c.event === 'activate');
  if (!hit) throw new Error('activate 未注册');
  return hit.cb;
}

/** 从 app.on 捕获里取 before-quit 回调 */
function getBeforeQuitCb(): (event: { preventDefault(): void }) => void {
  const hit = h.onCalls.find((c) => c.event === 'before-quit');
  if (!hit) throw new Error('before-quit 未注册');
  return hit.cb as (event: { preventDefault(): void }) => void;
}

// =================================================================================
// 用例
// =================================================================================

beforeEach(() => {
  vi.clearAllMocks();
  h.onCalls.length = 0;
  // 默认位：有锁 + whenReady 永不 resolve（各用例按需覆写）
  h.appMock.requestSingleInstanceLock.mockReturnValue(true);
  h.appMock.whenReady.mockReturnValue(new Promise<void>(() => {}));
  b.winEngine.mockReturnValue(null);
  b.stopAllPluginServices.mockResolvedValue(undefined);
  b.fileIndexShutdown.mockResolvedValue(undefined);
  b.fileIndexForceKill.mockImplementation(() => undefined);
  b.closeFileIoForQuit.mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('单实例锁：无锁分支', () => {
  it('app.quit() 被调一次，且 boot 链零进入（whenReady 已 resolve 也不进）', async () => {
    h.appMock.requestSingleInstanceLock.mockReturnValue(false);
    // 故意 resolve：真实 Electron 无锁进程会在 ready 前退出；resolve 使「守卫缺失」
    // 的回归（boot 仍然进入）在本测试可见（摘掉 else 守卫 → 本用例必红）
    h.appMock.whenReady.mockReturnValue(Promise.resolve());

    await loadMain();
    await flushBoot();

    expect(h.appMock.quit).toHaveBeenCalledTimes(1);
    expect(b.runMigrations).not.toHaveBeenCalled();
    expect(b.registerIpcHandlers).not.toHaveBeenCalled();
    expect(b.initTaskRuntime).not.toHaveBeenCalled();
    expect(b.createMainWindow).not.toHaveBeenCalled();
    expect(b.initTaskDrivenRuntime).not.toHaveBeenCalled();
    expect(b.assembleBrowserSubsystem).not.toHaveBeenCalled();
  });

  it('无锁时不注册 second-instance（次实例无窗口可聚焦）', async () => {
    h.appMock.requestSingleInstanceLock.mockReturnValue(false);
    h.appMock.whenReady.mockReturnValue(Promise.resolve());

    await loadMain();

    expect(h.onCalls.find((c) => c.event === 'second-instance')).toBeUndefined();
  });
});

describe('单实例锁：有锁分支', () => {
  it('注册 second-instance 且不 quit', async () => {
    await loadMain();

    expect(h.appMock.quit).not.toHaveBeenCalled();
    expect(getSecondInstanceCb()).toBeTypeOf('function');
  });

  it('最小化可见窗口 → show（恢复）+ focus', async () => {
    const win = mkWindow({ visible: true, minimized: true });
    h.getAllWindows.mockReturnValue([win]);
    await loadMain();

    getSecondInstanceCb()();

    // 摘掉 win.show() 或 win.focus() 的任一调用 → 此处必红（接线锁）
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalledTimes(1);
  });

  it('未最小化可见窗口 → 仅 focus，不重复 show', async () => {
    const win = mkWindow({ visible: true, minimized: false });
    h.getAllWindows.mockReturnValue([win]);
    await loadMain();

    getSecondInstanceCb()();

    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalledTimes(1);
  });

  it('多窗口时只聚焦第一个可见窗口（隐藏窗口不受影响）', async () => {
    const hidden = mkWindow({ visible: false, minimized: false });
    const target = mkWindow({ visible: true, minimized: true });
    h.getAllWindows.mockReturnValue([hidden, target]);
    await loadMain();

    getSecondInstanceCb()();

    expect(hidden.show).not.toHaveBeenCalled();
    expect(hidden.focus).not.toHaveBeenCalled();
    expect(target.show).toHaveBeenCalledTimes(1);
    expect(target.focus).toHaveBeenCalledTimes(1);
  });

  it('无任何可见窗口 → 安静返回不抛错', async () => {
    h.getAllWindows.mockReturnValue([mkWindow({ visible: false, minimized: false })]);
    await loadMain();

    expect(() => getSecondInstanceCb()()).not.toThrow();
  });
});

// === activate 窗口重建接线锁（2026-11-04 姊妹 P0）===
// macOS 红绿灯关窗（darwin 下 app 存活）→ dock 重开走 activate 重建窗口。
// 重建后浏览器子系统必须再接线（挂载面随迁 + 推送面重定标）——本 harness 的
// whenReady 永不 resolve（boot 体不执行、browserBootRef 停留 null），锁的是
// 重建分支自身的接线形状与 null 安全；随迁/重定标语义由 view-factory.test.ts
// 与 boot-wiring.test.ts 各自锁定。
describe('activate（窗口重建路径）', () => {
  it('无窗口 → 重建主窗口', async () => {
    h.getAllWindows.mockReturnValue([]);
    await loadMain();

    getActivateCb()();

    expect(b.createMainWindow).toHaveBeenCalledTimes(1);
  });

  it('已有窗口 → 不重复建窗', async () => {
    h.getAllWindows.mockReturnValue([mkWindow({ visible: true, minimized: false })]);
    await loadMain();

    getActivateCb()();

    expect(b.createMainWindow).not.toHaveBeenCalled();
  });

  it('boot 未完成（browserBootRef=null）→ 重建不抛错（可选链守卫）', async () => {
    h.getAllWindows.mockReturnValue([]);
    await loadMain(); // whenReady 永不 resolve——browserBootRef 停留 null

    expect(() => getActivateCb()()).not.toThrow();
    expect(b.createMainWindow).toHaveBeenCalledTimes(1);
  });
});

describe('before-quit 退出序列接线（设计 §5.7）', () => {
  it('退出序列进行中到达 second-instance → 忽略（不恢复也不聚焦窗口）', async () => {
    const win = mkWindow({ visible: true, minimized: true });
    h.getAllWindows.mockReturnValue([win]);
    let resolvePlugin!: () => void;
    b.stopAllPluginServices.mockReturnValue(
      new Promise<void>((r) => {
        resolvePlugin = r;
      }),
    );

    await loadMain();

    const quitEvent = { preventDefault: vi.fn() };
    getBeforeQuitCb()(quitEvent);
    expect(quitEvent.preventDefault).toHaveBeenCalledTimes(1);

    // 序列进行中触发 second-instance：必须忽略，不能把正在退出的窗口重新拉起
    getSecondInstanceCb()();
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();

    // 释放插件服务后，序列正常完成并再次调 app.quit()，不走 exitNow
    resolvePlugin();
    await vi.waitFor(() => expect(h.appMock.quit).toHaveBeenCalledTimes(1));
    expect(b.destroyAllTaskDrivenRuntimes).toHaveBeenCalledTimes(1);
    expect(b.destroyRouterService).toHaveBeenCalledTimes(1);
    expect(b.stopTaskRuntime).toHaveBeenCalledTimes(1);
    expect(b.closeFileIoForQuit).not.toHaveBeenCalled();
    expect(h.appMock.exit).not.toHaveBeenCalled();
  });

  it('超预算（插件服务停止超时）：走 exitNow 关闭文件 IO 并 app.exit(0)，不调 app.quit', async () => {
    vi.useFakeTimers();
    b.stopAllPluginServices.mockReturnValue(new Promise<void>(() => {}));
    await loadMain();

    getBeforeQuitCb()({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(3500);

    expect(b.closeFileIoForQuit).toHaveBeenCalledTimes(1);
    expect(h.appMock.exit).toHaveBeenCalledWith(0);
    expect(h.appMock.quit).not.toHaveBeenCalled();
  });

  it('超预算走 exitNow 时，即便 closeFileIoForQuit 抛错也必须在 finally 中调 app.exit(0)（Triage #7）', async () => {
    vi.useFakeTimers();
    b.stopAllPluginServices.mockReturnValue(new Promise<void>(() => {}));
    b.closeFileIoForQuit.mockImplementation(() => {
      throw new Error('关闭 worker 异常');
    });
    await loadMain();

    getBeforeQuitCb()({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(3500);

    expect(b.closeFileIoForQuit).toHaveBeenCalledTimes(1);
    expect(h.appMock.exit).toHaveBeenCalledWith(0);
    expect(h.appMock.quit).not.toHaveBeenCalled();
  });

  it('Windows 引擎在场：退出序列执行 win-sweep 后正常 quit', async () => {
    const fakeSweep = vi.fn(async () => ({
      reason: 'quit',
      roots: 0,
      attributed: 0,
      killed: 0,
      failed: 0,
      ms: 0,
    }));
    b.winEngine.mockReturnValue({ sweep: fakeSweep });
    await loadMain();

    getBeforeQuitCb()({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(h.appMock.quit).toHaveBeenCalledTimes(1));

    // 首次清扫立即返回，剩余预算充足（≥ 6000ms），应复核第二次
    expect(fakeSweep).toHaveBeenCalledTimes(2);
    expect(fakeSweep).toHaveBeenNthCalledWith(1, 'quit');
    expect(fakeSweep).toHaveBeenNthCalledWith(2, 'quit');
    expect(b.fileIndexShutdown).toHaveBeenCalledWith(1000);
    expect(b.closeFileIoForQuit).not.toHaveBeenCalled();
    expect(h.appMock.exit).not.toHaveBeenCalled();
  });

  it('文件索引退出接线（Review Focus #5）：正常退出调 shutdown(1000) 先于 quit；超时先 forceKill 再 closeFileIoForQuit', async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    b.fileIndexShutdown.mockReturnValue(new Promise<void>(() => {})); // 模拟 worker 卡死
    b.fileIndexForceKill.mockImplementation(() => {
      order.push('forceKill');
    });
    b.closeFileIoForQuit.mockImplementation(() => {
      order.push('closeFileIoForQuit');
    });
    h.appMock.exit.mockImplementation(() => {
      order.push('app.exit');
    });

    await loadMain();
    getBeforeQuitCb()({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(1200);

    expect(b.fileIndexShutdown).toHaveBeenCalledWith(1000);
    expect(order).toEqual(['forceKill', 'closeFileIoForQuit', 'app.exit']);
    expect(h.appMock.quit).not.toHaveBeenCalled();
  });
});
