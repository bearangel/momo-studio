// renderer/src/components/resource-library/AgentCapabilityCard.test.tsx
//
// 详情卡行为（agent 配置界面统一计划 Task 9，规格 §3.6 / rev2 §8）：
//   - 只列已启用：工具按目录分组（组头 n/m）、插件工具归「插件 · {pluginName}」、
//     目录外引用归末尾「未识别」；未启用的工具不出现；
//   - 模型卡：供应商名（D4，providers 为空时拉一次、失败回退 providerId）+ 思维模式；
//     预置未启用（无定义行）→ 虚线「未配置」/「启用时选择模型」；
//   - MCP / 技能：名字取 resource.list 的 name，查不到回退 slug，为空显示「无」；
//   - 系统提示词两行截断 +「展开」/「收起」；技术信息默认折叠；
//   - 加载中 / 失败文案；非智能体或非 builtin 查不到定义 → 不渲染。
//
// Mock 策略（同 CapabilityPanel.test.tsx）：vi.mock('../../ipc/client') 在 IPC 边界打桩；
// useToolCatalog 是模块级缓存，beforeEach resetModules + 动态 import 取 fresh 模块。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  AgentDefinition,
  ModelProvider,
  PluginToolInfo,
  ResourceFilter,
  ResourceItem,
  ToolCatalogEntry,
} from '../../ipc/types';

const {
  mockAgentList,
  mockPreviewBuiltinPreset,
  mockResourceList,
  mockGetCatalog,
  mockListAssembledTools,
  mockProviderList,
} = vi.hoisted(() => ({
  mockAgentList: vi.fn(),
  mockPreviewBuiltinPreset: vi.fn(),
  mockResourceList: vi.fn(),
  mockGetCatalog: vi.fn(),
  mockListAssembledTools: vi.fn(),
  mockProviderList: vi.fn(),
}));

vi.mock('../../ipc/client', () => ({
  ipc: {
    agent: { list: mockAgentList },
    resource: { previewBuiltinPreset: mockPreviewBuiltinPreset, list: mockResourceList },
    tools: { getCatalog: mockGetCatalog },
    plugin: { listAssembledTools: mockListAssembledTools },
    provider: { list: mockProviderList },
  },
}));

const CATALOG: ToolCatalogEntry[] = [
  { name: 'read_file', displayName: '读取文件', description: '读文件', category: '文件', categoryEmoji: '📁', defaultOn: true },
  { name: 'write_file', displayName: '写入文件', description: '写文件', category: '文件', categoryEmoji: '📁', defaultOn: true },
  { name: 'grep', displayName: '内容搜索', description: '搜索', category: '搜索', categoryEmoji: '🔍', defaultOn: true },
];

/** 带伴随工具的任务组夹具（create_task 宿主 + list_delegation_targets 只作伴随，与真实目录同形） */
const TASK_CATALOG: ToolCatalogEntry[] = [
  ...CATALOG,
  { name: 'create_task', displayName: '在看板上建任务', description: '建任务', category: '任务', categoryEmoji: '🗃️', defaultOn: false },
  { name: 'list_delegation_targets', displayName: '可派发成员', description: '列成员', category: '任务', categoryEmoji: '🗃️', defaultOn: false },
];

function provider(overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id: 'prov-1', name: '智谱 GLM', baseUrl: 'https://example.com', defaultModel: null,
    isDefault: false, createdAt: '', platform: 'openai', presetKey: null, maxConcurrency: null,
    ...overrides,
  };
}

function definition(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: 'def-1', name: '审查员', slug: 'def-1', version: '1.0.0', runtime: 'local',
    systemPrompt: '你是资深代码审查员。', defaultTools: [{ kind: 'builtin', ref: 'read_file' }],
    source: 'custom', description: '', iconEmoji: '🤖', workspaceId: null,
    modelProviderId: 'prov-1', modelName: 'glm-5.3',
    ...overrides,
  };
}

function customItem(overrides: Partial<ResourceItem> = {}): ResourceItem {
  return {
    id: 'custom-agent-def-1', type: 'agent', source: 'custom', slug: 'def-1', name: '审查员',
    description: '', installed: true, installable: false, removable: true,
    custom: { installedAt: '2026-08-12T03:00:00.000Z', agentSystemPromptHash: 'sha256:abcdef' },
    ...overrides,
  };
}

function builtinItem(overrides: Partial<ResourceItem> = {}): ResourceItem {
  return {
    id: 'builtin-agent-general', type: 'agent', source: 'builtin', slug: 'general', name: '通用助手',
    description: '', installed: true, installable: false, removable: false,
    ...overrides,
  };
}

function resource(type: 'mcp' | 'skill', slug: string, name: string): ResourceItem {
  return {
    id: `custom-${type}-${slug}`, type, source: 'custom', slug, name, description: '',
    installed: true, installable: false, removable: true,
  };
}

const BUILTIN_PREVIEW = {
  slug: 'general', name: '通用助手', iconEmoji: '🐾', description: '',
  systemPrompt: '你是 Momo Studio 的通用助手。', tools: ['read_file'], mcps: [], skills: ['docx'],
};

beforeEach(() => {
  // 清模块注册表：useToolCatalog 的模块级缓存按用例重置（同 CapabilityPanel.test.tsx）
  vi.resetModules();
  mockAgentList.mockReset().mockResolvedValue([]);
  mockPreviewBuiltinPreset.mockReset().mockResolvedValue(BUILTIN_PREVIEW);
  mockResourceList.mockReset().mockResolvedValue([]);
  mockGetCatalog.mockReset().mockResolvedValue({ tools: CATALOG, mechanismTools: [] });
  mockListAssembledTools.mockReset().mockResolvedValue([]);
  mockProviderList.mockReset().mockResolvedValue([]);
});

/** fresh module 渲染（绕过 useToolCatalog 模块级缓存） */
async function renderCard(item: ResourceItem): Promise<{ unmount: () => void }> {
  const { AgentCapabilityCard } = await import('./AgentCapabilityCard');
  const view = render(<AgentCapabilityCard item={item} />);
  return { unmount: view.unmount };
}

describe('AgentCapabilityCard - custom', () => {
  it('工具按目录分组、只列已启用，组头 n/m；模型卡显示供应商名，不出现裸 UUID（D4）', async () => {
    mockAgentList.mockResolvedValue([
      definition({
        defaultTools: [
          { kind: 'builtin', ref: 'read_file' },
          { kind: 'builtin', ref: 'grep' },
        ],
      }),
    ]);
    mockProviderList.mockResolvedValue([provider()]);

    await renderCard(customItem());

    expect(await screen.findByText('智谱 GLM')).toBeInTheDocument();
    expect(screen.getByText('glm-5.3')).toBeInTheDocument();
    expect(screen.queryByText(/prov-1/)).toBeNull();

    // 工具总量 = 目录全集 3；已启用 2
    expect(screen.getByTestId('cap-tool-count')).toHaveTextContent('2 / 3');
    const fileGroup = screen.getByTestId('cap-tool-group-文件');
    expect(within(fileGroup).getByText('1/2')).toBeInTheDocument();
    expect(within(fileGroup).getByText('读取文件')).toBeInTheDocument();
    // 未启用的 write_file 不出现
    expect(within(fileGroup).queryByText('写入文件')).toBeNull();
    const searchGroup = screen.getByTestId('cap-tool-group-搜索');
    expect(within(searchGroup).getByText('1/1')).toBeInTheDocument();
    expect(within(searchGroup).getByText('内容搜索')).toBeInTheDocument();
  });

  it('providers 拉取失败 → 模型行回退显示 providerId（不空白）', async () => {
    mockAgentList.mockResolvedValue([
      definition({ modelProviderId: 'prov-uuid-2', modelName: 'glm-4.7' }),
    ]);
    mockProviderList.mockRejectedValue(new Error('IPC 不可用'));

    await renderCard(customItem());

    expect(await screen.findByText('prov-uuid-2')).toBeInTheDocument();
    expect(screen.getByText('glm-4.7')).toBeInTheDocument();
  });

  it('plugin: 引用归入「插件 · {pluginName}」组；不在目录的名字归入末尾「未识别」组（显示原名）', async () => {
    mockAgentList.mockResolvedValue([
      definition({
        defaultTools: [
          { kind: 'builtin', ref: 'read_file' },
          { kind: 'builtin', ref: 'plugin:kit/gen' },
          { kind: 'builtin', ref: 'legacy_lint' },
        ],
      }),
    ]);
    const pluginTools: PluginToolInfo[] = [
      {
        pluginId: 'kit', pluginName: 'frontend-kit', toolName: '生成组件',
        fullName: 'plugin:kit/gen', description: '生成前端组件',
      },
    ];
    mockListAssembledTools.mockResolvedValue(pluginTools);
    const { useWorkspaceStore } = await import('../../stores/workspace.store');
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-1' });

    await renderCard(customItem());

    expect(await screen.findByText('生成组件')).toBeInTheDocument();
    const pluginGroup = screen.getByTestId('cap-tool-group-插件 · frontend-kit');
    expect(within(pluginGroup).getByText('1/1')).toBeInTheDocument();

    const unknownGroup = screen.getByTestId('cap-tool-group-未识别');
    expect(within(unknownGroup).getByText('legacy_lint')).toBeInTheDocument();
    expect(within(unknownGroup).getByText('1/1')).toBeInTheDocument();

    // 总量 = 目录 3 + 插件 1 + 未识别 1；已启用 3
    expect(screen.getByTestId('cap-tool-count')).toHaveTextContent('3 / 5');
    // 未识别组排在末尾
    const allGroups = screen.getAllByTestId(/^cap-tool-group-/);
    expect(allGroups[allGroups.length - 1]).toBe(unknownGroup);
  });

  it('装配清单有插件工具、定义未声明 plugin: → 插件组照常出现（R-P30：组员取装配清单）', async () => {
    mockAgentList.mockResolvedValue([
      definition({
        // 只声明内置工具 + 一个装配清单里没有的历史插件引用（不得凭空造牌）
        defaultTools: [
          { kind: 'builtin', ref: 'read_file' },
          { kind: 'builtin', ref: 'plugin:ghost/x' },
        ],
      }),
    ]);
    mockListAssembledTools.mockResolvedValue([
      { pluginId: 'p', pluginName: '插件P', toolName: 'alpha', fullName: 'plugin:p/alpha', description: '' },
      { pluginId: 'p', pluginName: '插件P', toolName: 'beta', fullName: 'plugin:p/beta', description: '' },
    ]);
    const { useWorkspaceStore } = await import('../../stores/workspace.store');
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-1' });

    await renderCard(customItem());

    expect(await screen.findByText('alpha')).toBeInTheDocument();
    expect(screen.getByText('beta')).toBeInTheDocument();
    const pluginGroup = screen.getByTestId('cap-tool-group-插件 · 插件P');
    expect(within(pluginGroup).getByText('2/2')).toBeInTheDocument();
    // 历史 plugin: 引用不在装配清单 → 不显示、不计数
    expect(screen.queryByText('ghost')).toBeNull();
    expect(screen.queryByText('x')).toBeNull();
    // 分子 = 目录内已启用 1 + 插件 2；分母 = 目录 3 + 装配 2
    expect(screen.getByTestId('cap-tool-count')).toHaveTextContent('3 / 5');
  });

  it('装配清单有插件工具、deniedTools 精确名禁用一个 → 该名牌不出现，计数 1/2（R-P30）', async () => {
    mockAgentList.mockResolvedValue([
      definition({
        defaultTools: [{ kind: 'builtin', ref: 'read_file' }],
        deniedTools: ['plugin:p/beta'],
      }),
    ]);
    mockListAssembledTools.mockResolvedValue([
      { pluginId: 'p', pluginName: '插件P', toolName: 'alpha', fullName: 'plugin:p/alpha', description: '' },
      { pluginId: 'p', pluginName: '插件P', toolName: 'beta', fullName: 'plugin:p/beta', description: '' },
    ]);
    const { useWorkspaceStore } = await import('../../stores/workspace.store');
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-1' });

    await renderCard(customItem());

    expect(await screen.findByText('alpha')).toBeInTheDocument();
    expect(screen.queryByText('beta')).toBeNull();
    const pluginGroup = screen.getByTestId('cap-tool-group-插件 · 插件P');
    expect(within(pluginGroup).getByText('1/2')).toBeInTheDocument();
    // 分子 = 内置 1 + 插件 1；分母仍含被禁的装配工具：目录 3 + 装配 2
    expect(screen.getByTestId('cap-tool-count')).toHaveTextContent('2 / 5');
  });

  it('MCP / 技能显示名取 resource.list 的 name；查不到回退 slug；为空显示「无」', async () => {
    mockAgentList.mockResolvedValue([
      definition({
        defaultMcps: [
          { kind: 'mcp', ref: 'github' },
          { kind: 'mcp', ref: 'notion' },
        ],
        defaultSkills: [{ kind: 'skill', ref: 'docx' }],
      }),
    ]);
    mockResourceList.mockImplementation(async (filter?: ResourceFilter): Promise<ResourceItem[]> => {
      if (filter?.type === 'mcp') return [resource('mcp', 'github', 'GitHub')];
      if (filter?.type === 'skill') return [resource('skill', 'docx', 'Word 文档')];
      return [];
    });

    const { unmount } = await renderCard(customItem());

    expect(await screen.findByText('GitHub')).toBeInTheDocument();
    // 列表里没有 notion → 回退 slug
    expect(screen.getByText('notion')).toBeInTheDocument();
    expect(screen.getByText('Word 文档')).toBeInTheDocument();
    // 计数 = 已启用 / 可用（列表 ∪ 已启用）
    expect(screen.getByTestId('cap-mcp-count')).toHaveTextContent('2 / 2');
    expect(screen.getByTestId('cap-skill-count')).toHaveTextContent('1 / 1');
    unmount();

    mockAgentList.mockResolvedValue([
      definition({ id: 'def-2', slug: 'def-2', defaultMcps: [], defaultSkills: [] }),
    ]);
    await renderCard(customItem({ id: 'custom-agent-def-2', slug: 'def-2' }));
    expect(await screen.findByText('MCP')).toBeInTheDocument();
    // MCP 与技能都为空 → 两个「无」
    expect(screen.getAllByText('无')).toHaveLength(2);
  });

  it('提示词默认两行截断，点「展开」显示全文，再点收起', async () => {
    mockAgentList.mockResolvedValue([
      definition({ systemPrompt: '第一段：审查正确性。\n第二段：审查安全性。\n第三段：审查性能与可读性。' }),
    ]);

    await renderCard(customItem());

    const prompt = await screen.findByTestId('cap-system-prompt');
    expect(prompt).toHaveClass('line-clamp-2');
    expect(prompt).toHaveTextContent('第三段：审查性能与可读性。');
    expect(screen.getByRole('button', { name: '展开' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );

    fireEvent.click(screen.getByRole('button', { name: '展开' }));
    expect(prompt).not.toHaveClass('line-clamp-2');
    expect(screen.getByRole('button', { name: '收起' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );

    fireEvent.click(screen.getByRole('button', { name: '收起' }));
    expect(prompt).toHaveClass('line-clamp-2');
    expect(screen.getByRole('button', { name: '展开' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('技术信息默认折叠；展开后显示标识符 / 提示词哈希 / 版本 / 上传时间', async () => {
    mockAgentList.mockResolvedValue([definition({ version: '1.2.0' })]);

    await renderCard(customItem());

    expect(await screen.findByTestId('agent-capability-card')).toBeInTheDocument();
    expect(screen.queryByText('标识符')).toBeNull();
    expect(screen.getByRole('button', { name: /技术信息/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );

    fireEvent.click(screen.getByRole('button', { name: /技术信息/ }));
    expect(screen.getByRole('button', { name: /技术信息/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.getByText('标识符')).toBeInTheDocument();
    expect(screen.getByText('def-1')).toBeInTheDocument();
    expect(screen.getByText('提示词哈希')).toBeInTheDocument();
    expect(screen.getByText('sha256:abcdef')).toBeInTheDocument();
    expect(screen.getByText('版本')).toBeInTheDocument();
    expect(screen.getByText('1.2.0')).toBeInTheDocument();
    expect(screen.getByText('上传时间')).toBeInTheDocument();
    expect(
      screen.getByText(new Date('2026-08-12T03:00:00.000Z').toLocaleString('zh-CN')),
    ).toBeInTheDocument();
  });
});

describe('AgentCapabilityCard - builtin', () => {
  it('未启用：数据来自 previewBuiltinPreset；模型卡「未配置」+「启用时选择模型」', async () => {
    await renderCard(builtinItem());

    expect(await screen.findByText('未配置')).toBeInTheDocument();
    expect(screen.getByText('启用时选择模型')).toBeInTheDocument();
    // 工具 / 技能来自 preview
    expect(screen.getByText('读取文件')).toBeInTheDocument();
    expect(screen.getByText('docx')).toBeInTheDocument();
    // MCP 为空 → 「无」
    expect(screen.getAllByText('无')).toHaveLength(1);
  });

  it('已启用：模型卡 = 定义行 provider/model', async () => {
    mockAgentList.mockResolvedValue([
      definition({
        id: 'builtin-general', slug: 'general', source: 'builtin',
        modelProviderId: 'prov-1', modelName: 'glm-4.6',
      }),
    ]);
    mockProviderList.mockResolvedValue([provider()]);

    await renderCard(builtinItem());

    expect(await screen.findByText('智谱 GLM')).toBeInTheDocument();
    expect(screen.getByText('glm-4.6')).toBeInTheDocument();
    expect(screen.queryByText('未配置')).toBeNull();
  });
});

describe('AgentCapabilityCard - 兜底与状态', () => {
  it('marketplace 已装：命中定义 → 出卡；未命中 → 渲染为空', async () => {
    const item = builtinItem({
      id: 'marketplace-agent-market', source: 'marketplace', slug: 'market', name: '市场智能体',
      installed: true, removable: false,
    });

    mockAgentList.mockResolvedValue([
      definition({ id: 'market-def', slug: 'market', source: 'marketplace' }),
    ]);
    const { unmount } = await renderCard(item);
    expect(await screen.findByTestId('agent-capability-card')).toBeInTheDocument();
    unmount();

    mockAgentList.mockResolvedValue([]);
    await renderCard(item);
    await waitFor(() => expect(screen.queryByTestId('agent-capability-card')).toBeNull());
  });

  it('非智能体条目 → 不渲染', async () => {
    const { unmount } = await renderCard(
      builtinItem({ type: 'mcp', source: 'custom', slug: 'x', name: 'X' }),
    );
    expect(screen.queryByTestId('agent-capability-card')).toBeNull();
    unmount();
  });

  it('加载中「能力信息加载中…」；任一数据源失败 →「能力信息加载失败：${message}」且不崩', async () => {
    mockAgentList.mockReturnValue(new Promise(() => {}));
    const { unmount } = await renderCard(customItem());
    expect(screen.getByText('能力信息加载中…')).toBeInTheDocument();
    unmount();

    // 定义查询失败：整卡降级为错误文案
    vi.resetModules();
    mockAgentList.mockReset().mockRejectedValue(new Error('boom'));
    mockGetCatalog.mockReset().mockResolvedValue({ tools: CATALOG, mechanismTools: [] });
    mockResourceList.mockReset().mockResolvedValue([]);
    mockProviderList.mockReset().mockResolvedValue([]);
    mockListAssembledTools.mockReset().mockResolvedValue([]);
    await renderCard(customItem());
    expect(await screen.findByText('能力信息加载失败：boom')).toBeInTheDocument();

    // 预置预览失败同样降级（builtin 走另一条数据源）
    vi.resetModules();
    mockAgentList.mockReset().mockResolvedValue([]);
    mockPreviewBuiltinPreset.mockReset().mockRejectedValue(new Error('preview 挂了'));
    mockGetCatalog.mockReset().mockResolvedValue({ tools: CATALOG, mechanismTools: [] });
    mockResourceList.mockReset().mockResolvedValue([]);
    mockProviderList.mockReset().mockResolvedValue([]);
    mockListAssembledTools.mockReset().mockResolvedValue([]);
    await renderCard(builtinItem());
    expect(await screen.findByText('能力信息加载失败：preview 挂了')).toBeInTheDocument();
  });

  it('工具目录失败 → 「能力信息加载失败：${message}」（R-P31：整卡降级）', async () => {
    mockAgentList.mockResolvedValue([definition()]);
    mockGetCatalog.mockRejectedValue(new Error('目录挂了'));

    await renderCard(customItem());

    expect(await screen.findByText('能力信息加载失败：目录挂了')).toBeInTheDocument();
  });

  it('resource.list 失败 → MCP / 技能回退 slug 显示，不崩、不整卡报错（R-P31：降级）', async () => {
    mockAgentList.mockResolvedValue([
      definition({
        defaultMcps: [{ kind: 'mcp', ref: 'github' }],
        defaultSkills: [{ kind: 'skill', ref: 'docx' }],
      }),
    ]);
    mockResourceList.mockRejectedValue(new Error('资源列表挂了'));

    await renderCard(customItem());

    expect(await screen.findByTestId('agent-capability-card')).toBeInTheDocument();
    expect(screen.getByText('github')).toBeInTheDocument();
    expect(screen.getByText('docx')).toBeInTheDocument();
    expect(screen.queryByText('能力信息加载失败：资源列表挂了')).toBeNull();
  });

  it('plugin.listAssembledTools 失败 → 不渲染任何插件组、不崩、卡片照常（R-P31）', async () => {
    mockAgentList.mockResolvedValue([definition()]);
    mockListAssembledTools.mockRejectedValue(new Error('装配清单挂了'));
    const { useWorkspaceStore } = await import('../../stores/workspace.store');
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-1' });

    await renderCard(customItem());

    const card = await screen.findByTestId('agent-capability-card');
    expect(card).toBeInTheDocument();
    expect(within(card).queryByText(/^插件 · /)).toBeNull();
    expect(screen.queryByText('能力信息加载失败：装配清单挂了')).toBeNull();
    // 目录内的已启用工具照常显示
    expect(within(card).getByText('读取文件')).toBeInTheDocument();
  });
});

// ── 行口径（R-P34）与协作机制工具（R-P33）——整分支评审修复波 ──
describe('AgentCapabilityCard — 伴随折行 / 机制工具 / 跨面同口径', () => {
  it('伴随工具折进宿主行：组 n/m 与顶部「工具 n / 总数」都按行算，伴随只出现在 title（R-P34）', async () => {
    mockGetCatalog.mockResolvedValue({ tools: TASK_CATALOG, mechanismTools: [] });
    mockAgentList.mockResolvedValue([
      definition({
        defaultTools: [
          { kind: 'builtin', ref: 'create_task' },
          { kind: 'builtin', ref: 'list_delegation_targets' },
        ],
      }),
    ]);

    await renderCard(customItem());

    const taskGroup = await screen.findByTestId('cap-tool-group-任务');
    // 任务组 1 行（create_task），不是 2 个工具
    expect(within(taskGroup).getByText('1/1')).toBeInTheDocument();
    expect(within(taskGroup).getByText('在看板上建任务')).toBeInTheDocument();
    // 伴随不单列名牌
    expect(within(taskGroup).queryByText('可派发成员')).toBeNull();
    // 与面板 rowTitle 同语义：伴随在本行 title 里注明
    const hostChip = within(taskGroup).getByText('在看板上建任务').closest('label');
    expect(hostChip?.title).toContain('伴随：可派发成员（list_delegation_targets）');
    // 行口径计数：目录行 = 文件 2 + 搜索 1 + 任务 1（伴随不占行）；已启用 1 行
    expect(screen.getByTestId('cap-tool-count')).toHaveTextContent('1 / 4');
  });

  it('只有伴随、没有宿主 → 不静默吞掉：进「未识别」并标明仅伴随引用（R-P34 兜底）', async () => {
    mockGetCatalog.mockResolvedValue({ tools: TASK_CATALOG, mechanismTools: [] });
    mockAgentList.mockResolvedValue([
      definition({ defaultTools: [{ kind: 'builtin', ref: 'list_delegation_targets' }] }),
    ]);

    await renderCard(customItem());

    const unknownGroup = await screen.findByTestId('cap-tool-group-未识别');
    expect(within(unknownGroup).getByText('可派发成员')).toBeInTheDocument();
    const chip = within(unknownGroup).getByText('可派发成员').closest('label');
    expect(chip?.title).toContain('仅伴随引用（宿主 create_task 未启用）');
    // 未识别引用进分子也进分母（与旧口径一致）：1 行已启用 / 目录 4 行 + 1 个未识别
    expect(screen.getByTestId('cap-tool-count')).toHaveTextContent('1 / 5');
  });

  it('宿主启用、伴随缺（半开行）→ 兜底可见但不算已启用行，目录行不在分母里重复计（与面板同口径）', async () => {
    mockGetCatalog.mockResolvedValue({ tools: TASK_CATALOG, mechanismTools: [] });
    mockAgentList.mockResolvedValue([
      definition({ defaultTools: [{ kind: 'builtin', ref: 'create_task' }] }),
    ]);

    await renderCard(customItem());

    // 不静默吞掉：宿主落在兜底组，title 标明伴随未同时启用
    const unknownGroup = await screen.findByTestId('cap-tool-group-未识别');
    const chip = within(unknownGroup).getByText('在看板上建任务').closest('label');
    expect(chip?.title).toContain('伴随工具未同时启用');
    // 行口径与面板一致：行内全部名字启用才算已启用行 → 分子 0；
    // 它的目录行已计入分母（目录 4 行），不再按「未识别」多加一次
    expect(screen.getByTestId('cap-tool-count')).toHaveTextContent('0 / 4');

    // 面板对同一份值的口径：半开行不计入已启用（任务组 0/1）——上面分子的依据
    const { CapabilityPanel } = await import('../agent/CapabilityPanel');
    render(
      <CapabilityPanel
        mode="readonly"
        value={{ tools: ['create_task'], mcps: [], skills: [] }}
        onChange={() => {}}
      />,
    );
    expect(await screen.findByRole('tab', { name: /^任务 / })).toHaveAccessibleName('任务 0/1');
  });

  it('协作机制工具不算未识别、不进计数（R-P33）', async () => {
    mockGetCatalog.mockResolvedValue({
      tools: CATALOG,
      mechanismTools: ['submit_task', 'request_human', 'fail_task', 'complete_task', 'request_adjudication'],
    });
    mockAgentList.mockResolvedValue([
      definition({
        defaultTools: [
          { kind: 'builtin', ref: 'read_file' },
          { kind: 'builtin', ref: 'submit_task' },
          { kind: 'builtin', ref: 'request_human' },
        ],
      }),
    ]);

    await renderCard(customItem());

    expect(await screen.findByText('读取文件')).toBeInTheDocument();
    expect(screen.queryByTestId('cap-tool-group-未识别')).toBeNull();
    expect(screen.queryByText('submit_task')).toBeNull();
    expect(screen.getByTestId('cap-tool-count')).toHaveTextContent('1 / 3');
  });

  it('builtin 未启用（无定义行）→ 不渲染插件组、装配清单不进计数（N1）', async () => {
    mockListAssembledTools.mockResolvedValue([
      { pluginId: 'p', pluginName: '插件P', toolName: 'alpha', fullName: 'plugin:p/alpha', description: '' },
      { pluginId: 'p', pluginName: '插件P', toolName: 'beta', fullName: 'plugin:p/beta', description: '' },
    ]);
    const { useWorkspaceStore } = await import('../../stores/workspace.store');
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-1' });

    await renderCard(builtinItem());

    expect(await screen.findByText('读取文件')).toBeInTheDocument();
    // 定义级 denies 未知 → 整组不显示（不能把工作空间装配全部当成已启用）
    expect(screen.queryByText(/^插件 · /)).toBeNull();
    expect(screen.getByTestId('cap-tool-count')).toHaveTextContent('1 / 3');
  });

  it('跨面锁：同一夹具下详情卡的任务组 n/m 与能力面板的组 n/m 相同（R-P34）', async () => {
    mockGetCatalog.mockResolvedValue({ tools: TASK_CATALOG, mechanismTools: [] });
    mockAgentList.mockResolvedValue([
      definition({
        defaultTools: [
          { kind: 'builtin', ref: 'create_task' },
          { kind: 'builtin', ref: 'list_delegation_targets' },
        ],
      }),
    ]);
    await renderCard(customItem());
    const cardGroup = await screen.findByTestId('cap-tool-group-任务');
    const cardCount = within(cardGroup).getByText(/^\d+\/\d+$/).textContent;

    const { CapabilityPanel } = await import('../agent/CapabilityPanel');
    render(
      <CapabilityPanel
        mode="readonly"
        value={{ tools: ['create_task', 'list_delegation_targets'], mcps: [], skills: [] }}
        onChange={() => {}}
      />,
    );
    // 面板目录条目名 =「组名 已启用/总数」，按行计（伴随不单列）
    const panelTab = await screen.findByRole('tab', { name: /^任务 / });
    expect(panelTab).toHaveAccessibleName(`任务 ${cardCount}`);
    expect(cardCount).toBe('1/1');
  });
});
