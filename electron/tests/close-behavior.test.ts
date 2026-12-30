// electron/tests/close-behavior.test.ts
//
// 关闭协调器（spec 2026-12-29-system-tray §5.6）：决策表六行、handleWindowClose 的
// 拦截 / 缩回 / 询问 / 降级、退出放行、resolveWindowClose 的往返与过期拒绝。
// 纯逻辑——假窗口（记录调用序列）+ vi.fn() 的 deps；logger 用 spyOn 静音（不 mock 模块）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { logger } from '../src/main/logger';
import {
  installCloseBehavior,
  markAppQuitting,
  handleWindowClose,
  resolveWindowClose,
  resolveCloseBehavior,
  resolveCloseAction,
  resolveCloseDecisionPlatform,
  __resetCloseBehaviorForTest,
  type CloseBehaviorDeps,
} from '../src/main/close-behavior';
import type { WindowPort } from '../src/main/tray/tray-types';
import type { CloseBehavior } from '../src/main/settings/crud';

// 日志静音（降级 warn 断言走 spy，不污染测试输出）
let warnSpy: ReturnType<typeof vi.spyOn>;

/** 记录方法调用序列的假窗口（完整 WindowPort 形状） */
function makeFakeWindow(
  opts: { minimized?: boolean; destroyed?: boolean; wcDestroyed?: boolean; crashed?: boolean } = {},
) {
  const calls: string[] = [];
  const send = vi.fn((channel: string, payload: unknown) => {
    calls.push(`send(${channel}:${JSON.stringify(payload)})`);
  });
  const win: WindowPort = {
    isFocused: () => true,
    isMinimized: () => {
      calls.push('isMinimized');
      return opts.minimized ?? false;
    },
    restore: () => {
      calls.push('restore');
    },
    show: () => {
      calls.push('show');
    },
    hide: () => {
      calls.push('hide');
    },
    focus: () => {
      calls.push('focus');
    },
    setSkipTaskbar: (skip: boolean) => {
      calls.push(`setSkipTaskbar(${skip})`);
    },
    isDestroyed: () => opts.destroyed ?? false,
    webContents: {
      send,
      isDestroyed: () => opts.wcDestroyed ?? false,
      isCrashed: () => opts.crashed ?? false,
    },
  };
  return { win, calls, send };
}

type SpyFn = ReturnType<typeof vi.fn>;
/** 假 deps（vi.fn() 记录调用；platform / 行为 / 托盘可用性 / 决策平台覆盖可改） */
function makeDeps(
  over: Partial<
    Pick<CloseBehaviorDeps, 'platform' | 'decisionPlatform' | 'isTrayAvailable' | 'getBehavior'>
  > = {},
) {
  return {
    platform: ('win32' as NodeJS.Platform),
    isTrayAvailable: vi.fn(() => true) as SpyFn,
    getBehavior: vi.fn((): CloseBehavior => 'ask') as SpyFn,
    saveBehavior: vi.fn() as SpyFn,
    quit: vi.fn() as SpyFn,
    ...over,
  };
}

beforeEach(() => {
  warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  __resetCloseBehaviorForTest();
});

afterEach(() => {
  warnSpy.mockRestore();
  __resetCloseBehaviorForTest();
});

describe('close-behavior', () => {
  it('resolveCloseBehavior：undefined / 非法串 / null → ask；三个合法值原样', () => {
    expect(resolveCloseBehavior(undefined)).toBe('ask');
    expect(resolveCloseBehavior('bogus')).toBe('ask');
    expect(resolveCloseBehavior(null)).toBe('ask');
    expect(resolveCloseBehavior(123)).toBe('ask');
    expect(resolveCloseBehavior('ask')).toBe('ask');
    expect(resolveCloseBehavior('tray')).toBe('tray');
    expect(resolveCloseBehavior('quit')).toBe('quit');
  });

  it('决策表六行逐行', () => {
    const mk = (p: Partial<{ platform: NodeJS.Platform; behavior: CloseBehavior; trayAvailable: boolean }>) => ({
      platform: 'win32' as NodeJS.Platform,
      behavior: 'ask' as CloseBehavior,
      trayAvailable: true,
      ...p,
    });
    // ① darwin → hide（优先级最高：托盘不可用也 hide）
    expect(resolveCloseAction(mk({ platform: 'darwin' }))).toBe('hide');
    expect(resolveCloseAction(mk({ platform: 'darwin', trayAvailable: false }))).toBe('hide');
    // ② tray 且托盘可用 → hide
    expect(resolveCloseAction(mk({ behavior: 'tray' }))).toBe('hide');
    // ③ tray 但托盘不可用 → quit
    expect(resolveCloseAction(mk({ behavior: 'tray', trayAvailable: false }))).toBe('quit');
    // ④ quit → quit（托盘可用与否无关）
    expect(resolveCloseAction(mk({ behavior: 'quit' }))).toBe('quit');
    expect(resolveCloseAction(mk({ behavior: 'quit', trayAvailable: false }))).toBe('quit');
    // ⑤ ask 且托盘可用 → prompt
    expect(resolveCloseAction(mk({ behavior: 'ask' }))).toBe('prompt');
    // ⑥ ask 但托盘不可用 → quit
    expect(resolveCloseAction(mk({ behavior: 'ask', trayAvailable: false }))).toBe('quit');
  });

  it('darwin 关闭 → hide，不弹询问', () => {
    const deps = makeDeps({ platform: 'darwin' });
    installCloseBehavior(deps);
    const { win, calls, send } = makeFakeWindow();
    const ev = { preventDefault: vi.fn() };

    handleWindowClose(win, ev);

    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['hide']);
    expect(send).not.toHaveBeenCalled();
    expect(deps.quit).not.toHaveBeenCalled();
    expect(deps.saveBehavior).not.toHaveBeenCalled();
  });

  it('ask + 最小化窗口 → bringToFront 序列后 send("window:closeRequested", { requestId: 1 })', () => {
    const deps = makeDeps();
    installCloseBehavior(deps);
    const { win, calls, send } = makeFakeWindow({ minimized: true });
    const ev = { preventDefault: vi.fn() };

    handleWindowClose(win, ev);

    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([
      'isMinimized',
      'restore',
      'show',
      'setSkipTaskbar(false)',
      'focus',
      'send(window:closeRequested:{"requestId":1})',
    ]);
    expect(send).toHaveBeenCalledWith('window:closeRequested', { requestId: 1 });
    expect(deps.quit).not.toHaveBeenCalled();
    expect(deps.saveBehavior).not.toHaveBeenCalled();
  });

  it('getBehavior 抛错（设置读取失败）→ 不 preventDefault、warn 一条、窗口零调用、不退出', () => {
    const boom = new Error('坏 JSON');
    const deps = makeDeps({ getBehavior: vi.fn(() => {
      throw boom;
    }) });
    installCloseBehavior(deps);
    const { win, calls, send } = makeFakeWindow();
    const ev = { preventDefault: vi.fn() };

    handleWindowClose(win, ev);

    // 先算决策再拦截：决策抛错 → 不 preventDefault（按系统默认关闭处理），窗口零调用
    expect(ev.preventDefault).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('关闭决策计算失败，按关闭处理', { error: boom });
    expect(calls).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(deps.quit).not.toHaveBeenCalled();
  });

  it('darwin 决策不读设置：getBehavior 抛错仍恒 hide（B1）——preventDefault 恰一次、窗口 hide、getBehavior 未被调、无 warn', () => {
    const deps = makeDeps({
      platform: 'darwin',
      getBehavior: vi.fn(() => {
        throw new Error('坏 JSON');
      }),
    });
    installCloseBehavior(deps);
    const { win, calls, send } = makeFakeWindow();
    const ev = { preventDefault: vi.fn() };

    handleWindowClose(win, ev);

    // darwin 不读设置（B1）：设置读取抛错不影响决策——恒 hide，不是「按关闭处理」
    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['hide']);
    expect(deps.getBehavior).not.toHaveBeenCalled();
    expect(deps.isTrayAvailable).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(deps.quit).not.toHaveBeenCalled();
  });

  it('behavior=quit → preventDefault 后直接 deps.quit()，不缩回不询问', () => {
    const deps = makeDeps({ getBehavior: vi.fn((): CloseBehavior => 'quit') });
    installCloseBehavior(deps);
    const { win, calls, send } = makeFakeWindow();
    const ev = { preventDefault: vi.fn() };

    handleWindowClose(win, ev);

    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    expect(deps.quit).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(deps.saveBehavior).not.toHaveBeenCalled();
  });

  it('待答复期间再点关闭 → 发新 requestId（2），不是忽略', () => {
    const deps = makeDeps();
    installCloseBehavior(deps);
    const { win, send } = makeFakeWindow();
    const ev1 = { preventDefault: vi.fn() };
    handleWindowClose(win, ev1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith('window:closeRequested', { requestId: 1 });

    // 第二次 close：照样 preventDefault + 发新号，覆盖旧待答复项
    const ev2 = { preventDefault: vi.fn() };
    handleWindowClose(win, ev2);
    expect(ev2.preventDefault).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith('window:closeRequested', { requestId: 2 });

    // 旧号 1 已被覆盖：用 1 回答不生效，用 2 回答生效
    expect(resolveWindowClose(win, { requestId: 1, action: 'cancel', remember: false })).toEqual({
      ok: false,
    });
    expect(resolveWindowClose(win, { requestId: 2, action: 'cancel', remember: false })).toEqual({
      ok: true,
    });
    expect(deps.quit).not.toHaveBeenCalled(); // cancel 回答不退出
  });

  it('resolve tray + remember → hide 且 saveBehavior("tray")；cancel + remember → 不保存', () => {
    const deps = makeDeps();
    installCloseBehavior(deps);
    const { win, calls } = makeFakeWindow();

    // 第一轮：tray + remember=true → 保存并缩回托盘（win32：hide → setSkipTaskbar(true)）
    handleWindowClose(win, { preventDefault: vi.fn() });
    expect(resolveWindowClose(win, { requestId: 1, action: 'tray', remember: true })).toEqual({
      ok: true,
    });
    expect(deps.saveBehavior).toHaveBeenCalledTimes(1);
    expect(deps.saveBehavior).toHaveBeenCalledWith('tray');
    expect(calls.filter((c) => c.startsWith('send'))).toHaveLength(1);
    expect(calls.filter((c) => c === 'hide' || c === 'setSkipTaskbar(true)')).toEqual([
      'hide',
      'setSkipTaskbar(true)',
    ]);

    // 第二轮：cancel + remember=true → 清待答复、不保存、不动窗口
    handleWindowClose(win, { preventDefault: vi.fn() });
    expect(resolveWindowClose(win, { requestId: 2, action: 'cancel', remember: true })).toEqual({
      ok: true,
    });
    expect(deps.saveBehavior).toHaveBeenCalledTimes(1); // 仍是第一轮那一次
    expect(deps.quit).not.toHaveBeenCalled(); // cancel 不退出（quit 在 deps 上，不在窗口录制器里）
    expect(calls.filter((c) => c.startsWith('send'))).toHaveLength(2); // 每轮询问各一次，cancel 不再询问
    // 第二轮没有再次 hide / setSkipTaskbar(true)
    expect(calls.filter((c) => c === 'hide')).toHaveLength(1);
    expect(calls.filter((c) => c === 'setSkipTaskbar(true)')).toHaveLength(1);
  });

  it('resolve 的 requestId 过期 → { ok: false } 且零副作用；win 为空 → { ok: false }', () => {
    const deps = makeDeps();
    installCloseBehavior(deps);
    const { win, calls, send } = makeFakeWindow();
    handleWindowClose(win, { preventDefault: vi.fn() }); // 待答复 = 1

    // 错号：拒绝且零副作用（不清待答复、不保存、不动窗口）
    expect(resolveWindowClose(win, { requestId: 99, action: 'tray', remember: true })).toEqual({
      ok: false,
    });
    expect(deps.saveBehavior).not.toHaveBeenCalled();
    expect(deps.quit).not.toHaveBeenCalled();
    expect(calls.filter((c) => c === 'hide')).toHaveLength(0);

    // win 为 null：同样拒绝且零副作用
    expect(resolveWindowClose(null, { requestId: 1, action: 'quit', remember: true })).toEqual({
      ok: false,
    });
    expect(deps.saveBehavior).not.toHaveBeenCalled();
    expect(deps.quit).not.toHaveBeenCalled();

    // 待答复项未被过期请求消耗：正确号码仍可回答
    expect(resolveWindowClose(win, { requestId: 1, action: 'quit', remember: false })).toEqual({
      ok: true,
    });
    expect(deps.quit).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('渲染层已崩溃 → 降级 hide + warn，不发询问', () => {
    const deps = makeDeps();
    installCloseBehavior(deps);
    const { win, calls, send } = makeFakeWindow({ crashed: true });
    const ev = { preventDefault: vi.fn() };

    handleWindowClose(win, ev);

    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['hide', 'setSkipTaskbar(true)']);
    expect(send).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('渲染层不可用，关闭询问降级为缩回托盘');
  });

  it('渲染层 webContents 已销毁 → 降级 hide + warn，不发询问', () => {
    const deps = makeDeps();
    installCloseBehavior(deps);
    const { win, calls, send } = makeFakeWindow({ wcDestroyed: true });
    const ev = { preventDefault: vi.fn() };

    handleWindowClose(win, ev);

    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['hide', 'setSkipTaskbar(true)']);
    expect(send).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('渲染层不可用，关闭询问降级为缩回托盘');
  });

  it('markAppQuitting 之后 handleClose 放行、不 preventDefault、不发询问——即使有待答复项', () => {
    const deps = makeDeps();
    installCloseBehavior(deps);
    const { win, send, calls } = makeFakeWindow();

    // 先来一次 close，留下待答复项 1
    handleWindowClose(win, { preventDefault: vi.fn() });
    expect(send).toHaveBeenCalledTimes(1);

    // 退出中：再来一次 close 直接放行
    markAppQuitting();
    const ev = { preventDefault: vi.fn() };
    handleWindowClose(win, ev);

    expect(ev.preventDefault).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1); // 没有第二次询问
    expect(calls.filter((c) => c === 'hide')).toHaveLength(0); // 没有缩回
    // 待答复项不被关闭路径消耗（放行分支直接 return）：1 号回答仍然有效
    expect(resolveWindowClose(win, { requestId: 1, action: 'cancel', remember: false })).toEqual({
      ok: true,
    });
    expect(deps.quit).not.toHaveBeenCalled();
  });

  it('未 install 时 handleWindowClose 放行', () => {
    const { win, calls, send } = makeFakeWindow();
    const ev = { preventDefault: vi.fn() };

    handleWindowClose(win, ev);

    expect(ev.preventDefault).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('未 install 时 resolveWindowClose 返回 { ok: false }', () => {
    const { win, calls } = makeFakeWindow();
    expect(resolveWindowClose(win, { requestId: 1, action: 'tray', remember: true })).toEqual({
      ok: false,
    });
    expect(calls).toEqual([]);
  });
});

// === resolveCloseDecisionPlatform（Ruling R-9：仅验收用的决策平台覆盖）===
// macOS 上关闭恒隐藏、询问卡永不出现——没有这个覆盖，关闭询问 / 缩回 / 退出的
// 整套决策流在交给 Windows 负责人之前零真机验证。覆盖只改 resolveCloseAction
// 的 platform 输入；hideToTray / bringToFront 的平台分支仍用真实 platform。
describe('resolveCloseDecisionPlatform（Ruling R-9）', () => {
  it('合法值覆盖：win32 / linux / darwin 原样返回', () => {
    expect(resolveCloseDecisionPlatform('win32', 'darwin')).toBe('win32');
    expect(resolveCloseDecisionPlatform('linux', 'darwin')).toBe('linux');
    expect(resolveCloseDecisionPlatform('darwin', 'win32')).toBe('darwin');
  });

  it('非法值 / undefined / 空串 / 大小写不符 → 回落 fallback', () => {
    expect(resolveCloseDecisionPlatform(undefined, 'darwin')).toBe('darwin');
    expect(resolveCloseDecisionPlatform('bogus', 'win32')).toBe('win32');
    expect(resolveCloseDecisionPlatform('', 'linux')).toBe('linux');
    expect(resolveCloseDecisionPlatform('WIN32', 'darwin')).toBe('darwin');
  });

  it('decisionPlatform=win32 + platform=darwin + behavior=tray → 决策 hide 且窗口序列里没有 setSkipTaskbar', () => {
    // 决策按 win32 走「tray → hide」；缩回动作按真实 darwin 平台（hide 不动任务栏）
    const deps = makeDeps({
      platform: 'darwin',
      decisionPlatform: 'win32',
      getBehavior: vi.fn((): CloseBehavior => 'tray'),
    });
    installCloseBehavior(deps);
    const { win, calls, send } = makeFakeWindow();
    const ev = { preventDefault: vi.fn() };

    handleWindowClose(win, ev);

    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['hide']);
    expect(calls.some((c) => c.startsWith('setSkipTaskbar'))).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(deps.quit).not.toHaveBeenCalled();
    expect(deps.saveBehavior).not.toHaveBeenCalled();
  });
});
