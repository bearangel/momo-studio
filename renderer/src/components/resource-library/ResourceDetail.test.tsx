// renderer/src/components/resource-library/ResourceDetail.test.tsx
// ResourceDetail 行为：右侧滑出详情面板，按 source 分支显示不同字段：
//   - builtin/marketplace（含 marketplace 元数据）: README + author + 校验状态 + downloadUrl
//   - custom MCP: command + args + env(KEY=*** 隐藏值) + installedAt
//   - custom Skill: frontmatter + installedAt
//   - custom Agent: 能力卡（模型 / 工具 / MCP / 技能 / 提示词 / 技术信息；技术信息展开后
//     可见 systemPromptHash 与上传时间）
// 底部按钮区按 installed / installable / removable 三态切换。
//
// v2.1 Task 15：内容区三段式（状态/配置预览/元数据）。
// 2026-12-03 Task 9：agent 项改由 AgentCapabilityCard 渲染，旧 YAML 定义预览与裸哈希块删除。
// 技能库界面优化 Task 10（2026-12-04）：技能项改走专属段序，内容经 getSkillContent 拉取，
// 分类可改（setSkillCategory + 列表重拉）、安装目录可显示 / 复制 / 在文件夹中显示。
// 2026-12-05 验收反馈修订（设计附录 F U4 / R-F3 / R-F4）：段序改为 分类 → 描述 → 来源 →
// 内容 → 文件 → README → 元数据 → 安装目录；技能项的「状态」段改「来源」且不显示类型
// 文字「技能」；内容框最大高提到窗口高度的 60%（max-h-[60vh]，原 168px）。
// 插件总闸 Task 12（2026-12-05 设计 R7 / 预览定值 §8）：插件在当前工作空间停用时，
// 「状态」段之后、「配置预览」段之前多一行提示（内容区的同级块），组件清单照列
//（工具组不按启停过滤由主进程 getDetail 保证）。
// Mock 方式遵循 TypePageShell.test.tsx 既有形态：不 vi.mock ipc/client 模块，而是在
// 真实 jsdom window 上装 window.api 属性——ipc.client 是真实 Proxy，组件经
// ipc.agent.list 反查 custom agent def 走真通道（momo-test-rules：mock 收窄到 IPC 边界）。
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within, act, waitFor } from '@testing-library/react';
import { ResourceDetail } from './ResourceDetail';
import type { AgentDefinition, ResourceItem, SkillContent } from '../../ipc/types';
import { BADGE_TONE_CLASSES } from '../ui/Badge';
import { cn } from '../../lib/cn';
import { useUiStore } from '../../stores/ui.store';
import { useProviderStore } from '../../stores/provider.store';
import { useResourceStore } from '../../stores/resource.store';

/** 测试用基线 item，默认为 builtin agent */
const baseItem = (overrides: Partial<ResourceItem> = {}): ResourceItem => ({
  id: 'builtin-agent-pm',
  type: 'agent',
  source: 'builtin',
  slug: 'pm',
  name: '项目经理',
  description: '协调子 agent',
  installed: true,
  installable: false,
  removable: false,
  ...overrides,
});

/** 技能 item 夹具（Task 10 详情面板用例共用） */
const skillItem = (overrides: Partial<ResourceItem> = {}): ResourceItem =>
  baseItem({
    id: 'custom-skill-demo',
    source: 'custom',
    type: 'skill',
    slug: 'demo',
    name: '演示技能',
    description: '演示用技能',
    installed: true,
    installable: false,
    removable: true,
    skillCategory: '写作',
    ...overrides,
  });

/** getSkillContent 空返回（目录在、缺 SKILL.md）——既有技能用例的缺省桩 */
const emptySkillContent = (): SkillContent => ({
  dir: '/Users/demo/.momo-studio/skills/demo',
  dirExists: true,
  skillMd: '',
  body: '',
  frontmatter: null,
  files: [],
  truncated: false,
  filesTruncated: false,
});

/** getSkillContent 正常返回（SKILL.md + frontmatter + 1 个附属文件） */
const skillContent = (overrides: Partial<SkillContent> = {}): SkillContent => ({
  dir: '/Users/demo/.momo-studio/skills/demo',
  dirExists: true,
  skillMd: '---\nname: demo\ndescription: 演示用技能\nversion: 1.2.0\n---\n\n# 演示技能\n\n正文第一段。',
  body: '\n# 演示技能\n\n正文第一段。',
  frontmatter: {
    name: 'demo',
    description: '演示用技能',
    version: '1.2.0',
    allowedTools: ['read_file'],
    tags: ['demo', '文档'],
  },
  files: [{ path: 'references/guide.md', size: 2458 }],
  truncated: false,
  filesTruncated: false,
  ...overrides,
});

// window.api 属性安装（ipc.client 是真实 Proxy，装组件触达的 agent/resource 命名空间）
const agentListMock = vi.fn();
// 2026-10-08 能力预览：默认给最小可用形状（builtin agent 面板挂载即拉，老用例无感）
const previewBuiltinPresetMock = vi.fn();
// Task 9 能力卡的数据源：工具目录 / MCP·技能资源列表 / 插件工具
const getCatalogMock = vi.fn();
const resourceListMock = vi.fn();
const listAssembledToolsMock = vi.fn();

const pluginGetDetailMock = vi.fn();

// Task 10 技能详情：内容拉取 / 分类写入 / 在文件夹中显示
const getSkillContentMock = vi.fn();
const setSkillCategoryMock = vi.fn();
const revealSkillInFolderMock = vi.fn();

const providerListMock = vi.fn();

const mockApi = {
  agent: {
    list: agentListMock,
  },
  resource: {
    previewBuiltinPreset: previewBuiltinPresetMock,
    list: resourceListMock,
    getSkillContent: getSkillContentMock,
    setSkillCategory: setSkillCategoryMock,
    revealSkillInFolder: revealSkillInFolderMock,
  },
  tools: {
    getCatalog: getCatalogMock,
  },
  plugin: {
    getDetail: pluginGetDetailMock,
    listAssembledTools: listAssembledToolsMock,
  },
  provider: {
    list: providerListMock,
  },
};

beforeEach(() => {
  pluginGetDetailMock.mockReset();
  agentListMock.mockReset();
  // 默认空库：custom agent 反查不到 def → 不渲染定义预览（错误路径基线）
  agentListMock.mockResolvedValue([] as AgentDefinition[]);
  previewBuiltinPresetMock.mockReset().mockResolvedValue({
    slug: 'pm', name: '项目经理', iconEmoji: '👔', description: '',
    systemPrompt: '协调', tools: ['read_file'], mcps: [], skills: [],
  });
  getCatalogMock.mockReset().mockResolvedValue({ tools: [], mechanismTools: [] });
  resourceListMock.mockReset().mockResolvedValue([]);
  listAssembledToolsMock.mockReset().mockResolvedValue([]);
  providerListMock.mockReset().mockResolvedValue([]);
  // 技能详情默认空内容（目录在、无 SKILL.md）——技能项用例不逐个铺 getSkillContent
  getSkillContentMock.mockReset().mockResolvedValue(emptySkillContent());
  setSkillCategoryMock.mockReset().mockResolvedValue(undefined);
  revealSkillInFolderMock.mockReset().mockResolvedValue({ ok: true });
  // 供应商全局状态跨用例复位：D4 错误路径要真的走「拉取失败 → 回退 UUID」
  useProviderStore.setState({ providers: [] });
  // 技能分类行读 store.items 派生候选——用例间不留残留
  useResourceStore.setState({ items: [] });
  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
});

describe('ResourceDetail - 按 source 分支显示', () => {
  it('builtin（含 catalog 元数据）: 显示 README + author', () => {
    const item = baseItem({
      marketplace: {
        author: 'momo-studio',
        readme: '# PM\n协调子 agent 的内置角色',
        downloadUrl: '',
        checksum: '',
        verificationStatus: 'official',
        tags: ['coordination'],
        category: 'agent',
      },
    });
    render(<ResourceDetail item={item} onClose={() => {}} />);
    expect(screen.getByText('momo-studio')).toBeInTheDocument();
    expect(screen.getByText(/协调子 agent 的内置角色/)).toBeInTheDocument();
    // README Markdown 渲染（组③ B7）：'# PM' 解析为 h1，无裸 # 直出
    expect(screen.getByRole('heading', { level: 1, name: 'PM' })).toBeInTheDocument();
    expect(screen.queryByText(/^# PM/)).toBeNull();
  });

  it('marketplace: 显示 README + author + 校验状态 + downloadUrl + 安装按钮', () => {
    const onInstall = vi.fn();
    const item = baseItem({
      id: 'marketplace-skill-git-workflow',
      source: 'marketplace',
      type: 'skill',
      name: 'Git Workflow',
      description: 'Git 操作技能包',
      installed: false,
      installable: true,
      marketplace: {
        author: 'open-creator',
        readme: '# git-workflow\n规范化 commit 流程',
        downloadUrl: 'https://example.com/git-workflow.zip',
        checksum: 'abc123',
        verificationStatus: 'verified',
        tags: ['git'],
        category: 'skill',
      },
    });
    render(<ResourceDetail item={item} onClose={() => {}} onInstall={onInstall} />);
    expect(screen.getByText('open-creator')).toBeInTheDocument();
    expect(screen.getByText(/规范化 commit 流程/)).toBeInTheDocument();
    expect(screen.getByText('已验证')).toBeInTheDocument();
    expect(screen.getByText('https://example.com/git-workflow.zip')).toBeInTheDocument();
    const installBtn = screen.getByRole('button', { name: /安装/ });
    fireEvent.click(installBtn);
    expect(onInstall).toHaveBeenCalledWith('marketplace-skill-git-workflow');
  });

  it('校验状态本地化徽章：official→官方 / unverified→未验证（走查 A4：禁原始枚举直出）', () => {
    const mkVerifiedItem = (status: 'official' | 'unverified'): ResourceItem =>
      baseItem({
        marketplace: {
          author: 'momo-studio',
          readme: 'r',
          downloadUrl: '',
          checksum: '',
          verificationStatus: status,
          tags: [],
          category: 'agent',
        },
      });
    const { unmount } = render(<ResourceDetail item={mkVerifiedItem('official')} onClose={() => {}} />);
    expect(screen.getByText('官方')).toBeInTheDocument();
    expect(screen.queryByText('official')).toBeNull();
    unmount();
    render(<ResourceDetail item={mkVerifiedItem('unverified')} onClose={() => {}} />);
    expect(screen.getByText('未验证')).toBeInTheDocument();
    expect(screen.queryByText('unverified')).toBeNull();
  });

  it('custom MCP: 显示命令 + 参数 + 环境变量(KEY=***) + 安装时间', () => {
    const item = baseItem({
      id: 'custom-mcp-github',
      source: 'custom',
      type: 'mcp',
      name: 'GitHub MCP',
      description: '自定义注册',
      installed: true,
      installable: false,
      removable: true,
      custom: {
        installedAt: '2026-08-12T03:00:00.000Z',
        mcpConfig: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_TOKEN: 'ghp_secret_token', API_KEY: 'sk-abc123=def' },
        },
      },
    });
    render(<ResourceDetail item={item} onClose={() => {}} />);
    expect(screen.getByText('npx')).toBeInTheDocument();
    expect(screen.getByText('-y @modelcontextprotocol/server-github')).toBeInTheDocument();
    // 环境变量：KEY=*** 格式，值必须被隐藏
    expect(screen.getByText('GITHUB_TOKEN=***')).toBeInTheDocument();
    expect(screen.getByText('API_KEY=***')).toBeInTheDocument();
    // 关键安全断言：原始 token / key 不得出现在 DOM 中
    expect(screen.queryByText('ghp_secret_token')).not.toBeInTheDocument();
    expect(screen.queryByText('sk-abc123=def')).not.toBeInTheDocument();
    // 值含 = 时不截断 KEY=*** 格式（KEY 部分完整）
    expect(screen.getByText('API_KEY=***')).toBeInTheDocument();
  });

  it('custom Skill: 元数据段显示 frontmatter（name/version）+ 安装时间（旧「配置预览」段退役）', async () => {
    getSkillContentMock.mockResolvedValue(
      skillContent({ frontmatter: { name: 'my-helper', description: '', version: '1.0.0' } }),
    );
    const item = baseItem({
      id: 'custom-skill-my-helper',
      source: 'custom',
      type: 'skill',
      name: 'My Helper',
      description: '上传的 zip 包',
      installed: true,
      installable: false,
      removable: true,
      custom: {
        installedAt: '2026-08-12T03:00:00.000Z',
        skillFrontmatter: { name: 'my-helper', version: '1.0.0' },
      },
    });
    render(<ResourceDetail item={item} onClose={() => {}} />);
    expect(await screen.findByText('name: my-helper')).toBeInTheDocument();
    expect(screen.getByText('version: 1.0.0')).toBeInTheDocument();
    expect(screen.getByText('上传时间')).toBeInTheDocument();
    // 旧「配置预览」段不再出现在技能项里（C3：frontmatter 并入元数据段）
    expect(screen.queryByText('配置预览')).toBeNull();
  });

  it('custom Agent: 能力卡在场，技术信息展开后显示 system prompt hash 与上传时间', async () => {
    agentListMock.mockResolvedValue([{
      id: 'researcher', name: 'Researcher', slug: 'researcher', version: '1.0.0', runtime: 'local',
      systemPrompt: '你是研究员', defaultTools: [], source: 'custom', description: '',
      iconEmoji: '🤖', workspaceId: null, modelProviderId: 'prov-r', modelName: 'glm-4.6',
    } as AgentDefinition]);
    const item = baseItem({
      id: 'custom-agent-researcher',
      source: 'custom',
      type: 'agent',
      slug: 'researcher',
      name: 'Researcher',
      description: '自定义 agent',
      installed: true,
      installable: false,
      removable: true,
      custom: {
        installedAt: '2026-08-12T03:00:00.000Z',
        agentSystemPromptHash: 'sha256:abcdef1234567890',
      },
    });
    render(<ResourceDetail item={item} onClose={() => {}} />);
    const card = await screen.findByTestId('agent-capability-card');
    // 技术信息默认折叠；展开后才看得到提示词哈希与上传时间
    expect(screen.queryByText('sha256:abcdef1234567890')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /技术信息/ }));
    expect(within(card).getByText('sha256:abcdef1234567890')).toBeInTheDocument();
    expect(within(card).getByText('上传时间')).toBeInTheDocument();
    expect(
      within(card).getByText(new Date('2026-08-12T03:00:00.000Z').toLocaleString('zh-CN')),
    ).toBeInTheDocument();
    // 上传时间不再在「元数据」段重复出现（agent 项由技术信息承载）
    expect(screen.getAllByText('上传时间')).toHaveLength(1);
  });

  // P2 终审 Important-1 回归锁（spec §4.4）：hub 源须复用 marketplace 元数据段
  it('smithery（含 marketplace 元数据）: 显示 README + author + 校验状态', () => {
    const item = baseItem({
      id: 'smithery-mcp-github',
      source: 'smithery',
      type: 'mcp',
      name: 'GitHub MCP (Smithery)',
      description: 'Smithery registry 安装项',
      installed: true,
      installable: false,
      removable: true,
      marketplace: {
        author: 'smithery-community',
        readme: '# github\n走 Smithery 注册的 MCP',
        downloadUrl: 'https://smithery.example/server-github',
        checksum: 'def456',
        verificationStatus: 'community',
        tags: ['github'],
        category: 'mcp',
      },
    });
    render(<ResourceDetail item={item} onClose={() => {}} />);
    expect(screen.getByText('smithery-community')).toBeInTheDocument();
    expect(screen.getByText(/走 Smithery 注册的 MCP/)).toBeInTheDocument();
    expect(screen.getByText('社区')).toBeInTheDocument();
  });

  it('状态段文字行不重复来源词（走查 N3）：类型用中文标签，不带 source 前缀', () => {
    const item = baseItem({
      version: '1.1.0',
      marketplace: {
        author: 'momo-studio',
        readme: 'r',
        downloadUrl: '',
        checksum: '',
        verificationStatus: 'official',
        tags: [],
        category: 'agent',
      },
    });
    render(<ResourceDetail item={item} onClose={() => {}} />);
    // 来源已由 SourceBadge 表达；文字行只报类型 + 版本
    expect(screen.getByText('智能体 · v1.1.0')).toBeInTheDocument();
    expect(screen.queryByText(/系统预置 · agent/)).toBeNull();
  });

});


describe('ResourceDetail - 插件组件清单（spec 2026-10-21 §9②：getDetail 五组分组）', () => {
  function pluginItem(): ResourceItem {
    return baseItem({
      id: 'custom-plugin-cg', type: 'plugin', slug: 'cg',
      plugin: { id: 'cg', state: 'active', devSource: true, sourcePath: '/x', components: ['mcp', 'skills'], enabled: true },
    });
  }

  it('渲染五组：MCP Server / 工具 / Skill / Agent / 其他组件（空组显示「无」）', async () => {
    pluginGetDetailMock.mockResolvedValue({
      pluginId: 'cg',
      mcps: [{ name: 'codegraph' }],
      tools: [{ fullName: 'plugin:codegraph/查询符号', description: '查', pluginName: 'cg' }],
      skills: [{ slug: 'codegraph-usage' }],
      agents: [{ id: 'plugin:codegraph:code-navigator', name: '代码导航员' }],
      panels: [{ panelId: 'main', title: '图谱' }],
      service: true,
      config: true,
    });
    render(<ResourceDetail item={pluginItem()} onClose={vi.fn()} />);
    expect(await screen.findByText('codegraph', { selector: '[data-testid="plugin-cap-mcp"] *' })).toBeTruthy();
    expect(screen.getByTestId('plugin-cap-tool').textContent).toContain('plugin:codegraph/查询符号');
    expect(screen.getByTestId('plugin-cap-skill').textContent).toContain('codegraph-usage');
    expect(screen.getByTestId('plugin-cap-agent').textContent).toContain('代码导航员');
    expect(screen.getByTestId('plugin-cap-other').textContent).toContain('面板');
    expect(screen.getByTestId('plugin-cap-other').textContent).toContain('service');
  });

  it('getDetail 失败 → 内联错误不崩面板（键名 chips 降级不保留——错误文案）', async () => {
    pluginGetDetailMock.mockRejectedValue(new Error('boom'));
    render(<ResourceDetail item={pluginItem()} onClose={vi.fn()} />);
    expect(await screen.findByText(/组件清单加载失败/)).toBeTruthy();
  });
});

// ── 插件总闸 Task 12（2026-12-05 设计 R7 / 预览定值 §8）：插件停用提示行 ──
describe('ResourceDetail — 插件在当前工作空间停用：「提供的能力」上方的提示行', () => {
  const HINT_TEXT = '所属插件在当前工作空间已停用，以下能力不可用';

  /** 插件行（启用 / 停用只差 enabled） */
  const pluginRow = (enabled: boolean): ResourceItem =>
    baseItem({
      id: 'custom-plugin-cg', type: 'plugin', slug: 'cg',
      plugin: { id: 'cg', state: 'active', devSource: true, sourcePath: '/x', components: ['mcp'], enabled },
    });

  /** 四组都有内容的清单桩（MCP / 工具 / Skill / Agent） */
  const fullDetail = (): void => {
    pluginGetDetailMock.mockResolvedValue({
      pluginId: 'cg',
      mcps: [{ name: 'codegraph' }],
      tools: [{ fullName: 'plugin:codegraph/search_symbol', description: '查符号', pluginName: 'cg' }],
      skills: [{ slug: 'graph-usage' }],
      agents: [{ id: 'plugin:codegraph:navigator', name: '导航员' }],
      panels: [],
      service: false,
      config: false,
    });
  };

  it('插件在当前工作空间停用：提供的能力上方有提示行，清单照列', async () => {
    fullDetail();
    render(<ResourceDetail item={pluginRow(false)} onClose={vi.fn()} />);
    const hint = screen.getByTestId('plugin-disabled-notice');
    expect(hint).toHaveTextContent(HINT_TEXT);
    // 位置与次序（预览定值 §8，评审前裁定回执）：内容区的同级块——「状态」段之后、
    // 「配置预览」小标题之前，自然也在「提供的能力」与首组 plugin-cap-mcp 之前
    // （compareDocumentPosition 的 FOLLOWING 位 = 后者在文档流之后）
    const capMcp = await screen.findByTestId('plugin-cap-mcp');
    const following = (a: Element, b: Element): boolean =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    const statusSection = screen.getByText('状态').closest('section') as HTMLElement;
    const previewLabel = screen.getByText('配置预览');
    expect(following(statusSection, hint)).toBe(true);
    expect(following(hint, previewLabel)).toBe(true);
    expect(following(previewLabel, screen.getByText('提供的能力'))).toBe(true);
    expect(following(hint, capMcp)).toBe(true);
    // 与「状态」段同一个父元素（内容区）：上下间距由内容区的 gap 给，提示行自己不带 margin
    const contentArea = statusSection.parentElement as HTMLElement;
    expect(hint.parentElement).toBe(contentArea);
    expect(contentArea).toHaveClass('flex', 'flex-col', 'gap-3');
    // 清单照列：四组都在，chip 就是条目本身——组名 + 条目名，不带任何标记（文字或图标）
    expect(capMcp.textContent).toBe('MCP Servercodegraph');
    expect(screen.getByTestId('plugin-cap-tool').textContent).toBe('工具plugin:codegraph/search_symbol');
    expect(screen.getByTestId('plugin-cap-skill').textContent).toBe('Skillgraph-usage');
    expect(screen.getByTestId('plugin-cap-agent').textContent).toBe('Agent导航员');
    const capsBlock = screen.getByText('提供的能力').parentElement as HTMLElement;
    expect(capsBlock.querySelectorAll('svg')).toHaveLength(0);
    expect(screen.getAllByText(HINT_TEXT)).toHaveLength(1);
  });

  // 整分支评审修复波（定值清单 §0「不在组件里重造状态色映射」）：提示行的 warning 档改引徽章同源常量
  // BADGE_TONE_CLASSES.warning。类的**集合**与改前的字面量相同；cn 走 tailwind-merge，拼出来的串在
  // 先后次序上与原字面量不同（底色类挪到文字大小之后）——逐字断言按新的串更新
  it('提示行样式按预览定值 §8：外层类名逐字（= cn(布局类, BADGE_TONE_CLASSES.warning)）+ TriangleAlert（14px / 线宽 1.75 / 装饰性）', async () => {
    fullDetail();
    render(<ResourceDetail item={pluginRow(false)} onClose={vi.fn()} />);
    await screen.findByTestId('plugin-cap-mcp');
    const hint = screen.getByTestId('plugin-disabled-notice');
    const NOTICE_CLASS =
      'flex items-start gap-2 rounded-md border border-subtle px-2.5 py-1.5 text-xs bg-status-warning-tint text-status-warning';
    expect(hint.className).toBe(NOTICE_CLASS);
    // 引用关系本身：期望值从 BADGE_TONE_CLASSES 动态取——徽章的 warning 档改了这里自动跟随
    //（实现若手抄副本，徽章一改即红）
    expect(hint.className).toBe(
      cn('flex items-start gap-2 rounded-md border border-subtle px-2.5 py-1.5 text-xs', BADGE_TONE_CLASSES.warning),
    );
    const icon = hint.querySelector('svg');
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute('width')).toBe('14');
    expect(icon?.getAttribute('height')).toBe('14');
    expect(icon?.getAttribute('stroke-width')).toBe('1.75');
    expect(icon?.getAttribute('aria-hidden')).toBe('true');
    expect(icon).toHaveClass('shrink-0', 'mt-px');
  });

  // 渲染结果分不出「引常量」与「抄字面量」——只能读源码锁（先例：本文件 / ResourceCard.test.tsx 的文案锁）
  it('提示行的状态色不在组件里重造：ResourceDetail.tsx 引 BADGE_TONE_CLASSES.warning，源码里不写这对状态色字面量', () => {
    const src = fs.readFileSync(path.resolve(__dirname, 'ResourceDetail.tsx'), 'utf-8');
    expect(src).toContain('BADGE_TONE_CLASSES.warning,');
    expect(src).not.toContain('bg-status-warning-tint');
    expect(src).not.toContain('text-status-warning');
  });

  it('插件启用时没有提示行', async () => {
    fullDetail();
    render(<ResourceDetail item={pluginRow(true)} onClose={vi.fn()} />);
    expect(await screen.findByTestId('plugin-cap-mcp')).toBeTruthy();
    expect(screen.queryByTestId('plugin-disabled-notice')).toBeNull();
    expect(screen.queryByText(HINT_TEXT)).toBeNull();
  });

  it('提示行只属于插件项：plugin 源行（pluginDisabled）与停用的 MCP 行都没有这条提示行', async () => {
    const { unmount } = render(
      <ResourceDetail item={skillItem({ source: 'plugin', pluginDisabled: true })} onClose={vi.fn()} />,
    );
    await screen.findByTestId('skill-detail-content');
    // 状态段里的「插件已停用」徽标照常，但能力清单的提示行不出现
    expect(screen.getByText('插件已停用')).toBeTruthy();
    expect(screen.queryByText(HINT_TEXT)).toBeNull();
    unmount();
    render(
      <ResourceDetail
        item={baseItem({ type: 'mcp', source: 'custom', mcp: { enabled: false } })}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText('已停用')).toBeTruthy();
    expect(screen.queryByText(HINT_TEXT)).toBeNull();
    expect(screen.queryByTestId('plugin-disabled-notice')).toBeNull();
  });
});

describe('ResourceDetail — 详情面板验收缺陷回归锁（2026-10-23 D2/D3/D4/D5）', () => {
  function pluginDetailFixture(): void {
    pluginGetDetailMock.mockResolvedValue({
      pluginId: 'cg',
      mcps: [{ name: 'codegraph' }],
      tools: [],
      skills: [],
      agents: [],
      panels: [],
      service: false,
      config: false,
    });
  }

  it('D2: 元数据节无任何行（dev 源插件无 installedAt、无 marketplace 段）→ 整节隐藏不留空悬标题', () => {
    pluginDetailFixture();
    const item = baseItem({
      id: 'custom-plugin-cg', type: 'plugin', slug: 'cg',
      plugin: { id: 'cg', state: 'active', devSource: true, sourcePath: '/x', components: [], enabled: true },
    });
    render(<ResourceDetail item={item} onClose={vi.fn()} />);
    expect(screen.queryByText('元数据')).not.toBeInTheDocument();
  });

  it('D2 反向: custom 项有 installedAt → 元数据节保留', () => {
    const item = baseItem({
      source: 'custom', type: 'skill',
      custom: { installedAt: '2026-08-12T03:00:00.000Z' },
    });
    render(<ResourceDetail item={item} onClose={vi.fn()} />);
    expect(screen.getByText('元数据')).toBeInTheDocument();
  });

  it('D3: 源目录长路径按斜杠断行——含 <wbr> 断点且不逐字符断词（无 break-all）', () => {
    pluginDetailFixture();
    const item = baseItem({
      id: 'custom-plugin-cg', type: 'plugin', slug: 'cg',
      plugin: {
        id: 'cg', state: 'active', devSource: true,
        sourcePath: '/Users/foo/dev/AiProject/plugins/codegraph',
        components: [], enabled: true,
      },
    });
    render(<ResourceDetail item={item} onClose={vi.fn()} />);
    const code = screen.getByTestId('plugin-source-path');
    expect(code.textContent).toBe('/Users/foo/dev/AiProject/plugins/codegraph');
    expect(code.querySelectorAll('wbr').length).toBeGreaterThanOrEqual(5);
    expect(code.className).not.toContain('break-all');
  });

  it('D4: 能力卡模型行显示供应商名称，不出现裸 UUID', async () => {
    providerListMock.mockResolvedValue([{
      id: 'prov-uuid-1', name: '智谱 GLM', baseUrl: 'https://a', defaultModel: null,
      isDefault: false, createdAt: '', platform: 'openai' as const, presetKey: null, maxConcurrency: null,
    }]);
    agentListMock.mockResolvedValue([{
      id: 'def-1', name: '边界助手', slug: '边界助手', version: '1.0.0', runtime: 'local',
      systemPrompt: '你是边界助手', defaultTools: [{ kind: 'builtin', ref: 'read_file' }],
      source: 'custom', description: '', iconEmoji: '🤖', workspaceId: null,
      modelProviderId: 'prov-uuid-1', modelName: 'glm-5.3',
    } as AgentDefinition]);
    const item = baseItem({
      id: 'custom-agent-def-1', source: 'custom', type: 'agent', slug: 'def-1',
      installed: true, removable: true,
      custom: { installedAt: '2026-08-12T03:00:00.000Z', agentSystemPromptHash: 'h' },
    });
    render(<ResourceDetail item={item} onClose={vi.fn()} />);
    expect(await screen.findByText('智谱 GLM')).toBeInTheDocument();
    expect(screen.getByText('glm-5.3')).toBeInTheDocument();
    expect(screen.queryByText(/prov-uuid-1/)).not.toBeInTheDocument();
  });

  it('D4 错误路径: 供应商列表拉取失败 → UUID 原样直出（不空白、不崩面板）', async () => {
    providerListMock.mockRejectedValue(new Error('IPC 不可用'));
    agentListMock.mockResolvedValue([{
      id: 'def-2', name: '回落助手', slug: '回落助手', version: '1.0.0', runtime: 'local',
      systemPrompt: 'x', defaultTools: [], source: 'custom', description: '',
      iconEmoji: '🤖', workspaceId: null, modelProviderId: 'prov-uuid-2', modelName: 'glm-4.7',
    } as AgentDefinition]);
    const item = baseItem({
      id: 'custom-agent-def-2', source: 'custom', type: 'agent', slug: 'def-2',
      installed: true, removable: true,
      custom: { installedAt: '2026-08-12T03:00:00.000Z', agentSystemPromptHash: 'h' },
    });
    render(<ResourceDetail item={item} onClose={vi.fn()} />);
    expect(await screen.findByText('prov-uuid-2')).toBeInTheDocument();
    expect(screen.getByText('glm-4.7')).toBeInTheDocument();
  });

  it('D5: mcp 停用态徽标「已停用」（不再「已禁用」）+ 启停按钮文案「停用」', () => {
    const onToggleMcp = vi.fn();
    const item = baseItem({
      source: 'custom', type: 'mcp', installed: true, removable: true,
      mcp: { enabled: false },
      custom: { installedAt: '2026-08-12T03:00:00.000Z', mcpConfig: { command: 'npx', args: [] } },
    });
    render(<ResourceDetail item={item} onClose={vi.fn()} onToggleMcp={onToggleMcp} />);
    expect(screen.getByText('已停用')).toBeInTheDocument();
    expect(screen.queryByText('已禁用')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /启用/ })).toBeInTheDocument();
  });

  it('D5: mcp 启用态启停按钮文案「停用」（不再「禁用」）', () => {
    const onToggleMcp = vi.fn();
    const item = baseItem({
      source: 'custom', type: 'mcp', installed: true, removable: true,
      mcp: { enabled: true },
      custom: { installedAt: '2026-08-12T03:00:00.000Z', mcpConfig: { command: 'npx', args: [] } },
    });
    render(<ResourceDetail item={item} onClose={vi.fn()} onToggleMcp={onToggleMcp} />);
    expect(screen.getByRole('button', { name: /停用/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^禁用$/ })).not.toBeInTheDocument();
  });

  it('D5: 插件停用态徽标「已停用」+ 启停按钮「启用」（与卡片/开关措辞同一族）', () => {
    const onTogglePlugin = vi.fn();
    pluginDetailFixture();
    const item = baseItem({
      id: 'custom-plugin-cg', type: 'plugin', slug: 'cg', installed: true,
      plugin: { id: 'cg', state: 'active', devSource: true, sourcePath: null, components: [], enabled: false },
    });
    render(<ResourceDetail item={item} onClose={vi.fn()} onTogglePlugin={onTogglePlugin} />);
    expect(screen.getByText('已停用')).toBeInTheDocument();
    expect(screen.queryByText('已禁用')).not.toBeInTheDocument();
  });
});

describe('ResourceDetail 发布到 hub 入口（M1 Task 14 + M2.2 Task 2：custom 限定 + marketplace 已装 skill + 未接入引导）', () => {
  const noop = (): void => undefined;
  const customAgent = (): ResourceItem =>
    baseItem({
      id: 'custom-agent-def-9', source: 'custom', type: 'agent', slug: 'def-9',
      name: '代码评审员', installed: true, removable: true,
    });

  it('custom 项渲染「发布到 hub」；点击回传整 item', () => {
    const onPublish = vi.fn();
    const item = customAgent();
    render(<ResourceDetail item={item} onClose={noop} onPublishToHub={onPublish} hubEnrolled />);
    fireEvent.click(screen.getByRole('button', { name: /发布到 hub/ }));
    expect(onPublish).toHaveBeenCalledWith(item);
  });

  it('marketplace 已装 skill 渲染「发布到 hub」；点击回传整 item（M2.2 Task 2 开放）', () => {
    const onPublish = vi.fn();
    const item = baseItem({
      id: 'marketplace-skill-superpowers-brainstorm', source: 'marketplace', type: 'skill',
      slug: 'superpowers-brainstorm', name: '头脑风暴', installed: true, removable: true,
      version: '1.4.0',
    });
    render(<ResourceDetail item={item} onClose={noop} onPublishToHub={onPublish} hubEnrolled />);
    fireEvent.click(screen.getByRole('button', { name: /发布到 hub/ }));
    expect(onPublish).toHaveBeenCalledWith(item);
  });

  it('marketplace 已装 skill 未接入：按钮禁用 + 引导条在场（gating 与按钮同源）', () => {
    useUiStore.setState({ activeView: 'im' });
    render(
      <ResourceDetail
        item={baseItem({
          id: 'marketplace-skill-superpowers-brainstorm', source: 'marketplace', type: 'skill',
          slug: 'superpowers-brainstorm', name: '头脑风暴', installed: true, removable: true,
        })}
        onClose={noop} onPublishToHub={vi.fn()} hubEnrolled={false}
      />,
    );
    const btn = screen.getByRole('button', { name: /发布到 hub/ }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(screen.getByText(/未接入 momo-hub/)).toBeTruthy();
  });

  it('marketplace 未装 skill：入口与引导条双不渲染（无本地包可打）', () => {
    render(
      <ResourceDetail
        item={baseItem({
          id: 'marketplace-skill-y', source: 'marketplace', type: 'skill', slug: 'y',
          name: '未装技能', installed: false, installable: true, removable: false,
        })}
        onClose={noop} onPublishToHub={vi.fn()} hubEnrolled={false}
      />,
    );
    expect(screen.queryByRole('button', { name: /发布到 hub/ })).toBeNull();
    expect(screen.queryByText(/未接入 momo-hub/)).toBeNull();
  });

  it('marketplace 已装 agent 不渲染发布入口（C3 维持仅 custom）', () => {
    render(
      <ResourceDetail
        item={baseItem({
          id: 'marketplace-agent-y', source: 'marketplace', type: 'agent', slug: 'y',
          name: '市场智能体', installed: true, removable: false,
        })}
        onClose={noop} onPublishToHub={vi.fn()} hubEnrolled
      />,
    );
    expect(screen.queryByRole('button', { name: /发布到 hub/ })).toBeNull();
  });

  it('未接入：按钮禁用 + 引导条「未接入 momo-hub——去设置」；点去设置切 settings 视图', () => {
    useUiStore.setState({ activeView: 'im' });
    render(<ResourceDetail item={customAgent()} onClose={noop} onPublishToHub={vi.fn()} hubEnrolled={false} />);
    const btn = screen.getByRole('button', { name: /发布到 hub/ }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(screen.getByText(/未接入 momo-hub/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /去设置/ }));
    expect(useUiStore.getState().activeView).toBe('settings');
  });

  it('已接入：不渲染引导条', () => {
    render(<ResourceDetail item={customAgent()} onClose={noop} onPublishToHub={vi.fn()} hubEnrolled />);
    expect(screen.queryByText(/未接入 momo-hub/)).toBeNull();
  });

  it('非 custom 源（builtin）不渲染发布入口与引导条', () => {
    render(<ResourceDetail item={baseItem({})} onClose={noop} onPublishToHub={vi.fn()} hubEnrolled={false} />);
    expect(screen.queryByRole('button', { name: /发布到 hub/ })).toBeNull();
    expect(screen.queryByText(/未接入 momo-hub/)).toBeNull();
  });
});

// ── M5.0 归属三态（spec 2026-10-30 §7.1/§7.4）：own 徽标 + other 收敛发布钮/引导条 ──
describe('ResourceDetail 归属三态（M5.0）', () => {
  const noop = (): void => undefined;
  const customSkill = (): ResourceItem =>
    baseItem({
      id: 'custom-skill-mine', source: 'custom', type: 'skill', slug: 'mine',
      name: '我的技能', installed: true, removable: true, version: '1.0.0',
    });

  it('own → 来源段「已发布 vN → momo-hub」徽标 + 发布钮保留', () => {
    render(
      <ResourceDetail
        item={customSkill()} onClose={noop} hubEnrolled onPublishToHub={noop}
        hubOwnership={{ ownerNodeId: 'node-self', version: '2.0.0' }} hubSelfNodeId="node-self"
      />,
    );
    const badge = screen.getByTestId('hub-published-badge');
    expect(badge).toHaveTextContent('已发布 v2.0.0 → momo-hub');
    expect(screen.getByRole('button', { name: /发布到 hub/ })).toBeTruthy();
  });

  it('other → 发布钮与未接入引导条均不渲染（他节点领地——钮没了引导条不得残留）', () => {
    useUiStore.setState({ activeView: 'im' });
    render(
      <ResourceDetail
        item={customSkill()} onClose={noop} hubEnrolled={false} onPublishToHub={noop}
        hubOwnership={{ ownerNodeId: 'node-b', version: '2.0.0' }} hubSelfNodeId="node-self"
      />,
    );
    expect(screen.queryByRole('button', { name: /发布到 hub/ })).toBeNull();
    expect(screen.queryByTestId('hub-publish-guide')).toBeNull();
    expect(screen.queryByTestId('hub-published-badge')).toBeNull();
  });

  it('unknown（无归属行）→ 发布钮保留 + 无徽标（安全降级）', () => {
    render(
      <ResourceDetail
        item={customSkill()} onClose={noop} hubEnrolled onPublishToHub={noop}
        hubOwnership={undefined} hubSelfNodeId="node-self"
      />,
    );
    expect(screen.getByRole('button', { name: /发布到 hub/ })).toBeTruthy();
    expect(screen.queryByTestId('hub-published-badge')).toBeNull();
  });
});

// ── R9：MCP 详情「配置/编辑」双入口去重。custom 源远程 MCP 的「编辑」
// 已含全部配置内容 + 认证区块，「配置」不再显示；非 custom 源（smithery/hub）
// 远程 MCP 无「编辑」入口，「配置」保留为其唯一配置途径（消费面矩阵）。
describe('ResourceDetail — MCP 配置/编辑入口矩阵（R9）', () => {
  const noop = (): void => {};
  it('custom 源远程 MCP：仅「编辑」，无「配置」', () => {
    const item = baseItem({
      type: 'mcp', source: 'custom', slug: 'notion', name: 'notion',
      removable: true,
      custom: { installedAt: '', transport: 'streamable_http' },
    });
    render(
      <ResourceDetail
        item={item} onClose={noop} onEditMcpConfig={noop} onEditMcpEntry={noop}
      />,
    );
    expect(screen.getByRole('button', { name: /编辑/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /配置/ })).toBeNull();
  });

  it('非 custom 源（smithery）远程 MCP：仅「配置」，无「编辑」', () => {
    const item = baseItem({
      type: 'mcp', source: 'smithery', slug: 'remote-tools', name: 'remote-tools',
      removable: true,
      custom: { installedAt: '', transport: 'streamable_http' },
    });
    render(
      <ResourceDetail
        item={item} onClose={noop} onEditMcpConfig={noop} onEditMcpEntry={noop}
      />,
    );
    expect(screen.getByRole('button', { name: /配置/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /编辑/ })).toBeNull();
  });
});

// ── 技能库界面优化 Task 10：技能详情面板（预览 C3–C7 落码合同） ──────────────
describe('ResourceDetail — 技能详情面板（技能库界面优化 Task 10）', () => {
  /** 带目录清单元数据的 item（README 折叠块只对 item.marketplace 存在的技能出现） */
  const catalogSkill = (overrides: Partial<ResourceItem> = {}): ResourceItem =>
    skillItem({
      source: 'builtin',
      removable: false,
      marketplace: {
        author: 'Momo Studio',
        readme: '# 目录清单里的 README',
        downloadUrl: '',
        checksum: '',
        verificationStatus: 'official',
        tags: [],
        category: 'skill',
      },
      ...overrides,
    });

  it('技能详情的段序：分类 → 描述 → 来源 → 内容 → 文件 → README → 元数据 → 安装目录（2026-12-05 验收反馈修订）', async () => {
    getSkillContentMock.mockResolvedValue(skillContent());
    render(<ResourceDetail item={catalogSkill()} onClose={vi.fn()} />);
    expect(await screen.findByTestId('skill-detail-content')).toBeTruthy();
    // 各段标题按文档顺序排列（compareDocumentPosition FOLLOWING 位 = 后者在文档流之后）
    const order = [
      '分类',
      '描述',
      '来源',
      '内容',
      '文件 · 2',
      'README（内置目录清单）',
      '元数据',
      '安装目录',
    ];
    const nodes = order.map((t) => screen.getByText(t));
    for (let i = 0; i + 1 < nodes.length; i += 1) {
      const followed = nodes[i]!.compareDocumentPosition(nodes[i + 1]!) & Node.DOCUMENT_POSITION_FOLLOWING;
      expect(followed, `「${order[i]}」应在「${order[i + 1]}」之前`).toBeTruthy();
    }
    // 旧「配置预览」段在技能项上退役（frontmatter / README 并入新段序）
    expect(screen.queryByText('配置预览')).toBeNull();
    // 元数据段：frontmatter 行 + 目录清单元数据（作者）都在
    expect(screen.getByText('name: demo')).toBeTruthy();
    expect(screen.getByText('version: 1.2.0')).toBeTruthy();
    expect(screen.getByText('allowedTools: read_file')).toBeTruthy();
    expect(screen.getByText('tags: demo、文档')).toBeTruthy();
    expect(screen.getByText('Momo Studio')).toBeTruthy();
    // 详情面板不设 hideHint（回归锁）：面板没有占位提示，这行默认提示是唯一引导文案，
    // 宿主误传 hideHint 会把它整个吞掉
    expect(screen.getByText('选已有分类，或输入新分类')).toBeTruthy();
  });

  it('技能项的状态段改名「来源」：不显示类型文字「技能」，版本号保留；无版本时只有来源徽标', async () => {
    getSkillContentMock.mockResolvedValue(skillContent());
    const { unmount } = render(<ResourceDetail item={skillItem({ version: '1.0.0' })} onClose={vi.fn()} />);
    await screen.findByTestId('skill-detail-content');
    expect(screen.getByText('来源')).toBeTruthy();
    expect(screen.queryByText('状态')).toBeNull();
    expect(screen.queryByText('技能')).toBeNull();
    expect(screen.getByText('v1.0.0')).toBeTruthy();
    expect(screen.getByText('自定义')).toBeTruthy();
    // 「来源」段整段文本精确断言（有版本）：段头 + 来源徽章 + 版本号，无别的字符
    const sectionWithVersion = screen.getByText('来源').closest('section') as HTMLElement;
    expect(sectionWithVersion.textContent).toBe('来源自定义v1.0.0');
    unmount();

    render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    await screen.findByTestId('skill-detail-content');
    expect(screen.getByText('来源')).toBeTruthy();
    // 「来源」段整段文本精确断言（无版本）：只有来源徽章——无版本文字、无孤立 v / ·
    // （旧断言 queryByText(/^v\d/) 锁不住孤立的「v」，也从未断言过「·」）
    const sectionNoVersion = screen.getByText('来源').closest('section') as HTMLElement;
    expect(sectionNoVersion.textContent).toBe('来源自定义');
  });

  it('非技能项的状态段不变（回归锁）：MCP 仍叫「状态」并显示类型文字与版本', () => {
    render(<ResourceDetail item={baseItem({ type: 'mcp', source: 'custom', version: '1.2.0' })} onClose={vi.fn()} />);
    expect(screen.getByText('状态')).toBeTruthy();
    expect(screen.queryByText('来源')).toBeNull();
    expect(screen.getByText('MCP · v1.2.0')).toBeTruthy();
  });

  it('来源段里的状态类徽标不丢（改标题的回归锁）：插件已停用徽标照常显示', async () => {
    getSkillContentMock.mockResolvedValue(skillContent());
    render(<ResourceDetail item={skillItem({ source: 'plugin', pluginDisabled: true })} onClose={vi.fn()} />);
    await screen.findByTestId('skill-detail-content');
    expect(screen.getByText('来源')).toBeTruthy();
    // 徽标锁「在来源段里」而不只是「在场」：段头改名 / 重排时徽标被挪出段的回归
    expect(
      within(screen.getByText('来源').closest('section') as HTMLElement).getByText('插件已停用'),
    ).toBeTruthy();
  });

  it('内容框类名契约（验收反馈 U4）：最大高 60vh、超出内滚；旧定值 168px 不得残留', async () => {
    getSkillContentMock.mockResolvedValue(skillContent());
    render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    const box = await screen.findByTestId('skill-detail-content');
    expect(box).toHaveClass('max-h-[60vh]', 'overflow-y-auto');
    expect(box.className).not.toContain('168px');
  });

  it('内容默认渲染正文；切到「源码」显示含 frontmatter 的全文', async () => {
    const md = '---\nname: demo\ndescription: 演示\nversion: 1.2.0\n---\n\n# 演示技能\n\n正文第一段。';
    getSkillContentMock.mockResolvedValue(
      skillContent({ skillMd: md, body: '\n# 演示技能\n\n正文第一段。' }),
    );
    render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    const box = await screen.findByTestId('skill-detail-content');
    // 默认渲染态：Markdown 正文成 h1；frontmatter 全文不出现在内容框里
    expect(within(box).getByRole('heading', { level: 1, name: '演示技能' })).toBeTruthy();
    expect(box.textContent).not.toContain('---');
    expect(within(box).queryByText(/name: demo/)).toBeNull();
    // 切「源码」：全文（含 frontmatter）等宽直出、保留换行
    fireEvent.click(screen.getByRole('radio', { name: '源码' }));
    expect(box.textContent).toContain('---');
    expect(box.textContent).toContain('name: demo');
    expect(box.textContent).toContain('# 演示技能');
  });

  it('文件清单逐条显示路径与字节数；SKILL.md 排第一、大小按编码字节数', async () => {
    const md = '---\nname: demo\n---\n正文';
    getSkillContentMock.mockResolvedValue(
      skillContent({
        skillMd: md,
        body: '正文',
        files: [
          { path: 'references/guide.md', size: 2458 }, // 2458/1024 = 2.4 KB
          { path: 'tiny.txt', size: 20 }, // 20 B
          { path: 'big.bin', size: 1572864 }, // 1.5 MB
        ],
      }),
    );
    render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    const list = await screen.findByTestId('skill-detail-files');
    // 段头计数含补进来的 SKILL.md（1 + 3 附属）
    expect(screen.getByText('文件 · 4')).toBeTruthy();
    expect(within(list).getAllByText('SKILL.md')).toHaveLength(1);
    expect(within(list).getByText('references/guide.md')).toBeTruthy();
    expect(within(list).getByText('2.4 KB')).toBeTruthy();
    expect(within(list).getByText('20 B')).toBeTruthy();
    expect(within(list).getByText('1.5 MB')).toBeTruthy();
    // SKILL.md 大小 = skillMd 的 UTF-8 编码字节数
    const mdBytes = new TextEncoder().encode(md).length;
    expect(within(list).getByText(`${mdBytes} B`)).toBeTruthy();
  });

  it('截断提示：truncated 时 SKILL.md 不显示大小；filesTruncated 时清单末尾有提示行', async () => {
    const md = 'x'.repeat(300);
    getSkillContentMock.mockResolvedValue(
      skillContent({
        skillMd: md,
        body: md,
        truncated: true,
        filesTruncated: true,
        files: [{ path: 'a.md', size: 100 }],
      }),
    );
    render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    const list = await screen.findByTestId('skill-detail-files');
    expect(screen.getByText('SKILL.md 超过 256 KB，已截断')).toBeTruthy();
    expect(screen.getByText('仅显示前 300 个文件')).toBeTruthy();
    const mdBytes = new TextEncoder().encode(md).length;
    expect(within(list).queryByText(`${mdBytes} B`)).toBeNull();
    expect(within(list).getByText('a.md')).toBeTruthy();
  });

  it('安装目录：显示路径，点「在文件夹中显示」调 revealSkillInFolder(item.id)；定位失败显示中文错误', async () => {
    getSkillContentMock.mockResolvedValue(skillContent());
    const { unmount } = render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    const dirEl = await screen.findByTestId('skill-detail-dir');
    expect(dirEl.textContent).toBe('/Users/demo/.momo-studio/skills/demo');
    // 复制按钮在场（复制路径）
    expect(screen.getByRole('button', { name: '复制路径' })).toBeTruthy();
    fireEvent.click(screen.getByTestId('skill-reveal-button'));
    await waitFor(() => expect(revealSkillInFolderMock).toHaveBeenCalledWith('custom-skill-demo'));
    unmount();

    // 定位失败：reject 的中文错误显示在按钮下方
    revealSkillInFolderMock.mockRejectedValueOnce(new Error('无法定位技能目录'));
    render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('skill-reveal-button'));
    expect(await screen.findByText('无法定位技能目录')).toBeTruthy();
  });

  it('安装目录行类名契约（C5 回归，D4 修复轮）：按钮内容宽（self-start）、与路径行间距 6px（容器 gap-1 + 按钮 mt-0.5，不再是 mt-1.5）', async () => {
    getSkillContentMock.mockResolvedValue(skillContent());
    render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    const reveal = await screen.findByTestId('skill-reveal-button');
    expect(reveal).toHaveClass('self-start', 'mt-0.5'); // 内容宽 + 2px，叠加容器 gap-1（4px）= 6px
    expect(reveal.className).not.toContain('mt-1.5'); // 旧定值（10px 实测偏差）不得残留
    const row = reveal.parentElement as HTMLElement;
    expect(row).toHaveClass('flex-col', 'gap-1'); // 容器间距定值不变
  });

  it('dirExists=false：内容段提示目录不存在，文件段不渲染，按钮禁用且 title 说明', async () => {
    getSkillContentMock.mockResolvedValue(skillContent({ dirExists: false }));
    render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    expect(await screen.findByText('技能目录不存在，无法读取内容')).toBeTruthy();
    expect(screen.queryByTestId('skill-detail-files')).toBeNull();
    // 路径照常显示
    expect(screen.getByTestId('skill-detail-dir').textContent).toBe('/Users/demo/.momo-studio/skills/demo');
    const reveal = screen.getByTestId('skill-reveal-button') as HTMLButtonElement;
    expect(reveal.disabled).toBe(true);
    expect(reveal.getAttribute('title')).toBe('技能目录不存在');
    expect(revealSkillInFolderMock).not.toHaveBeenCalled();
  });

  it('目录在但缺 SKILL.md：内容段「未找到 SKILL.md」+ 按钮禁用；空清单不渲染文件段；body 空而 skillMd 非空 → 渲染态「（无正文）」', async () => {
    getSkillContentMock.mockResolvedValue(emptySkillContent());
    const { unmount } = render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    expect(await screen.findByText('未找到 SKILL.md')).toBeTruthy();
    const reveal = screen.getByTestId('skill-reveal-button') as HTMLButtonElement;
    expect(reveal.disabled).toBe(true);
    expect(reveal.getAttribute('title')).toBe('未找到 SKILL.md');
    // 无附属文件且 SKILL.md 缺失：文件段整段不渲染（列「SKILL.md 0 B」是误导，评审 Important 2）
    expect(screen.queryByText(/文件 ·/)).toBeNull();
    expect(screen.queryByTestId('skill-detail-files')).toBeNull();
    unmount();

    // frontmatter-only 文件：渲染态显示「（无正文）」
    getSkillContentMock.mockResolvedValue(skillContent({ body: '' }));
    render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    const box = await screen.findByTestId('skill-detail-content');
    expect(within(box).getByText('（无正文）')).toBeTruthy();
  });

  it('缺 SKILL.md 但有附属文件：文件段只列附属文件，计数不含 SKILL.md', async () => {
    getSkillContentMock.mockResolvedValue(
      skillContent({
        skillMd: '',
        body: '',
        frontmatter: null,
        files: [{ path: 'references/a.md', size: 100 }],
      }),
    );
    render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    const list = await screen.findByTestId('skill-detail-files');
    // 计数 = 附属文件数（不补 SKILL.md）
    expect(screen.getByText('文件 · 1')).toBeTruthy();
    expect(within(list).queryByText('SKILL.md')).toBeNull();
    expect(within(list).getByText('references/a.md')).toBeTruthy();
  });

  it('内容加载中两段「加载中…」；失败显示红字与重试，重试成功后内容出现', async () => {
    getSkillContentMock.mockReturnValue(new Promise(() => {})); // 永不 resolve
    const { unmount } = render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    // 安装目录行 + 内容段各一处
    expect(screen.getAllByText('加载中…')).toHaveLength(2);
    unmount();

    getSkillContentMock.mockRejectedValueOnce(new Error('读取失败'));
    // mockReturnValue（永不 resolve）覆盖过基础实现——重置为空内容，重试走它
    getSkillContentMock.mockResolvedValue(emptySkillContent());
    render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    expect(await screen.findByText(/内容加载失败：读取失败/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    // 重试走默认桩（空内容）→ 内容框出现
    expect(await screen.findByTestId('skill-detail-content')).toBeTruthy();
  });

  it('改分类调 setSkillCategory(item.id, 值) 并触发列表重拉；清除调 setSkillCategory(item.id, null)', async () => {
    useResourceStore.setState({ items: [skillItem()] });
    render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('写作');
    const callsBefore = resourceListMock.mock.calls.length;
    // 页内失焦提交（照 SkillCategoryField.test 的真实聚焦写法）
    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: '技术' } });
    fireEvent.blur(input);
    await waitFor(() => expect(setSkillCategoryMock).toHaveBeenCalledWith('custom-skill-demo', '技术'));
    await waitFor(() => expect(resourceListMock.mock.calls.length).toBeGreaterThan(callsBefore));
    // 清除（叉号）
    fireEvent.click(screen.getByRole('button', { name: '清除分类' }));
    await waitFor(() => expect(setSkillCategoryMock).toHaveBeenCalledWith('custom-skill-demo', null));
  });

  it('超长分类不调 IPC，分类行下方提示「分类名最多 40 个字符」；空串 / 空白不提交', async () => {
    render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: 'a'.repeat(41) } });
    fireEvent.blur(input);
    expect(setSkillCategoryMock).not.toHaveBeenCalled();
    expect(await screen.findByText('分类名最多 40 个字符')).toBeTruthy();
    // 纯空白草稿：控件失焦还原，不提交
    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.blur(input);
    expect(setSkillCategoryMock).not.toHaveBeenCalled();
  });

  it('setSkillCategory 失败：分类行下方显示中文错误（ipcErrorMessage 取文案）', async () => {
    setSkillCategoryMock.mockRejectedValueOnce(new Error('分类写入失败'));
    render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: '技术' } });
    fireEvent.blur(input);
    expect(await screen.findByText('分类写入失败')).toBeTruthy();
  });

  it('切换技能：A 的分类超长提示与 reveal 红字不残留到 B（key 按 item.id 重挂载）', async () => {
    getSkillContentMock.mockResolvedValue(skillContent());
    revealSkillInFolderMock.mockRejectedValue(new Error('无法定位技能目录'));
    const itemA = skillItem({ id: 'custom-skill-a', slug: 'a', name: '技能甲' });
    const itemB = skillItem({ id: 'custom-skill-b', slug: 'b', name: '技能乙' });
    const view = render(<ResourceDetail item={itemA} onClose={vi.fn()} />);
    // A 上触发超长提示（失焦提交 → 渲染层校验拦截）
    const input = screen.getByRole('textbox') as HTMLInputElement;
    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: 'a'.repeat(41) } });
    fireEvent.blur(input);
    expect(await screen.findByText('分类名最多 40 个字符')).toBeTruthy();
    // A 上触发 reveal 失败红字
    fireEvent.click(screen.getByTestId('skill-reveal-button'));
    expect(await screen.findByText('无法定位技能目录')).toBeTruthy();
    // 切到 B（实例复用：rerender 不换组件树身份）
    getSkillContentMock.mockResolvedValue(
      skillContent({ dir: '/Users/demo/.momo-studio/skills/b' }),
    );
    view.rerender(<ResourceDetail item={itemB} onClose={vi.fn()} />);
    // A 的两类提示都不得出现在 B 的面板上（重挂载即复位，不等内容加载）
    expect(screen.queryByText('分类名最多 40 个字符')).toBeNull();
    expect(screen.queryByText('无法定位技能目录')).toBeNull();
    // B 的内容照常加载（目录是 B 的）
    expect(await screen.findByTestId('skill-detail-dir')).toHaveTextContent(
      '/Users/demo/.momo-studio/skills/b',
    );
    // 面板不重复挂载（key 值若在兄弟间重复，旧实例会残留成第二份段）
    expect(screen.getAllByTestId('skill-detail-dir')).toHaveLength(1);
    expect(screen.getAllByText('描述')).toHaveLength(1);
  });

  it('在途内容不跨技能残留：A 的 getSkillContent 切到 B 后才 resolve，B 不显示 A 的目录（cancelled 守卫）', async () => {
    let resolveA: (c: SkillContent) => void = () => undefined;
    getSkillContentMock.mockImplementation((id: string) =>
      id === 'custom-skill-a'
        ? new Promise<SkillContent>((resolve) => {
            resolveA = resolve;
          })
        : Promise.resolve(skillContent({ dir: '/dir-of-b' })),
    );
    const view = render(
      <ResourceDetail item={skillItem({ id: 'custom-skill-a' })} onClose={vi.fn()} />,
    );
    // A 仍在加载
    expect(screen.getAllByText('加载中…')).toHaveLength(2);
    // 未落定即切到 B（B 的内容直接 resolve）
    view.rerender(<ResourceDetail item={skillItem({ id: 'custom-skill-b' })} onClose={vi.fn()} />);
    expect(await screen.findByTestId('skill-detail-dir')).toHaveTextContent('/dir-of-b');
    // 此时 A 的承诺才落定——cancelled 守卫必须把它丢掉，B 的面板仍是 B 的目录
    await act(async () => {
      resolveA(skillContent({ dir: '/dir-of-a' }));
    });
    expect(screen.getByTestId('skill-detail-dir')).toHaveTextContent('/dir-of-b');
    expect(screen.queryByText('/dir-of-a')).toBeNull();
  });

  it('frontmatter 四项皆空：元数据段整节隐藏（无悬空标题，D2）', async () => {
    getSkillContentMock.mockResolvedValue(
      skillContent({ frontmatter: { name: '', description: '演示用技能', version: '' } }),
    );
    // custom 源且夹具无 custom.installedAt、无 marketplace——门控只剩 frontmatter 行
    render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    expect(await screen.findByTestId('skill-detail-content')).toBeTruthy();
    expect(screen.queryByText('元数据')).toBeNull();
  });

  it('系统预置技能（目录清单）有 README 折叠块；非技能项不出现技能专属段', async () => {
    getSkillContentMock.mockResolvedValue(skillContent());
    const { unmount } = render(<ResourceDetail item={catalogSkill()} onClose={vi.fn()} />);
    expect(await screen.findByText('README（内置目录清单）')).toBeTruthy();
    unmount();

    // custom MCP：无分类 / 安装目录 / 内容 / 文件段，仍走配置预览
    const mcpItem = baseItem({
      id: 'custom-mcp-github',
      source: 'custom',
      type: 'mcp',
      name: 'GitHub MCP',
      description: '自定义注册',
      installed: true,
      removable: true,
      custom: {
        installedAt: '2026-08-12T03:00:00.000Z',
        mcpConfig: { command: 'npx', args: ['-y', 'server'] },
      },
    });
    render(<ResourceDetail item={mcpItem} onClose={vi.fn()} />);
    expect(screen.getByText('配置预览')).toBeTruthy();
    expect(screen.queryByText('分类')).toBeNull();
    expect(screen.queryByText('安装目录')).toBeNull();
    expect(screen.queryByTestId('skill-detail-content')).toBeNull();
    expect(screen.queryByTestId('skill-detail-files')).toBeNull();
    expect(screen.queryByTestId('skill-reveal-button')).toBeNull();
    // 非技能项不拉内容
    expect(getSkillContentMock).toHaveBeenCalledTimes(1);
  });

  // ── G4 修复波：详情面板分类输入框的可访问名 ──────────────────────────────
  // 外层「分类」由纯 div 改 <label htmlFor>，SkillCategoryField 的输入框带同 id
  // （role="combobox" / aria-* 不在本次范围，另行跟进）
  it('分类字段有可访问名：label htmlFor 关联输入框（getByLabelText 命中输入框）', async () => {
    getSkillContentMock.mockResolvedValue(skillContent());
    render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    const input = await screen.findByLabelText('分类');
    expect((input as HTMLInputElement).tagName).toBe('INPUT');
    expect(input.id).toBe('skill-detail-category');
    // label 的 htmlFor 与输入框 id 对应
    const label = screen.getByText('分类');
    expect(label.getAttribute('for')).toBe('skill-detail-category');
    // label 是 inline 元素，缺 block 时纵向 margin（mb-1）不生效——「分类」段头到
    // 输入框的间距归零（补充轮 S2 视觉回归锁；类名契约照 mb-1 block，先例
    // MirrorWizard.tsx 同款）
    expect(label.className).toContain('block');
    expect(label.className).toContain('mb-1');
  });

  // ── G5 修复波（Minor 12）：内容未就绪时 name / version 回落列表行 ────────
  // 改动前这两个值来自列表行（零 IO）；只从内容取后，加载中 / 失败两态会失去它们。
  // 回落源 = item.custom.skillFrontmatter（有才显示）；内容就绪后以内容为准。
  it('内容加载中：元数据段的 name / version 回落 item.custom.skillFrontmatter', async () => {
    getSkillContentMock.mockReturnValue(new Promise(() => {})); // 挂起 = loading 态
    render(
      <ResourceDetail
        item={skillItem({ custom: { installedAt: 'x', skillFrontmatter: { name: '列表行名', version: '0.9.0' } } })}
        onClose={vi.fn()}
      />,
    );
    // 内容未就绪（加载中态，目录段与内容段都是「加载中…」）时摘要行已在场
    expect(screen.getAllByText('加载中…').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('name: 列表行名')).toBeTruthy();
    expect(screen.getByText('version: 0.9.0')).toBeTruthy();
  });

  it('内容加载失败：name / version 同样回落；内容就绪后以内容为准', async () => {
    getSkillContentMock.mockRejectedValueOnce(new Error('读不了'));
    const failView = render(
      <ResourceDetail
        item={skillItem({ custom: { installedAt: 'x', skillFrontmatter: { name: '列表行名', version: '0.9.0' } } })}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByText(/内容加载失败/)).toBeTruthy();
    expect(screen.getByText('name: 列表行名')).toBeTruthy();
    expect(screen.getByText('version: 0.9.0')).toBeTruthy();
    failView.unmount();

    // 就绪后以内容为准（列表行摘要不再出）
    getSkillContentMock.mockResolvedValue(skillContent());
    render(<ResourceDetail item={skillItem({ custom: { installedAt: 'x', skillFrontmatter: { name: '列表行名', version: '0.9.0' } } })} onClose={vi.fn()} />);
    expect(await screen.findByTestId('skill-detail-content')).toBeTruthy();
    expect(screen.getByText('name: demo')).toBeTruthy();
    expect(screen.getByText('version: 1.2.0')).toBeTruthy();
    expect(screen.queryByText('name: 列表行名')).toBeNull();
  });

  it('内容未就绪且列表行没有 frontmatter 摘要 → 元数据段不出悬空 frontmatter 行', async () => {
    getSkillContentMock.mockReturnValue(new Promise(() => {}));
    render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
    expect(screen.getAllByText('加载中…').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/^name:/)).toBeNull();
    expect(screen.queryByText(/^version:/)).toBeNull();
  });
});
