// electron/tests/single-instance.test.ts
//
// 单实例锁 boot 接线测试（v2.10 Windows 全平台化 Task 4；托盘装配 Task 11 扩充）。
//
// SUT = src/main/index.ts（模块顶层副作用即 boot 编排）——经 vi.resetModules +
// 动态 import 逐用例重放模块加载。mock 面刻意全量收窄在「进程边界 + boot 依赖」：
//   - electron：app / BrowserWindow 静态 / ipcMain / protocol 全捕获桩
//   - index.ts 的 boot 依赖模块：vi.fn() 桩（本测试锁的是接线，不是子系统行为）；
//     window-visibility 是零 electron 依赖的纯逻辑，刻意不桩（restore / show / focus
//     的真实序列在窗口桩上断言）
//   - 托盘生命周期用例需要 boot 体跑完（托盘在 whenReady 内赋值）——除既有桩外，
//     oauth/lifecycle 与 agent/dispatch-task-ledger 也须桩：二者真实形态在 wire-time
//     读库，而 storage/db 在本文件被整体 mock（getDb 缺失必抛）
//
// 锁定契约（摘掉任一分支必红）：
//   1. 无锁（requestSingleInstanceLock → false）：app.quit() 被调 + boot 链零进入
//      （whenReady 即便已 resolve，runMigrations / registerIpcHandlers /
//       initTaskRuntime / createMainWindow 等一律零调用）
//   2. 有锁：app.on('second-instance', cb) 注册；quit 零调用
//   3. second-instance 回调 → 取第一个未销毁窗口经 bringToFront 唤回（最小化先
//      还原、隐藏也唤回——关闭到托盘后再次启动是唯一带回前台路径，不再要求可见）；
//      没有未销毁窗口 → 安静返回不抛错
//   4. activate → 已有窗口（含隐藏）唤回不重建；无窗口重建（浏览器子系统再接线，
//      boot 未完成时可选链安全跳过）
//   5. 托盘装配（Task 11）：boot 里托盘先于主窗口创建、六路信号接 notify、
//      close-behavior 拿到托盘可用性闸；before-quit 首行 markAppQuitting、
//      stop-tray 首项销毁托盘并断开信号。关机闩（query-session-end /
//      session-end）在 window.ts 的主窗口上——本文件的 electron mock 不覆盖它，
//      行为锁见 window-close-wiring.test.ts
//
// whenReady mock 语义（momo-test-rules 铁律 1）：
//   - 无锁用例返回已 resolve 的 Promise——真实 Electron 里无锁进程会在 ready 前
//     退出，whenReady 永不 resolve；此处故意 resolve 以暴露「摘掉 else 守卫后 boot
//     仍然进入」的接线回归（守卫缺失必红，这正是本测试要锁的分支）。
//   - 有锁用例默认返回永不 resolve 的 Promise——boot body 不执行，测试只关注模块
//     顶层同步完成的锁注册与 second-instance 回调行为；托盘生命周期用例显式改成
//     已 resolve 以驱动 boot 体（托盘 / 关闭协调器在 boot 内装配）。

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
    getName: vi.fn((): string => 'Momo Studio'),
    // R-22：darwin 显式激活应用。真实断言走 electron-access 注入的 app 假件
    //（见 injectAppFocus）——electron-access 的 raw require 拿不到本文件的
    // electron mock，这里补字段只为保持 app 桩形状完整
    focus: vi.fn(),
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
  // ---- 托盘装配（Task 11）----
  createSystemTray: vi.fn((_deps: unknown): unknown => null),
  connectTraySignals: vi.fn((_notify: unknown): (() => void) => () => {}),
  disconnectTraySignals: vi.fn(),
  installCloseBehavior: vi.fn(),
  markAppQuitting: vi.fn(),
  handleWindowClose: vi.fn(),
  getGlobalSettings: vi.fn((): Record<string, unknown> => ({})),
  updateGlobalSettings: vi.fn(),
  // tray-electron mock factory 暴露的 electron-access 实例（injectAppFocus 注入用；
  // 挂在 b 上而不是 globalThis——forks 池按文件隔离虽不跨文件泄漏，但不留全局痕迹）
  eaForTest: null as typeof import('../src/main/electron-access') | null,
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
  // boot fire-and-forget 探测（void …().catch）——rejected 即被吸收，不进 boot 主链
  ensureSandboxProbe: vi.fn(async (): Promise<void> => undefined),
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

// ---- 托盘装配（Task 11）：index.ts 新增 import 的桩 --------------------------
// createSystemTray 桩掉（boot 不真建托盘）；bringToFrontActivated 透传真实实现
//（R-22 锁：second-instance / activate 的 darwin app.focus 断言必须穿透到真实现，
//  桩掉就锁不到——变异自证也依赖它）。
// importOriginal 的依赖图（含 electron-access 实例）被 factory 独立缓存、与
// resetModules 后的动态 import 不是同一实例——把该实例的 testOverride 读写器
// 挂到 globalThis 供用例注入（forks 池按文件隔离，不跨文件泄漏）。
vi.mock('../src/main/tray/tray-electron', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/tray/tray-electron')>();
  const electronAccess = await import('../src/main/electron-access');
  b.eaForTest = electronAccess;
  return { ...actual, createSystemTray: b.createSystemTray };
});
vi.mock('../src/main/tray/tray-signals', () => ({ connectTraySignals: b.connectTraySignals }));
vi.mock('../src/main/close-behavior', () => ({
  installCloseBehavior: b.installCloseBehavior,
  markAppQuitting: b.markAppQuitting,
  handleWindowClose: b.handleWindowClose,
  // 与真实现同口径的收敛（缺省 / 非法 → 'ask'）；接线用例不触达值语义
  resolveCloseBehavior: (value: unknown): unknown =>
    value === 'ask' || value === 'tray' || value === 'quit' ? value : 'ask',
  // index boot 读验收覆盖环境变量；桩透传 fallback（决策平台覆盖行为在
  // close-behavior.test.ts 锁定，此处只锁接线）
  resolveCloseDecisionPlatform: (_value: string | undefined, fallback: NodeJS.Platform): NodeJS.Platform =>
    fallback,
}));
vi.mock('../src/main/settings/crud', () => ({
  getGlobalSettings: b.getGlobalSettings,
  updateGlobalSettings: b.updateGlobalSettings,
}));
// window-visibility（bringToFront）刻意不桩：零 electron 依赖纯逻辑，
// restore / show / focus 的真实序列在窗口桩上断言。
// ---- 托盘生命周期用例的 boot 体保通路（见文件头注释）----
vi.mock('../src/main/oauth/lifecycle', () => ({
  startOAuthLifecycle: vi.fn(),
  stopOAuthLifecycle: vi.fn(),
}));
vi.mock('../src/main/agent/dispatch-task-ledger', () => ({
  reconcileDispatchTasksAtBoot: vi.fn(),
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

/** 结构仿真实 BrowserWindow 实例子集（second-instance / activate 回调消费的面） */
function mkWindow(opts: { visible?: boolean; minimized?: boolean; destroyed?: boolean } = {}) {
  return {
    isVisible: vi.fn((): boolean => opts.visible ?? false),
    isMinimized: vi.fn((): boolean => opts.minimized ?? false),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    setSkipTaskbar: vi.fn(),
    isDestroyed: vi.fn((): boolean => opts.destroyed ?? false),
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

// ---- process.platform 覆盖（darwin 激活断言用；与 tray-electron.test.ts 同款，用后还原）----
const PLATFORM_DESCRIPTOR = Object.getOwnPropertyDescriptor(process, 'platform');
function withPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', {
      value: PLATFORM_DESCRIPTOR?.value ?? 'darwin',
    });
  }
}

/** 注入带 focus 假件的 app（R-22 断言用）。必须在 loadMain 之后调用：注入打到
 *  被测依赖图的 electron-access 实例（由 tray-electron mock factory 暴露，
 *  见该 factory 注释——与动态 import 的实例不同）。 */
async function injectAppFocus(): Promise<{
  appFocus: ReturnType<typeof vi.fn>;
  restore: () => void;
}> {
  const appFocus = vi.fn();
  const ea = b.eaForTest;
  if (!ea) throw new Error('electron-access 实例未由 mock factory 暴露（factory 未执行？）');
  ea.__setElectronApisForTest({
    app: {
      isPackaged: false,
      on: vi.fn(),
      off: vi.fn(),
      focus: appFocus,
      getPath: vi.fn((): string => '/tmp/ap-fake-userData'),
    },
  });
  return { appFocus, restore: (): void => ea.__setElectronApisForTest(null) };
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
  // 托盘装配默认位（上一用例的 mockReturnValue 覆盖必须还原）
  b.createSystemTray.mockReturnValue(null);
  b.connectTraySignals.mockReturnValue(b.disconnectTraySignals);
  b.createMainWindow.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  // withPlatform 覆盖的兜底还原（照 tray-electron.test.ts：按原 descriptor 恢复，
  // 不依赖单个用例的 finally 走到——用例中途抛错也不留平台覆盖）
  if (PLATFORM_DESCRIPTOR) {
    Object.defineProperty(process, 'platform', PLATFORM_DESCRIPTOR);
  }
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

  it('second-instance：窗口隐藏（isVisible=false）→ restore / show / focus 被调——不再要求可见', async () => {
    // Review Focus 3：关闭到托盘（隐藏）后再次启动是唯一带回前台路径——
    // 旧实现按 isVisible 过滤会漏掉隐藏窗口，摘掉这段分支必红
    const win = mkWindow({ visible: false, minimized: true });
    h.getAllWindows.mockReturnValue([win]);
    await loadMain();

    getSecondInstanceCb()();

    // 不按可见性过滤（旧实现的 isVisible 探测必须消失）
    expect(win.isVisible).not.toHaveBeenCalled();
    // bringToFront 真实序列：最小化先还原，再显示、聚焦
    expect(win.restore).toHaveBeenCalledTimes(1);
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalledTimes(1);
  });

  it('second-instance：没有任何未销毁窗口 → 安静返回不抛错', async () => {
    const win = mkWindow({ visible: true, minimized: false, destroyed: true });
    h.getAllWindows.mockReturnValue([win]);
    await loadMain();

    // 单窗口已销毁（!win.isDestroyed() 分支）
    expect(() => getSecondInstanceCb()()).not.toThrow();
    expect(win.restore).not.toHaveBeenCalled();
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();

    // 空窗口表（!win 分支）同样安静返回
    h.getAllWindows.mockReturnValue([]);
    expect(() => getSecondInstanceCb()()).not.toThrow();
  });
});

// === activate 唤回 / 窗口重建接线（2026-11-04 姊妹 P0 + Task 11）===
// macOS 红绿灯关窗（darwin 下 app 存活）→ dock 重开走 activate。已有窗口
// （含关闭到托盘的隐藏窗口）→ 唤回前台不重建；无窗口 → 重建主窗口。重建后
// 浏览器子系统必须再接线（挂载面随迁 + 推送面重定标）——本 harness 的
// whenReady 永不 resolve（boot 体不执行、browserBootRef 停留 null），锁的是
// 重建分支自身的接线形状与 null 安全；随迁/重定标语义由 view-factory.test.ts
// 与 boot-wiring.test.ts 各自锁定。
describe('activate（唤回 / 窗口重建路径）', () => {
  it('activate：已有窗口（含隐藏）→ show + focus，不重建', async () => {
    const win = mkWindow({ visible: false, minimized: false });
    h.getAllWindows.mockReturnValue([win]);
    await loadMain();

    getActivateCb()();

    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalledTimes(1);
    expect(b.createMainWindow).not.toHaveBeenCalled();
  });

  it('activate：无窗口 → 重建主窗口（既有用例保留）', async () => {
    h.getAllWindows.mockReturnValue([]);
    await loadMain();

    getActivateCb()();

    expect(b.createMainWindow).toHaveBeenCalledTimes(1);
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

// === 托盘装配与退出销毁（spec 2026-12-29-system-tray Task 11）===
// boot：托盘创建先于主窗口——关闭协调器的托盘可用性闸在首个 close 事件之前就位；
// before-quit：markAppQuitting 首行置位 + stop-tray 首项销毁托盘、断开六路信号；
// query-session-end / session-end（Windows 会话结束置位放行闩）与 before-quit 同口径置位。
// 托盘在 whenReady 内赋值，这两条用例显式 resolve whenReady 驱动 boot 体跑完。
describe('托盘装配与退出销毁（Task 11）', () => {
  /** 满足 TrayController 形状的假控制器（记录 destroy / notify） */
  function fakeTrayController(): {
    available: boolean;
    notify: ReturnType<typeof vi.fn>;
    showWindow: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  } {
    return { available: true, notify: vi.fn(), showWindow: vi.fn(), destroy: vi.fn() };
  }

  /** boot 体可走完的窗口桩（browserBoot 接线消费 contentView / webContents） */
  function fakeBootWindow(): { contentView: Record<string, never>; webContents: { send: ReturnType<typeof vi.fn> } } {
    return { contentView: {}, webContents: { send: vi.fn() } };
  }

  it('boot：托盘先于主窗口创建，close-behavior 拿到托盘可用性闸，信号接 notify', async () => {
    const tray = fakeTrayController();
    const win = fakeBootWindow();
    b.createSystemTray.mockReturnValue(tray);
    b.createMainWindow.mockReturnValue(win);
    h.getAllWindows.mockReturnValue([win]);
    h.appMock.whenReady.mockReturnValue(Promise.resolve());
    // 决策平台由桩恒透传 fallback（覆盖解析行为在 close-behavior.test.ts 锁定；
    // 用例结束还原 env，不污染其它用例）——真正被本用例锁的是 index.ts 把
    // process.platform 作为 fallback 传入
    const prevDecisionEnv = process.env.MOMO_CLOSE_DECISION_PLATFORM;
    delete process.env.MOMO_CLOSE_DECISION_PLATFORM;

    try {
      await loadMain();
      await flushBoot();

      // 托盘先于主窗口（闸先于首个 close 事件就位）
      expect(b.createSystemTray).toHaveBeenCalledTimes(1);
      expect(b.createMainWindow).toHaveBeenCalledTimes(1);
      expect(b.createSystemTray.mock.invocationCallOrder[0]).toBeLessThan(
        b.createMainWindow.mock.invocationCallOrder[0]!,
      );
      // 托盘的窗口解析 = 全局第一个窗口
      const trayDeps = b.createSystemTray.mock.calls[0]![0] as { getMainWindow(): unknown };
      expect(trayDeps.getMainWindow()).toBe(win);
      // close-behavior 装配：托盘可用性闸指向托盘控制器
      expect(b.installCloseBehavior).toHaveBeenCalledTimes(1);
      const closeDeps = b.installCloseBehavior.mock.calls[0]![0] as {
        isTrayAvailable(): boolean;
        decisionPlatform?: NodeJS.Platform;
        quit(): unknown;
      };
      expect(closeDeps.isTrayAvailable()).toBe(true);
      // 闸先于主窗口装配（首个 close 事件之前就位）
      expect(b.installCloseBehavior.mock.invocationCallOrder[0]).toBeLessThan(
        b.createMainWindow.mock.invocationCallOrder[0]!,
      );
      // 退出入口是函数（close-behavior 的 quit 决策分支可用）
      expect(typeof closeDeps.quit).toBe('function');
      // decisionPlatform === process.platform 锁的是 index.ts 的接线（把宿主平台
      // 作 fallback 传入）——「回落」本身由桩保证（桩恒透传 fallback）
      expect(closeDeps.decisionPlatform).toBe(process.platform);
      // 六路信号接 notify：捕获的回调转发给托盘控制器
      expect(b.connectTraySignals).toHaveBeenCalledTimes(1);
      const notifyCb = b.connectTraySignals.mock.calls[0]![0] as (info: unknown) => void;
      notifyCb({ source: 'human-request', sessionId: null });
      expect(tray.notify).toHaveBeenCalledWith({ source: 'human-request', sessionId: null });
    } finally {
      if (prevDecisionEnv !== undefined) {
        process.env.MOMO_CLOSE_DECISION_PLATFORM = prevDecisionEnv;
      }
    }
  });

  it('before-quit 首行 markAppQuitting：退出放行闩在序列启动时置位恰一次', async () => {
    let resolvePlugin!: () => void;
    b.stopAllPluginServices.mockReturnValue(
      new Promise<void>((r) => {
        resolvePlugin = r;
      }),
    );
    await loadMain();

    getBeforeQuitCb()({ preventDefault: vi.fn() });

    // 首行置位（先于 stop-runtimes 的任何停机动作）——序列在步骤间 await，
    // 先让出一个宏任务拍让 stop-runtimes 启动（随即在挂起的插件停止 Promise 上让位）
    await flushBoot();
    expect(b.markAppQuitting).toHaveBeenCalledTimes(1);
    expect(b.markAppQuitting.mock.invocationCallOrder[0]).toBeLessThan(
      b.destroyAllTaskDrivenRuntimes.mock.invocationCallOrder[0]!,
    );
    resolvePlugin();
    await vi.waitFor(() => expect(h.appMock.quit).toHaveBeenCalledTimes(1));
    expect(b.markAppQuitting).toHaveBeenCalledTimes(1); // 序列全程只置位一次
  });

  // query-session-end / session-end（Windows 会话结束置位放行闩）的注册点在
  // window.ts——Electron 44 的 query-session-end 是 BaseWindow 事件、App 没有
  // session-end 事件，app.on('query-session-end') 能过编译（App 有通用 on(string)
  // 重载）但运行时不触发。行为锁见 tests/window-close-wiring.test.ts
  it('stop-tray 首项：退出序列跑完后托盘 destroy 恰一次、信号断开恰一次', async () => {
    const tray = fakeTrayController();
    const win = fakeBootWindow();
    b.createSystemTray.mockReturnValue(tray);
    b.createMainWindow.mockReturnValue(win);
    h.getAllWindows.mockReturnValue([win]);
    h.appMock.whenReady.mockReturnValue(Promise.resolve());
    let resolvePlugin!: () => void;
    b.stopAllPluginServices.mockReturnValue(
      new Promise<void>((r) => {
        resolvePlugin = r;
      }),
    );

    await loadMain();
    await flushBoot();

    getBeforeQuitCb()({ preventDefault: vi.fn() });

    // stop-tray 先于 stop-runtimes（退出步骤表首项）——序列在步骤间 await，
    // 先让出一个宏任务拍让 stop-tray 完成、stop-runtimes 启动（随即在挂起的
    // 插件停止 Promise 上让位）
    await flushBoot();
    expect(tray.destroy).toHaveBeenCalledTimes(1);
    expect(tray.destroy.mock.invocationCallOrder[0]).toBeLessThan(
      b.destroyAllTaskDrivenRuntimes.mock.invocationCallOrder[0]!,
    );
    resolvePlugin();
    await vi.waitFor(() => expect(h.appMock.quit).toHaveBeenCalledTimes(1));

    // 序列收尾核对：destroy / 断开各恰一次（托盘创建失败时 tray=null 走零抛错路径）
    expect(tray.destroy).toHaveBeenCalledTimes(1);
    expect(b.disconnectTraySignals).toHaveBeenCalledTimes(1);
  });

  it('托盘创建失败（createSystemTray → null）：boot 照常走完，before-quit 零抛错', async () => {
    const win = fakeBootWindow();
    b.createMainWindow.mockReturnValue(win);
    h.getAllWindows.mockReturnValue([win]);
    h.appMock.whenReady.mockReturnValue(Promise.resolve());

    await loadMain();
    await flushBoot();

    expect(b.createSystemTray).toHaveBeenCalledTimes(1);
    expect(b.connectTraySignals).not.toHaveBeenCalled(); // 无托盘不接信号
    expect(() => getBeforeQuitCb()({ preventDefault: vi.fn() })).not.toThrow();
    await vi.waitFor(() => expect(h.appMock.quit).toHaveBeenCalledTimes(1));
  });

  // === 唤回路径显式激活应用（Ruling R-22，验收缺陷 D1）===
  it('second-instance（darwin）：唤回窗口后 app.focus({ steal: true }) 恰一次', async () => {
    const win = mkWindow({ visible: false, minimized: false });
    h.getAllWindows.mockReturnValue([win]);
    await loadMain();
    // loadMain 之后注入（resetModules 语义，见 injectAppFocus 注释）
    const { appFocus, restore } = await injectAppFocus();
    try {
      withPlatform('darwin', () => getSecondInstanceCb()());

      // bringToFront 真实序列 + darwin 显式激活应用
      expect(win.show).toHaveBeenCalledTimes(1);
      expect(win.focus).toHaveBeenCalledTimes(1);
      expect(appFocus).toHaveBeenCalledTimes(1);
      expect(appFocus).toHaveBeenCalledWith({ steal: true });
    } finally {
      restore();
    }
  });

  it('activate（darwin）：唤回窗口后 app.focus({ steal: true }) 恰一次', async () => {
    const win = mkWindow({ visible: false, minimized: false });
    h.getAllWindows.mockReturnValue([win]);
    await loadMain();
    const { appFocus, restore } = await injectAppFocus();
    try {
      withPlatform('darwin', () => getActivateCb()());

      expect(win.show).toHaveBeenCalledTimes(1);
      expect(win.focus).toHaveBeenCalledTimes(1);
      expect(appFocus).toHaveBeenCalledTimes(1);
      expect(appFocus).toHaveBeenCalledWith({ steal: true });
      expect(b.createMainWindow).not.toHaveBeenCalled(); // 已有窗口不重建
    } finally {
      restore();
    }
  });
});
