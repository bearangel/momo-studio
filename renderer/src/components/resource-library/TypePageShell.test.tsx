// renderer/src/components/resource-library/TypePageShell.test.tsx
//
// TypePageShell 行为（spec §2.1 页面骨架；P2.3 Task 1 起恒「已安装」单态）：
//   - 工具栏：搜索框 + 来源 chips + AddMenu（模式 Segmented 已随网络获取模式移除）
//   - 已安装空列表 → EmptyState 文案（按类型命名）
//   - 行点击选中 → 右侧详情面板挂载（「关闭详情」按钮出现）
//   - installNotice / store 错误行恒可见（原「双模式渲染」回归锁的单态化延续）
//   - 全页唯一搜索框在工具栏内（原「消除双搜索框」防回归的单态化延续）
//
// Mock 方式遵循 ResourceLibraryView.test.tsx 既有形态（组件渲染测试变体）：不 vi.mock
// ipc/client 模块，而是在真实 jsdom window 上装 window.api 属性——ipc.client 是真实
// Proxy；整窗替换（store 测试的 window = {...} 写法）会抹掉 DOM 构造器导致 react-dom
// 崩溃（momo-test-rules：mock 收窄到 IPC 边界）。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, within, waitFor, act } from '@testing-library/react';
import { TypePageShell, buildImpactMessage } from './TypePageShell';
import { useResourceStore } from '../../stores/resource.store';
import { useHubStore } from '../../stores/hub.store';
import { useUiStore } from '../../stores/ui.store';
import type { ResourceItem } from '../../ipc/types';

const listMock = vi.fn();
// MCP 页挂载 DanglingRefsCard → mount 拉一次悬空引用
const danglingMcpRefsMock = vi.fn();
// P2.5 Task 4：删除确认流的 ipc delete 桩（store.deleteResource → ipc.resource.delete）
const deleteMock = vi.fn();
// D9：agent 页挂载时经 store.loadCatalogStatus 拉目录健康状态
const getCatalogStatusMock = vi.fn();
// M5.1：插件重复提示条两通道（store.loadPluginDups / cleanupPluginDups）
const pluginDupScanMock = vi.fn();
const pluginDupCleanupMock = vi.fn();

const pluginGetDetailMock = vi.fn();

// 技能详情面板（Task 10）：技能项详情一挂载即拉 getSkillContent——详情面板打开
// 技能项的用例（分类筛选 × 面板收起）需要这个桩（空返回：目录在、缺 SKILL.md）
const getSkillContentMock = vi.fn();

const mockApi = {
  resource: {
    list: listMock,
    danglingMcpRefs: danglingMcpRefsMock,
    delete: deleteMock,
    getCatalogStatus: getCatalogStatusMock,
    pluginDupScan: pluginDupScanMock,
    pluginDupCleanup: pluginDupCleanupMock,
    getSkillContent: getSkillContentMock,
  },
  plugin: {
    getDetail: pluginGetDetailMock,
  },
};

/** 共享 fixture：custom / builtin 各一（组① 筛选与组③ 计数 / 拖宽用例共用） */
const itemA: ResourceItem = {
  id: 'custom-mcp-a', type: 'mcp', source: 'custom', slug: 'a', name: '甲',
  description: '描述甲', installed: true, installable: false, removable: true,
};
const builtinItem: ResourceItem = {
  id: 'builtin-mcp-fs', type: 'mcp', source: 'builtin', slug: 'fs', name: '乙',
  description: '描述乙', installed: true, installable: false, removable: false,
};

beforeEach(() => {
  pluginGetDetailMock.mockReset();
  pluginGetDetailMock.mockResolvedValue({
    pluginId: '', mcps: [], tools: [], skills: [], agents: [], panels: [], service: false, config: false,
  });
  getSkillContentMock.mockReset().mockResolvedValue({
    dir: '/x', dirExists: true, skillMd: '', body: '', frontmatter: null,
    files: [], truncated: false, filesTruncated: false,
  });
  listMock.mockReset();
  listMock.mockResolvedValue([] as ResourceItem[]);
  danglingMcpRefsMock.mockReset();
  danglingMcpRefsMock.mockResolvedValue([]);
  deleteMock.mockReset();
  deleteMock.mockResolvedValue(undefined);
  getCatalogStatusMock.mockReset();
  getCatalogStatusMock.mockResolvedValue({ degraded: false });
  pluginDupScanMock.mockReset();
  pluginDupScanMock.mockResolvedValue([]);
  pluginDupCleanupMock.mockReset();
  pluginDupCleanupMock.mockResolvedValue({ deleted: [], failures: [] });
  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
  localStorage.clear();

  useResourceStore.setState({
    items: [], loading: false, error: null, installNotice: null,
    hubDegraded: false, hubUpdates: {},
    typeFilter: 'mcp', sourceFilter: 'all', categoryFilter: '', query: '',
    activeType: 'mcp', pluginDups: [],
  });
  useHubStore.setState({ status: null, nodes: [], loadError: null });
  useUiStore.setState({ activeView: 'marketplace' });
});

describe('TypePageShell（已安装单态，P2.3 Task 1）', () => {
  it('工具栏单行：搜索框 + 来源下拉（带计数）+ AddMenu（断言迁移——library-store-split：外部市场入口退场，远端获取迁 AddMenu 远端组）', () => {
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    // 单态断言：模式切换 Segmented（已安装|网络获取）整体不渲染
    expect(screen.queryByRole('radio', { name: '已安装' })).toBeNull();
    expect(screen.queryByRole('radio', { name: '网络获取' })).toBeNull();
    expect(screen.queryByText('网络获取')).toBeNull();
    expect(screen.getByPlaceholderText('搜索名称 / 描述 / slug…')).toBeTruthy();
    // 来源筛选 = 原生 select（键盘可达）；本地三档（预览 §A 定值：全部/系统预置/自定义）
    const select = screen.getByLabelText('来源筛选');
    expect(within(select).getByRole('option', { name: /全部/ })).toBeTruthy();
    expect(within(select).getByRole('option', { name: /系统预置/ })).toBeTruthy();
    expect(within(select).getByRole('option', { name: /自定义/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: '添加服务器' })).toBeTruthy();
    // 外部市场弹层入口已随组件退场
    expect(screen.queryByRole('button', { name: '外部市场' })).toBeNull();
  });

  it('已安装空列表渲染 EmptyState 文案', () => {
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    expect(screen.getByText('还没有 MCP 服务器')).toBeTruthy();
  });

  it('行点击选中后挂载详情面板', () => {
    useResourceStore.setState({
      items: [{
        id: 'custom-mcp-a', type: 'mcp', source: 'custom', slug: 'a', name: '甲',
        description: '', installed: true, installable: false, removable: true,
      }],
    });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    fireEvent.click(screen.getByText('甲'));
    expect(screen.getByLabelText('关闭详情')).toBeTruthy();
  });

  it('来源下拉计数：全部=N，各来源分组计数（断言迁移——library-store-split：标签改为 全部/系统预置/自定义）', () => {
    useResourceStore.setState({
      items: [
        { ...builtinItem, id: 'builtin-agent-1' },
        { ...builtinItem, id: 'builtin-agent-2' },
        itemA,
      ],
    });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    const select = screen.getByLabelText('来源筛选');
    expect(within(select).getByRole('option', { name: '全部 3' })).toBeTruthy();
    expect(within(select).getByRole('option', { name: '系统预置 2' })).toBeTruthy();
    expect(within(select).getByRole('option', { name: '自定义 1' })).toBeTruthy();
  });

  it('来源下拉切换 = 前端过滤 + 立即重拉（P2-5 / M2 D7——切换即见远程增量）', async () => {
    listMock.mockClear();
    useResourceStore.setState({ items: [itemA, builtinItem] });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText('来源筛选'), { target: { value: 'builtin' } });
    expect(useResourceStore.getState().sourceFilter).toBe('builtin');
    // P2-5：切换即重拉；IPC filter 仍只下发 type 维度（来源过滤在前端做）
    await vi.waitFor(() => expect(listMock).toHaveBeenCalledWith({ type: 'mcp' }));
    // 列表收窄到 builtin 项
    expect(document.querySelectorAll('[data-testid^="resource-card-"]')).toHaveLength(1);
  });

  it('加载失败显示重试按钮，点击重新拉取（组③）', async () => {
    listMock.mockClear();
    useResourceStore.setState({ error: 'boom' });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    expect(screen.getByText('加载失败：boom')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(listMock).toHaveBeenCalled());
  });

  it('安装成功横幅可见（单态——无模式门控）', () => {
    useResourceStore.setState({ installNotice: '已导入至「自定义」' });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    expect(screen.getByTestId('install-notice')).toBeTruthy();
    expect(screen.getByText('已导入至「自定义」')).toBeTruthy();
  });

  it('store 错误行可见（导入失败反馈，单态——无模式门控）', () => {
    useResourceStore.setState({ error: '导入失败：boom' });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    // A3：store 已带业务前缀 → 原样单前缀（不再拼「加载失败：」）
    expect(screen.getByText('导入失败：boom')).toBeTruthy();
  });

  // A3：已知业务前缀一律单前缀（前缀集合与 lib/error-prefix.ts 同步；契约测试在 electron 侧）
  it.each(['导入失败：', '启停失败：', '停用失败：', '重载失败：', '卸载失败：', '下载资源包失败：', '下载失败，'])(
    'store 错误已带「%s」→ 原样展示，不叠加「加载失败：」',
    (prefix) => {
      useResourceStore.setState({ error: `${prefix}boom` });
      render(
        <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
      );
      expect(screen.getByText(`${prefix}boom`)).toBeTruthy();
      expect(screen.queryByText(`加载失败：${prefix}boom`)).toBeNull();
    },
  );

  it('全页唯一搜索框且在工具栏内（原双搜索框防回归的单态延续）', () => {
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    expect(screen.getAllByPlaceholderText('搜索名称 / 描述 / slug…')).toHaveLength(1);
    const toolbar = screen.getByText('MCP 服务器').parentElement;
    expect(toolbar).not.toBeNull();
    expect(within(toolbar as HTMLElement).getByPlaceholderText('搜索名称 / 描述 / slug…')).toBeTruthy();
  });
});

// ── P2.5 Task 3：onEditMcpEntry 透传（详情面板出现编辑按钮）──────────────
describe('TypePageShell - onEditMcpEntry 透传（P2.5 Task 3）', () => {
  it('选中 custom mcp 行 → 详情面板出现「编辑」按钮，点击触发透传回调', () => {
    const onEditMcpEntry = vi.fn();
    const item: ResourceItem = {
      id: 'custom-mcp-a', type: 'mcp', source: 'custom', slug: 'a', name: '甲',
      description: '', installed: true, installable: false, removable: true,
      custom: { installedAt: '2026-09-24T00:00:00.000Z', transport: 'stdio' },
    };
    useResourceStore.setState({ items: [item] });
    render(
      <TypePageShell
        type="mcp"
        addItems={[]}
        onInstall={vi.fn()}
        onEditAgent={vi.fn()}
        onOpenPreset={vi.fn()}
        onEditMcpEntry={onEditMcpEntry}
      />,
    );
    fireEvent.click(screen.getByText('甲'));
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    expect(onEditMcpEntry).toHaveBeenCalledWith(item);
  });
});

// ── P2.5 Task 4：删除二次确认（行/详情 onDelete 改 requestDelete 拦截）─────
describe('TypePageShell - 删除二次确认（P2.5 Task 4）', () => {
  const mcpItem: ResourceItem = {
    id: 'custom-mcp-a', type: 'mcp', source: 'custom', slug: 'a', name: '甲',
    description: '', installed: true, installable: false, removable: true,
  };

  it('行删除钮点击 → 确认弹窗出现（标题含资源名），此时不执行删除', () => {
    useResourceStore.setState({ items: [mcpItem] });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '删除 甲' }));
    expect(screen.getByRole('dialog', { name: '删除 甲？' })).toBeInTheDocument();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('确认 → 执行删除（ipc delete 桩收到 id）且弹窗消失', async () => {
    useResourceStore.setState({ items: [mcpItem] });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '删除 甲' }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('custom-mcp-a'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('取消 → 不删除且弹窗消失', () => {
    useResourceStore.setState({ items: [mcpItem] });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '删除 甲' }));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(deleteMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('MCP 类型弹窗 message 含悬空引用提示句', () => {
    useResourceStore.setState({ items: [mcpItem] });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '删除 甲' }));
    expect(
      screen.getByText('此操作不可撤销。引用它的智能体将出现悬空提示，需手动移除引用。'),
    ).toBeInTheDocument();
  });

  it('skill 类型弹窗 message 仅「此操作不可撤销。」（无悬空句）', () => {
    useResourceStore.setState({
      items: [{
        id: 'custom-skill-b', type: 'skill', source: 'custom', slug: 'b', name: '乙',
        description: '', installed: true, installable: false, removable: true,
      }],
    });
    render(
      <TypePageShell type="skill" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '删除 乙' }));
    expect(screen.getByText('此操作不可撤销。')).toBeInTheDocument();
    expect(screen.queryByText(/悬空/)).toBeNull();
  });

  it('详情面板删除钮同样走确认弹窗（非直删）', () => {
    useResourceStore.setState({ items: [mcpItem] });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    fireEvent.click(screen.getByText('甲'));
    // 详情面板删除钮可访问名为「删除」（行内钮带资源名为「删除 甲」，互不冲突）
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    expect(screen.getByRole('dialog', { name: '删除 甲？' })).toBeInTheDocument();
    expect(deleteMock).not.toHaveBeenCalled();
  });
});

// ── 2026-10-09 真机走查修复：筛选状态诚实性 ──────────────────────────────
describe('TypePageShell - 筛选状态诚实性（走查 N1/N2/N4 + A2）', () => {
  it('来源下拉无远端死选项（断言迁移——library-store-split：仅本地三档，hub 档退场）', () => {
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    const select = screen.getByLabelText('来源筛选');
    expect(within(select).queryByRole('option', { name: /网络/ })).toBeNull();
    expect(within(select).queryByRole('option', { name: /Smithery/ })).toBeNull();
    expect(within(select).queryByRole('option', { name: /momo-hub/ })).toBeNull();
    expect(within(select).getAllByRole('option')).toHaveLength(3);
  });

  it('搜索无匹配 → 「没有匹配的资源」+ 清除筛选按钮（不得误报空库）', () => {
    useResourceStore.setState({ items: [itemA], query: 'zzz不存在xyz' });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    expect(screen.getByText('没有匹配的资源')).toBeTruthy();
    expect(screen.queryByText('还没有 MCP 服务器')).toBeNull();
    expect(screen.getByRole('button', { name: '清除筛选' })).toBeTruthy();
  });

  it('清除筛选 → query 清空 + sourceFilter 回 all', () => {
    useResourceStore.setState({ items: [itemA], query: 'zzz', sourceFilter: 'smithery' });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(useResourceStore.getState().query).toBe('');
    expect(useResourceStore.getState().sourceFilter).toBe('all');
  });

  it('来源筛选无匹配（无该来源项）→ 同样显示无匹配空态而非「还没有…」', () => {
    // 来源筛选是前端过滤（组③：下拉计数需全量）——有 items 但无该来源项即触发
    useResourceStore.setState({ items: [itemA], sourceFilter: 'smithery' });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    expect(screen.getByText('没有匹配的资源')).toBeTruthy();
    expect(screen.queryByText('还没有 MCP 服务器')).toBeNull();
  });

  it('选中行被搜索过滤掉 → 详情面板收起（走查 N2：空态与详情同屏矛盾）', () => {
    useResourceStore.setState({ items: [itemA] });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    fireEvent.click(screen.getByText('甲'));
    expect(screen.getByLabelText('关闭详情')).toBeTruthy();

    act(() => {
      useResourceStore.setState({ query: '乙' });
    });
    expect(screen.queryByLabelText('关闭详情')).toBeNull();
  });

  it('选中行仍匹配搜索 → 详情面板保持', () => {
    useResourceStore.setState({ items: [itemA] });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    fireEvent.click(screen.getByText('甲'));
    act(() => {
      useResourceStore.setState({ query: '甲' });
    });
    expect(screen.getByLabelText('关闭详情')).toBeTruthy();
  });
});

// ── 组③ B8 方案 B：详情面板可拖宽（280–560px + 持久化）───────────────────
describe('TypePageShell - 详情面板拖宽（组③ B8）', () => {
  const WIDTH_KEY = 'momo.resourceLibrary.detailWidth';

  const openDetail = (): HTMLElement => {
    useResourceStore.setState({ items: [itemA] });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    fireEvent.click(screen.getByText('甲'));
    return screen.getByTestId('detail-pane');
  };

  it('默认宽度 384px；手柄 role=separator 且可聚焦（键盘路径）', () => {
    const pane = openDetail();
    expect(pane.style.width).toBe('384px');
    const grip = screen.getByRole('separator', { name: '调整详情面板宽度' });
    expect(grip.getAttribute('tabindex')).toBe('0');
  });

  it('鼠标拖拽左移 50px → 宽度 +50 并持久化（mouseup 落 localStorage）', () => {
    const pane = openDetail();
    const grip = screen.getByRole('separator', { name: '调整详情面板宽度' });
    fireEvent.mouseDown(grip, { clientX: 600 });
    fireEvent.mouseMove(document, { clientX: 550 });
    expect(pane.style.width).toBe('434px');
    fireEvent.mouseUp(document);
    expect(localStorage.getItem(WIDTH_KEY)).toBe('434');
  });

  it('拖拽越界钳制在 [280, 720]（Task 9 C8：上限 560 → 720）', () => {
    const pane = openDetail();
    const grip = screen.getByRole('separator', { name: '调整详情面板宽度' });
    fireEvent.mouseDown(grip, { clientX: 600 });
    fireEvent.mouseMove(document, { clientX: 100 }); // 右移 500 → 384+500 越界
    expect(pane.style.width).toBe('720px');
    fireEvent.mouseMove(document, { clientX: 2000 }); // 左移回 1400 → 越下界
    expect(pane.style.width).toBe('280px');
    fireEvent.mouseUp(document);
  });

  it('键盘 ←/→ ±16、Home/End 到边界，落值即持久化', () => {
    openDetail();
    const grip = screen.getByRole('separator', { name: '调整详情面板宽度' });
    fireEvent.keyDown(grip, { key: 'ArrowLeft' });
    expect(screen.getByTestId('detail-pane').style.width).toBe('400px');
    fireEvent.keyDown(grip, { key: 'ArrowRight' });
    expect(screen.getByTestId('detail-pane').style.width).toBe('384px');
    fireEvent.keyDown(grip, { key: 'End' });
    expect(screen.getByTestId('detail-pane').style.width).toBe('720px');
    fireEvent.keyDown(grip, { key: 'Home' });
    expect(screen.getByTestId('detail-pane').style.width).toBe('280px');
    expect(localStorage.getItem(WIDTH_KEY)).toBe('280');
  });

  it('持久化值恢复：越界值钳制、垃圾值回退默认', () => {
    localStorage.setItem(WIDTH_KEY, '999');
    const pane1 = openDetail();
    expect(pane1.style.width).toBe('720px');
  });

  it('垃圾持久化值回退 384 默认', () => {
    localStorage.setItem(WIDTH_KEY, 'abc');
    const pane = openDetail();
    expect(pane.style.width).toBe('384px');
  });
});

// ── 组④ C11：列表键盘导航（卡片化 2D 升级——列数按 offsetTop 动态推导）──────
describe('TypePageShell - 列表键盘导航（组④ C11，卡片化 2D）', () => {
  it('列表容器为流式网格（定值锁）；↑/↓/Home/End 移动卡片焦点，Enter 打开详情', () => {
    useResourceStore.setState({ items: [itemA, builtinItem] });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    const list = screen.getByRole('list', { name: '资源列表' });
    // P1 预览批准定值：流式网格容器（auto-fill minmax + content-start 防行拉伸）
    expect(list).toHaveClass('grid', 'gap-2', 'content-start', 'p-3');
    expect(list.className).toContain('grid-cols-[repeat(auto-fill,minmax(240px,1fr))]');

    const cardA = screen.getByRole('button', { name: '甲，描述甲' });
    const cardB = screen.getByRole('button', { name: '乙，描述乙' });
    // jsdom 无布局引擎——注入 offsetTop 模拟窄容器单列网格（1 卡一行），↑↓ 即相邻跳
    Object.defineProperty(cardA, 'offsetTop', { value: 0, configurable: true });
    Object.defineProperty(cardB, 'offsetTop', { value: 100, configurable: true });
    cardA.focus();
    expect(document.activeElement).toBe(cardA);

    fireEvent.keyDown(cardA, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(cardB);
    fireEvent.keyDown(cardB, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(cardA);
    fireEvent.keyDown(cardA, { key: 'Home' });
    expect(document.activeElement).toBe(cardA);
    fireEvent.keyDown(cardA, { key: 'End' });
    expect(document.activeElement).toBe(cardB);

    fireEvent.keyDown(cardB, { key: 'Enter' });
    expect(screen.getByLabelText('关闭详情')).toBeTruthy();
  });
});


// ── D13：installNotice 对象形态（带「去会话」CTA）──────────────────────────
describe('TypePageShell - installNotice CTA（D13）', () => {
  it('string 旧形态完全兼容：无按钮，仅文本（存量写入点回归锁）', () => {
    useResourceStore.setState({ installNotice: '已导入至「自定义」' });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    expect(screen.getByTestId('install-notice')).toBeTruthy();
    expect(screen.getByText('已导入至「自定义」')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '去会话' })).not.toBeInTheDocument();
  });

  it('object 形态带 actionView → 渲染「去会话」按钮，点击切到会话视图', () => {
    useResourceStore.setState({
      installNotice: { text: '🐾 Momo 已启用并加入当前工作空间，可开始快速会话。', actionView: 'im' },
    });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    expect(screen.getByText(/已启用并加入当前工作空间/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '去会话' }));
    expect(useUiStore.getState().activeView).toBe('im');
  });

  it('object 形态无 actionView → 仅文本，无按钮', () => {
    useResourceStore.setState({ installNotice: { text: '纯文本对象' } });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    expect(screen.getByText('纯文本对象')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '去会话' })).not.toBeInTheDocument();
  });
});

// ── D9 → library-store-split → 2026-11-02 网络获取下线：目录降级只剩 hub 源
//    （marketplace 已本地化，无降级语义；catalogDegraded 状态随市场黄条退场删除）──
describe('TypePageShell - 目录状态探测（hub 单源）', () => {
  it('agent 页挂载仍探测目录状态（loadCatalogStatus → hubDegraded 播种门控数据源）', async () => {
    getCatalogStatusMock.mockResolvedValue({ degraded: true, sources: [{ source: 'hub', degraded: true }] });
    render(
      <TypePageShell type="agent" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    await waitFor(() => expect(getCatalogStatusMock).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(useResourceStore.getState().hubDegraded).toBe(true),
    );
    // 市场降级黄条语义随源退役——测试锁残留不回潮
    expect(screen.queryByTestId('catalog-degraded-notice')).not.toBeInTheDocument();
    expect(screen.queryByText('网络目录暂时不可达（离线或网络受限），当前显示本地目录。')).toBeNull();
  });

  it('探测通道失败 → 不误报降级（hubDegraded 保持 false 且状态未知）', async () => {
    getCatalogStatusMock.mockRejectedValue(new Error('channel not ready'));
    render(
      <TypePageShell type="agent" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    await waitFor(() => expect(getCatalogStatusMock).toHaveBeenCalled());
    await waitFor(() => {
      expect(useResourceStore.getState().hubDegraded).toBe(false);
      expect(useResourceStore.getState().hubStatusKnown).toBe(false);
    });
    expect(screen.queryByTestId('catalog-degraded-notice')).not.toBeInTheDocument();
  });
});

describe('buildImpactMessage — 披露式级联文案契约（2026-10-10）', () => {
  // 纯函数直测：文案是用户确认依据，锁死行结构（· 前缀 + 非零项才出现）
  const zeroImpact = {
    memberCount: 0, workspaceNames: [], ledTeamNames: [],
    readOnlySessionCount: 0, defaultForWorkspaceNames: [],
  };

  it('impact 为 null（预查失败）：仅返回 base，不追加任何披露行', () => {
    expect(buildImpactMessage('此操作不可撤销。', null)).toBe('此操作不可撤销。');
  });

  it('全零影响：仅返回 base', () => {
    expect(buildImpactMessage('此操作不可撤销。将同时：', zeroImpact)).toBe('此操作不可撤销。将同时：');
  });

  it('齐全影响：四行披露逐条列出（· 前缀、\n 分隔）', () => {
    const msg = buildImpactMessage('将同时：', {
      memberCount: 2,
      workspaceNames: ['空间A', '空间B'],
      ledTeamNames: ['冲锋队'],
      readOnlySessionCount: 3,
      defaultForWorkspaceNames: ['空间B'],
    });
    const lines = msg.split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe('将同时：');
  expect(lines[1]).toContain('从 2 个工作空间移出该智能体（空间A、空间B）');
  expect(lines[2]).toContain('解散 1 个团队（该智能体为 leader：冲锋队）');
    expect(lines[3]).toContain('3 个会话的全部成员失效，将变为只读（消息历史保留）');
    expect(lines[4]).toContain('清空 1 个工作空间的默认智能体设置');
  });

  it('部分影响：只列非零项（有成员但无团队/会话/默认影响）', () => {
    const msg = buildImpactMessage('将同时：', {
      ...zeroImpact,
      memberCount: 1,
      workspaceNames: ['空间A'],
    });
    expect(msg.split('\n')).toHaveLength(2);
    expect(msg).toContain('从 1 个工作空间移出该智能体（空间A）');
  });
});

// ── 插件页（spec 2026-10-15 P1）：启停透传 + 卸载 keepData 双按钮 ──────────────

describe('TypePageShell - 插件启停与卸载（P1）', () => {
  const pluginItem: ResourceItem = {
    id: 'custom-plugin-cg', type: 'plugin', source: 'custom', slug: 'cg',
    name: 'Codegraph 代码图谱', description: '图谱', version: '0.1.0',
    installed: true, installable: false, removable: true,
    plugin: {
      id: 'cg', state: 'active', devSource: false, sourcePath: null,
      components: ['tools', 'service', 'agents', 'skills', 'panel'], enabled: true,
    },
  };

  it('插件页空列表渲染插件空态文案', () => {
    useResourceStore.setState({ typeFilter: 'plugin', activeType: 'plugin', items: [] });
    render(<TypePageShell type="plugin" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />);
    expect(screen.getByText('还没有安装插件')).toBeTruthy();
  });

  it('选中插件行 → 详情面板出现分组能力清单与启停按钮，点击启停透传回调', async () => {
    pluginGetDetailMock.mockResolvedValue({
      pluginId: 'cg',
      mcps: [{ name: 'codegraph' }],
      tools: [{ fullName: 'plugin:cg/explore', description: '查', pluginName: 'cg' }],
      skills: [{ slug: 'cg-usage' }],
      agents: [{ id: 'plugin:cg:nav', name: '导航员' }],
      panels: [{ panelId: 'main', title: 't' }],
      service: true, config: true,
    });
    useResourceStore.setState({ typeFilter: 'plugin', activeType: 'plugin', items: [pluginItem] });
    const onTogglePlugin = vi.fn();
    render(<TypePageShell type="plugin" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} onTogglePlugin={onTogglePlugin} />);
    fireEvent.click(screen.getByText('Codegraph 代码图谱'));
    expect(await screen.findByText('提供的能力')).toBeTruthy();
    expect(screen.getByText('codegraph')).toBeTruthy();
    expect(screen.getByText('plugin:cg/explore')).toBeTruthy();
    expect(screen.getByText('cg-usage')).toBeTruthy();
    expect(screen.getByText('导航员')).toBeTruthy();
    expect(screen.getByText(/面板 ×1/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /停用/ }));
    expect(onTogglePlugin).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'custom-plugin-cg' }),
      false,
    );
  });

  it('dev 源插件详情显示源目录路径；missing 态显示降级徽章', async () => {
    const devItem: ResourceItem = {
      ...pluginItem,
      id: 'custom-plugin-dtb', slug: 'dtb', name: '内部部署工具箱',
      plugin: {
        id: 'dtb', state: 'missing', devSource: true, sourcePath: '/Users/x/dev/deploy-toolbox',
        components: ['tools'], enabled: false,
      },
    };
    useResourceStore.setState({ typeFilter: 'plugin', activeType: 'plugin', items: [devItem] });
    render(<TypePageShell type="plugin" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />);
    fireEvent.click(screen.getByText('内部部署工具箱'));
    expect(await screen.findByText('/Users/x/dev/deploy-toolbox')).toBeTruthy();
    expect(screen.getAllByText('目录缺失').length).toBeGreaterThanOrEqual(2); // 行徽标 + 详情徽章双面
  });

  it('插件卸载走 keepData 双按钮弹窗：完全卸载传 (id, false)，保留数据传 (id, true)', async () => {
    const uninstallMock = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { api: Record<string, unknown> }).api = {
      ...((window as unknown as { api: Record<string, unknown> }).api ?? {}),
      plugin: {
        uninstall: uninstallMock, setEnabled: vi.fn(), installZip: vi.fn(), installDevDir: vi.fn(),
        getDetail: pluginGetDetailMock,
      },
    };
    useResourceStore.setState({ typeFilter: 'plugin', activeType: 'plugin', items: [pluginItem] });
    render(<TypePageShell type="plugin" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />);
    fireEvent.click(screen.getByText('Codegraph 代码图谱'));
    fireEvent.click(await screen.findByRole('button', { name: /卸载/ }));
    expect(await screen.findByText(/卸载「Codegraph 代码图谱 v0\.1\.0」/)).toBeTruthy();
    expect(uninstallMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '卸载并保留数据' }));
    await waitFor(() => expect(uninstallMock).toHaveBeenCalledWith('cg', true));
    expect(await screen.findByText(/已卸载/)).toBeTruthy();
  });
});

// ── library-store-split：hub 档与两条提示横幅退场（语义迁 FetchDialog 特殊态）──
describe('TypePageShell - hub 档与提示条退场（library-store-split §2.1）', () => {
  const hubRow: ResourceItem = {
    id: 'hub-agent-meeting', type: 'mcp', source: 'hub', slug: 'meeting', name: '会议纪要',
    description: '纪要生成', version: '1.1.0', installed: true, installable: false, removable: true,
  };

  it('已装 hub 行计入「全部」计数（无 momo-hub 专属档——断言迁移）', () => {
    useResourceStore.setState({
      items: [hubRow, { ...itemA }],
      sourceFilter: 'all', query: '',
    });
    render(<TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />);
    const select = screen.getByLabelText('来源筛选');
    expect(within(select).getByRole('option', { name: /全部 2/ })).toBeTruthy();
    expect(within(select).queryByRole('option', { name: /momo-hub/ })).toBeNull();
    // 已装 hub 卡仍在网格（来源徽标不变——矩阵 #7）
    expect(screen.getByText('会议纪要')).toBeTruthy();
  });

  it('未接入灰条与降级黄条不再渲染（断言迁移——两条横幅随库页收窄退场，语义迁弹窗）', () => {
    useResourceStore.setState({ items: [hubRow], sourceFilter: 'all', query: '', hubDegraded: true });
    useHubStore.setState({ status: {
      configured: false, state: 'disconnected', hubUrl: null, nodeName: null, nodeId: null,
      lastError: null, lastErrorCode: null, hubProtoVer: null,
    }, nodes: [], loadError: null });
    render(<TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />);
    expect(screen.queryByTestId('hub-not-enrolled-notice')).toBeNull();
    expect(screen.queryByTestId('hub-degraded-notice')).toBeNull();
    expect(screen.queryByText(/接入后可安装组内共享资源/)).toBeNull();
    expect(screen.queryByText(/hub 暂不可达/)).toBeNull();
  });
});

// ── M5.1 §1.1：插件×本地副本重复提示条（有重复才渲染 + 一键清理）──
describe('TypePageShell - 插件重复提示条（M5.1）', () => {
  const dupMcp = { type: 'mcp' as const, slug: 'dup-1', name: 'dup-1', pluginId: 'plug-a' };

  it('有重复 → 提示条渲染 + N 计数（per-type 过滤，异类型不计入）', async () => {
    // mount 副作用 loadPluginDups 会重拉覆盖种子态——scan 回声同清单（消除竞态）
    pluginDupScanMock.mockResolvedValueOnce([
      dupMcp,
      { type: 'mcp', slug: 'dup-2', name: 'dup-2', pluginId: 'plug-a' },
      { type: 'skill', slug: 'dup-s', name: 'dup-s', pluginId: 'plug-a' }, // 异类型不计入 MCP 页
    ]);
    useResourceStore.setState({
      pluginDups: [dupMcp],
      items: [{ ...itemA }], sourceFilter: 'all', query: '',
    });
    render(<TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />);
    const banner = await screen.findByTestId('plugin-dup-banner');
    expect(within(banner).getByText('检测到 2 个与插件重复的本地副本')).toBeTruthy();
    expect(within(banner).getByRole('button', { name: '一键清理' })).toBeTruthy();
  });

  it('无重复 → 提示条不渲染', async () => {
    useResourceStore.setState({ pluginDups: [], items: [{ ...itemA }], sourceFilter: 'all', query: '' });
    render(<TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />);
    // 等 mount 副作用落定（pluginDupScan 已回空）再断言不渲染
    await waitFor(() => expect(pluginDupScanMock).toHaveBeenCalled());
    expect(screen.queryByTestId('plugin-dup-banner')).toBeNull();
  });

  it('一键清理 → 调 pluginDupCleanup（当前页类型目标）→ 成功横幅 + 刷新列表与重复清单', async () => {
    const before = listMock.mock.calls.length;
    pluginDupScanMock.mockResolvedValueOnce([dupMcp]); // mount 拉取
    pluginDupScanMock.mockResolvedValueOnce([]); // 清理后重拉（提示条消失）
    useResourceStore.setState({
      pluginDups: [dupMcp],
      items: [{ ...itemA }], sourceFilter: 'all', query: '',
    });
    pluginDupCleanupMock.mockResolvedValueOnce({
      deleted: [{ type: 'mcp', slug: 'dup-1' }], failures: [],
    });
    render(<TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '一键清理' }));

    await waitFor(() => expect(pluginDupCleanupMock).toHaveBeenCalledWith([{ type: 'mcp', slug: 'dup-1' }]));
    // 刷新：resource.list 重拉 + pluginDupScan 重拉（提示条随之消失）
    await waitFor(() => expect(listMock.mock.calls.length).toBeGreaterThan(before));
    await waitFor(() => expect(useResourceStore.getState().pluginDups).toEqual([]));
    expect(await screen.findByText(/已清理 1 个与插件重复的本地副本/)).toBeTruthy();
    expect(screen.queryByTestId('plugin-dup-banner')).toBeNull();
  });

  it('部分失败 → failures 明细落 error 红条（续删语义如实披露）', async () => {
    pluginDupScanMock.mockResolvedValueOnce([dupMcp]); // mount 拉取（清理后不再断言清单态）
    useResourceStore.setState({
      pluginDups: [dupMcp],
      items: [{ ...itemA }], sourceFilter: 'all', query: '',
    });
    pluginDupCleanupMock.mockResolvedValueOnce({
      deleted: [], failures: [{ type: 'mcp', slug: 'bad-1', reason: '目录不可写' }],
    });
    render(<TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '一键清理' }));
    expect(await screen.findByText(/清理部分失败：bad-1（目录不可写）/)).toBeTruthy();
  });
});

// ── 技能库界面优化 Task 9：技能页分类下拉 / 搜索命中分类 / 面板宽度 720 ──────
describe('TypePageShell - 技能页分类筛选（技能库界面优化 Task 9）', () => {
  /** 技能页夹具：按分类造行（无字段 → 未分类；superpowers × 2；系统预置 × 1） */
  const mkSkill = (over: Partial<ResourceItem> & Pick<ResourceItem, 'id' | 'slug' | 'name'>): ResourceItem => ({
    type: 'skill', source: 'custom', description: '技能描述',
    installed: true, installable: false, removable: true, ...over,
  });
  const catItems: ResourceItem[] = [
    mkSkill({ id: 'custom-skill-1', slug: 's1', name: '技能一' }),
    mkSkill({ id: 'custom-skill-2', slug: 's2', name: '技能二', skillCategory: 'superpowers' }),
    mkSkill({ id: 'custom-skill-3', slug: 's3', name: '技能三', skillCategory: 'superpowers' }),
    mkSkill({ id: 'custom-skill-4', slug: 's4', name: '技能四', skillCategory: '系统预置' }),
  ];

  const renderSkillPage = (): void => {
    render(<TypePageShell type="skill" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />);
  };

  const catSelect = (): HTMLElement => screen.getByLabelText('分类筛选');

  it('分类下拉只在技能页出现，选项带计数：全部分类 4 / 未分类 1 / superpowers 2 / 系统预置 1', () => {
    useResourceStore.setState({ typeFilter: 'skill', activeType: 'skill', items: catItems });
    const { unmount } = render(
      <TypePageShell type="skill" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    // C1：选项序 = 全部分类 → 未分类 → 其余按 compareCategoryNames（拉丁在前：superpowers 先于系统预置）
    //（superpowers = 11 显示宽度单位 ≤ 14，原样不截——评审前修正：按显示宽度截，不再按码点）
    const labels = within(catSelect()).getAllByRole('option').map((o) => o.textContent);
    expect(labels).toEqual(['全部分类 4', '未分类 1', 'superpowers 2', '系统预置 1']);
    // C1 定值：分类下拉在来源下拉右侧；宽 150px、与来源下拉同一个 Select 原子件（py-1.5 shrink-0）
    const sourceSelect = screen.getByLabelText('来源筛选');
    // DOM 位置常量是位掩码——compareDocumentPosition 结果含 FOLLOWING 位 = 来源在分类之前
    expect(sourceSelect.compareDocumentPosition(catSelect()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(catSelect()).toHaveClass('w-[150px]', 'py-1.5', 'shrink-0');
    unmount();

    // 其它类型页不渲染下拉；即使 store 残留非 all 的分类筛选也不过滤列表（裁定 1）
    useResourceStore.setState({
      typeFilter: 'mcp', activeType: 'mcp', categoryFilter: 'superpowers', items: [itemA],
    });
    render(<TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />);
    expect(screen.queryByLabelText('分类筛选')).toBeNull();
    expect(screen.getByRole('button', { name: '甲，描述甲' })).toBeTruthy();
  });

  it('分类筛选与来源筛选、搜索取交集；搜索命中分类名也算命中', () => {
    const items: ResourceItem[] = [
      mkSkill({ id: 'custom-skill-w', slug: 'w', name: '技能写', skillCategory: '写作' }),
      mkSkill({ id: 'custom-skill-s2', slug: 's2', name: '技能二', skillCategory: 'superpowers' }),
      mkSkill({ id: 'builtin-skill-s3', slug: 's3', name: '技能三', source: 'builtin', skillCategory: 'superpowers' }),
    ];
    useResourceStore.setState({
      typeFilter: 'skill', activeType: 'skill', items,
      sourceFilter: 'custom', categoryFilter: 'superpowers',
    });
    renderSkillPage();
    // 计数口径（裁定 2）：选项与计数从「来源筛选之后、搜索与分类筛选之前」派生——
    // 来源=custom 时 builtin 的 superpowers 技能三不计入（superpowers = 11 显示
    // 宽度单位 ≤ 14，评审前修正后原样不截）
    const scopedLabels = within(catSelect()).getAllByRole('option').map((o) => o.textContent);
    expect(scopedLabels).toEqual(['全部分类 2', 'superpowers 1', '写作 1']);
    // 来源 ∩ 分类：技能三（builtin）被来源筛掉，只剩技能二
    expect(document.querySelectorAll('[data-testid^="resource-card-"]')).toHaveLength(1);
    expect(screen.getByText('技能二')).toBeTruthy();

    // 搜索命中分类名（不区分大小写）：SUPER 命中两条 superpowers；技能写被滤掉
    act(() => { useResourceStore.setState({ sourceFilter: 'all', categoryFilter: '', query: 'SUPER' }); });
    expect(document.querySelectorAll('[data-testid^="resource-card-"]')).toHaveLength(2);
    expect(screen.queryByText('技能写')).toBeNull();

    // 搜索 ∩ 分类零行 → 过滤空态（文案改「清除来源 / 分类筛选」，裁定 3）
    act(() => { useResourceStore.setState({ categoryFilter: '写作' }); });
    expect(screen.getByText('没有匹配的资源')).toBeTruthy();
    expect(screen.getByText('换个关键词，或清除来源 / 分类筛选再试')).toBeTruthy();
    // 清除筛选 → 搜索词、来源、分类三样全清
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    const s = useResourceStore.getState();
    expect(s.query).toBe('');
    expect(s.sourceFilter).toBe('all');
    expect(s.categoryFilter).toBe('');
  });

  it('有分类筛选时改分类把选中技能筛掉 → 详情面板收起（现有 N2 规则）；无筛选时就地更新', () => {
    const skillA = mkSkill({ id: 'custom-skill-a', slug: 'a', name: '技能甲', skillCategory: '写作' });
    const skillB = mkSkill({ id: 'custom-skill-b', slug: 'b', name: '技能乙', skillCategory: '编程' });
    useResourceStore.setState({ typeFilter: 'skill', activeType: 'skill', items: [skillA, skillB] });
    renderSkillPage();
    // 先验「无筛选时就地更新」：改选中技能的分类（面板内编辑触发的 store 刷新同形）
    // → 选中项未被筛掉，面板保持打开、就地跟随新数据
    fireEvent.click(screen.getByText('技能甲'));
    expect(screen.getByLabelText('关闭详情')).toBeTruthy();
    act(() => { useResourceStore.setState({ items: [{ ...skillA, skillCategory: '读书' }, skillB] }); });
    expect(screen.getByLabelText('关闭详情')).toBeTruthy();

    // 再验 N2 规则不改（裁定 6）：有分类筛选时，改分类把选中技能筛掉 → 面板收起
    //（技能甲已改走「读书」，筛「编程」后不在列表里）
    act(() => { useResourceStore.setState({ categoryFilter: '编程' }); });
    expect(screen.queryByLabelText('关闭详情')).toBeNull();
  });

  it('超长分类名的选项文案按显示宽度截断、计数留在末尾；选项 value 仍是全名（D5 修复轮）', () => {
    const long = '一二三四五六七八九十一二三四五六七八九十'; // 20 个汉字 = 40 单位
    const items: ResourceItem[] = [
      mkSkill({ id: 'custom-skill-1', slug: 's1', name: '技能一', skillCategory: long }),
      mkSkill({ id: 'custom-skill-2', slug: 's2', name: '技能二', skillCategory: long }),
      mkSkill({ id: 'custom-skill-3', slug: 's3', name: '技能三' }),
    ];
    useResourceStore.setState({ typeFilter: 'skill', activeType: 'skill', items });
    renderSkillPage();
    const labels = within(catSelect()).getAllByRole('option').map((o) => o.textContent);
    // 截的是文案不是值：全部分类 / 未分类 / 超长名（截到累计 13 单位 = 前 6 个汉字 + …）+ 计数
    expect(labels).toEqual(['全部分类 3', '未分类 1', '一二三四五六… 2']);
    const longOption = within(catSelect()).getByText('一二三四五六… 2') as HTMLOptionElement;
    expect(longOption.value).toBe(long); // 选中/过滤仍按全名
    // 下拉宽度定值不动（C1 150px）
    expect(catSelect()).toHaveClass('w-[150px]');
  });

  it('详情面板宽度上限是 720（localStorage 里存 900 → 读回 720）', () => {
    localStorage.setItem('momo.resourceLibrary.detailWidth', '900');
    useResourceStore.setState({ items: [itemA] });
    render(<TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />);
    fireEvent.click(screen.getByText('甲'));
    expect(screen.getByTestId('detail-pane').style.width).toBe('720px');
  });

  it('空分类（技能全部改走）不出现在下拉里', () => {
    const skillA = mkSkill({ id: 'custom-skill-a', slug: 'a', name: '技能甲', skillCategory: '旧分类' });
    const skillB = mkSkill({ id: 'custom-skill-b', slug: 'b', name: '技能乙', skillCategory: '新分类' });
    useResourceStore.setState({ typeFilter: 'skill', activeType: 'skill', items: [skillA, skillB] });
    renderSkillPage();
    expect(within(catSelect()).getByRole('option', { name: '旧分类 1' })).toBeTruthy();
    // 技能甲改走新分类 → 旧分类没有技能条目，从下拉里消失（选项从当前列表派生，裁定 2）
    act(() => { useResourceStore.setState({ items: [{ ...skillA, skillCategory: '新分类' }, skillB] }); });
    expect(within(catSelect()).queryByRole('option', { name: /^旧分类/ })).toBeNull();
    expect(within(catSelect()).getByRole('option', { name: '新分类 2' })).toBeTruthy();
  });

  // ── G8 修复波：哨兵 'all' → ''（用户起名 "all" 的分类不再与「全部」撞车）──

  it('「全部分类」选项的 value 是空串（哨兵），选中即回不限', () => {
    useResourceStore.setState({ typeFilter: 'skill', activeType: 'skill', items: catItems, categoryFilter: 'superpowers' });
    renderSkillPage();
    const firstOption = within(catSelect()).getAllByRole('option')[0] as HTMLOptionElement;
    expect(firstOption.value).toBe('');
    expect(firstOption.textContent).toContain('全部分类');
    // 切回全部分类 → categoryFilter 回空串哨兵，列表恢复全量
    fireEvent.change(catSelect(), { target: { value: '' } });
    expect(useResourceStore.getState().categoryFilter).toBe('');
    expect(document.querySelectorAll('[data-testid^="resource-card-"]')).toHaveLength(catItems.length);
  });

  it('用户起名 "all" 的分类可以正常筛选（不再与哨兵撞车）', () => {
    const allNamed = mkSkill({ id: 'custom-skill-all', slug: 'allcat', name: 'all 分类技能', skillCategory: 'all' });
    const other = mkSkill({ id: 'custom-skill-x', slug: 'x', name: '其它技能', skillCategory: '写作' });
    useResourceStore.setState({ typeFilter: 'skill', activeType: 'skill', items: [allNamed, other] });
    renderSkillPage();
    // "all" 作为普通分类名出现在下拉里
    expect(within(catSelect()).getByRole('option', { name: 'all 1' })).toBeTruthy();
    // 选它 → 只剩这一条（旧哨兵语义下 value='all' 是「全部」，会列出两条）
    fireEvent.change(catSelect(), { target: { value: 'all' } });
    expect(useResourceStore.getState().categoryFilter).toBe('all');
    expect(document.querySelectorAll('[data-testid^="resource-card-"]')).toHaveLength(1);
    expect(screen.getByText('all 分类技能')).toBeTruthy();
    expect(screen.queryByText('其它技能')).toBeNull();
  });

  // ── G7 修复波（台账 L155）：计数循环按类型过滤——切页瞬间 items 还是上一页的
  // 行（load 未返回）时，非技能行不得按「未分类」计进技能页的分类下拉 ──
  it('items 里混入非技能行（切页瞬间的陈旧行）→ 不计入分类下拉计数', () => {
    useResourceStore.setState({ typeFilter: 'skill', activeType: 'skill', items: [itemA] });
    renderSkillPage();
    // itemA 是 mcp 行：修复前它被按「未分类」计入（全部分类 1 / 未分类 1 闪变）
    expect(within(catSelect()).getByRole('option', { name: '全部分类 0' })).toBeTruthy();
    expect(within(catSelect()).queryByRole('option', { name: /^未分类/ })).toBeNull();
  });

  // ── G6 修复波（Minor 12）：空态文案按页区分——分类筛选只存在于技能页 ──
  it('非技能页过滤空态不提「分类筛选」', () => {
    useResourceStore.setState({ items: [itemA], query: 'zzz不存在xyz' });
    render(
      <TypePageShell type="mcp" addItems={[]} onInstall={vi.fn()} onEditAgent={vi.fn()} onOpenPreset={vi.fn()} />,
    );
    expect(screen.getByText('没有匹配的资源')).toBeTruthy();
    expect(screen.getByText('换个关键词，或清除来源筛选再试')).toBeTruthy();
    expect(screen.queryByText('换个关键词，或清除来源 / 分类筛选再试')).toBeNull();
  });

  it('技能页过滤空态保留「分类筛选」提示', () => {
    useResourceStore.setState({
      typeFilter: 'skill', activeType: 'skill',
      items: [mkSkill({ id: 'custom-skill-g', slug: 'g', name: '技能庚', skillCategory: '写作' })],
      query: 'zzz不存在xyz',
    });
    renderSkillPage();
    expect(screen.getByText('没有匹配的资源')).toBeTruthy();
    expect(screen.getByText('换个关键词，或清除来源 / 分类筛选再试')).toBeTruthy();
  });

  it('统一模糊检索：名称/slug/分类跳词 + 描述无序多词防跳字误报（含 builtin），非空按相关度排、空搜索保原序', () => {
    const builtinSkill = mkSkill({
      id: 'builtin-skill-doc',
      source: 'builtin',
      slug: 'pdf-export-helper',
      name: '系统文档自动化导出工具',
      description: '支持将项目周报导出为标准化 PDF 文件',
      skillCategory: '系统预置',
    });
    const customSkill = mkSkill({
      id: 'custom-skill-export',
      source: 'custom',
      slug: 'doc-export',
      name: '文档导出',
      description: '轻量文本转换',
      skillCategory: '数据库迁移',
    });
    useResourceStore.setState({
      typeFilter: 'skill',
      activeType: 'skill',
      items: [builtinSkill, customSkill],
    });
    renderSkillPage();

    // 名称跳词 + 相关度排序（精确命中「文档导出」排在跳词命中「系统文档自动化导出工具」前，builtin 同样命中）
    act(() => {
      useResourceStore.setState({ query: '文档导出' });
    });
    const cards = [...document.querySelectorAll('[data-testid^="resource-card-"]')];
    expect(cards.map((c) => c.getAttribute('data-testid'))).toEqual([
      'resource-card-custom-skill-export',
      'resource-card-builtin-skill-doc',
    ]);

    // slug 跳词命中 builtin 资源
    act(() => {
      useResourceStore.setState({ query: 'pdfhlp' });
    });
    expect(screen.getByText('系统文档自动化导出工具')).toBeTruthy();
    expect(screen.queryByText('文档导出')).toBeNull();

    // 分类跳词命中（「数移」→「数据库迁移」）
    act(() => {
      useResourceStore.setState({ query: '数移' });
    });
    expect(screen.getByText('文档导出')).toBeTruthy();
    expect(screen.queryByText('系统文档自动化导出工具')).toBeNull();

    // 描述无序多词命中 builtin
    act(() => {
      useResourceStore.setState({ query: 'PDF 周报' });
    });
    expect(screen.getByText('系统文档自动化导出工具')).toBeTruthy();
    expect(screen.queryByText('文档导出')).toBeNull();

    // 描述防跳字误报（「周文」为「周报...文件」跳字子序列，substring 模式必须拒绝）
    act(() => {
      useResourceStore.setState({ query: '周文' });
    });
    expect(screen.getByText('没有匹配的资源')).toBeTruthy();

    // 保持与 sourceFilter 交集（仅 builtin + 跳词「文档导出」只剩 builtinSkill）
    act(() => {
      useResourceStore.setState({ query: '文档导出', sourceFilter: 'builtin' });
    });
    expect(
      [...document.querySelectorAll('[data-testid^="resource-card-"]')].map((c) =>
        c.getAttribute('data-testid'),
      ),
    ).toEqual(['resource-card-builtin-skill-doc']);

    // 清空搜索 → 恢复 store 原序（builtinSkill 在 customSkill 前）
    act(() => {
      useResourceStore.setState({ query: '', sourceFilter: 'all' });
    });
    expect(
      [...document.querySelectorAll('[data-testid^="resource-card-"]')].map((c) =>
        c.getAttribute('data-testid'),
      ),
    ).toEqual(['resource-card-builtin-skill-doc', 'resource-card-custom-skill-export']);
  });
});
