// electron/tests/window-close-wiring.test.ts
//
// 主窗口关闭面接线（spec 2026-12-29-system-tray Task 11）：真实 window.ts +
// mock electron——锁两件事：
//   1. close 处理器先 saveWindowState（照旧落盘）再 handleWindowClose（次序锁——
//      关闭询问弹起前窗口状态必须已落盘）
//   2. query-session-end 与 session-end（Windows 注销 / 关机）→ markAppQuitting
//      置位放行闩（Electron 44 的 query-session-end 是 BaseWindow 事件、App 没有
//      session-end 事件，故注册点在主窗口而非 app——single-instance.test.ts
//      的 app 级断言锁不到这里，本文件是它唯一的行为锁）
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => {
  /** 记录 (event, handler) 注册的窗口事件表 */
  const winHandlers = new Map<string, Array<(...args: unknown[]) => void>>();
  const saveWindowState = vi.fn();
  const loadWindowState = vi.fn((): null => null);
  const clampToDisplays = vi.fn();
  const attachRendererDiagnostics = vi.fn();
  const handleWindowClose = vi.fn();
  const markAppQuitting = vi.fn();
  /** BrowserWindow 构造产出的假窗口（构造时写入） */
  let win: Record<string, unknown> | null = null;
  return {
    winHandlers,
    getWin: (): Record<string, unknown> | null => win,
    setWin: (w: Record<string, unknown>): void => {
      win = w;
    },
    saveWindowState,
    loadWindowState,
    clampToDisplays,
    attachRendererDiagnostics,
    handleWindowClose,
    markAppQuitting,
  };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    on: vi.fn(),
    getPath: vi.fn((): string => '/tmp/window-wiring-userData'),
    getName: vi.fn((): string => 'Momo Studio'),
  },
  BrowserWindow: class {
    constructor() {
      const win = {
        on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
          const list = h.winHandlers.get(event) ?? [];
          list.push(cb);
          h.winHandlers.set(event, list);
        }),
        once: vi.fn(),
        maximize: vi.fn(),
        isMaximized: vi.fn((): boolean => false),
        getNormalBounds: vi.fn((): { x: number; y: number; width: number; height: number } => ({
          x: 1,
          y: 2,
          width: 960,
          height: 600,
        })),
        loadFile: vi.fn(),
        loadURL: vi.fn(),
        show: vi.fn(),
        webContents: {
          on: vi.fn(),
          setWindowOpenHandler: vi.fn(),
          send: vi.fn(),
          openDevTools: vi.fn(),
        },
      };
      // window.ts 拿的是 `new BrowserWindow(...)` 的实例本身——方法直接上实例
      Object.assign(this, win);
      h.setWin(this as unknown as Record<string, unknown>);
    }
  },
  shell: { openExternal: vi.fn() },
  screen: { getAllDisplays: vi.fn((): unknown[] => []) },
}));

vi.mock('../src/main/window-state', () => ({
  loadWindowState: h.loadWindowState,
  saveWindowState: h.saveWindowState,
  clampToDisplays: h.clampToDisplays,
}));
vi.mock('../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/main/renderer-diagnostics', () => ({
  attachRendererDiagnostics: h.attachRendererDiagnostics,
}));
vi.mock('../src/main/close-behavior', () => ({
  handleWindowClose: h.handleWindowClose,
  markAppQuitting: h.markAppQuitting,
}));

import { createMainWindow } from '../src/main/window';

/** 取某事件已注册的全部处理器（未注册即红） */
function handlersOf(event: string): Array<(...args: unknown[]) => void> {
  const list = h.winHandlers.get(event);
  if (!list || list.length === 0) throw new Error(`window 未注册 ${event} 处理器`);
  return list;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.winHandlers.clear();
  h.loadWindowState.mockReturnValue(null);
});

describe('主窗口关闭面接线（Task 11）', () => {
  it('close：先 saveWindowState（照旧落盘）再 handleWindowClose（拦截/询问）', () => {
    createMainWindow();
    const closeHandlers = handlersOf('close');
    expect(closeHandlers).toHaveLength(1);

    const ev = { preventDefault: vi.fn() };
    closeHandlers[0]!(ev);

    expect(h.saveWindowState).toHaveBeenCalledTimes(1);
    expect(h.saveWindowState).toHaveBeenCalledWith({
      x: 1,
      y: 2,
      width: 960,
      height: 600,
      maximized: false,
    });
    expect(h.handleWindowClose).toHaveBeenCalledTimes(1);
    expect(h.handleWindowClose).toHaveBeenCalledWith(h.getWin(), ev);
    // 次序：状态先落盘、协调器后介入
    expect(h.saveWindowState.mock.invocationCallOrder[0]).toBeLessThan(
      h.handleWindowClose.mock.invocationCallOrder[0]!,
    );
  });

  it('query-session-end：置位退出放行闩（与 before-quit 同口径）', () => {
    createMainWindow();
    const sessionEndHandlers = handlersOf('query-session-end');
    expect(sessionEndHandlers).toHaveLength(1);

    expect(h.markAppQuitting).not.toHaveBeenCalled();
    const ev = { preventDefault: vi.fn() };
    sessionEndHandlers[0]!(ev);
    expect(h.markAppQuitting).toHaveBeenCalledTimes(1);
    // 关机闩只置位、不 preventDefault（不拖住 Windows 关机——本文件唯一的锁）
    expect(ev.preventDefault).not.toHaveBeenCalled();
  });

  it('关机闩（Ruling R-19）：query-session-end 与 session-end 各挂一个、依次触发各置位一次', () => {
    createMainWindow();
    // 两个事件都注册（只挂 query-session-end 时本用例在 handlersOf 即红——
    // WM_ENDSESSION 之后 Electron 是否再经 close 没有把握，R-19 要求两个都挂）
    const queryHandlers = handlersOf('query-session-end');
    const endHandlers = handlersOf('session-end');
    expect(queryHandlers).toHaveLength(1);
    expect(endHandlers).toHaveLength(1);

    // 依次触发：各置位一次（闩的「置位后 handleWindowClose 放行」语义由
    // close-behavior.test.ts 的既有用例锁定，这里锁窗口接线面）
    expect(h.markAppQuitting).not.toHaveBeenCalled();
    const queryEv = { preventDefault: vi.fn() };
    queryHandlers[0]!(queryEv);
    expect(h.markAppQuitting).toHaveBeenCalledTimes(1);
    const endEv = { preventDefault: vi.fn() };
    endHandlers[0]!(endEv);
    expect(h.markAppQuitting).toHaveBeenCalledTimes(2);
    // 两个关机回调都只置位、不 preventDefault（不拖住 Windows 关机——本文件唯一的锁）
    expect(queryEv.preventDefault).not.toHaveBeenCalled();
    expect(endEv.preventDefault).not.toHaveBeenCalled();
  });
});
