// renderer/src/components/settings/AppearanceSettings.test.tsx
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, fireEvent } from '@testing-library/react';
import { AppearanceSettings } from './AppearanceSettings';
import { useThemeStore } from '../../stores/theme.store';
import { ipc } from '../../ipc/client';
import type { GlobalSettings } from '../../ipc/types';

// ipc 全量 mock：外观页挂载会读平台与全局设置。window.api 桩经 Proxy 缓存命名空间，
// 「安装桩之后再替换成员」对组件不可见——所以 mock 在工厂里给全，用例内只用
// mockReturnValue / mockResolvedValue 调整返回值（2026-12-29 系统托盘 Task 13）。
vi.mock('../../ipc/client', () => ({
  ipc: {
    system: { getPlatform: vi.fn(() => 'win32') },
    settings: {
      getGlobal: vi.fn(async () => ({ closeBehavior: 'ask' })),
      updateGlobal: vi.fn(async () => ({})),
    },
  },
}));

// GlobalSettings 必填字段的桩；closeBehavior 传 undefined 即缺省（验 ?? 'ask' 回落）
function stubGlobal(closeBehavior?: 'ask' | 'tray' | 'quit'): GlobalSettings {
  return {
    maxToolCalls: 10,
    auditQuotaMb: 100,
    ...(closeBehavior === undefined ? {} : { closeBehavior }),
  };
}

describe('AppearanceSettings', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove('dark');
    useThemeStore.setState({ mode: 'system', resolved: 'light' });
    vi.clearAllMocks();
    // clearAllMocks 只清调用记录、不清实现——这里显式重设默认返回值，
    // 覆盖上一个用例可能改过的 mockResolvedValue / mockReturnValue
    vi.mocked(ipc.system.getPlatform).mockReturnValue('win32');
    vi.mocked(ipc.settings.getGlobal).mockResolvedValue(stubGlobal('ask'));
    vi.mocked(ipc.settings.updateGlobal).mockResolvedValue(stubGlobal('ask'));
  });

  it('渲染主题模式分段控件（浅色/深色/跟随系统）', () => {
    render(<AppearanceSettings />);
    expect(screen.getByRole('radiogroup', { name: '主题模式' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '跟随系统' })).toBeInTheDocument();
  });

  it('切换到深色：html 加 .dark 且持久化', () => {
    render(<AppearanceSettings />);
    fireEvent.click(screen.getByRole('radio', { name: '深色' }));
    expect(useThemeStore.getState().mode).toBe('dark');
    expect(localStorage.getItem('momo.theme')).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
  });

  it('切回浅色：html 移除 .dark', () => {
    render(<AppearanceSettings />);
    fireEvent.click(screen.getByRole('radio', { name: '深色' }));
    fireEvent.click(screen.getByRole('radio', { name: '浅色' }));
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(localStorage.getItem('momo.theme')).toBe('light');
  });

  it('win32：渲染「关闭窗口时」分段控件（每次询问 / 缩回托盘 / 退出应用），初值取 getGlobal().closeBehavior ?? "ask"', async () => {
    vi.mocked(ipc.settings.getGlobal).mockResolvedValue(stubGlobal('tray'));
    render(<AppearanceSettings />);
    expect(screen.getByRole('radiogroup', { name: '关闭窗口时' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '每次询问' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '缩回托盘' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '退出应用' })).toBeInTheDocument();
    await act(async () => {}); // 挂载拉取 getGlobal 的微任务落地
    expect(screen.getByRole('radio', { name: '缩回托盘' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: '每次询问' })).toHaveAttribute('aria-checked', 'false');
    // closeBehavior 缺失时回落 'ask'
    cleanup();
    vi.mocked(ipc.settings.getGlobal).mockResolvedValue(stubGlobal());
    render(<AppearanceSettings />);
    await act(async () => {});
    expect(screen.getByRole('radio', { name: '每次询问' })).toHaveAttribute('aria-checked', 'true');
  });

  it('选「缩回托盘」→ updateGlobal({ closeBehavior: "tray" })', async () => {
    render(<AppearanceSettings />);
    await act(async () => {}); // 等初值落地后再点击（时序确定；未落地的竞态由下面一条用例单锁）
    fireEvent.click(screen.getByRole('radio', { name: '缩回托盘' }));
    expect(ipc.settings.updateGlobal).toHaveBeenCalledTimes(1);
    expect(ipc.settings.updateGlobal).toHaveBeenCalledWith({ closeBehavior: 'tray' });
    expect(screen.getByRole('radio', { name: '缩回托盘' })).toHaveAttribute('aria-checked', 'true');
  });

  it('挂载拉取未落地前选「缩回托盘」，拉取结果不把乐观更新盖回旧值', async () => {
    let resolveGetGlobal: (g: GlobalSettings) => void = () => undefined;
    vi.mocked(ipc.settings.getGlobal).mockImplementation(
      () =>
        new Promise<GlobalSettings>((resolve) => {
          resolveGetGlobal = resolve;
        }),
    );
    render(<AppearanceSettings />);
    // 拉取还挂着（未落地）就乐观点击
    fireEvent.click(screen.getByRole('radio', { name: '缩回托盘' }));
    expect(screen.getByRole('radio', { name: '缩回托盘' })).toHaveAttribute('aria-checked', 'true');
    // 拉取落地返回旧值 'ask'——不得覆盖乐观更新
    resolveGetGlobal(stubGlobal('ask'));
    await act(async () => {});
    expect(screen.getByRole('radio', { name: '缩回托盘' })).toHaveAttribute('aria-checked', 'true');
  });

  it('darwin：不渲染「关闭窗口时」行；「主题模式」行照常；不拉取 getGlobal', () => {
    vi.mocked(ipc.system.getPlatform).mockReturnValue('darwin');
    render(<AppearanceSettings />);
    expect(screen.queryByRole('radiogroup', { name: '关闭窗口时' })).not.toBeInTheDocument();
    expect(
      screen.queryByText('缩回托盘后应用继续在后台运行，可从托盘图标恢复窗口'),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: '主题模式' })).toBeInTheDocument();
    // darwin 不渲染本行，挂载也不发起 getGlobal
    expect(ipc.settings.getGlobal).not.toHaveBeenCalled();
  });
});
