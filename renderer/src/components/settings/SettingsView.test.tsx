// renderer/src/components/settings/SettingsView.test.tsx
//
// SettingsView 行为测试（P2 Task 4；v2.2 P1 记忆分类入列后为 9 分类；v2.4 安全沙箱入列后为 10 分类；
// v2.7 浏览器入列后为 11 分类；「语言服务」已随 LSP 子系统下架摘除（2026-10-08）；
// momo-hub M0（2026-10-23）「节点互联」以 hub 语境回归 → 12 分类；
// 2026-11-09 设置优化：「节点互联」更名「momo-hub」、「Git 策略」下线摘除 → 11 分类）：
// - 渲染 11 个分类菜单项（顺序：模型服务/默认模型/会话设置/插件/记忆/外观/安全沙箱/浏览器/momo-hub/审计日志/关于）
// - 已删除 account 分类
// - 顶部「← 返回」按钮点击后 setActiveView('im')
// - 全局 Esc 键返回 im 视图（仅 settings 视图挂载时生效）
// - 切换菜单项渲染对应面板
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SettingsView } from './SettingsView';
import { useSettingsStore } from '../../stores/settings.store';
import { useUiStore } from '../../stores/ui.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import type { Workspace } from '../../ipc/types';

const STUB_WORKSPACE: Workspace = {
  id: 'ws-test',
  name: 'Test',
  description: '',
  directoryPath: '/tmp/test',
  gitInitialized: false,
  createdAt: '2026-01-01T00:00:00Z',
  ownerId: 'owner',
  iconEmoji: '📁',
  defaultAgentInstanceId: null,
};

// 桩 ipc：渲染分支时各组件会触发挂载副作用；本测试不验证副作用内容
const mockApi = {
  system: {
    // 外观面板挂载读平台（darwin 不渲染「关闭窗口时」行）；win32 按非 darwin 渲染
    getPlatform: () => 'win32',
  },
  provider: {
    list: vi.fn().mockResolvedValue([]),
  },
  settings: {
    getGlobal: vi.fn().mockResolvedValue({ maxToolCalls: 10 }),
  },
  audit: {
    list: vi.fn().mockResolvedValue([]),
  },
  agent: {
    listMembers: vi.fn().mockResolvedValue([]),
  },
  sandbox: {
    // 完整 SandboxInfo 形状（Task 7 契约）——面板拿到 info 后才渲染标题
    getState: vi.fn().mockResolvedValue({
      state: {
        platform: 'linux',
        sandboxTool: 'bwrap',
        toolVersion: '0.8.0',
        available: true,
        unavailableReason: null,
        windowsShell: null,
        executionPolicy: null,
        probedAt: 1757500000000,
      },
      settings: { mode: 'strict', networkEnabled: false },
      installCommand: null,
      bwrapPromptDismissed: false,
      winPolicyPromptDismissed: false,
      netPromptDismissed: false,
    }),
    reprobe: vi.fn(),
    installBwrap: vi.fn(),
    dismissPrompt: vi.fn(),
    listWriteGrants: vi.fn().mockResolvedValue([]),
    revokeWrite: vi.fn(),
    listOpenGrants: vi.fn().mockResolvedValue([]),
    revokeOpenGrant: vi.fn(),
  },
  permissions: {
    listGrants: vi.fn().mockResolvedValue({ sessions: [], workspaces: [], rules: [] }),
    revokeGrant: vi.fn(),
    revokeRule: vi.fn(),
    setOpenExternalPolicy: vi.fn(),
  },
  memory: {
    list: vi.fn().mockResolvedValue([]),
    save: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    search: vi.fn(),
  },
  // v2.7：浏览器分类面板挂载拉 getSettings（默认六字段全量形状）
  browser: {
    getSettings: vi.fn().mockResolvedValue({
      trust: 'ask' as const,
      evaluateEnabled: false,
      blacklist: [],
      whitelist: [],
      sidebarCollapsed: false,
      sidebarWidth: 380,
    }),
    updateSettings: vi.fn().mockResolvedValue({ ok: true }),
    clearBrowsingData: vi.fn().mockResolvedValue(undefined),
  },
  // momo-hub M0：节点互联面板挂载 init 订阅两推送 + 拉快照（未接入形状）
  hub: {
    getStatus: vi.fn().mockResolvedValue({
      configured: false,
      state: 'disconnected' as const,
      hubUrl: null,
      nodeName: null,
      nodeId: null,
      lastError: null,
    }),
    getNodes: vi.fn().mockResolvedValue([]),
    configure: vi.fn(),
    enroll: vi.fn(),
    forget: vi.fn(),
    onStateChanged: vi.fn(() => () => undefined),
    onNodePresence: vi.fn(() => () => undefined),
  },
};

describe('SettingsView', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    useUiStore.setState({ activeView: 'settings' });
    useSettingsStore.setState({ activeCategory: 'model_provider' });
    useWorkspaceStore.setState({
      workspaces: [STUB_WORKSPACE],
      activeWorkspaceId: STUB_WORKSPACE.id,
      loading: false,
      error: null,
    });
    vi.clearAllMocks();
  });

  it('渲染 12 个分类菜单项且顺序符合规范（lucide 图标无 emoji；hub 分类名 momo-hub；Git 策略已下线）', () => {
    render(<SettingsView />);
    const nav = screen.getByRole('navigation', { name: '设置分类' });
    const navButtons = Array.from(nav.querySelectorAll('button'));
    expect(navButtons.length).toBe(12);
    const labels = navButtons.map((b) => b.textContent ?? '');
    expect(labels).toEqual([
      '模型服务',
      '默认模型',
      '会话设置',
      '插件',
      '记忆',
      '外观',
      '安全沙箱',
      '文件访问',
      '浏览器',
      'momo-hub',
      '审计日志',
      '关于',
    ]);
    // Git 策略 2026-11-09 下线：导航不再渲染该入口
    expect(screen.queryByText('Git 策略')).not.toBeInTheDocument();
    // 分类图标均为 SVG（lucide），断言 nav 内不存在 emoji 文本
    expect(nav.querySelectorAll('svg').length).toBe(12);
  });

  it('点击「momo-hub」分类切换 activeCategory 并渲染面板（订阅推送 + 拉快照）', async () => {
    render(<SettingsView />);
    fireEvent.click(screen.getByRole('button', { name: 'momo-hub' }));
    expect(useSettingsStore.getState().activeCategory).toBe('hub');
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'momo-hub' })).toBeInTheDocument();
    });
    expect(mockApi.hub.getStatus).toHaveBeenCalled();
    expect(mockApi.hub.onStateChanged).toHaveBeenCalled();
    expect(mockApi.hub.onNodePresence).toHaveBeenCalled();
  });

  it('点击「记忆」分类切换 activeCategory 并渲染面板（拉 memory.list）', async () => {
    render(<SettingsView />);
    fireEvent.click(screen.getByRole('button', { name: '记忆' }));
    expect(useSettingsStore.getState().activeCategory).toBe('memory');
    expect(screen.getByRole('heading', { name: '记忆' })).toBeInTheDocument();
    // 面板挂载后按 workspace 层拉列表（STUB_WORKSPACE.id）
    await waitFor(() => expect(mockApi.memory.list).toHaveBeenCalledWith({ kind: 'workspace', workspaceId: 'ws-test' }));
  });

  it('点击「外观」分类切换 activeCategory 并渲染面板', () => {
    render(<SettingsView />);
    fireEvent.click(screen.getByRole('button', { name: '外观' }));
    expect(useSettingsStore.getState().activeCategory).toBe('appearance');
    expect(screen.getByRole('heading', { name: '外观' })).toBeInTheDocument();
  });

  it('点击「安全沙箱」分类切换 activeCategory 并渲染面板（拉 sandbox.getState）', async () => {
    render(<SettingsView />);
    fireEvent.click(screen.getByRole('button', { name: '安全沙箱' }));
    expect(useSettingsStore.getState().activeCategory).toBe('sandbox');
    // 「安全沙箱」同时出现在菜单按钮与面板标题；面板挂载后异步拉 getState，标题需等待
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '安全沙箱' })).toBeInTheDocument();
    });
    expect(mockApi.sandbox.getState).toHaveBeenCalled();
  });

  it('点击「浏览器」分类切换 activeCategory 并渲染面板（拉 browser.getSettings）', async () => {
    render(<SettingsView />);
    fireEvent.click(screen.getByRole('button', { name: '浏览器' }));
    expect(useSettingsStore.getState().activeCategory).toBe('browser');
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '浏览器' })).toBeInTheDocument();
    });
    expect(mockApi.browser.getSettings).toHaveBeenCalledWith('ws-test');
  });

  it('account 分类不存在', () => {
    render(<SettingsView />);
    expect(screen.queryByText('账户')).not.toBeInTheDocument();
  });

  it('点击「← 返回」按钮切换到 im 视图', () => {
    render(<SettingsView />);
    fireEvent.click(screen.getByRole('button', { name: /返回/ }));
    expect(useUiStore.getState().activeView).toBe('im');
  });

  it('按 Esc 键返回 im 视图', () => {
    render(<SettingsView />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useUiStore.getState().activeView).toBe('im');
  });

  it('非 Esc 键不触发返回', () => {
    render(<SettingsView />);
    fireEvent.keyDown(window, { key: 'Enter' });
    fireEvent.keyDown(window, { key: 'a' });
    expect(useUiStore.getState().activeView).toBe('settings');
  });

  it('点击「默认模型」分类切换 activeCategory 并渲染面板', () => {
    render(<SettingsView />);
    fireEvent.click(screen.getByRole('button', { name: /默认模型/ }));
    expect(useSettingsStore.getState().activeCategory).toBe('default_model');
    // 面板挂载后会拉 settings.getGlobal，断言面板标题存在
    expect(screen.getByRole('heading', { name: '默认模型' })).toBeInTheDocument();
  });

  it('点击「关于」分类切换 activeCategory 并渲染面板', () => {
    render(<SettingsView />);
    fireEvent.click(screen.getByRole('button', { name: /关于/ }));
    expect(useSettingsStore.getState().activeCategory).toBe('about');
    // 「关于」同时出现在菜单按钮与面板标题，用 heading 断言面板已挂载
    expect(screen.getByRole('heading', { name: '关于' })).toBeInTheDocument();
  });

  it('SettingsNav 宽度 190px', () => {
    render(<SettingsView />);
    const nav = screen.getByRole('navigation');
    expect(nav.style.width).toBe('190px');
  });

  it('顶部标题显示「设置」', () => {
    render(<SettingsView />);
    expect(screen.getByRole('heading', { name: '设置' })).toBeInTheDocument();
  });

  // M2.2 P2-8：0-ws 态设置整页可达——全局分类直接可用，workspace 级分类占位
  describe('0-ws 可达（M2.2 P2-8）', () => {
    beforeEach(() => {
      useWorkspaceStore.setState({
        workspaces: [],
        activeWorkspaceId: null,
        loading: false,
        error: null,
      });
    });

    it('0-ws 态整页渲染：标题 + 导航 + 默认全局分类（模型服务）', () => {
      render(<SettingsView />);
      expect(screen.getByRole('heading', { name: '设置' })).toBeInTheDocument();
      expect(screen.getByRole('navigation', { name: '设置分类' })).toBeInTheDocument();
      expect(screen.queryByText('请先选择一个 workspace')).not.toBeInTheDocument();
    });

    it('0-ws 态全局分类（momo-hub）面板正常渲染', async () => {
      render(<SettingsView />);
      fireEvent.click(screen.getByRole('button', { name: 'momo-hub' }));
      await waitFor(() => {
        expect(screen.getByRole('heading', { name: 'momo-hub' })).toBeInTheDocument();
      });
    });

    it('0-ws 态 workspace 级分类（记忆）→ 占位提示，不渲染面板不拉数据', () => {
      render(<SettingsView />);
      fireEvent.click(screen.getByRole('button', { name: '记忆' }));
      expect(useSettingsStore.getState().activeCategory).toBe('memory');
      expect(screen.getByText('该分类需要先选择一个工作空间')).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: '记忆' })).not.toBeInTheDocument();
      expect(mockApi.memory.list).not.toHaveBeenCalled();
    });

    // M2.3 P2-4：0-ws 占位卡「去创建工作空间」动线——切 im 视图（MiddlePanel
    // 0-ws 主区即创建引导 + 内嵌 CreateWorkspaceDialog，该引导由既有测试锁定）
    it('0-ws 占位卡「去创建工作空间」在场，点击切 im 视图（创建引导所在视图）', () => {
      render(<SettingsView />);
      fireEvent.click(screen.getByRole('button', { name: '记忆' }));
      const cta = screen.getByRole('button', { name: /去创建工作空间/ });
      expect(cta).toBeInTheDocument();
      fireEvent.click(cta);
      expect(useUiStore.getState().activeView).toBe('im');
    });
  });

  it('workspace 在场：ws 级分类直渲染面板，去创建按钮不在场', () => {
    render(<SettingsView />);
    fireEvent.click(screen.getByRole('button', { name: '记忆' }));
    expect(screen.queryByText('该分类需要先选择一个工作空间')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /去创建工作空间/ })).not.toBeInTheDocument();
  });
});
