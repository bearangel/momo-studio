// renderer/src/components/resource-library/ResourceLibraryView.test.tsx
//
// 资源库壳重写测试（spec §2.1 三页结构）：TypeSidebar 二级菜单 + TypePageShell 组合。
//   - 默认渲染 Agent 页（导航 landmark + 页标题「智能体」）
//   - 切 MCP 页：标题与「＋」按钮文案随类型切换
//   - MCP 页「＋」下拉三条本地路径（快速创建 / 导入 JSON / 导入包；P2.3 Task 1
//     起「从网络获取」项已移除——单态负例断言）
//   - localStorage 持久化恢复上次激活页
//   - mount 时自动首拉 resource.list（旧视图同语义回归锁）
//   - 安装链路：onInstall 直连 store.installResource（registry 侧包装流已删——
//     成功横幅仍在，marketplace agent 不再自动弹配置引导）
//
// Mock 方式遵循 TypePageShell.test.tsx 既有形态：不 vi.mock ipc/client 模块，而是在
// 真实 jsdom window 上装 window.api 属性——ipc.client 是真实 Proxy，store 的 load 经
// 真通道走桩（momo-test-rules：mock 收窄到 IPC 边界）。vitest globals:false，显式导入。
//
// 关注项修复回归锁（Task 8 收尾）：
//   - ③ mount-load：挂在 → resource.list 被调（waitFor）。锁住「冷启动首拉」语义。
//   - ① closePresetDialog 三重刷新：EnablePresetDialog 真实驱动需写表单/选模型，
//     跨子组件深交互，与本壳渲染测试范畴不成比例；代码修复为权威（见视图 commit）。
//     详见 /workspace/.superpowers/sdd/task-8-report.md「关注项修复」。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { ResourceLibraryView } from './ResourceLibraryView';
import { Toast } from '../ui/Toast';
import { useResourceStore, __resetWorkspaceSyncForTest } from '../../stores/resource.store';
import { useHubStore } from '../../stores/hub.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import type { AgentDefinition, ResourceItem, ResourceType, ToolCatalogEntry } from '../../ipc/types';

// ---- mock IPC 桩（本壳测试触达 resource / agent / provider / settings 命名空间）----
const resourceList = vi.fn();
const resourceInstall = vi.fn();
const resourceDelete = vi.fn();
// 快速创建 MCP 接线锁（2026-12-05）：RegisterMcpDialog 挂载与提交流触达的
// 注册 / 启动 / OAuth 桩——window.api 命名空间成员安装后冻结（再替换抛 TypeError），
// 必须在定义处补齐，不能在用例里换成员
const resourceRegisterMcp = vi.fn();
const resourceGetMcpEditView = vi.fn();
const resourceUpdateMcpEntry = vi.fn();
const mcpStart = vi.fn();
const oauthListConnections = vi.fn();
const oauthListBoundMcps = vi.fn();
const oauthOnAuthorizationChanged = vi.fn(() => () => undefined);
const oauthGetMcpClientConfig = vi.fn();
const oauthGetMcpOAuthDefaults = vi.fn();
const oauthSetMcpClientConfig = vi.fn();
const oauthBeginAuthorizationForMcp = vi.fn();
const oauthDisconnect = vi.fn();
const oauthUnbindMcp = vi.fn();
// P2.2 Task 7：MCP 页 installed 模式挂载 DanglingRefsCard → mount 拉一次悬空引用
const resourceDanglingMcpRefs = vi.fn();
const agentList = vi.fn();
const agentBuiltinSuggestions = vi.fn();
const providerList = vi.fn();
// AgentConfigDialog（edit / configure）挂载时拉工具目录与模型候选
const toolsGetCatalog = vi.fn();
const providerListModels = vi.fn();

/** 统一弹窗只需目录就绪即可断言标题；一条 Shell 工具足够（分组 tab 是目录就绪锚点） */
const UI_CATALOG: ToolCatalogEntry[] = [
  { name: 'bash', displayName: '终端命令', description: '执行命令', category: 'Shell', categoryEmoji: '💻', defaultOn: false },
];
const settingsGetGlobal = vi.fn();
const hubGetStatus = vi.fn();
const hubOnResourcePublished = vi.fn(() => () => undefined);
const hubOnResourceUnpublished = vi.fn(() => () => undefined);
const hubUnpublishResource = vi.fn(async () => undefined);

const mockApi = {
  resource: {
    list: resourceList,
    install: resourceInstall,
    delete: resourceDelete,
    danglingMcpRefs: resourceDanglingMcpRefs,
    registerMcp: resourceRegisterMcp,
    // 编辑接线锁（评审 F1）：RegisterMcpDialog edit 模式 mount 拉 getMcpEditView 预填、
    // 提交走 updateMcpEntry
    getMcpEditView: resourceGetMcpEditView,
    updateMcpEntry: resourceUpdateMcpEntry,
    // 资源创建六工具 Task 8：ResourceLibraryView 挂载 initResourceChanged 订阅
    onResourceChanged: vi.fn().mockReturnValue(() => {}),
  },
  agent: { list: agentList, getBuiltinSuggestions: agentBuiltinSuggestions },
  provider: { list: providerList, listModels: providerListModels },
  settings: { getGlobal: settingsGetGlobal },
  tools: { getCatalog: toolsGetCatalog },
  // RegisterMcpDialog 挂载 / 提交流触达的命名空间（形状照 RegisterMcpDialog.test.tsx 的 mockApi）
  mcp: { start: mcpStart },
  oauth: {
    listConnections: oauthListConnections,
    listBoundMcps: oauthListBoundMcps,
    onAuthorizationChanged: oauthOnAuthorizationChanged,
    getMcpClientConfig: oauthGetMcpClientConfig,
    getMcpOAuthDefaults: oauthGetMcpOAuthDefaults,
    setMcpClientConfig: oauthSetMcpClientConfig,
    beginAuthorizationForMcp: oauthBeginAuthorizationForMcp,
    disconnect: oauthDisconnect,
    unbindMcp: oauthUnbindMcp,
  },
  hub: {
    getStatus: hubGetStatus,
    onResourcePublished: hubOnResourcePublished,
    onResourceUnpublished: hubOnResourceUnpublished,
    unpublishResource: hubUnpublishResource,
    // FetchDialog 订阅安装进度（library-store-split）
    onInstallProgress: vi.fn(() => () => undefined),
  },
};

// marketplace 可安装项工厂（安装链路回归锁用）
function mkInstallable(
  over: Partial<ResourceItem> & { id: string; type: ResourceType; slug: string; name: string },
): ResourceItem {
  return {
    source: 'marketplace',
    description: 'd',
    installed: false,
    installable: true,
    removable: false,
    marketplace: { author: 'a', readme: '', downloadUrl: '', checksum: '', verificationStatus: 'community', tags: [], category: 'c' },
    ...over,
  } as ResourceItem;
}

beforeEach(() => {
  resourceList.mockReset().mockResolvedValue([] as ResourceItem[]);
  resourceInstall.mockReset().mockResolvedValue(undefined);
  resourceDelete.mockReset().mockResolvedValue(undefined);
  resourceDanglingMcpRefs.mockReset().mockResolvedValue([]);
  // 快速创建 MCP 接线锁的桩：默认注册成功（落库）、启动成功；OAuth 桩给「未设置/空」默认
  resourceRegisterMcp.mockReset().mockResolvedValue({
    id: 'custom-mcp-quick', type: 'mcp', source: 'custom', slug: 'quick', name: 'quick',
    description: 'd', installed: true, installable: false, removable: true,
  } as ResourceItem);
  // 编辑接线锁：edit 弹窗预填源（形状照 RegisterMcpDialog.test.tsx 的 stdio 编辑夹具）
  resourceGetMcpEditView.mockReset().mockResolvedValue({
    name: 'quick', transport: 'stdio', version: '1.0.0',
    command: 'not-an-mcp-server', args: [], env: {}, headers: {}, enabled: true,
  });
  resourceUpdateMcpEntry.mockReset().mockResolvedValue(undefined);
  mcpStart.mockReset().mockResolvedValue(undefined);
  oauthListConnections.mockReset().mockResolvedValue([]);
  oauthListBoundMcps.mockReset().mockResolvedValue([]);
  oauthGetMcpClientConfig.mockReset().mockResolvedValue({
    clientId: '', scope: '', redirectUri: '', authServerMetadataUrl: '', hasClientSecret: false,
  });
  oauthGetMcpOAuthDefaults.mockReset().mockResolvedValue({ defaultCallbackUri: 'http://127.0.0.1:48484/callback' });
  oauthSetMcpClientConfig.mockReset().mockResolvedValue({
    clientId: '', scope: '', redirectUri: '', authServerMetadataUrl: '', hasClientSecret: false,
  });
  oauthBeginAuthorizationForMcp.mockReset().mockResolvedValue({
    pendingId: null, authorizationUrl: null, redirectUri: null, existingConnectionId: null,
  });
  oauthDisconnect.mockReset().mockResolvedValue({ affectedMcpNames: [] });
  oauthUnbindMcp.mockReset().mockResolvedValue(undefined);
  agentList.mockReset().mockResolvedValue([] as AgentDefinition[]);
  agentBuiltinSuggestions.mockReset().mockResolvedValue({});
  providerList.mockReset().mockResolvedValue([]);
  providerListModels.mockReset().mockResolvedValue([]);
  toolsGetCatalog.mockReset().mockResolvedValue({ tools: UI_CATALOG, mechanismTools: [] });
  settingsGetGlobal.mockReset().mockResolvedValue({});
  hubGetStatus.mockReset().mockResolvedValue({
    configured: false, state: 'disconnected', hubUrl: null, nodeName: null, nodeId: null, lastError: null,
  });
  hubOnResourcePublished.mockClear();
  hubOnResourceUnpublished.mockClear();
  hubUnpublishResource.mockReset().mockResolvedValue(undefined);
  useHubStore.setState({ status: null, nodes: [], loadError: null });
  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;

  localStorage.clear();
  useResourceStore.setState({
    items: [], loading: false, error: null, installNotice: null,
    typeFilter: 'agent', sourceFilter: 'all', query: '',
    activeType: 'agent',
  });
  // activeWorkspaceId 复位为 null——closePresetDialog 三重刷新按 null 走分支，
  // 不发 agent.listMembers，测试避免悬空 mock 引用。
  useWorkspaceStore.setState({ activeWorkspaceId: null });
});

// 每个用例挂载库页都会建立「活动工作空间切换 → 重拉」的订阅（进程级、不随卸载退订）——
// 不逐用例解订阅的话，它会残留到后面的用例，那边的 activeWorkspaceId 变化就多出一次重拉。
afterEach(() => {
  __resetWorkspaceSyncForTest();
});

describe('ResourceLibraryView（三页壳）', () => {
  it('渲染二级侧边菜单与默认 Agent 页', () => {
    render(<ResourceLibraryView />);
    expect(screen.getByRole('navigation', { name: '资源类型' })).toBeTruthy();
    // 侧边导航项 + 页标题各一处「智能体」（2026-10-12 命名统一后同词两现）
    expect(screen.getAllByText('智能体')).toHaveLength(2);
  });

  it('切到 MCP 页标题与添加按钮文案切换', () => {
    render(<ResourceLibraryView />);
    fireEvent.click(screen.getByRole('button', { name: /MCP/ }));
    expect(screen.getByText('MCP 服务器')).toBeTruthy();
    expect(screen.getByRole('button', { name: '添加服务器' })).toBeTruthy();
  });

  it('MCP 页下拉：三条本地路径 + 远端组仅 hub（网络获取下线回归锁——marketplace/smithery 项不回潮）；无「从网络获取」', () => {
    render(<ResourceLibraryView />);
    fireEvent.click(screen.getByRole('button', { name: /MCP/ }));
    fireEvent.click(screen.getByRole('button', { name: '添加服务器' }));
    expect(screen.getByText('快速创建…')).toBeTruthy();
    expect(screen.getByText('导入 JSON…')).toBeTruthy();
    expect(screen.getByText('导入 DXT / MCPB 包')).toBeTruthy();
    expect(screen.getByText('从 momo-hub 获取…')).toBeTruthy();
    expect(screen.queryByText('从网络市场获取…')).toBeNull();
    expect(screen.queryByText('从 Smithery 获取…')).toBeNull();
    expect(screen.queryByText('从网络获取…')).toBeNull();
  });

  it('点击远端组 hub 项 → FetchDialog 挂载（hub 源 × 当前类型页）；关闭卸载', async () => {
    const registryList = vi.fn(async () => ({ entries: [], degraded: false, hasMore: false }));
    (window as unknown as { api: Record<string, unknown> }).api = {
      ...(window as unknown as { api: Record<string, unknown> }).api,
      resource: {
        ...((window as unknown as { api: { resource: Record<string, unknown> } }).api.resource),
        registryList,
      },
    };
    render(<ResourceLibraryView />);
    fireEvent.click(screen.getByRole('button', { name: '新建 / 导入' }));
    fireEvent.click(screen.getByText('从 momo-hub 获取…'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.getAttribute('aria-label')).toBe('从 momo-hub 获取智能体');
    await waitFor(() => expect(registryList).toHaveBeenCalledWith('hub', 'agent', undefined, 1, undefined));
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('持久化恢复上次激活页', () => {
    localStorage.setItem('momo.resourceLibrary.activeType', 'skill');
    useResourceStore.setState({ activeType: 'skill', typeFilter: 'skill' });
    render(<ResourceLibraryView />);
    expect(screen.getByText('技能')).toBeTruthy();
  });

  it('mount 时自动首拉 resource.list（旧视图冷启动语义回归锁）', async () => {
    expect(resourceList).not.toHaveBeenCalled();
    render(<ResourceLibraryView />);
    await waitFor(() => expect(resourceList).toHaveBeenCalled());
  });
});

// ── 安装链路回归锁（终审 Important-3；P2.3 Task 1 起单态语义）─────────────
// 链路：ResourceCard 安装按钮 → View.onInstall → store.installResource（真实实现，
// 经 mock IPC 边界）→ 成功横幅。registry 侧包装流（smithery needsConfig 弹窗 /
// marketplace agent 配置引导）已随网络获取模式移除——onInstall 只剩本地安装语义。
describe('安装链路回归锁（单态）', () => {
  it('marketplace agent 安装成功 → install 调用 + 成功横幅；不弹配置引导（registry 侧接线已删）', async () => {
    useResourceStore.setState({
      items: [mkInstallable({ id: 'marketplace-agent-g', type: 'agent', slug: 'agent-g', name: '市场智能体' })],
    });
    render(<ResourceLibraryView />);
    fireEvent.click(
      within(screen.getByTestId('resource-card-marketplace-agent-g')).getByRole('button', { name: '安装' }),
    );
    await waitFor(() => expect(resourceInstall).toHaveBeenCalledWith('marketplace-agent-g'));
    // 成功横幅经真实 store 链路渲染（installNotice → shell 横幅）
    await waitFor(() => expect(screen.getByTestId('install-notice')).toBeTruthy());
    // 配置引导（openPresetDialog → agent.list）不再随安装自动触发
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(agentList).not.toHaveBeenCalled();
  });

  it('marketplace MCP 安装成功 → install 调用 + 成功横幅（无 agent 引导）', async () => {
    useResourceStore.setState({
      items: [mkInstallable({ id: 'marketplace-mcp-g', type: 'mcp', slug: 'mcp-g', name: '市场MCP' })],
    });
    render(<ResourceLibraryView />);
    fireEvent.click(
      within(screen.getByTestId('resource-card-marketplace-mcp-g')).getByRole('button', { name: '安装' }),
    );
    await waitFor(() => expect(resourceInstall).toHaveBeenCalledWith('marketplace-mcp-g'));
    await waitFor(() => expect(screen.getByTestId('install-notice')).toBeTruthy());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(agentList).not.toHaveBeenCalled();
  });
});

// ── DXT/MCPB 本地包导入入口（P2.1 Task 6；smithery 连接配置弹窗已随安装流移除）──
describe('DXT/MCPB 导入入口', () => {
  it('MCP「＋」菜单点「导入 DXT / MCPB 包」→ 挂载 ImportBundleDialog', () => {
    render(<ResourceLibraryView />);
    fireEvent.click(screen.getByRole('button', { name: /MCP/ }));
    fireEvent.click(screen.getByRole('button', { name: '添加服务器' }));
    fireEvent.click(screen.getByText('导入 DXT / MCPB 包'));
    expect(screen.getByRole('dialog', { name: '导入 DXT / MCPB 包' })).toBeTruthy();
  });
});

// ── 预置启用链路（「启用预置库」菜单已删）───────────────────────────────────
// AddMenu 入口与 PresetLibraryDialog 已删（与列表行启用路径完全重复）——预置启用
// 收敛为：列表卡「启用」按钮（ResourceCard 按 builtin.agentEnabled 渲染）→
// openPresetDialog（builtin-<slug> def 反查）→ EnablePresetDialog。
describe('预置启用链路（菜单入口已删）', () => {
  it('Agent 页「＋」菜单无「启用预置库」；本地两项 + 远端组仅 hub', () => {
    render(<ResourceLibraryView />);
    fireEvent.click(screen.getByRole('button', { name: '新建 / 导入' }));
    expect(screen.queryByText('启用预置库')).toBeNull();
    expect(screen.getByText('新建智能体…')).toBeTruthy();
    expect(screen.getByText('导入 YAML 文件…')).toBeTruthy();
    expect(screen.getByText('从 momo-hub 获取…')).toBeTruthy();
    expect(screen.queryByText('从网络市场获取…')).toBeNull();
    expect(screen.queryByText('从 Smithery 获取…')).toBeNull();
  });

  it('builtin agent 行「启用」→ def 反查（agent.list）→ EnablePresetDialog（enable 模式）', async () => {
    resourceList.mockResolvedValueOnce([
      {
        id: 'agent-coder',
        type: 'agent',
        source: 'builtin',
        slug: 'coder',
        name: '程序员',
        description: '根据需求实现代码，支持多种编程语言',
        installed: true,
        installable: false,
        removable: false,
        builtin: { agentEnabled: false },
      } as ResourceItem,
    ]);
    render(<ResourceLibraryView />);
    // mount 首拉是异步——等行渲染再点
    const card = await screen.findByTestId('resource-card-agent-coder');
    fireEvent.click(within(card).getByRole('button', { name: '启用' }));
    // agent.list 返回空 = 未启用 → def undefined → EnablePresetDialog 以 enable 模式挂载
    await screen.findByRole('dialog', { name: '启用预设智能体：程序员' });
    await waitFor(() => expect(agentList).toHaveBeenCalled());
  });

  it('builtin 已启用 agent 行「配置」→ def 命中 → AgentConfigDialog configure 模式（只读身份）', async () => {
    resourceList.mockResolvedValueOnce([
      {
        id: 'agent-coder',
        type: 'agent',
        source: 'builtin',
        slug: 'coder',
        name: '程序员',
        description: '根据需求实现代码，支持多种编程语言',
        installed: true,
        installable: false,
        removable: false,
        builtin: { agentEnabled: true },
      } as ResourceItem,
    ]);
    agentList.mockResolvedValueOnce([
      {
        id: 'builtin-coder', name: '程序员', slug: 'coder', version: '1.0.0',
        runtime: 'declarative', systemPrompt: 'p', defaultTools: [], source: 'builtin',
        description: '', iconEmoji: '🤖', workspaceId: null,
        modelProviderId: 'p1', modelName: 'm-1', thinkingJson: null,
      } as AgentDefinition,
    ]);
    render(<ResourceLibraryView />);
    const card = await screen.findByTestId('resource-card-agent-coder');
    fireEvent.click(within(card).getByRole('button', { name: '配置' }));

    // 命中 def = configure 模式（标题带图标与名称）；只读身份行在场
    await screen.findByRole('dialog', { name: '配置智能体：🤖 程序员' });
    expect(screen.getByTestId('ro-name')).toHaveTextContent('程序员');
    // 目录就绪（等异步目录落定，避免收尾 act 抖动）
    await screen.findByRole('tab', { name: /^Shell \d+\/1$/ });
  });

  it('custom agent 行「编辑」→ AgentConfigDialog edit 模式（全量编辑表单）', async () => {
    resourceList.mockResolvedValueOnce([
      {
        id: 'agent-custom-def-1',
        type: 'agent',
        source: 'custom',
        slug: 'def-1',
        name: '自定义智能体',
        description: 'd',
        installed: true,
        installable: false,
        removable: true,
      } as ResourceItem,
    ]);
    agentList.mockResolvedValueOnce([
      {
        id: 'def-1', name: '自定义智能体', slug: 'my-agent', version: '1.0.0',
        runtime: 'declarative', systemPrompt: 'p', defaultTools: [{ kind: 'builtin', ref: 'bash' }],
        source: 'custom', description: 'd', iconEmoji: '🤖', workspaceId: null,
        modelProviderId: 'p1', modelName: 'm-1', thinkingJson: null,
      } as AgentDefinition,
    ]);
    render(<ResourceLibraryView />);
    const card = await screen.findByTestId('resource-card-agent-custom-def-1');
    fireEvent.click(within(card).getByRole('button', { name: '编辑' }));

    await screen.findByRole('dialog', { name: '编辑智能体定义' });
    expect(screen.getByLabelText('名称')).toHaveValue('自定义智能体');
    await screen.findByRole('tab', { name: /^Shell \d+\/1$/ });
  });
});

// ── Git 仓库导入入口与接线（P2.6 Task 3）────────────────────────────────────
// 链路：Skill 页 AddMenu「从 Git 仓库导入…」→ GitImportDialog（两阶段：
// 扫描 → 预览/确认导入，弹窗内部自治）→ onSuccess = View 层 load() 刷新。
describe('Git 仓库导入入口（P2.6 Task 3）', () => {
  it('Skill 页「＋」菜单含「从 Git 仓库导入…」；点击挂载 GitImportDialog', async () => {
    render(<ResourceLibraryView />);
    fireEvent.click(screen.getByRole('button', { name: 'Skill' }));
    fireEvent.click(screen.getByRole('button', { name: '添加技能' }));
    expect(screen.getByText('从 Git 仓库导入…')).toBeTruthy();
    // 副文案（hint）随项渲染
    expect(screen.getByText('GitHub / GitLab 地址，自动发现全部 SKILL.md')).toBeTruthy();
    fireEvent.click(screen.getByText('从 Git 仓库导入…'));
    // 弹窗挂载（ariaLabel「从 Git 仓库导入技能」与其它 skill 弹窗区分）
    expect(await screen.findByRole('dialog', { name: '从 Git 仓库导入技能' })).toBeTruthy();
  });

  it('Agent / MCP 页「＋」菜单无该入口（仅 skill 页组装）', () => {
    render(<ResourceLibraryView />);
    fireEvent.click(screen.getByRole('button', { name: '新建 / 导入' }));
    expect(screen.queryByText('从 Git 仓库导入…')).toBeNull();
    // 关菜单 → 切 MCP 页：同样无
    fireEvent.mouseDown(document.body);
    fireEvent.click(screen.getByRole('button', { name: /MCP/ }));
    fireEvent.click(screen.getByRole('button', { name: '添加服务器' }));
    expect(screen.queryByText('从 Git 仓库导入…')).toBeNull();
  });
});

describe('ResourceLibraryView — hub 发布链路接线（M1 Task 14）', () => {
  it('mount 拉 hub 状态 + 订阅 onResourcePublished（角标事件源接线）', async () => {
    render(<ResourceLibraryView />);
    await waitFor(() => expect(hubGetStatus).toHaveBeenCalled());
    expect(hubOnResourcePublished).toHaveBeenCalled();
  });

  it('custom 卡「发布到 hub」→ PublishDialog 挂载（onPublishToHub 端到端）', async () => {
    hubGetStatus.mockResolvedValue({
      configured: true, state: 'online', hubUrl: 'http://192.168.1.8:8717',
      nodeName: '办公室 MacBook', nodeId: 'a3f9c2e1dead', lastError: null,
    });
    resourceList.mockResolvedValue([
      {
        id: 'custom-mcp-wiki', type: 'mcp', source: 'custom', slug: 'wiki', name: '维基搜索',
        description: 'd', installed: true, installable: false, removable: true,
      },
    ]);
    render(<ResourceLibraryView />);
    const btn = await screen.findByRole('button', { name: '发布到 hub' });
    expect((btn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(btn);
    expect(screen.getByText('发布到 momo-hub')).toBeTruthy();
  });

  it('marketplace 已装 skill 卡「发布到 hub」→ PublishDialog 挂载（M2.2 Task 2 入口开放端到端）', async () => {
    hubGetStatus.mockResolvedValue({
      configured: true, state: 'online', hubUrl: 'http://192.168.1.8:8717',
      nodeName: '办公室 MacBook', nodeId: 'a3f9c2e1dead', lastError: null,
    });
    resourceList.mockResolvedValue([
      {
        id: 'marketplace-skill-superpowers-brainstorm', type: 'skill', source: 'marketplace',
        slug: 'superpowers-brainstorm', name: '头脑风暴', description: 'd',
        installed: true, installable: false, removable: true, version: '1.4.0',
      },
    ]);
    render(<ResourceLibraryView />);
    const btn = await screen.findByRole('button', { name: '发布到 hub' });
    expect((btn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(btn);
    expect(screen.getByText('发布到 momo-hub')).toBeTruthy();
  });

  it('未接入：custom 卡发布入口禁用（门控透传）', async () => {
    resourceList.mockResolvedValue([
      {
        id: 'custom-mcp-wiki', type: 'mcp', source: 'custom', slug: 'wiki', name: '维基搜索',
        description: 'd', installed: true, installable: false, removable: true,
      },
    ]);
    render(<ResourceLibraryView />);
    const btn = await screen.findByRole('button', { name: '发布到 hub' });
    expect((btn as HTMLButtonElement).disabled).toBe(true);
  });
});

// ── 下架链路（M3.4 §2.4 B12——armed-confirm → IPC → toast）────────────────

describe('ResourceLibraryView — hub 下架链路（M3.4 §2.4）', () => {
  const hubCard: ResourceItem = {
    id: 'hub-skill-demo', type: 'skill', source: 'hub', slug: 'demo-skill',
    name: '演示技能', description: 'd', installed: false, installable: true, removable: false,
  };

  function renderEnrolled(items: ResourceItem[]): void {
    hubGetStatus.mockResolvedValue({
      configured: true, state: 'online', hubUrl: 'http://192.168.1.8:8717',
      nodeName: '办公室 MacBook', nodeId: 'a3f9c2e1dead', lastError: null,
    });
    resourceList.mockResolvedValue(items);
    render(
      <>
        <ResourceLibraryView />
        <Toast />
      </>,
    );
  }

  it('hub 卡两步确认 → ipc.hub.unpublishResource({slug}) → 成功 toast + 列表刷新', async () => {
    renderEnrolled([hubCard]);
    // 首击进入臂态（不触发 IPC）
    fireEvent.click(await screen.findByTestId('unpublish-arm'));
    expect(hubUnpublishResource).not.toHaveBeenCalled();
    // 臂态内再击 → 执行
    fireEvent.click(screen.getByTestId('unpublish-confirm'));
    await waitFor(() => expect(hubUnpublishResource).toHaveBeenCalledWith({ slug: 'demo-skill' }));
    await waitFor(() =>
      expect(screen.getByTestId('ui-toast').textContent).toContain('已从 momo-hub 下架「demo-skill」'),
    );
    // 成功后刷新目录（load 再拉）
    await waitFor(() => expect(resourceList.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('404 rejection → toast「资源不存在或已撤回」（UC-6 人话）', async () => {
    hubUnpublishResource.mockRejectedValueOnce(new Error('资源不存在或已撤回'));
    renderEnrolled([hubCard]);
    fireEvent.click(await screen.findByTestId('unpublish-arm'));
    fireEvent.click(screen.getByTestId('unpublish-confirm'));
    await waitFor(() =>
      expect(screen.getByTestId('ui-toast').textContent).toContain('资源不存在或已撤回'),
    );
  });

  it('非 hub 卡零下架入口（消费面矩阵——marketplace 卡不渲染）', async () => {
    renderEnrolled([mkInstallable({ id: 'marketplace-skill-x', type: 'skill', slug: 'x', name: '市场技能' })]);
    await waitFor(() => expect(screen.getByText('市场技能')).toBeTruthy());
    expect(screen.queryByTestId('unpublish-arm')).toBeNull();
  });
});

// ── MCP 接线锁（2026-12-05 修复：注册成功但启动失败时列表不刷新；评审 F1 补编辑）──
// 链路：RegisterMcpDialog.submitFlow → registerMcp / updateMcpEntry 落库 →
// onSaved（父层 load() 重拉）→ mcp.start（可失败）→ 仅启动成功才 onSuccess + onClose。
// 主进程写库通道不广播 resource:changed（ipc.handlers 文件头「广播口径」），
// 启动失败 / 401 转授权路径上父层刷新列表的唯一信号就是 onSaved。

/** 「父层重拉」判别（评审 F2）：按 invocationCallOrder 找「落库之后、启动之前」的
 *  一次 resourceList 调用——不依赖 list 入参形状（同名预检与 store.load 共用本桩）。
 *  写库后才发起的列表调用只可能来自父层 onSaved → load；同时也在视图层锁住
 *  「重拉早于启动」的时序 */
function reloadedBetweenWriteAndStart(writeOrder: number, startOrder: number): boolean {
  return resourceList.mock.invocationCallOrder.some((order) => order > writeOrder && order < startOrder);
}

describe('快速创建 MCP 接线锁（定义落库即刷新列表）', () => {
  it('注册成功但启动失败 → 父层重拉列表、弹窗保持打开并显示错误', async () => {
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-active' });
    render(<ResourceLibraryView />);
    fireEvent.click(screen.getByRole('button', { name: /MCP/ }));
    fireEvent.click(screen.getByRole('button', { name: '添加服务器' }));
    fireEvent.click(screen.getByText('快速创建…'));
    await screen.findByRole('button', { name: '注册并启动' });
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'quick' } });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'not-an-mcp-server' } });
    mcpStart.mockRejectedValueOnce(new Error('MCP server 退出 (code=0)'));
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    // 注册已落库、启动已发起（终态：错误文案渲染 = 整条提交流走完）
    await waitFor(() => expect(resourceRegisterMcp).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mcpStart).toHaveBeenCalledTimes(1));
    // 落库之后、启动之前有一次列表重拉（父层 onSaved → load；该窗口内的重拉
    // 不可能来自 onSuccess——onSuccess 在 mcp.start 成功之后才调）
    const writeOrder = resourceRegisterMcp.mock.invocationCallOrder[0]!;
    const startOrder = mcpStart.mock.invocationCallOrder[0]!;
    await waitFor(() => expect(reloadedBetweenWriteAndStart(writeOrder, startOrder)).toBe(true));
    // 弹窗仍在：错误文案（mcp.start 的 reject message 原文）在场
    expect(screen.getByText('MCP server 退出 (code=0)')).toBeInTheDocument();
  });
});

// ── 编辑 MCP 接线锁（评审 F1：视图层 onSaved 接线的编辑面保护）──────────────
// 链路：详情面板「编辑」（仅 custom 已装 MCP，卡片选中后出现）→ RegisterMcpDialog
// edit 模式 → updateMcpEntry 落库 → onSaved（父层 load() 重拉）→ mcp.start。
describe('编辑 MCP 接线锁（定义落库即刷新列表）', () => {
  const EDIT_TARGET: ResourceItem = {
    id: 'custom-mcp-quick', type: 'mcp', source: 'custom', slug: 'quick', name: 'quick',
    description: 'd', installed: true, installable: false, removable: true,
    custom: {
      installedAt: '2026-12-05T00:00:00.000Z',
      mcpConfig: { command: 'not-an-mcp-server', args: [] },
      transport: 'stdio',
    },
  };

  it('保存成功但启动失败 → 父层重拉列表、弹窗保持打开并显示错误', async () => {
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-active' });
    resourceList.mockResolvedValue([EDIT_TARGET]);
    render(<ResourceLibraryView />);
    fireEvent.click(screen.getByRole('button', { name: /MCP/ }));
    // 详情面板先选中卡片才出现（selectedId 初始 null）；「编辑」在详情面板
    // （卡片内编辑按钮是 custom agent 专属，MCP 卡没有）
    fireEvent.click(await screen.findByTestId('resource-card-custom-mcp-quick'));
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    // 编辑弹窗（edit 模式）挂载、getMcpEditView 预填落定后 保存 按钮才在场
    await screen.findByRole('button', { name: '保存' });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'still-not-an-mcp-server' } });
    mcpStart.mockRejectedValueOnce(new Error('MCP server 退出 (code=0)'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(resourceUpdateMcpEntry).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mcpStart).toHaveBeenCalledTimes(1));
    // 落库之后、启动之前有一次列表重拉（父层 onSaved → load）
    const writeOrder = resourceUpdateMcpEntry.mock.invocationCallOrder[0]!;
    const startOrder = mcpStart.mock.invocationCallOrder[0]!;
    await waitFor(() => expect(reloadedBetweenWriteAndStart(writeOrder, startOrder)).toBe(true));
    // 弹窗仍在：错误文案（mcp.start 的 reject message 原文）在场
    expect(screen.getByText('MCP server 退出 (code=0)')).toBeInTheDocument();
  });
});

// ── 活动工作空间切换订阅接线（插件总闸覆盖插件智能体，问题 ①）────────────────
// 资源库的插件启停开关按活动工作空间解析：切换工作空间后不重拉，开关停在上一个
// 工作空间的状态、点击却写进当前工作空间。库页挂载即建立订阅（进程级、幂等）。
describe('ResourceLibraryView — 活动工作空间切换订阅接线', () => {
  it('挂载后 initWorkspaceSync 被调用一次；订阅生效——切换活动工作空间即带新 workspaceId 重拉', async () => {
    const syncSpy = vi.spyOn(useResourceStore.getState(), 'initWorkspaceSync');
    render(<ResourceLibraryView />);
    expect(syncSpy).toHaveBeenCalledTimes(1);
    // spy 透传真实实现：挂载后订阅已在——切到另一个工作空间，列表带新的 workspaceId 重拉
    resourceList.mockClear();
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-b' });
    await waitFor(() =>
      expect(resourceList).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'ws-b' })),
    );
    syncSpy.mockRestore();
  });
});
