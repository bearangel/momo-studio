// electron/tests/tray/tray-electron.test.ts
//
// 托盘 Electron 装配层（设计 2026-12-29 系统托盘 Task 11）：三条契约——正常路径 /
// new Tray 抛错 / 菜单模板两平台形态。electron 桩注入方式沿用 tray-icons.test.ts
//（vi.mock 拦不到 electron-access 内部的 raw require → __setElectronApisForTest）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { BrowserWindow, Menu, NativeImage, Tray } from 'electron';
import { createSystemTray } from '../../src/main/tray/tray-electron';
import { __setElectronApisForTest, type AppLike } from '../../src/main/electron-access';
import { logger } from '../../src/main/logger';

/** 记录构造入参与方法调用的 Tray 假件 */
class FakeTray {
  static instances: FakeTray[] = [];
  /** 构造入参（创建用的图）与 setImage 依序混排 */
  readonly images: unknown[] = [];
  /** 方法调用记录（setToolTip(...) / setImage / on(click) …） */
  /** 已注册的事件回调（trigger 用——click 唤窗路径的驱动入口） */
  readonly handlers: Record<string, () => void> = {};
  readonly calls: string[] = [];
  constructor(image: unknown) {
    this.images.push(image);
    FakeTray.instances.push(this);
  }
  setToolTip(text: string): void {
    this.calls.push(`setToolTip(${text})`);
  }
  setImage(image: unknown): void {
    this.calls.push('setImage');
    this.images.push(image);
  }
  setContextMenu(_menu: unknown): void {
    this.calls.push('setContextMenu');
  }
  popUpContextMenu(_menu: unknown): void {
    this.calls.push('popUpContextMenu');
  }
  on(event: string, fn: () => void): void {
    this.calls.push(`on(${event})`);
    this.handlers[event] = fn;
  }
  destroy(): void {
    this.calls.push('destroy');
  }
  /** 触发已注册的事件回调（未注册即抛） */
  trigger(event: 'click' | 'right-click'): void {
    const fn = this.handlers[event];
    if (!fn) throw new Error(`FakeTray 未注册 ${event} 回调`);
    fn();
  }
}

/** new Tray 即抛的假件（缺图标 / 环境不支持的真实形态） */
class ExplodingTray {
  constructor(_image: unknown) {
    throw new Error('Tray 创建失败（模拟）');
  }
}

/** createFromPath 产出的假图（依序记录——第 0 张即常态图） */
let createdImages: Array<{ isEmpty: () => boolean; setTemplateImage: (v: boolean) => void }> = [];
/** Menu.buildFromTemplate 收到的模板（每次调用一条） */
let menuTemplates: unknown[][] = [];
/** app.on('browser-window-focus') 注册的处理器 */
let focusHandlers: Array<(...args: unknown[]) => void> = [];
/** app.off 收到的事件名 */
const offEvents: string[] = [];
const appOn = vi.fn((event: string, cb: (...args: unknown[]) => void) => {
  if (event === 'browser-window-focus') focusHandlers.push(cb);
});
const appOff = vi.fn((event: string) => {
  offEvents.push(event);
});
/** app.focus 的假件（R-22：darwin 唤回窗口后显式激活应用） */
const appFocus = vi.fn();

/** 注入 electron API 假件（Tray 构造可换成爆炸版） */
function injectApis(trayCtor: unknown = FakeTray): void {
  createdImages = [];
  menuTemplates = [];
  focusHandlers = [];
  offEvents.length = 0;
  FakeTray.instances = [];
  appOn.mockClear();
  appOff.mockClear();
  appFocus.mockClear();
  __setElectronApisForTest({
    // AppLike.on 是全量事件重载——假件按结构松配，显式转换（先例 tray-icons 的 as unknown as NativeImage）
    app: {
      isPackaged: false,
      on: appOn,
      off: appOff,
      focus: appFocus,
      getPath: vi.fn((): string => '/tmp/fake-userData'),
    } as unknown as AppLike,
    Tray: trayCtor as typeof Tray,
    Menu: {
      buildFromTemplate: (template: unknown[]) => {
        menuTemplates.push(template);
        return { template } as unknown as Menu;
      },
    } as unknown as typeof Menu,
    nativeImage: {
      createFromPath: (): NativeImage => {
        const img = {
          isEmpty: (): boolean => false,
          setTemplateImage: (_v: boolean): void => {},
        };
        createdImages.push(img);
        return img as unknown as NativeImage;
      },
    },
  });
}

/** createSystemTray 的装配依赖（vi.fn 记录；主窗口默认给假窗口——click 唤窗路径用） */
function makeDeps(): {
  getMainWindow: ReturnType<typeof vi.fn>;
  quit: ReturnType<typeof vi.fn>;
  fakeWin: {
    show: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
  };
} {
  const fakeWin = {
    isFocused: vi.fn((): boolean => false),
    isMinimized: vi.fn((): boolean => false),
    restore: vi.fn(),
    show: vi.fn(),
    hide: vi.fn(),
    focus: vi.fn(),
    setSkipTaskbar: vi.fn(),
    isDestroyed: vi.fn((): boolean => false),
    webContents: {
      send: vi.fn(),
      isDestroyed: vi.fn((): boolean => false),
      isCrashed: vi.fn((): boolean => false),
    },
  };
  return {
    getMainWindow: vi.fn((): BrowserWindow | null => fakeWin as unknown as BrowserWindow),
    quit: vi.fn(),
    fakeWin: { show: fakeWin.show, focus: fakeWin.focus },
  };
}

// ---- process.platform 覆盖（win32 菜单形态用；用后还原）--------------------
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

let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  injectApis();
  warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  vi.spyOn(logger, 'info').mockImplementation(() => undefined);
});

afterEach(() => {
  warnSpy.mockRestore();
  vi.mocked(logger.info).mockRestore();
  __setElectronApisForTest(null); // 还原真实探测（不泄漏到同进程其他测试文件）
  if (PLATFORM_DESCRIPTOR) {
    Object.defineProperty(process, 'platform', PLATFORM_DESCRIPTOR);
  }
});

describe('createSystemTray', () => {
  it('正常路径返回 available=true 的控制器，Tray 以常态图创建', () => {
    const deps = makeDeps();
    const controller = createSystemTray(deps);

    expect(controller).not.toBeNull();
    expect(controller!.available).toBe(true);

    // Tray 以常态图创建（loadTrayImages 先加载 normal——第 0 张即常态图）
    expect(FakeTray.instances).toHaveLength(1);
    const trayInstance = FakeTray.instances[0]!;
    expect(trayInstance.images[0]).toBe(createdImages[0]);
    // 提示语与左键唤窗已注册
    expect(trayInstance.calls).toContain('setToolTip(Momo Studio)');
    expect(trayInstance.calls).toContain('on(click)');
    // 焦点确认走应用级事件（只认主窗口的判断在控制器内），退订经 app.off
    expect(focusHandlers).toHaveLength(1);

    // 装配路径不主动探测主窗口（闭包按需取，调用发生在控制器消费时）
    expect(deps.getMainWindow).not.toHaveBeenCalled();
  });

  it('new Tray 抛错 → 返回 null，记 warn', () => {
    injectApis(ExplodingTray);
    const deps = makeDeps();

    const controller = createSystemTray(deps);

    expect(controller).toBeNull();
    // 控制器创建失败路径经适配 logger 落盘（event 作消息头）
    expect(warnSpy).toHaveBeenCalledWith(
      'tray_create_failed',
      expect.objectContaining({
        event: 'tray_create_failed',
        message: expect.stringContaining('Tray 创建失败'),
      }),
    );
    // 失败路径不订阅焦点
    expect(focusHandlers).toHaveLength(0);
  });

  it('菜单模板：darwin 为 role quit；win32 为「退出 Momo Studio」且 click 调 quit', () => {
    // darwin：模板只有 { role: 'quit' }——两段都显式钉平台，宿主平台（CI 有
    // windows-latest）不参与断言
    withPlatform('darwin', () => {
      const controller = createSystemTray(makeDeps());
      expect(controller).not.toBeNull();
      // darwin 不常驻菜单：右键弹出（win32 段对照断言 setContextMenu）
      const trayInstance = FakeTray.instances[0]!;
      expect(trayInstance.calls).toContain('on(right-click)');
      expect(trayInstance.calls).not.toContain('setContextMenu');
    });
    expect(menuTemplates).toHaveLength(1);
    expect(menuTemplates[0]).toEqual([{ role: 'quit' }]);

    // win32：模板是「退出 Momo Studio」，click 转发装配 quit
    let winDeps: ReturnType<typeof makeDeps> | null = null;
    withPlatform('win32', () => {
      winDeps = makeDeps();
      const controller = createSystemTray(winDeps);
      expect(controller).not.toBeNull();
      // 非 darwin 常驻菜单（右键不另注册）
      const trayInstance = FakeTray.instances[1]!;
      expect(trayInstance.calls).toContain('setContextMenu');
      expect(trayInstance.calls).not.toContain('on(right-click)');
    });
    expect(menuTemplates).toHaveLength(2);
    const template = menuTemplates[1] as Array<{ label?: string; click?: () => void }>;
    expect(template[0]!.label).toBe('退出 Momo Studio');
    template[0]!.click!();
    expect(winDeps!.quit).toHaveBeenCalledTimes(1);
  });

  // === 唤窗路径显式激活应用（Ruling R-22，验收缺陷 D1）===
  it('darwin：托盘 click → show / focus 之后 app.focus({ steal: true }) 被调恰一次', () => {
    withPlatform('darwin', () => {
      const deps = makeDeps();
      const controller = createSystemTray(deps);
      expect(controller).not.toBeNull();

      FakeTray.instances[0]!.trigger('click');

      // bringToFront 真实序列：show + focus（非最小化，无 restore）
      expect(deps.fakeWin.show).toHaveBeenCalledTimes(1);
      expect(deps.fakeWin.focus).toHaveBeenCalledTimes(1);
      // 显式激活应用：恰一次、参数 { steal: true }、在窗口 focus 之后
      expect(appFocus).toHaveBeenCalledTimes(1);
      expect(appFocus).toHaveBeenCalledWith({ steal: true });
      expect(appFocus.mock.invocationCallOrder[0]).toBeGreaterThan(
        deps.fakeWin.focus.mock.invocationCallOrder[0]!,
      );
    });
  });

  it('win32：托盘 click → show / focus 被调，app.focus 不被调', () => {
    withPlatform('win32', () => {
      const deps = makeDeps();
      const controller = createSystemTray(deps);
      expect(controller).not.toBeNull();

      FakeTray.instances[0]!.trigger('click');

      expect(deps.fakeWin.show).toHaveBeenCalledTimes(1);
      expect(deps.fakeWin.focus).toHaveBeenCalledTimes(1);
      // 非 darwin 不激活应用（win32 点击任务栏/托盘本就切前台）
      expect(appFocus).not.toHaveBeenCalled();
    });
  });
});
