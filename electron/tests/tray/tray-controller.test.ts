// electron/tests/tray/tray-controller.test.ts
//
// 托盘控制器（设计 2026-12-29 系统托盘 Task 7）：Electron 适配层的纯逻辑单测——
// TrayPort / 主窗口 / 调度器 / logger 全部手写替身注入，不 mock tray-attention
// （用真实闪烁状态机）；bringToFront 按 Ruling R-2 注入单参假实现（Task 8 落地
// 后由装配任务接真实现）。假 tray 在 destroy() 之后被调任何方法都抛，忠实模拟
// Electron「对已销毁 Tray 对象操作会抛」——用来钉住「销毁后不再碰 tray」的锁。
import { describe, it, expect } from 'vitest';
import { BLINK_INTERVAL_MS } from '../../src/main/tray/tray-attention';
import { createTrayController } from '../../src/main/tray/tray-controller';
import type { TrayControllerDeps } from '../../src/main/tray/tray-controller';
import type {
  AttentionInfo,
  AttentionScheduler,
  TrayPort,
  WindowPort,
} from '../../src/main/tray/tray-types';

/** 不透明的图标句柄（控制器只当不透明值透传，形状无关） */
const IMG_NORMAL = 'IMG_NORMAL';
const IMG_ALERT = 'IMG_ALERT';
/** 不透明的菜单句柄 */
const MENU = 'MENU';

/** 手写调度器替身：记录 setInterval / clearInterval 调用；clear 后回调不再触发 */
class FakeScheduler implements AttentionScheduler {
  /** setInterval 调用记录（按注册顺序，含请求的间隔毫秒） */
  readonly intervals: Array<{ ms: number }> = [];
  /** clearInterval 调用记录（按调用顺序，含传入的句柄） */
  readonly clearedHandles: unknown[] = [];

  private readonly active = new Map<unknown, { fn: () => void; ms: number }>();

  setInterval(fn: () => void, ms: number): unknown {
    const handle = { fakeIntervalId: this.intervals.length + 1 };
    this.intervals.push({ ms });
    this.active.set(handle, { fn, ms });
    return handle;
  }

  clearInterval(handle: unknown): void {
    this.clearedHandles.push(handle);
    this.active.delete(handle);
  }

  /** 推进时间：触发所有「以 ms 注册且未被 clear」的回调 */
  tick(ms: number): void {
    for (const entry of this.active.values()) {
      if (entry.ms === ms) entry.fn();
    }
  }
}

/** 假托盘：记录全部方法调用；destroy() 之后除 destroy 外的任何方法都抛（模拟 Electron） */
class FakeTray implements TrayPort {
  readonly tooltips: string[] = [];
  readonly images: unknown[] = [];
  readonly setContextMenus: unknown[] = [];
  readonly poppedMenus: unknown[] = [];
  /** on() 注册的回调（emit 触发） */
  readonly handlers = new Map<'click' | 'right-click', () => void>();
  /** destroy() 被调用的次数 */
  destroyCount = 0;
  destroyed = false;

  /** 已销毁的 tray 上任何操作都抛——Electron 真实行为（Tray.setImage 对已销毁对象会抛） */
  private assertAlive(): void {
    if (this.destroyed) throw new Error('Tray 已销毁：对已销毁对象的操作会抛');
  }

  setToolTip(text: string): void {
    this.assertAlive();
    this.tooltips.push(text);
  }

  setImage(image: unknown): void {
    this.assertAlive();
    this.images.push(image);
  }

  setContextMenu(menu: unknown): void {
    this.assertAlive();
    this.setContextMenus.push(menu);
  }

  popUpContextMenu(menu: unknown): void {
    this.assertAlive();
    this.poppedMenus.push(menu);
  }

  on(event: 'click' | 'right-click', fn: () => void): void {
    this.assertAlive();
    this.handlers.set(event, fn);
  }

  destroy(): void {
    this.destroyCount += 1;
    this.destroyed = true;
  }

  /** 测试触发已注册的回调 */
  emit(event: 'click' | 'right-click'): void {
    this.handlers.get(event)?.();
  }
}

/** 假主窗口：控制器只消费 isFocused / isDestroyed；其余方法空实现补齐接口形状 */
class FakeWindow implements WindowPort {
  focused = false;
  destroyedWin = false;

  isFocused(): boolean {
    return this.focused;
  }

  isDestroyed(): boolean {
    return this.destroyedWin;
  }

  isMinimized(): boolean {
    return false;
  }

  restore(): void {}

  show(): void {}

  hide(): void {}

  focus(): void {}

  setSkipTaskbar(skip: boolean): void {
    void skip;
  }

  webContents = {
    send: (_channel: string, ..._args: unknown[]) => {},
    isDestroyed: () => false,
    isCrashed: () => false,
  };
}

/** 组装被测控制器 + 全套替身；各替身的调用记录挂在返回值上供断言 */
function makeDeps(opts?: {
  platform?: NodeJS.Platform;
  createTrayError?: Error;
  /** onMainWindowFocus 订阅本身抛错（托盘已建成后的失败形态，B1 波及评审） */
  focusSubscribeError?: Error;
  /** 缺省给一个未销毁窗口；显式传 null 模拟无主窗口 */
  window?: FakeWindow | null;
}): {
  deps: TrayControllerDeps;
  tray: FakeTray;
  window: FakeWindow | null;
  scheduler: FakeScheduler;
  bringToFrontCalls: WindowPort[];
  quitCalls: unknown[];
  focusCallbacks: Array<() => void>;
  unsubscribeCalls: unknown[];
  onQuitCallbacks: Array<() => void>;
  warns: Array<Record<string, unknown>>;
  infos: Array<Record<string, unknown>>;
} {
  const tray = new FakeTray();
  const window = opts?.window !== undefined ? opts.window : new FakeWindow();
  const scheduler = new FakeScheduler();
  const bringToFrontCalls: WindowPort[] = [];
  const quitCalls: unknown[] = [];
  const focusCallbacks: Array<() => void> = [];
  const unsubscribeCalls: unknown[] = [];
  const onQuitCallbacks: Array<() => void> = [];
  const warns: Array<Record<string, unknown>> = [];
  const infos: Array<Record<string, unknown>> = [];

  const deps: TrayControllerDeps = {
    platform: opts?.platform ?? 'win32',
    createTray: () => {
      if (opts?.createTrayError) throw opts.createTrayError;
      return tray;
    },
    images: { normal: IMG_NORMAL, alert: IMG_ALERT },
    buildMenu: (onQuit) => {
      onQuitCallbacks.push(onQuit);
      return MENU;
    },
    getMainWindow: () => window,
    onMainWindowFocus: (fn) => {
      if (opts?.focusSubscribeError) throw opts.focusSubscribeError;
      focusCallbacks.push(fn);
      return () => {
        unsubscribeCalls.push(1);
      };
    },
    bringToFront: (win) => {
      bringToFrontCalls.push(win);
    },
    quit: () => {
      quitCalls.push(1);
    },
    scheduler,
    logger: {
      info: (obj) => {
        infos.push(obj);
      },
      warn: (obj) => {
        warns.push(obj);
      },
    },
  };

  return {
    deps,
    tray,
    window,
    scheduler,
    bringToFrontCalls,
    quitCalls,
    focusCallbacks,
    unsubscribeCalls,
    onQuitCallbacks,
    warns,
    infos,
  };
}

/** 一次提醒信号（来源随意——控制器不消费 source 本身） */
const info = (): AttentionInfo => ({ source: 'human-request', sessionId: 's1' });

describe('createTrayController', () => {
  it('createTray 抛错 → available=false，notify / showWindow / destroy 都不抛，记一条 warn', () => {
    const h = makeDeps({ createTrayError: new Error('boom') });
    const c = createTrayController(h.deps);

    expect(c.available).toBe(false);
    // 恰一条 warn，形状精确：event 固定、message 带 error.message
    expect(h.warns).toEqual([{ event: 'tray_create_failed', message: 'boom' }]);
    // 失败路径不记 info、不订阅焦点事件、不建菜单
    expect(h.infos).toHaveLength(0);
    expect(h.focusCallbacks).toHaveLength(0);
    expect(h.onQuitCallbacks).toHaveLength(0);

    // 三个公开方法都不抛
    expect(() => c.notify(info())).not.toThrow();
    expect(() => c.showWindow()).not.toThrow();
    expect(() => c.destroy()).not.toThrow();
    // 失败路径整体 no-op（R-16 / R-17）：不建闪烁定时器、不 bringToFront、无焦点退订
    expect(h.scheduler.intervals).toHaveLength(0);
    expect(h.bringToFrontCalls).toHaveLength(0);
    expect(h.unsubscribeCalls).toHaveLength(0);
  });

  it('onMainWindowFocus 订阅抛错 → available=false、tray.destroy() 恰一次、记一条 warn（B1 波及评审）', () => {
    const h = makeDeps({ focusSubscribeError: new Error('订阅失败') });
    const c = createTrayController(h.deps);

    // 托盘已建成但订阅失败：同样走创建失败清理——已建成的 Tray 必须有人回收
    expect(c.available).toBe(false);
    expect(h.tray.destroyCount).toBe(1);
    expect(h.warns).toEqual([{ event: 'tray_create_failed', message: '订阅失败' }]);
    expect(h.unsubscribeCalls).toHaveLength(0); // 订阅没成功就没有退订可调
    // 失败路径整体 no-op：三公开方法不抛、不二次 destroy
    expect(() => c.notify(info())).not.toThrow();
    expect(() => c.showWindow()).not.toThrow();
    expect(() => c.destroy()).not.toThrow();
    expect(h.tray.destroyCount).toBe(1);
    expect(h.focusCallbacks).toHaveLength(0);
  });

  it('win32：setToolTip("Momo Studio")、首帧常态、setContextMenu 被调；click → bringToFront + ack', () => {
    const h = makeDeps({ platform: 'win32' });
    const c = createTrayController(h.deps);

    expect(c.available).toBe(true);
    expect(h.tray.tooltips).toEqual(['Momo Studio']);
    expect(h.tray.images).toEqual([IMG_NORMAL]); // 首帧常态
    expect(h.tray.setContextMenus).toEqual([MENU]); // 非 darwin 常驻菜单

    // click → showWindow：bringToFront + ack（先让通知进入闪烁，ack 后回常态可观察）
    h.window!.focused = false;
    c.notify(info());
    expect(h.tray.images).toEqual([IMG_NORMAL, IMG_ALERT]);

    h.tray.emit('click');
    expect(h.bringToFrontCalls).toEqual([h.window]);
    expect(h.tray.images).toEqual([IMG_NORMAL, IMG_ALERT, IMG_NORMAL]); // ack 收敛
    expect(h.scheduler.clearedHandles).toHaveLength(1); // ack 清了定时器
  });

  it('darwin：不调 setContextMenu；right-click → popUpContextMenu；click → bringToFront', () => {
    const h = makeDeps({ platform: 'darwin' });
    const c = createTrayController(h.deps);

    expect(c.available).toBe(true);
    // 不常驻菜单，但菜单对象还是建了（右键弹出要用）
    expect(h.tray.setContextMenus).toEqual([]);
    expect(h.onQuitCallbacks).toHaveLength(1);

    h.tray.emit('right-click');
    expect(h.tray.poppedMenus).toEqual([MENU]);

    h.window!.focused = false;
    c.notify(info());
    expect(h.tray.images).toEqual([IMG_NORMAL, IMG_ALERT]);

    h.tray.emit('click');
    expect(h.bringToFrontCalls).toEqual([h.window]);
    expect(h.tray.images).toEqual([IMG_NORMAL, IMG_ALERT, IMG_NORMAL]);
  });

  it('菜单的退出回调 → quit() 恰一次', () => {
    const h = makeDeps({ platform: 'win32' });
    createTrayController(h.deps);

    expect(h.quitCalls).toHaveLength(0);
    h.onQuitCallbacks[0]?.();
    expect(h.quitCalls).toHaveLength(1);
  });

  it('窗口无焦点时 notify → 高亮；窗口有焦点时 notify → 不高亮', () => {
    const h = makeDeps({ platform: 'win32' });
    const c = createTrayController(h.deps);

    h.window!.focused = false;
    c.notify(info());
    expect(h.tray.images).toEqual([IMG_NORMAL, IMG_ALERT]); // 无焦点 → 立即高亮
    expect(h.scheduler.intervals).toHaveLength(1);
    expect(h.scheduler.intervals[0]?.ms).toBe(BLINK_INTERVAL_MS);

    // 先经应用级焦点事件回常态（ack），再置有焦点发通知——状态机此时不在闪烁，
    // 「有焦点 → 不高亮」才是可观测的（闪烁中两种取向的输出相同，断言是空的）
    h.focusCallbacks[0]?.();
    expect(h.tray.images).toEqual([IMG_NORMAL, IMG_ALERT, IMG_NORMAL]);

    h.window!.focused = true;
    c.notify(info());
    expect(h.tray.images).toEqual([IMG_NORMAL, IMG_ALERT, IMG_NORMAL]); // 有焦点 → 无新增
    expect(h.scheduler.intervals).toHaveLength(1); // 不新建定时器
  });

  it('主窗口已销毁时按无焦点处理：notify 照常高亮、showWindow 不 bringToFront 也不抛', () => {
    const h = makeDeps({ platform: 'win32' });
    const c = createTrayController(h.deps);

    // 对照段：窗口未销毁且有焦点 → notify 不高亮（钉住 isDestroyed 支路的判别力——
    // 若「有焦点」判定被替换成恒 false，这一段先红）
    h.window!.focused = true;
    c.notify(info());
    expect(h.tray.images).toEqual([IMG_NORMAL]);
    expect(h.scheduler.intervals).toHaveLength(0);

    // 窗口标记已销毁（isDestroyed()=true），焦点标志仍为 true → 按无焦点处理
    h.window!.destroyedWin = true;
    c.notify(info());
    expect(h.tray.images).toEqual([IMG_NORMAL, IMG_ALERT]);
    expect(h.scheduler.intervals).toHaveLength(1);

    // showWindow：已销毁窗口不 bringToFront、不抛（ack 照常收敛）
    expect(() => c.showWindow()).not.toThrow();
    expect(h.bringToFrontCalls).toHaveLength(0);
    expect(h.tray.images).toEqual([IMG_NORMAL, IMG_ALERT, IMG_NORMAL]);
  });

  it('应用级焦点事件（主窗口）→ ack（停止闪烁）', () => {
    const h = makeDeps({ platform: 'win32' });
    const c = createTrayController(h.deps);

    h.window!.focused = false;
    c.notify(info());
    expect(h.tray.images).toEqual([IMG_NORMAL, IMG_ALERT]);

    // 应用级焦点事件回调（onMainWindowFocus 注册的那个）→ ack
    h.focusCallbacks[0]?.();
    expect(h.tray.images).toEqual([IMG_NORMAL, IMG_ALERT, IMG_NORMAL]);
    expect(h.scheduler.clearedHandles).toHaveLength(1);

    // 定时器已清：tick 不再翻转
    h.scheduler.tick(BLINK_INTERVAL_MS);
    expect(h.tray.images).toEqual([IMG_NORMAL, IMG_ALERT, IMG_NORMAL]);
  });

  it('getMainWindow() 为 null 时 notify 按无焦点处理、showWindow 不抛', () => {
    const h = makeDeps({ window: null });
    const c = createTrayController(h.deps);

    c.notify(info());
    expect(h.tray.images).toEqual([IMG_NORMAL, IMG_ALERT]); // 无窗口 → 按无焦点 → 高亮

    expect(() => c.showWindow()).not.toThrow();
    expect(h.bringToFrontCalls).toHaveLength(0); // 没窗口就没有 bringToFront
    expect(h.tray.images).toEqual([IMG_NORMAL, IMG_ALERT, IMG_NORMAL]); // ack 照常收敛
  });

  it('destroy → tray.destroy()、焦点退订、定时器清掉', () => {
    const h = makeDeps({ platform: 'win32' });
    const c = createTrayController(h.deps);

    h.window!.focused = false;
    c.notify(info());
    expect(h.scheduler.intervals).toHaveLength(1); // 闪烁中

    c.destroy();
    expect(h.tray.destroyCount).toBe(1);
    expect(h.unsubscribeCalls).toHaveLength(1);
    expect(h.scheduler.clearedHandles).toHaveLength(1);
    expect(h.tray.images).toEqual([IMG_NORMAL, IMG_ALERT, IMG_NORMAL]); // reset 回常态

    // 定时器清掉后 tick 不再翻转
    h.scheduler.tick(BLINK_INTERVAL_MS);
    expect(h.tray.images).toEqual([IMG_NORMAL, IMG_ALERT, IMG_NORMAL]);
  });

  it('destroy 之后再调 notify / showWindow / destroy 都不抛、不碰 tray', () => {
    const h = makeDeps({ platform: 'win32' });
    const c = createTrayController(h.deps);

    // 先让通知进入闪烁
    h.window!.focused = false;
    c.notify(info());
    expect(h.tray.images).toEqual([IMG_NORMAL, IMG_ALERT]);

    c.destroy();
    const imagesAfterDestroy = h.tray.images.length;
    const bringsAfterDestroy = h.bringToFrontCalls.length;

    // 假 tray 对已销毁对象的任何方法调用都抛——这三个调用没抛即证明没碰 tray
    expect(() => c.notify(info())).not.toThrow();
    expect(() => c.showWindow()).not.toThrow();
    expect(() => c.destroy()).not.toThrow();

    expect(h.tray.images).toHaveLength(imagesAfterDestroy);
    expect(h.tray.destroyCount).toBe(1); // 没有二次 destroy
    expect(h.bringToFrontCalls).toHaveLength(bringsAfterDestroy);
    expect(h.unsubscribeCalls).toHaveLength(1); // 焦点退订只发生一次
    expect(h.scheduler.clearedHandles).toHaveLength(1); // 定时器只清一次
    expect(h.scheduler.intervals).toHaveLength(1); // 销毁后的 notify 不新建闪烁定时器
  });
});
