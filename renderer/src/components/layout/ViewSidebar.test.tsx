// renderer/src/components/layout/ViewSidebar.test.tsx
//
// 统一侧边栏测试（P2 Task 3 / v2.2 Task 3）：
// - 按 activeView 分发内容：im→RoomList / files→FileTree / tasks→TaskSidebarPanel
// - agents / marketplace / settings → 渲染 null（主区全宽，无侧边栏）
// - 收起态 = 完全消失（return null，不再渲染 48px 图标轨）且按视图独立（v2.2 优化）
// - 宽度按视图独立从 ui.store.sidebarWidths 透传到 Sidebar
//
// RoomList / FileTree / TaskSidebarPanel 用轻量桩替代——本文件聚焦分发与折叠逻辑，
// 子组件自身行为由各自测试覆盖。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { ViewSidebar } from './ViewSidebar';
import { usePluginPanelsStore } from '../../stores/plugin-panels.store';
import { useUiStore } from '../../stores/ui.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { useEditorStore } from '../../stores/editor.store';
import type { Workspace } from '../../ipc/types';

vi.mock('../im/RoomList', () => ({
  RoomList: () => <div data-testid="room-list-stub" />,
}));
vi.mock('../im/SessionSidebarHeader', () => ({
  SessionSidebarHeader: () => <div data-testid="session-entry-stub" />,
}));
// FileTree 桩：为每个路径渲染独立按钮，onSelectFile 用例可按路径点击（点整个容器
// 仍等价于点 a.ts，兼容既有分发用例；tab 数组在工厂内联——vi.mock 工厂被提升，
// 读不到模块顶层的 const）
vi.mock('../files/FileTree', () => ({
  FileTree: ({ onSelectFile }: { onSelectFile: (p: string) => void }) => (
    <div data-testid="file-tree-stub" onClick={() => onSelectFile('a.ts')}>
      {['a.ts', 'docs/a.md', 'assets/b.png', 'bin/a.pdf', 'big.txt', 'fail/a.ts'].map((p) => (
        <button
          key={p}
          type="button"
          data-testid={`select-${p}`}
          onClick={(e) => {
            e.stopPropagation();
            onSelectFile(p);
          }}
        >
          {p}
        </button>
      ))}
    </div>
  ),
}));
vi.mock('../task-board/TaskSidebarPanel', () => ({
  TaskSidebarPanel: () => <div data-testid="task-sidebar-stub" />,
}));
vi.mock('../workgroup/WorkgroupSidebar', () => ({
  WorkgroupSidebar: () => <div data-testid="workgroup-sidebar-stub" />,
}));

describe('ViewSidebar', () => {
  beforeEach(() => {
    useUiStore.setState({
      activeView: 'im',
      sidebarCollapsed: { im: false, files: false, tasks: false, workgroups: false },
      sidebarWidths: { im: 260, files: 260, tasks: 260, workgroups: 260 },
    });
  });

  it('im 视图渲染 RoomList 内容（展开 260px）', () => {
    render(<ViewSidebar />);
    expect(screen.getByTestId('room-list-stub')).toBeInTheDocument();
    const sidebar = screen.getByTestId('view-sidebar');
    expect(sidebar.style.width).toBe('260px');
  });

  it('im 视图会话区头部渲染双按钮入口（SessionSidebarHeader，T14 spec §6.2）', () => {
    render(<ViewSidebar />);
    expect(screen.getByTestId('session-entry-stub')).toBeInTheDocument();
  });

  it('files 视图渲染 FileTree；onSelectFile 由内部接 editor.store + ipc', () => {
    useUiStore.setState({ activeView: 'files' });
    render(<ViewSidebar />);
    expect(screen.getByTestId('file-tree-stub')).toBeInTheDocument();
  });

  it('tasks 视图渲染 TaskSidebarPanel', () => {
    useUiStore.setState({ activeView: 'tasks' });
    render(<ViewSidebar />);
    expect(screen.getByTestId('task-sidebar-stub')).toBeInTheDocument();
  });

  // M2.1 T2→T3：workgroups 第四侧边栏视图分发 WorkgroupSidebar（组件行为由其测试覆盖）
  it('workgroups 视图渲染工作组侧栏（标题「工作组」+ WorkgroupSidebar）', () => {
    useUiStore.setState({ activeView: 'workgroups' });
    render(<ViewSidebar />);
    expect(screen.getByText('工作组')).toBeInTheDocument();
    expect(screen.getByTestId('workgroup-sidebar-stub')).toBeInTheDocument();
  });

  it.each(['agents', 'marketplace', 'settings'] as const)(
    '%s 视图无侧边栏（渲染 null）',
    (view) => {
      useUiStore.setState({ activeView: view });
      const { container } = render(<ViewSidebar />);
      expect(container.firstChild).toBeNull();
    },
  );

  it('收起时完全消失（不再渲染 48px 图标轨），内容不渲染', () => {
    useUiStore.setState({ sidebarCollapsed: { im: true, files: false, tasks: false, workgroups: false } });
    const { container } = render(<ViewSidebar />);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId('room-list-stub')).not.toBeInTheDocument();
  });

  it('收起状态按视图独立：im 收起时 files 视图仍展开', () => {
    useUiStore.setState({ sidebarCollapsed: { im: true, files: false, tasks: false, workgroups: false } });
    const im = render(<ViewSidebar />);
    expect(im.container.firstChild).toBeNull();

    cleanup();
    useUiStore.setState({ activeView: 'files' });
    const files = render(<ViewSidebar />);
    expect(files.getByTestId('file-tree-stub')).toBeInTheDocument();
  });

  it('宽度从 store 透传到 Sidebar（视图独立宽度）', () => {
    useUiStore.setState({ sidebarWidths: { im: 320, files: 260, tasks: 260, workgroups: 260 } });
    render(<ViewSidebar />);
    expect(screen.getByTestId('view-sidebar').style.width).toBe('320px');

    // 切到 files 视图：宽度独立（先卸载前一次 render，screen 单匹配）
    cleanup();
    useUiStore.setState({ activeView: 'files' });
    render(<ViewSidebar />);
    expect(screen.getByTestId('view-sidebar').style.width).toBe('260px');
  });
});

describe('ViewSidebar handleSelectFile（统一打开入口 openFileAtPath）', () => {
  // FileTree 桩点击 → onSelectFile('a.ts')（文件顶部 vi.mock 已定义）
  const fileApi = {
    readForEditor: vi.fn(),
    openWithDefaultApp: vi.fn(),
  };

  const buildWorkspace = (id: string): Workspace => ({
    id,
    name: 'ws',
    description: '',
    directoryPath: '/tmp/ws',
    gitInitialized: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    ownerId: '@user:localhost',
    iconEmoji: '📁',
    defaultAgentInstanceId: null,
  });

  beforeEach(() => {
    (globalThis as unknown as { window: { api: unknown } }).window.api = { file: fileApi };
    fileApi.readForEditor.mockReset();
    fileApi.openWithDefaultApp.mockReset();
    fileApi.openWithDefaultApp.mockResolvedValue({ ok: true });
    useUiStore.setState({
      activeView: 'files',
      sidebarCollapsed: { im: false, files: false, tasks: false, workgroups: false },
      sidebarWidths: { im: 260, files: 260, tasks: 260, workgroups: 260 },
    });
    useWorkspaceStore.setState({
      workspaces: [buildWorkspace('ws-1')],
      activeWorkspaceId: 'ws-1',
      loading: false,
      error: null,
    });
    useEditorStore.setState({
      tabs: [],
      activeTab: null,
      pendingFileNotice: null,
      byWorkspace: {},
      currentWorkspaceId: 'ws-1',
    });
  });

  it('文本文件 a.ts → readForEditor 返回内容，打开源码 tab（无 previewKind）', async () => {
    fileApi.readForEditor.mockResolvedValue({ kind: 'text', content: 'hello' });
    render(<ViewSidebar />);
    fireEvent.click(screen.getByTestId('select-a.ts'));
    await waitFor(() => {
      expect(useEditorStore.getState().tabs).toEqual([
        { filePath: 'a.ts', content: 'hello', dirty: false },
      ]);
      expect(useEditorStore.getState().activeTab).toBe('a.ts');
    });
    expect(fileApi.readForEditor).toHaveBeenCalledWith('ws-1', 'a.ts');
    expect(useEditorStore.getState().tabs[0]!.previewKind).toBeUndefined();
    expect(fileApi.openWithDefaultApp).not.toHaveBeenCalled();
  });

  it('docs/a.md → 打开预览 tab（previewKind markdown、view preview）', async () => {
    fileApi.readForEditor.mockResolvedValue({ kind: 'text', content: '# 标题' });
    render(<ViewSidebar />);
    fireEvent.click(screen.getByTestId('select-docs/a.md'));
    await waitFor(() => {
      expect(useEditorStore.getState().tabs).toEqual([
        {
          filePath: 'docs/a.md',
          content: '# 标题',
          dirty: false,
          previewKind: 'markdown',
          view: 'preview',
        },
      ]);
      expect(useEditorStore.getState().activeTab).toBe('docs/a.md');
    });
    expect(fileApi.readForEditor).toHaveBeenCalledWith('ws-1', 'docs/a.md');
  });

  it('assets/b.png（image）→ 打开图片预览 tab（content 空串），不走占位卡', async () => {
    fileApi.readForEditor.mockResolvedValue({ kind: 'image', size: 1 });
    render(<ViewSidebar />);
    fireEvent.click(screen.getByTestId('select-assets/b.png'));
    await waitFor(() => {
      expect(useEditorStore.getState().tabs).toEqual([
        { filePath: 'assets/b.png', content: '', dirty: false, previewKind: 'image' },
      ]);
      expect(useEditorStore.getState().activeTab).toBe('assets/b.png');
    });
    expect(useEditorStore.getState().pendingFileNotice).toBeNull();
    expect(fileApi.openWithDefaultApp).not.toHaveBeenCalled();
  });

  it('二进制文件 → 写 binary 占位，不建 tab 也不自动拉起外部应用（④ 回归锁）', async () => {
    fileApi.readForEditor.mockResolvedValue({ kind: 'binary' });
    render(<ViewSidebar />);
    fireEvent.click(screen.getByTestId('select-bin/a.pdf'));
    await waitFor(() => {
      expect(useEditorStore.getState().pendingFileNotice).toEqual({
        kind: 'binary',
        filePath: 'bin/a.pdf',
      });
    });
    expect(useEditorStore.getState().tabs).toEqual([]);
    // 点击本身绝不触发外部程序——显式按钮才开（FilePreviewNotice.test 覆盖）
    expect(fileApi.openWithDefaultApp).not.toHaveBeenCalled();
  });

  it('超大文件（tooLarge）→ 写 tooLarge 占位（带 size），不建 tab 不读内容', async () => {
    fileApi.readForEditor.mockResolvedValue({ kind: 'tooLarge', size: 28 * 1024 * 1024 });
    render(<ViewSidebar />);
    fireEvent.click(screen.getByTestId('select-big.txt'));
    await waitFor(() => {
      expect(useEditorStore.getState().pendingFileNotice).toEqual({
        kind: 'tooLarge',
        filePath: 'big.txt',
        size: 28 * 1024 * 1024,
      });
    });
    expect(useEditorStore.getState().tabs).toEqual([]);
    expect(useEditorStore.getState().activeTab).toBeNull();
    expect(fileApi.openWithDefaultApp).not.toHaveBeenCalled();
  });

  it('readForEditor 抛错 → alert「打开失败：<原因>」，不建 tab 不写占位', async () => {
    fileApi.readForEditor.mockRejectedValue(new Error('文件不存在：fail/a.ts'));
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    try {
      render(<ViewSidebar />);
      fireEvent.click(screen.getByTestId('select-fail/a.ts'));
      await waitFor(() => {
        expect(alertSpy).toHaveBeenCalledWith('打开失败：文件不存在：fail/a.ts');
      });
      expect(useEditorStore.getState().tabs).toEqual([]);
      expect(useEditorStore.getState().activeTab).toBeNull();
      expect(useEditorStore.getState().pendingFileNotice).toBeNull();
    } finally {
      alertSpy.mockRestore();
    }
  });
});

// ── 工作空间维度 v1.1：page 面板不占侧栏槽（主区形态）──
describe('ViewSidebar 面板槽位（placement 分流）', () => {
  it('activeKey 指向 page 面板 → 侧栏不渲染 PanelHost（回退普通视图）', () => {
    usePluginPanelsStore.setState({
      panels: [{
        pluginId: 'cg', pluginName: 'Codegraph', panelId: 'graph',
        title: '代码图谱', icon: 'lucide:git-fork',
        entryUrl: 'momo-plugin://cg/panel/index.html', placement: 'page',
      }],
      activeKey: 'cg/graph',
    });
    render(<ViewSidebar />);
    expect(screen.queryByText('代码图谱')).not.toBeInTheDocument();
  });
});
