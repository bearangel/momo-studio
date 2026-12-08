// renderer/src/components/agent/CapabilityPanel.test.tsx
//
// 能力面板测试（agent 配置界面统一计划 Task 4：工具页签 = 分组目录 + 名牌 + 说明条；
// Task 5：MCP / 技能页签、只读模式、override 例外标记）。
// 行为锁迁移（保留每一条行为锁，只换查询方式）：
//   - ToolPickerPanel.test.tsx（18 条）→ 目录导航 / 组头三态 / 名牌勾选 / 伴随 / 搜索 / 插件分组 / 状态 / 说明行
//   - CapabilityTabs.test.tsx 的页签结构、加载态与错误态、edit 模式勾选与快捷按钮
//   - CapabilityTabs.test.tsx 的 MCP / 技能列表、未安装与停用插件过滤、workspaceId 透传、只读、override、
//     页签计数 → 文件末尾「MCP 页签 / 技能页签 / MCP / 技能搜索 / 候选拉取失败 / 只读 / override / 页签计数」各段
//
// Mock 策略（裁定 R-P2，CapabilityTabs.test.tsx 同款）：全文件只用 vi.mock('../../ipc/client') + vi.hoisted 桩，
// 夹具经 mockGetCatalog.mockResolvedValue(...) 注入。useToolCatalog 是模块级缓存——beforeEach resetModules +
// renderPanel 动态 import 取 fresh module。不混用 window.api 注入（vi.mock 提升后全文件生效，混用互相顶掉）。
// resource.list 单桩按 filter.type 分流（mockResources），与生产调用 ipc.resource.list({ type, workspaceId }) 同形。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { PluginToolInfo, ResourceFilter, ResourceItem, ResourceSource, ToolCatalogEntry } from '../../ipc/types';
import type { Capabilities } from '../../lib/capability-helpers';
import type { CapabilityPanelProps } from './CapabilityPanel';

const { mockResourceList, mockGetCatalog } = vi.hoisted(() => ({
  mockResourceList: vi.fn(),
  mockGetCatalog: vi.fn(),
}));

vi.mock('../../ipc/client', () => ({
  ipc: {
    resource: { list: mockResourceList },
    tools: { getCatalog: mockGetCatalog },
  },
}));

/** 夹具目录：ToolPickerPanel.test.tsx 的 4 条 + 任务组两条（create_task 带风险说明；list_delegation_targets 只作伴随） */
const MOCK_CATALOG: ToolCatalogEntry[] = [
  { name: 'read_file', displayName: '读取文件', description: '读文件', category: '文件', categoryEmoji: '📁', defaultOn: true },
  { name: 'write_file', displayName: '写入文件', description: '写文件', category: '文件', categoryEmoji: '📁', defaultOn: true },
  { name: 'grep', displayName: '内容搜索', description: '搜索', category: '搜索', categoryEmoji: '🔍', defaultOn: true },
  { name: 'bash', displayName: '终端命令', description: '执行命令', category: 'Shell', categoryEmoji: '💻', defaultOn: false },
  { name: 'create_task', displayName: '在看板上建任务', description: '建任务', category: '任务', categoryEmoji: '🗃️', defaultOn: false, riskNote: '任务板状态变更' },
  { name: 'list_delegation_targets', displayName: '可派发成员', description: '列成员', category: '任务', categoryEmoji: '🗃️', defaultOn: false },
];
/** tools:getCatalog 的只读机制工具名单（协作机制工具不在 MOCK_CATALOG 里） */
const MECHANISM_TOOLS = ['submit_task', 'fail_task', 'request_human', 'complete_task', 'request_adjudication'];
/** mock 目录派生：全集（6）与 defaultOn 集（3），快速填充断言用这两份 */
const ALL_TOOLS = ['read_file', 'write_file', 'grep', 'bash', 'create_task', 'list_delegation_targets'];
const SAFE_MINIMUM = ['read_file', 'write_file', 'grep'];

const PLUGIN_TOOLS: PluginToolInfo[] = [
  { pluginId: 'p', pluginName: '插件P', toolName: 'a', fullName: 'plugin:p/a', description: '工具A' },
  { pluginId: 'p', pluginName: '插件P', toolName: 'b', fullName: 'plugin:p/b', description: '工具B' },
  { pluginId: 'q', pluginName: '插件Q', toolName: 'c', fullName: 'plugin:q/c', description: '工具C' },
];

/**
 * MCP / 技能候选夹具（ResourceItem 的通用必填字段齐全，同 CapabilityTabs.test.tsx 的夹具形状）；
 * extra 覆盖 installed / pluginDisabled / description 等按用例变化的字段。
 */
function resource(
  type: 'mcp' | 'skill',
  source: ResourceSource,
  slug: string,
  name: string,
  extra: Partial<ResourceItem> = {},
): ResourceItem {
  return {
    id: `${source}-${type}-${slug}`,
    type,
    source,
    slug,
    name,
    description: '',
    installed: true,
    installable: false,
    removable: source === 'custom',
    ...extra,
  };
}

/** resource.list 桩：按 filter.type 分流，其余 type 返回空数组（缺省 beforeEach 已是「都返回空」） */
function mockResources(mcp: ResourceItem[], skill: ResourceItem[]): void {
  mockResourceList.mockImplementation(async (filter?: ResourceFilter): Promise<ResourceItem[]> => {
    if (filter?.type === 'mcp') return mcp;
    if (filter?.type === 'skill') return skill;
    return [];
  });
}

/** Task 5 逐字文案（计划「文案（逐字）」） */
const MCP_EMPTY = '尚未注册任何 MCP（去 Marketplace → + 添加 MCP）';
const SKILL_EMPTY = '尚未安装任何技能';
const NO_MATCH = '无匹配工具';
const READONLY_EMPTY = '未启用任何工具';
const OVERRIDE_LEGEND = '无标记 = 跟随默认（定义 + 工作空间）；虚线 = 默认启用但已在此移除；右上 + = 本成员追加';
const FOOTNOTE_TEXT = '派发、追问、交回结果、提问、报告失败由平台按角色自动提供，无需配置。';

beforeEach(() => {
  // 清模块注册表：配合 renderPanel 的动态 import 拿全新 useToolCatalog（cache = null）
  vi.resetModules();
  // 默认空：MCP / 技能候选查询都返回空数组（空态用例依赖此默认）
  mockResourceList.mockResolvedValue([]);
  mockGetCatalog.mockResolvedValue({ tools: MOCK_CATALOG, mechanismTools: MECHANISM_TOOLS });
});

function caps(tools: string[], mcps: string[] = [], skills: string[] = []): Capabilities {
  return { tools, mcps, skills };
}

/** fresh module 渲染（绕过 useToolCatalog 模块级缓存）；必填项给缺省，返回 onChange 桩与带同样缺省的 rerender */
async function renderPanel(props: Partial<CapabilityPanelProps> = {}) {
  const { CapabilityPanel } = await import('./CapabilityPanel');
  const onChange = vi.fn();
  const full = (overrides: Partial<CapabilityPanelProps>): CapabilityPanelProps => ({
    mode: 'edit',
    value: caps([]),
    onChange,
    ...props,
    ...overrides,
  });
  const view = render(<CapabilityPanel {...full({})} />);
  return {
    onChange,
    unmount: view.unmount,
    rerenderPanel: (overrides: Partial<CapabilityPanelProps> = {}) =>
      view.rerender(<CapabilityPanel {...full(overrides)} />),
  };
}

const tab = (name: string | RegExp): HTMLElement => screen.getByRole('tab', { name });
const chip = (name: string): HTMLElement => screen.getByRole('checkbox', { name });
const selectedTab = (): HTMLElement => screen.getByRole('tab', { selected: true });
const strip = (): HTMLElement => screen.getByTestId('capability-strip');

/** 等目录就绪（异步 IPC → 目录出现即目录已加载）再继续；Shell 组只有一行，计数随 value 变，只认名字 */
const awaitCatalog = (): Promise<HTMLElement> => screen.findByRole('tab', { name: /^Shell \d+\/1$/ });

/** 包着名牌的行容器（<label> 的父节点）：说明条的 pointerenter / focus 监听挂在这里；name = checkbox 的可访问名 */
function chipRow(name: string): HTMLElement {
  const row = chip(name).closest('label')?.parentElement;
  if (!row) throw new Error(`未找到名牌「${name}」的行容器`);
  return row;
}

/** 名牌根节点（<label class="chip">）：标记类 / data-marker / title 都挂在它上面 */
function chipLabel(name: string): HTMLElement {
  const label = chip(name).closest('label');
  if (!label) throw new Error(`未找到名牌「${name}」的 <label> 根节点`);
  return label;
}

/** 只读名牌没有 checkbox 角色：按正文取名牌根节点（说明条里同名的 <b> 不算） */
function chipByText(text: string): HTMLElement {
  const label = screen
    .getAllByText(text)
    .map((node) => node.closest('label'))
    .find((el) => el?.classList.contains('chip'));
  if (!label) throw new Error(`未找到正文为「${text}」的名牌`);
  return label;
}

/** 组头容器（高 28）：三态全选框所在的行，含图标 / 组名 / 计数 */
function headOf(name: string): HTMLElement {
  const head = chip(name).closest<HTMLElement>('.h-7');
  if (!head) throw new Error(`未找到组头「${name}」`);
  return head;
}

/** 页签头的单选钮（名字以「MCP」「技能」「工具」开头） */
const tabRadio = (name: RegExp): HTMLElement => screen.getByRole('radio', { name });

describe('CapabilityPanel — 页签头', () => {
  it('页签文案「工具 / MCP / 技能」+ 已选计数；默认工具页签；点击切换', async () => {
    await renderPanel({
      value: caps(['read_file', 'write_file'], ['mcp-a', 'mcp-b'], ['skill-x']),
      pluginChecked: ['plugin:p/a'],
    });
    const group = screen.getByRole('radiogroup', { name: '能力类型' });
    const tools = within(group).getByRole('radio', { name: /^工具/ });
    const mcp = within(group).getByRole('radio', { name: /^MCP/ });
    const skill = within(group).getByRole('radio', { name: /^技能/ });
    // 计数口径沿用现状：工具 = 已选内置 + 已选插件；MCP / 技能 = 已选数
    expect(within(tools).getByText('3')).toBeInTheDocument();
    expect(within(mcp).getByText('2')).toBeInTheDocument();
    expect(within(skill).getByText('1')).toBeInTheDocument();
    // 默认工具页签
    expect(tools).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('searchbox', { name: '搜索工具' })).toBeInTheDocument();
    // 点击切换
    fireEvent.click(mcp);
    expect(mcp).toHaveAttribute('aria-checked', 'true');
    expect(tools).toHaveAttribute('aria-checked', 'false');
  });
});

describe('CapabilityPanel — 目录（分组导航）', () => {
  it('目录：全部内置分组 + 每个插件一条（含「插件」徽标）+ 计数按行计（任务组总数不含只作伴随的 list_delegation_targets）', async () => {
    await renderPanel({ pluginTools: PLUGIN_TOOLS });
    await awaitCatalog();
    const list = screen.getByRole('tablist', { name: '工具分组' });
    expect(list).toHaveAttribute('aria-orientation', 'vertical');
    expect(within(list).getAllByRole('tab')).toHaveLength(6);
    // 内置组按目录顺序在前，插件组在后
    expect(within(list).getAllByRole('tab')[0]).toHaveAccessibleName('文件 0/2');
    expect(within(list).getAllByRole('tab')[5]).toHaveAccessibleName('插件Q 0/1');
    for (const name of ['文件 0/2', '搜索 0/1', 'Shell 0/1', '任务 0/1', '插件P 0/2', '插件Q 0/1']) {
      expect(within(list).getByRole('tab', { name })).toBeInTheDocument();
    }
    // 任务组 2 个工具只有 1 行：list_delegation_targets 随「在看板上建任务」行，不单列
    // 插件条目带「插件」徽标；徽标纯视觉，不进可访问名
    const pluginTab = within(list).getByRole('tab', { name: '插件P 0/2' });
    expect(within(pluginTab).getByText('插件')).toHaveAttribute('aria-hidden', 'true');
    expect(within(within(list).getByRole('tab', { name: '文件 0/2' })).queryByText('插件')).toBeNull();
  });

  it('计数按行计：create_task 与 list_delegation_targets 都在 value 里 → 任务 1/1', async () => {
    await renderPanel({ value: caps(['create_task', 'list_delegation_targets']) });
    expect(await screen.findByRole('tab', { name: '任务 1/1' })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: '任务 2/2' })).toBeNull();
  });

  it('初始选中第一个有已启用工具的分组；点目录项 → 内容区换组', async () => {
    await renderPanel({ value: caps(['bash']) });
    await awaitCatalog();
    expect(screen.getByRole('tab', { name: 'Shell 1/1' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: '文件 0/2' })).toHaveAttribute('aria-selected', 'false');
    const panel = screen.getByRole('tabpanel');
    expect(within(panel).getByText('1 个工具 · 已启用 1')).toBeInTheDocument();
    expect(within(panel).getByRole('checkbox', { name: '终端命令（bash）' })).toBeInTheDocument();

    fireEvent.click(tab('任务 0/1'));
    expect(screen.getByRole('tab', { name: '任务 0/1' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Shell 1/1' })).toHaveAttribute('aria-selected', 'false');
    expect(within(panel).getByText('1 个工具 · 已启用 0')).toBeInTheDocument();
    expect(within(panel).getByRole('checkbox', { name: '在看板上建任务（create_task）' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: '终端命令（bash）' })).toBeNull();
  });

  it('初始选中：没有任何已启用工具时选第一组；用户选中的组不因勾选变化而跳走', async () => {
    const { onChange, rerenderPanel } = await renderPanel();
    await awaitCatalog();
    expect(selectedTab()).toHaveAccessibleName('文件 0/2');
    // 切到 Shell，再把本组唯一的已选项取消 → 仍停在 Shell（初始选中只在目录就绪时算一次）
    fireEvent.click(tab('Shell 0/1'));
    rerenderPanel({ value: caps(['bash']) });
    fireEvent.click(chip('终端命令（bash）'));
    expect(onChange).toHaveBeenLastCalledWith(caps([]));
    rerenderPanel({ value: caps([]) });
    expect(selectedTab()).toHaveAccessibleName('Shell 0/1');
  });

  it('键盘：目录 tablist 上 ArrowDown / ArrowRight → 选中下一组；ArrowUp / ArrowLeft → 上一组', async () => {
    await renderPanel();
    await awaitCatalog();
    const list = screen.getByRole('tablist', { name: '工具分组' });
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    expect(selectedTab()).toHaveAccessibleName('搜索 0/1');
    expect(selectedTab()).toHaveFocus();
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    expect(selectedTab()).toHaveAccessibleName('Shell 0/1');
    expect(selectedTab()).toHaveFocus();
    fireEvent.keyDown(list, { key: 'ArrowUp' });
    expect(selectedTab()).toHaveAccessibleName('搜索 0/1');
    fireEvent.keyDown(list, { key: 'ArrowLeft' });
    expect(selectedTab()).toHaveAccessibleName('文件 0/2');
    // 首条再往上：不循环，停在首条
    fireEvent.keyDown(list, { key: 'ArrowUp' });
    expect(selectedTab()).toHaveAccessibleName('文件 0/2');
    // 选中即换内容区（WAI-ARIA tabs 自动激活）
    expect(within(screen.getByRole('tabpanel')).getByRole('checkbox', { name: '写入文件（write_file）' })).toBeInTheDocument();
    // roving tabindex：仅选中项可 Tab
    expect(selectedTab().tabIndex).toBe(0);
    expect(tab('搜索 0/1').tabIndex).toBe(-1);
  });
});

describe('CapabilityPanel — 组头三态与名牌勾选（edit 模式）', () => {
  it('组头三态：部分 → indeterminate；点全选 → onChange.tools 并入整组；取消 → 整组移除', async () => {
    const { onChange, rerenderPanel } = await renderPanel({ value: caps(['read_file']) });
    await awaitCatalog();
    const head = () => chip('启用 文件 全类工具') as HTMLInputElement;
    // 部分：未勾 + indeterminate
    expect(head().checked).toBe(false);
    expect(head().indeterminate).toBe(true);
    fireEvent.click(head());
    expect(onChange).toHaveBeenLastCalledWith(caps(['read_file', 'write_file']));

    // 全勾：checked；点取消 → 组内已选项全部移除
    rerenderPanel({ value: caps(['read_file', 'write_file', 'grep']) });
    expect(head().checked).toBe(true);
    expect(head().indeterminate).toBe(false);
    fireEvent.click(head());
    expect(onChange).toHaveBeenLastCalledWith(caps(['grep']));

    // 全不勾：点全选 → 整组并入（已有项在前）
    rerenderPanel({ value: caps(['bash']) });
    expect(head().checked).toBe(false);
    expect(head().indeterminate).toBe(false);
    fireEvent.click(head());
    expect(onChange).toHaveBeenLastCalledWith(caps(['bash', 'read_file', 'write_file']));
  });

  it('名牌勾选 → onChange 单项；取消 → 移除', async () => {
    const { onChange, rerenderPanel } = await renderPanel({ value: caps([], ['mcp-a']) });
    await awaitCatalog();
    const read = chip('读取文件（read_file）') as HTMLInputElement;
    expect(read).not.toBeDisabled();
    expect(read).not.toBeChecked();
    fireEvent.click(read);
    // 只动 tools，mcps / skills 原样带回
    expect(onChange).toHaveBeenLastCalledWith({ tools: ['read_file'], mcps: ['mcp-a'], skills: [] });

    rerenderPanel({ value: caps(['read_file', 'write_file'], ['mcp-a']) });
    expect(chip('读取文件（read_file）')).toBeChecked();
    expect(chip('写入文件（write_file）')).toBeChecked();
    fireEvent.click(chip('读取文件（read_file）'));
    expect(onChange).toHaveBeenLastCalledWith({ tools: ['write_file'], mcps: ['mcp-a'], skills: [] });
  });

  it('伴随：勾「在看板上建任务」→ 同时带上 list_delegation_targets；取消 → 两个一并移除', async () => {
    const { onChange, rerenderPanel } = await renderPanel();
    await awaitCatalog();
    fireEvent.click(tab('任务 0/1'));
    // 只作伴随的工具不单列名牌
    expect(screen.queryByRole('checkbox', { name: /list_delegation_targets/ })).toBeNull();
    fireEvent.click(chip('在看板上建任务（create_task）'));
    expect(onChange).toHaveBeenLastCalledWith(caps(['create_task', 'list_delegation_targets']));

    rerenderPanel({ value: caps(['create_task', 'list_delegation_targets', 'bash']) });
    expect(chip('在看板上建任务（create_task）')).toBeChecked();
    fireEvent.click(chip('在看板上建任务（create_task）'));
    expect(onChange).toHaveBeenLastCalledWith(caps(['bash']));

    // 组头同样按行算：取消 → 宿主与伴随一并移除；全选 → 一并并入
    rerenderPanel({ value: caps(['create_task', 'list_delegation_targets', 'bash']) });
    fireEvent.click(chip('启用 任务 全类工具'));
    expect(onChange).toHaveBeenLastCalledWith(caps(['bash']));
    rerenderPanel({ value: caps(['bash']) });
    fireEvent.click(chip('启用 任务 全类工具'));
    expect(onChange).toHaveBeenLastCalledWith(caps(['bash', 'create_task', 'list_delegation_targets']));
  });

  it('名牌 title 只传「中文名（英文名）· 伴随」，风险由 CapabilityChip 自己追加（R-P8）', async () => {
    await renderPanel();
    await awaitCatalog();
    // 无伴随的名牌：title 缺省 = inputLabel
    expect(chip('读取文件（read_file）').closest('label')?.title).toBe('读取文件（read_file）');
    fireEvent.click(tab('任务 0/1'));
    const label = chip('在看板上建任务（create_task）').closest('label');
    // 风险只出现一次：伴随段由面板拼，风险段由名牌拼
    expect(label?.title).toBe(
      '在看板上建任务（create_task） · 伴随：可派发成员（list_delegation_targets） · 风险：任务板状态变更',
    );
  });
});

describe('CapabilityPanel — 搜索', () => {
  it('搜索：中文命中 → 目录只留命中组且首条为「全部结果」；英文「bash」→ 只剩 Shell；无命中 →「无匹配工具」；命中项可勾选；清空搜索 → 回到之前选中的组', async () => {
    const { onChange } = await renderPanel();
    await awaitCatalog();
    // 先选中任务组：清空搜索后要回到它
    fireEvent.click(tab('任务 0/1'));
    const search = screen.getByRole('searchbox', { name: '搜索工具' });

    // 关键字变了就是新的结果集：目录回到「全部结果」+ 命中的分组（计数 = 已启用 / 总数，value 为空所以是 0）
    fireEvent.change(search, { target: { value: '读取' } });
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(selectedTab()).toHaveAccessibleName('全部结果 0/2');
    expect(tab('文件 0/2')).toBeInTheDocument();
    // 内容区：分组行 = 组头在上、命中名牌在下
    expect(chip('启用 文件 全类工具')).toBeInTheDocument();
    expect(chip('读取文件（read_file）')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: '写入文件（write_file）' })).toBeNull();

    // 英文通道：bash 命中 Shell 组，别的组不出现
    fireEvent.change(search, { target: { value: 'bash' } });
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(selectedTab()).toHaveAccessibleName('全部结果 0/1');
    expect(tab('Shell 0/1')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /^文件/ })).toBeNull();
    // 命中项可勾选
    fireEvent.click(chip('终端命令（bash）'));
    expect(onChange).toHaveBeenLastCalledWith(caps(['bash']));

    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(screen.getByText('无匹配工具')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();

    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getAllByRole('tab')).toHaveLength(4);
    expect(screen.queryByRole('tab', { name: /^全部结果/ })).toBeNull();
    expect(screen.queryByText('无匹配工具')).toBeNull();
    expect(selectedTab()).toHaveAccessibleName('任务 0/1');
    expect(chip('在看板上建任务（create_task）')).toBeInTheDocument();
  });

  it('搜索态点目录某组 = 只看该组命中；组名命中 = 整组；伴随工具中文名命中宿主行', async () => {
    const { onChange } = await renderPanel({ value: caps(['read_file', 'grep']) });
    await awaitCatalog();
    const search = screen.getByRole('searchbox', { name: '搜索工具' });

    // 伴随工具的中文名并入宿主行的搜索字段（不单列一行也能搜到）
    fireEvent.change(search, { target: { value: '可派发成员' } });
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(tab('任务 0/1')).toBeInTheDocument();
    expect(chip('在看板上建任务（create_task）')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /list_delegation_targets/ })).toBeNull();

    // 英文片段 re 命中三组的行（read_file / grep / create_task）；组名都不含 re，所以只留命中行
    // 「全部结果」的计数 = 各命中组整组计数之和（1/2 + 1/1 + 0/1）
    fireEvent.change(search, { target: { value: 're' } });
    expect(screen.getAllByRole('tab')).toHaveLength(4);
    expect(selectedTab()).toHaveAccessibleName('全部结果 2/4');
    expect(tab('文件 1/2')).toBeInTheDocument();
    expect(tab('搜索 1/1')).toBeInTheDocument();
    expect(chip('读取文件（read_file）')).toBeInTheDocument();
    expect(chip('内容搜索（grep）')).toBeInTheDocument();
    expect(chip('在看板上建任务（create_task）')).toBeInTheDocument();
    // 没命中的行不出现（write_file 不含 re；bash 所在组没有命中行）
    expect(screen.queryByRole('checkbox', { name: '写入文件（write_file）' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: '终端命令（bash）' })).toBeNull();

    // 点目录某组 = 只看该组命中
    fireEvent.click(tab('搜索 1/1'));
    expect(tab('搜索 1/1')).toHaveAttribute('aria-selected', 'true');
    expect(tab('全部结果 2/4')).toHaveAttribute('aria-selected', 'false');
    expect(chip('内容搜索（grep）')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: '读取文件（read_file）' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: '在看板上建任务（create_task）' })).toBeNull();
    // 搜索期间仍可勾选（取消已启用项）
    fireEvent.click(chip('内容搜索（grep）'));
    expect(onChange).toHaveBeenLastCalledWith(caps(['read_file']));
    // 点回「全部结果」= 再看全部命中
    fireEvent.click(tab('全部结果 2/4'));
    expect(chip('读取文件（read_file）')).toBeInTheDocument();
    expect(chip('在看板上建任务（create_task）')).toBeInTheDocument();

    // 组名命中 = 整组（「任务」是组名，整组一行都在）
    fireEvent.change(search, { target: { value: '任务' } });
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(tab('任务 0/1')).toBeInTheDocument();
    expect(chip('在看板上建任务（create_task）')).toBeInTheDocument();
  });

  it('搜索不做命中片段高亮', async () => {
    await renderPanel();
    await awaitCatalog();
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索工具' }), { target: { value: '读取' } });
    // 旧面板把命中片段拆成独立的强调 span；新面板结果已过滤（裁定 R16），名牌正文不再拆分
    expect(screen.queryByText('读取')).toBeNull();
    const row = chipRow('读取文件（read_file）');
    const text = within(row).getByText('读取文件');
    expect(text.closest('.text-accent-600')).toBeNull();
    expect(text.childNodes).toHaveLength(1);
    expect(text.firstChild?.nodeType).toBe(Node.TEXT_NODE);
  });

  it('只有空格的搜索词 → 等同未搜索', async () => {
    await renderPanel();
    await awaitCatalog();
    const search = screen.getByRole('searchbox', { name: '搜索工具' });
    fireEvent.change(search, { target: { value: '   ' } });
    expect(search).toHaveValue('   ');
    expect(screen.getAllByRole('tab')).toHaveLength(4);
    expect(screen.queryByRole('tab', { name: /^全部结果/ })).toBeNull();
    expect(selectedTab()).toHaveAccessibleName('文件 0/2');
    expect(chip('写入文件（write_file）')).toBeInTheDocument();
    expect(screen.queryByText('无匹配工具')).toBeNull();
  });
});

describe('CapabilityPanel — 插件分组', () => {
  it("插件分组：目录有「插件P」条目；勾选态由 pluginChecked 决定；组头勾选 → onPluginToggle('plugin:p/*', true)；取消 → ('plugin:p/*', false)；单工具 → 精确名 plugin:p/a；pluginChecked=['plugin:p/a'] → 目录显示「插件P 1/2」", async () => {
    const onPluginToggle = vi.fn();
    const { onChange, rerenderPanel } = await renderPanel({ pluginTools: PLUGIN_TOOLS, pluginChecked: [], onPluginToggle });
    await awaitCatalog();
    // 目录有「插件P」条目（还有「插件Q」）
    expect(tab('插件P 0/2')).toBeInTheDocument();
    expect(tab('插件Q 0/1')).toBeInTheDocument();
    fireEvent.click(tab('插件P 0/2'));
    // 勾选态由 pluginChecked 决定（受控）：空集 → 全不勾
    expect(chip('启用 plugin:p/a')).not.toBeChecked();
    expect(chip('启用 plugin:p/b')).not.toBeChecked();
    const head = () => chip('启用插件 插件P 全部工具') as HTMLInputElement;
    expect(head().checked).toBe(false);
    expect(head().indeterminate).toBe(false);

    // 组头勾选 → 组模式串 true
    fireEvent.click(head());
    expect(onPluginToggle).toHaveBeenLastCalledWith('plugin:p/*', true);

    // 部分勾选 → 目录显示「插件P 1/2」、组头 indeterminate
    rerenderPanel({ pluginChecked: ['plugin:p/a'] });
    expect(screen.getByRole('tab', { name: '插件P 1/2' })).toBeInTheDocument();
    expect(chip('启用 plugin:p/a')).toBeChecked();
    expect(chip('启用 plugin:p/b')).not.toBeChecked();
    expect(head().indeterminate).toBe(true);
    expect(head().checked).toBe(false);

    // 单工具 → 精确名（取消已勾的 a、勾上未勾的 b）
    fireEvent.click(chip('启用 plugin:p/a'));
    expect(onPluginToggle).toHaveBeenLastCalledWith('plugin:p/a', false);
    fireEvent.click(chip('启用 plugin:p/b'));
    expect(onPluginToggle).toHaveBeenLastCalledWith('plugin:p/b', true);

    // 全勾 → 组头 checked；取消 → 组模式串 false
    rerenderPanel({ pluginChecked: ['plugin:p/a', 'plugin:p/b'] });
    expect(head().checked).toBe(true);
    expect(head().indeterminate).toBe(false);
    fireEvent.click(head());
    expect(onPluginToggle).toHaveBeenLastCalledWith('plugin:p/*', false);

    // 另一个插件的组头是各自的组模式串（先在目录里选中它，内容区才渲染它的组头）
    fireEvent.click(tab('插件Q 0/1'));
    fireEvent.click(chip('启用插件 插件Q 全部工具'));
    expect(onPluginToggle).toHaveBeenLastCalledWith('plugin:q/*', true);

    // 插件勾选只经 onPluginToggle，不走 onChange
    expect(onChange).not.toHaveBeenCalled();
  });

  it('搜索命中插件工具短名与描述（裁定 R-P13）', async () => {
    await renderPanel({ pluginTools: PLUGIN_TOOLS, pluginChecked: [] });
    await awaitCatalog();
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索工具' }), { target: { value: '工具C' } });
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(tab('插件Q 0/1')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /^插件P/ })).toBeNull();
    expect(chip('启用 plugin:q/c')).toBeInTheDocument();
    // 插件名牌：title = 短名（全名），说明条显示 description
    expect(chip('启用 plugin:q/c').closest('label')?.title).toBe('c（plugin:q/c）');
    expect(strip()).toHaveTextContent('工具C');
  });
});

describe('CapabilityPanel — 快速填充', () => {
  it('快速填充（quickFill）：「全部」→ 目录全集；「清空」→ []；「标准」→ defaultOn 集；命中档 aria-pressed=true；未识别引用与 plugin: 引用保留', async () => {
    const { onChange, rerenderPanel } = await renderPanel({ quickFill: true });
    const standard = await screen.findByRole('button', { name: '标准 · 3 个' });
    const all = screen.getByRole('button', { name: '全部 · 6 个' });
    const clear = screen.getByRole('button', { name: '清空' });
    // value 为空 → 「清空」命中
    expect(clear).toHaveAttribute('aria-pressed', 'true');
    expect(standard).toHaveAttribute('aria-pressed', 'false');
    expect(all).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(all);
    expect(onChange).toHaveBeenLastCalledWith(caps(ALL_TOOLS));
    rerenderPanel({ value: caps(ALL_TOOLS) });
    expect(all).toHaveAttribute('aria-pressed', 'true');
    expect(clear).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(standard);
    expect(onChange).toHaveBeenLastCalledWith(caps(SAFE_MINIMUM));
    rerenderPanel({ value: caps(SAFE_MINIMUM) });
    expect(standard).toHaveAttribute('aria-pressed', 'true');
    expect(all).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(clear);
    expect(onChange).toHaveBeenLastCalledWith(caps([]));
    // 不等于任何一档 → 三档都不高亮
    rerenderPanel({ value: caps(['bash']) });
    for (const btn of [standard, all, clear]) {
      expect(btn).toHaveAttribute('aria-pressed', 'false');
    }

    // 未识别引用与 plugin: 引用保留：快速填充只替换目录内的内置工具部分（保留项在前，保持原序）
    rerenderPanel({ value: caps(['legacy_x', 'plugin:p/a']) });
    fireEvent.click(standard);
    expect(onChange).toHaveBeenLastCalledWith(caps(['legacy_x', 'plugin:p/a', ...SAFE_MINIMUM]));
    rerenderPanel({ value: caps(['legacy_x', 'plugin:p/a', 'bash']) });
    fireEvent.click(clear);
    expect(onChange).toHaveBeenLastCalledWith(caps(['legacy_x', 'plugin:p/a']));
  });

  it('quickFill 未传或 mode=readonly → 三个按钮都不渲染', async () => {
    const first = await renderPanel();
    await awaitCatalog();
    expect(screen.queryByRole('button', { name: /^标准/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^全部/ })).toBeNull();
    expect(screen.queryByRole('button', { name: '清空' })).toBeNull();
    first.unmount();

    await renderPanel({ quickFill: true, mode: 'readonly' });
    await awaitCatalog();
    expect(screen.queryByRole('button', { name: /^标准/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^全部/ })).toBeNull();
    expect(screen.queryByRole('button', { name: '清空' })).toBeNull();
  });
});

/** 失败文案 =「工具目录加载失败：」+ 错误信息（模板取自计划「文案（逐字）」，全角冒号后不另加空格，同旧面板与全仓 `失败：${message}` 惯例） */
const CATALOG_FAILURE = /^工具目录加载失败：\s*boom$/;

describe('CapabilityPanel — 未识别引用与目录状态', () => {
  it('未识别引用提示：value.tools 含 legacy_x → 「另有 1 个未识别的工具引用（保存时保留原样）」且 title 含 legacy_x', async () => {
    await renderPanel({ value: caps(['read_file', 'legacy_x']) });
    await awaitCatalog();
    const hint = screen.getByTestId('unrecognized-tools');
    expect(hint).toHaveTextContent('另有 1 个未识别的工具引用（保存时保留原样）');
    expect(hint.title).toContain('legacy_x');
    // 未识别的名字不渲染名牌
    expect(screen.queryByRole('checkbox', { name: /legacy_x/ })).toBeNull();
    // 放在目录列末尾：排在目录滚动区之后
    const list = screen.getByRole('tablist', { name: '工具分组' });
    expect(list.compareDocumentPosition(hint) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(list.parentElement).toBe(hint.parentElement);
  });

  it('多个未识别：计数与 title 列全；plugin: 引用与伴随工具不算未识别', async () => {
    const { rerenderPanel } = await renderPanel({ value: caps(['legacy_x', 'legacy_y']) });
    await awaitCatalog();
    const hint = screen.getByTestId('unrecognized-tools');
    expect(hint).toHaveTextContent('另有 2 个未识别的工具引用（保存时保留原样）');
    expect(hint.title).toContain('legacy_x');
    expect(hint.title).toContain('legacy_y');

    rerenderPanel({ value: caps(['plugin:p/a', 'create_task', 'list_delegation_targets', 'read_file']) });
    expect(screen.queryByTestId('unrecognized-tools')).toBeNull();
  });

  it('目录加载中 →「工具目录加载中…」；加载失败 →「工具目录加载失败： boom」且不崩；加载中「标准」「全部」disabled', async () => {
    // 目录永不 resolve：fresh module + 挂起的 getCatalog
    mockGetCatalog.mockReturnValue(new Promise(() => {}));
    const loading = await renderPanel({ quickFill: true });
    const loadingText = screen.getByText('工具目录加载中…');
    // 加载 ≠ 错误：三级文字色，不得共用错误色
    expect(loadingText).toHaveClass('text-tertiary');
    expect(loadingText).not.toHaveClass('text-status-error');
    // 目录还没有内置分组，也没有名牌
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
    expect(screen.queryByRole('checkbox')).toBeNull();
    // 目录数据驱动的两档不可用；「清空」不依赖目录，可用
    expect(screen.getByRole('button', { name: /^标准/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^全部/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: '清空' })).not.toBeDisabled();
    // 加载中无从判定未识别，不误报
    expect(screen.queryByTestId('unrecognized-tools')).toBeNull();
    loading.unmount();

    // 加载失败：错误文案（text-status-error）、加载态消失、渲染树不炸
    vi.resetModules();
    mockGetCatalog.mockRejectedValue(new Error('boom'));
    await renderPanel();
    const err = await screen.findByText(CATALOG_FAILURE);
    expect(err).toHaveClass('text-status-error');
    expect(err).not.toHaveClass('text-tertiary');
    expect(screen.queryByText('工具目录加载中…')).toBeNull();
    expect(screen.getByTestId('capability-panel')).toBeInTheDocument();
    expect(screen.getByText('派发、追问、交回结果、提问、报告失败由平台按角色自动提供，无需配置。')).toBeInTheDocument();
  });

  it('目录加载失败：插件分组照常显示（裁定 R-P14）', async () => {
    mockGetCatalog.mockRejectedValue(new Error('boom'));
    const onPluginToggle = vi.fn();
    await renderPanel({ pluginTools: PLUGIN_TOOLS, pluginChecked: [], onPluginToggle });
    const err = await screen.findByText(CATALOG_FAILURE);
    expect(err).toHaveClass('text-status-error');
    expect(screen.queryByRole('tab', { name: /^文件/ })).toBeNull();
    expect(screen.queryByText('工具目录加载中…')).toBeNull();
    // 插件分组不依赖目录：照常可进、可勾
    fireEvent.click(screen.getByRole('tab', { name: '插件P 0/2' }));
    fireEvent.click(chip('启用 plugin:p/a'));
    expect(onPluginToggle).toHaveBeenCalledWith('plugin:p/a', true);
  });

  it('目录加载失败：已有 value 不丢（再次渲染同名牌不可见，调用方保存时仍用原 value）', async () => {
    mockGetCatalog.mockRejectedValue(new Error('boom'));
    const value = caps(['read_file', 'write_file'], ['mcp-a']);
    const { onChange, rerenderPanel } = await renderPanel({ value });
    await screen.findByText(CATALOG_FAILURE);
    expect(screen.queryByRole('checkbox', { name: '读取文件（read_file）' })).toBeNull();
    rerenderPanel({ value });
    expect(screen.queryByRole('checkbox', { name: '读取文件（read_file）' })).toBeNull();
    // 页签计数按 value 算（不依赖目录）：已有的 2 个内置工具仍计入
    expect(within(screen.getByRole('radio', { name: /^工具/ })).getByText('2')).toBeInTheDocument();
    // 面板没有替调用方改值：onChange 零调用、传入的 value 对象原样
    expect(onChange).not.toHaveBeenCalled();
    expect(value).toEqual(caps(['read_file', 'write_file'], ['mcp-a']));
  });
});

describe('CapabilityPanel — 说明条', () => {
  it('说明条：默认显示本组第一个已启用名牌（含英文名与说明）；pointerenter 另一名牌 → 切换；pointerleave → 保持；切换分组 → 重置；伴随行与风险行按需出现', async () => {
    await renderPanel({ value: caps(['write_file']) });
    await awaitCatalog();
    // 本组第一个已启用 = 写入文件（第二行），不是第一行
    expect(within(strip()).getByText('写入文件')).toBeInTheDocument();
    expect(within(strip()).getByText('write_file')).toBeInTheDocument();
    expect(within(strip()).getByText('写文件')).toBeInTheDocument();

    fireEvent.pointerEnter(chipRow('读取文件（read_file）'));
    expect(within(strip()).getByText('读取文件')).toBeInTheDocument();
    expect(within(strip()).getByText('read_file')).toBeInTheDocument();
    expect(within(strip()).getByText('读文件')).toBeInTheDocument();
    // 移开后保持不闪
    fireEvent.pointerLeave(chipRow('读取文件（read_file）'));
    expect(within(strip()).getByText('读取文件')).toBeInTheDocument();
    expect(within(strip()).queryByText('写入文件')).toBeNull();
    // 伴随行与风险行按需出现：读取文件两样都没有 → 两行不出
    expect(within(strip()).queryByText(/风险：/)).toBeNull();
    expect(within(strip()).queryByText(/伴随：/)).toBeNull();

    // 键盘聚焦同样切换
    fireEvent.focus(chip('写入文件（write_file）'));
    expect(within(strip()).getByText('写入文件')).toBeInTheDocument();

    // 切换分组 → 重置为该组默认（本组没有已启用 → 第一行）
    fireEvent.click(tab('搜索 0/1'));
    expect(within(strip()).getByText('内容搜索')).toBeInTheDocument();
    expect(within(strip()).getByText('grep')).toBeInTheDocument();
    expect(within(strip()).getByText('搜索')).toBeInTheDocument();
    expect(within(strip()).queryByText('写入文件')).toBeNull();

    // 在看板上建任务：风险行 + 伴随行按需出现
    fireEvent.click(tab('任务 0/1'));
    expect(within(strip()).getByText('建任务')).toBeInTheDocument();
    expect(within(strip()).getByText('风险：任务板状态变更')).toBeInTheDocument();
    expect(within(strip()).getByText(/伴随：/)).toHaveTextContent(
      '伴随：可派发成员（list_delegation_targets）——建任务时要能列出可指派的对象',
    );
  });

  it('换说明即换 <p> 节点（key = slug）：悬停另一条说明后 <p> 不是同一个 DOM 节点（key 重挂——滚动位置因此不带走；jsdom 不算布局，scrollTop 归零由真机复核）', async () => {
    // 评审 Minor-5：悬停换名牌 / 切分组前后 <p> 若是同一个 DOM 节点，说明 A 的滚动位置会带到说明 B
    await renderPanel();
    await awaitCatalog();
    fireEvent.pointerEnter(chipRow('读取文件（read_file）'));
    const first = strip().querySelector('p');
    expect(first).not.toBeNull();
    fireEvent.pointerEnter(chipRow('写入文件（write_file）'));
    // key 换了 → React 重挂 <p> → 不是同一个节点（scrollTop 归零）
    expect(strip().querySelector('p')).not.toBe(first);
  });

  it('说明条的悬停目标是生成盒子的元素（不是 display: contents），且经真实事件路径也能切换', async () => {
    await renderPanel({ value: caps(['write_file']) });
    await awaitCatalog();
    /** 内容区里每个名牌的包裹层（悬停 / 聚焦监听挂在它上面）：真实盒子、名牌区的直接子项、只包这一个名牌 */
    const chipWrappers = (): Array<HTMLElement | null> =>
      within(screen.getByRole('tabpanel'))
        .getAllByRole('checkbox')
        .filter((cb) => cb.closest('label')?.classList.contains('chip'))
        .map((cb) => cb.closest('label')?.parentElement ?? null);
    const expectRealWrappers = (): void => {
      const wrappers = chipWrappers();
      expect(wrappers.length).toBeGreaterThan(0);
      for (const wrapper of wrappers) {
        // display: contents 不生成盒子——悬停目标必须是个真实元素
        expect(wrapper).not.toBeNull();
        expect(wrapper).not.toHaveClass('contents');
        expect(wrapper).toHaveClass('flex');
        // 包裹层是名牌区的 flex 项，几何由唯一的名牌子节点决定
        expect(wrapper?.parentElement).toHaveClass('flex-wrap');
        expect(wrapper?.children).toHaveLength(1);
      }
      // 内容区里任何地方都不允许出现无盒子的 display: contents
      expect(screen.getByRole('tabpanel').querySelectorAll('.contents')).toHaveLength(0);
    };
    expectRealWrappers();

    // 真实事件路径：命中测试命中的是名牌里的文本节点，事件冒泡上去由 React 合成 enter / leave
    const readLabel = chip('读取文件（read_file）').closest('label');
    const writeLabel = chip('写入文件（write_file）').closest('label');
    const readText = within(readLabel as HTMLElement).getByText('读取文件');
    const writeText = within(writeLabel as HTMLElement).getByText('写入文件');
    // 指针从窗口外移入：目标上的 pointerover（无 relatedTarget）
    fireEvent.pointerOver(readText, { relatedTarget: null });
    expect(within(strip()).getByText('读取文件')).toBeInTheDocument();
    // 从一个名牌移到另一个：旧目标上的 pointerout（relatedTarget = 新目标）驱动切换
    fireEvent.pointerOut(readText, { relatedTarget: writeText });
    expect(within(strip()).getByText('写入文件')).toBeInTheDocument();
    expect(within(strip()).queryByText('读取文件')).toBeNull();

    // 搜索态的名牌是另一批包裹层，同样是有盒子的元素
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索工具' }), { target: { value: '文件' } });
    expectRealWrappers();
  });
});

describe('CapabilityPanel — 布局契约与说明行', () => {
  it('底部说明行逐字', async () => {
    await renderPanel();
    expect(
      screen.getByText('派发、追问、交回结果、提问、报告失败由平台按角色自动提供，无需配置。'),
    ).toBeInTheDocument();
  });

  it('搜索框键盘焦点环（与名牌同一个 FOCUS_RING_CLASSES；jsdom 算不了 :focus-visible，这里只锁类名）', async () => {
    await renderPanel();
    const search = await screen.findByRole('searchbox', { name: '搜索工具' });
    // 输入框自己 focus:outline-none（否则双环），焦点环画在外框上——
    // 键盘 Tab 到搜索框时看得见焦点在哪（与名牌 R-P9 同一规格：2px 实线 focus 色、外偏 2px）
    expect(search).toHaveClass('focus:outline-none');
    expect(search.parentElement).toHaveClass(
      'has-[:focus-visible]:outline',
      'has-[:focus-visible]:outline-2',
      'has-[:focus-visible]:outline-focus',
      'has-[:focus-visible]:outline-offset-2',
    );
  });

  it('面板根节点与滚动区类名契约（预览定值；jsdom 算不了布局，只能锁类名）', async () => {
    await renderPanel();
    await awaitCatalog();
    // 面板：basis 628、随两栏网格的行高生长（grow——grow-0 会让它停在 628、与左栏底边不齐，见「两栏等高」用例）、
    // min-height 0、内边距 12、圆角 8、border-subtle、bg-canvas（能否在矮窗口里收缩见下一条用例）
    const root = screen.getByTestId('capability-panel');
    for (const cls of ['flex', 'min-h-0', 'grow', 'basis-[628px]', 'flex-col', 'gap-2.5', 'rounded-lg', 'border', 'border-subtle', 'bg-canvas', 'p-3']) {
      expect(root).toHaveClass(cls);
    }
    // 目录宽 280（2026-12-03 用户裁定：148 扣掉图标 / 徽标 / 计数后只剩约 29px，「Codegraph 代码图谱」这类插件分组名放不下）；
    // 右栏的滚动区由面板自带：目录 min-h-0 overflow-y-auto，名牌区 min-h-10 max-h-max flex-1 overflow-y-auto（有名牌时保底一行），说明条不在滚动容器里
    const list = screen.getByRole('tablist', { name: '工具分组' });
    const grid = list.parentElement?.parentElement;
    expect(grid).toHaveClass('grid', 'min-h-0', 'flex-1', 'grid-cols-[280px_minmax(0,1fr)]', 'gap-3');
    expect(grid).not.toHaveClass('grid-cols-[148px_minmax(0,1fr)]');
    expect(list).toHaveClass('min-h-0', 'overflow-y-auto');
    expect(screen.getByRole('tabpanel')).toHaveClass('min-h-0');
    const chipScroll = chip('读取文件（read_file）').closest('.overflow-y-auto');
    expect(chipScroll).toHaveClass('min-h-10', 'max-h-max', 'flex-1', 'overflow-y-auto');
    expect(chipScroll).not.toBe(list);
    expect(chipScroll?.contains(list)).toBe(false);
    // 名牌区：四周 6px（「+」徽标外凸 6px、焦点环外占 4px）
    expect(chipScroll?.firstElementChild).toHaveClass('flex-wrap', 'gap-1.5', 'p-1.5');
    // 说明条：原锁的意图是「说明条常驻、不跟着芯片滚」——这一点仍然成立；2026-12-08 改的是「放不下时怎么办」：
    // 改为可收缩的纵向 flex 容器（flex min-h-0 flex-col），放不下时收进可用高度、只有说明正文内滚，不再溢出压住页脚。
    // closest 从说明条自身起向上找（评审 Important-2）：「不在任何滚动容器里（含自身）」这条原锁要保留——
    // 给 tabpanel / 名牌区外层加 overflow-y-auto 的顺手错误修法，新断言全绿、它红
    expect(strip().closest('.overflow-y-auto')).toBeNull();
    expect(chipScroll?.contains(strip())).toBe(false);
    expect(strip()).not.toHaveClass('overflow-y-auto');
    expect(strip()).toHaveClass('flex', 'min-h-0', 'flex-col');
    expect(strip()).not.toHaveClass('shrink-0');
    // 搜索框高 30
    expect(screen.getByRole('searchbox', { name: '搜索工具' }).parentElement).toHaveClass('h-[30px]', 'bg-surface-2', 'rounded-md');
  });

  it('说明条内部收缩契约（2026-12-08 修复：放不下时收进可用高度、只有说明正文内滚）——标题 / 风险 / 附加行 shrink-0 常驻', async () => {
    // 布局行为由 2026-12-08 的最小复现探针（真 Chromium，九种情形 + 面板 760/420 两档）与随后的真机验收复核，
    // jsdom 只锁类名契约
    await renderPanel();
    await awaitCatalog();
    // 任务组：说明条四个子节点齐全（标题行 + 说明正文 + 风险行 + 附加行〔伴随〕）
    fireEvent.click(tab('任务 0/1'));
    const panel = strip();
    // 标题行（图标 + 名称 + 标识）、风险行、附加行都不收缩——放不下时被卷进滚动区的只有说明正文
    expect(within(panel).getByText('在看板上建任务').parentElement).toHaveClass('shrink-0');
    expect(within(panel).getByText('风险：任务板状态变更')).toHaveClass('shrink-0');
    expect(within(panel).getByText(/伴随：/)).toHaveClass('shrink-0');
    // 说明正文是整个面板里唯一新增的内滚区：min-h-0 让它可以被压短，overflow-y-auto 承接放不下的部分
    const desc = within(panel).getByText('建任务').closest('p');
    expect(desc).toHaveClass('min-h-0', 'overflow-y-auto');
    // 负向锁（评审 Important-1，回归守卫）：说明正文自己 shrink-0 / flex-none 会拒绝让位，
    // 风险行被推出条外、回到压页脚的状态——改前代码上就是绿的，有牙与否靠变异验证证明
    expect(desc).not.toHaveClass('shrink-0');
    expect(desc).not.toHaveClass('flex-none');
    // 说明条根节点不内滚——「⚠ 风险」行是刻意常驻的安全提示，整条内滚会把它卷出可视区
    expect(panel).not.toHaveClass('overflow-y-auto');
  });

  it('description 为空 → 说明条里没有滚动容器（说明正文不渲染，唯一新增的内滚区随它消失；条自身也不是滚动容器）', async () => {
    // 布局行为由 2026-12-08 的最小复现探针（真 Chromium，九种情形 + 面板 760/420 两档）与随后的真机验收复核，
    // jsdom 只锁类名契约。querySelector 不匹配元素自身（评审 Minor-4）——「根节点带 overflow-y-auto」的变体
    // 由下一条断言兜住；「被放进某个滚动容器」的形态由两条改写锁的 closest 断言兜住
    mockResources([resource('mcp', 'custom', 'github', 'GitHub')], []);
    await renderPanel();
    await awaitCatalog();
    fireEvent.click(tabRadio(/^MCP/));
    await screen.findByRole('checkbox', { name: 'GitHub（github）' });
    expect(strip()).toBeInTheDocument();
    expect(strip()).not.toHaveClass('overflow-y-auto');
    expect(strip().querySelector('.overflow-y-auto')).toBeNull();
  });

  it('只读态组内 0 启用：提示行的滚动区 min-h-0、不带 min-h-10（提示 <p> 高 32px，保底一行会让该状态比改前高 8px）', async () => {
    // 修订一的负向面（回归守卫）：改前代码上就是绿的——三处滚动区在有名牌时才有 min-h-10，提示行不在其列
    await renderPanel({ mode: 'readonly', value: caps(['bash']) });
    await awaitCatalog();
    fireEvent.click(tab('文件 0/2'));
    const hintScroll = screen.getByText(READONLY_EMPTY).closest('.overflow-y-auto');
    expect(hintScroll).toHaveClass('min-h-0', 'max-h-max', 'flex-1', 'overflow-y-auto');
    expect(hintScroll).not.toHaveClass('min-h-10');
  });

  it('短窗口可收缩：面板根节点 flex: 1 1 628px（shrink，非 shrink-0），内层网格行受面板高度约束（裁定 R-P15 / R-P16）', async () => {
    await renderPanel();
    await awaitCatalog();
    // 面板随可用高度收缩：右栏容器被 Dialog 的 max-height + overflow-hidden 限死，shrink-0 会让 628px 的面板
    // 溢出右栏、底部（说明条 / 页脚说明行）被裁掉。toHaveClass 按 class 记号精确匹配——shrink 不会被 shrink-0 蒙混
    const root = screen.getByTestId('capability-panel');
    expect(root).toHaveClass('min-h-0', 'shrink', 'basis-[628px]');
    expect(root).not.toHaveClass('shrink-0');

    // 内层网格（目录 | 内容）的行显式有界（R-P16，冗余保险：两个网格项都带 min-h-0 时 Chromium 实测隐式 auto 行
    // 同样被钳在容器高度；显式写上是为了日后哪个网格项丢了 min-h-0 时，行不会按内容撑高、溢出被 Dialog body 裁掉）
    const list = screen.getByRole('tablist', { name: '工具分组' });
    const grid = list.parentElement?.parentElement;
    expect(grid).toHaveClass('grid-rows-[minmax(0,1fr)]');
    expect(grid).not.toBeNull();
    // 行有界之后，真正滚动的是目录（min-h-0 overflow-y-auto）与名牌区（min-h-10 max-h-max flex-1 overflow-y-auto），且都挂在这条有界的行里
    expect(list).toHaveClass('min-h-0', 'overflow-y-auto');
    const chipScroll = chip('读取文件（read_file）').closest('.overflow-y-auto');
    expect(chipScroll).toHaveClass('min-h-10', 'max-h-max', 'flex-1', 'overflow-y-auto');
    expect(chipScroll).not.toBe(list);
    expect(grid?.contains(list)).toBe(true);
    expect(grid?.contains(chipScroll ?? null)).toBe(true);
    // 搜索态的名牌区是另一个滚动容器，同样挂在有界的行里
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索工具' }), { target: { value: '文件' } });
    const searchChipScroll = chip('读取文件（read_file）').closest('.overflow-y-auto');
    expect(searchChipScroll).toHaveClass('min-h-10', 'max-h-max', 'flex-1', 'overflow-y-auto');
    expect(searchChipScroll).not.toBe(list);
    expect(grid?.contains(searchChipScroll ?? null)).toBe(true);
  });

  it('两栏等高：面板 grow 跟随两栏网格的行高（grow-0 会让面板停在 628，左栏更高时底边差 = 行高 − 628）', async () => {
    await renderPanel();
    await awaitCatalog();
    // 2026-12-03 真机实录：配置预置弹窗的左栏被长描述撑到 743px，面板 grow-0 停在 628 → 底边差 115px。
    // 两栏网格的行高取两栏中较高者；面板是右栏唯一的纵向 flex 项，grow 才会填满行高；矮窗口仍靠 shrink 收缩
    //（上一条用例）。jsdom 算不了布局，这里只能锁类名——toHaveClass 按 class 记号精确匹配，grow-0 冒充不了 grow。
    const root = screen.getByTestId('capability-panel');
    expect(root).toHaveClass('grow', 'shrink', 'basis-[628px]', 'min-h-0');
    expect(root).not.toHaveClass('grow-0');
    expect(root).not.toHaveClass('shrink-0');
  });

  it('分组行间距按预览定值（裁定 R-P20 更正）：组头到名牌 12px（gap-3）、组间 12px；名牌之间仍 6px', async () => {
    mockResources(
      [resource('mcp', 'custom', 'github', 'GitHub'), resource('mcp', 'builtin', 'figma', 'Figma')],
      [],
    );
    await renderPanel();
    await awaitCatalog();
    /**
     * 分组行容器 = 组头所在的那个元素（里面是「组头 + 名牌区」，名牌区是组头的下一个兄弟）；
     * 连同名牌区与外层的组列表一起取。
     */
    const rowParts = (head: string): { row: HTMLElement; chips: HTMLElement | null; stack: HTMLElement | null } => {
      const headElement = headOf(head);
      const row = headElement.parentElement;
      if (!row) throw new Error(`未找到组头「${head}」所在的分组行`);
      return {
        row,
        chips: headElement.nextElementSibling as HTMLElement | null,
        stack: row.parentElement,
      };
    };
    // 工具页签搜索态的分组行（规格 §3.2.4 / 裁定 R-P20：组头到名牌 12px、组间 12px）
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索工具' }), { target: { value: 're' } });
    const tools = rowParts('启用 文件 全类工具');
    expect(within(tools.row).getByRole('checkbox', { name: '读取文件（read_file）' })).toBeInTheDocument();
    expect(tools.row).toHaveClass('flex-col', 'gap-3');
    expect(tools.row).not.toHaveClass('gap-1.5');
    expect(tools.stack).toHaveClass('flex-col', 'gap-3');
    expect(tools.chips).toHaveClass('flex-wrap', 'gap-1.5');
    // MCP / 技能页签的分组行是同一个组件，同一组定值
    fireEvent.click(tabRadio(/^MCP/));
    await screen.findByRole('checkbox', { name: 'GitHub（github）' });
    const mcp = rowParts('启用 自定义 全部 MCP');
    expect(within(mcp.row).getByRole('checkbox', { name: 'GitHub（github）' })).toBeInTheDocument();
    expect(mcp.row).toHaveClass('flex-col', 'gap-3');
    expect(mcp.row).not.toHaveClass('gap-1.5');
    expect(mcp.stack).toHaveClass('flex-col', 'gap-3');
    expect(mcp.chips).toHaveClass('flex-wrap', 'gap-1.5');
  });
});

describe('CapabilityPanel — MCP 页签', () => {
  it('MCP 页签：候选按来源分组（自定义 / 系统预置 / 插件 / 网络资源），组头有三态全选框，名牌 = name，勾选 → onChange.mcps 加入；取消 → 移除', async () => {
    mockResources(
      [
        // 候选顺序故意打乱：分组顺序固定为 自定义 → 系统预置 → 插件 → 网络资源，组内保持候选顺序
        resource('mcp', 'marketplace', 'github', 'GitHub', { description: '代码托管平台' }),
        resource('mcp', 'custom', 'db-query', '序列数据库查询'),
        resource('mcp', 'builtin', 'figma', 'Figma'),
        resource('mcp', 'smithery', 'notion', 'Notion'),
        resource('mcp', 'custom', 'filesystem', 'Filesystem'),
        resource('mcp', 'hub', 'gitlab', 'GitLab'),
        resource('mcp', 'plugin', 'playwright', 'Playwright', { removable: false }),
      ],
      [],
    );
    const { onChange, rerenderPanel } = await renderPanel({ value: caps(['read_file'], ['figma']) });
    await awaitCatalog();
    fireEvent.click(tabRadio(/^MCP/));
    await screen.findByRole('checkbox', { name: 'GitHub（github）' });
    const panel = screen.getByRole('tabpanel');
    // DOM 顺序 = 组头 + 该组名牌；marketplace / smithery / hub 合并进「网络资源」
    expect(within(panel).getAllByRole('checkbox').map((el) => el.getAttribute('aria-label'))).toEqual([
      '启用 自定义 全部 MCP',
      '序列数据库查询（db-query）',
      'Filesystem（filesystem）',
      '启用 系统预置 全部 MCP',
      'Figma（figma）',
      '启用 插件 全部 MCP',
      'Playwright（playwright）',
      '启用 网络资源 全部 MCP',
      'GitHub（github）',
      'Notion（notion）',
      'GitLab（gitlab）',
    ]);
    // 组名与来源图标（规格 §3.2.3：自定义 Wrench / 系统预置 Package / 插件 Puzzle / 网络资源 ExternalLink）
    const iconOf = (head: string): HTMLElement => {
      const icon = chip(head).closest('label')?.nextElementSibling as HTMLElement | null;
      if (!icon) throw new Error(`未找到组头「${head}」的图标`);
      return icon;
    };
    expect(within(headOf('启用 自定义 全部 MCP')).getByText('自定义')).toBeInTheDocument();
    expect(within(headOf('启用 系统预置 全部 MCP')).getByText('系统预置')).toBeInTheDocument();
    expect(within(headOf('启用 插件 全部 MCP')).getByText('插件')).toBeInTheDocument();
    expect(within(headOf('启用 网络资源 全部 MCP')).getByText('网络资源')).toBeInTheDocument();
    expect(iconOf('启用 自定义 全部 MCP')).toHaveClass('lucide-wrench');
    expect(iconOf('启用 系统预置 全部 MCP')).toHaveClass('lucide-package');
    expect(iconOf('启用 插件 全部 MCP')).toHaveClass('lucide-puzzle');
    expect(iconOf('启用 网络资源 全部 MCP')).toHaveClass('lucide-external-link');
    // 组头计数 = 已启用 / 总数
    expect(within(headOf('启用 系统预置 全部 MCP')).getByText('1/1')).toBeInTheDocument();
    expect(within(headOf('启用 网络资源 全部 MCP')).getByText('0/3')).toBeInTheDocument();
    // 名牌 = name；title =「名称（slug）」
    expect(chipLabel('序列数据库查询（db-query）')).toHaveTextContent(/^序列数据库查询$/);
    expect(chipLabel('序列数据库查询（db-query）').title).toBe('序列数据库查询（db-query）');

    // 组头三态：未勾 → 点全选 = 整组并入（已有项在前，组内按候选顺序）
    const network = () => chip('启用 网络资源 全部 MCP') as HTMLInputElement;
    expect(network().checked).toBe(false);
    expect(network().indeterminate).toBe(false);
    fireEvent.click(network());
    expect(onChange).toHaveBeenLastCalledWith({ tools: ['read_file'], mcps: ['figma', 'github', 'notion', 'gitlab'], skills: [] });

    // 部分 → indeterminate；取消已勾的名牌 → 移除；勾选未勾的名牌 → 加入
    rerenderPanel({ value: caps(['read_file'], ['figma', 'github']) });
    expect(network().checked).toBe(false);
    expect(network().indeterminate).toBe(true);
    expect(within(headOf('启用 网络资源 全部 MCP')).getByText('1/3')).toBeInTheDocument();
    expect(chip('GitHub（github）')).toBeChecked();
    fireEvent.click(chip('GitHub（github）'));
    expect(onChange).toHaveBeenLastCalledWith({ tools: ['read_file'], mcps: ['figma'], skills: [] });
    fireEvent.click(chip('Notion（notion）'));
    expect(onChange).toHaveBeenLastCalledWith({ tools: ['read_file'], mcps: ['figma', 'github', 'notion'], skills: [] });

    // 全勾 → checked；点取消 → 整组移除
    rerenderPanel({ value: caps(['read_file'], ['figma', 'github', 'notion', 'gitlab']) });
    expect(network().checked).toBe(true);
    expect(network().indeterminate).toBe(false);
    fireEvent.click(network());
    expect(onChange).toHaveBeenLastCalledWith({ tools: ['read_file'], mcps: ['figma'], skills: [] });
    // 页签计数 = 已选数
    expect(within(tabRadio(/^MCP/)).getByText('4')).toBeInTheDocument();
  });

  it('MCP 页签：未安装（installed=false）不展示；pluginDisabled 不展示；resource.list 收到 workspaceId', async () => {
    mockResources(
      [
        resource('mcp', 'custom', 'a', '甲'),
        resource('mcp', 'marketplace', 'remote', 'remote', { installed: false, installable: true, removable: false }),
        resource('mcp', 'plugin', 'cgx', 'cgx', { pluginDisabled: true, removable: false }),
      ],
      [resource('skill', 'plugin', 'cg-usage', 'cg-usage', { pluginDisabled: true, removable: false })],
    );
    await renderPanel({ workspaceId: 'ws1' });
    await awaitCatalog();
    // 两类候选都在挂载时按 workspaceId 拉取（plugin 源行按 ws 启停标注后才判过滤）
    expect(mockResourceList).toHaveBeenCalledWith({ type: 'mcp', workspaceId: 'ws1' });
    expect(mockResourceList).toHaveBeenCalledWith({ type: 'skill', workspaceId: 'ws1' });
    fireEvent.click(tabRadio(/^MCP/));
    await screen.findByRole('checkbox', { name: '甲（a）' });
    expect(screen.queryByRole('checkbox', { name: /remote|cgx/ })).toBeNull();
    expect(screen.queryByText('remote')).toBeNull();
    expect(screen.queryByText('cgx')).toBeNull();
    // 技能候选只有停用插件的一行 → 过滤后为空 → 空态，不残留停用行
    fireEvent.click(tabRadio(/^技能/));
    expect(await screen.findByText(SKILL_EMPTY)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByText('cg-usage')).toBeNull();
  });

  it('空态文案逐字：MCP →「尚未注册任何 MCP（去 Marketplace → + 添加 MCP）」；技能 →「尚未安装任何技能」；未安装项全被过滤后同样落空态', async () => {
    mockResources(
      [resource('mcp', 'marketplace', 'remote', 'remote', { installed: false, installable: true, removable: false })],
      [],
    );
    await renderPanel();
    await awaitCatalog();
    fireEvent.click(tabRadio(/^MCP/));
    // 未安装的条目不展示：候选为空 → 空态文案（三级文字色，不是错误色）；无名牌、无说明条
    expect(await screen.findByText(MCP_EMPTY)).toHaveClass('text-tertiary');
    expect(screen.queryByRole('checkbox', { name: /remote/ })).toBeNull();
    expect(screen.queryByTestId('capability-strip')).toBeNull();
    fireEvent.click(tabRadio(/^技能/));
    expect(await screen.findByText(SKILL_EMPTY)).toBeInTheDocument();
  });
});

describe('CapabilityPanel — 技能页签', () => {
  it('技能页签：候选 / 勾选 / 未安装过滤同上', async () => {
    mockResources(
      [],
      [
        resource('skill', 'builtin', 'code-review', '代码审查', { description: '审查代码变更', removable: false }),
        resource('skill', 'custom', 'prd', 'PRD 写作'),
        resource('skill', 'marketplace', 'web-research', 'web-research', { installed: false, installable: true }),
        resource('skill', 'plugin', 'cg-usage', 'cg-usage', { pluginDisabled: true, removable: false }),
      ],
    );
    const { onChange, rerenderPanel } = await renderPanel({ value: caps([], ['github']) });
    await awaitCatalog();
    fireEvent.click(tabRadio(/^技能/));
    await screen.findByRole('checkbox', { name: '代码审查（code-review）' });
    // 按分类分组（夹具不带 skillCategory → 同落「未分类」，组内保持候选顺序）；未安装与停用插件的技能不出现
    expect(within(screen.getByRole('tabpanel')).getAllByRole('checkbox').map((el) => el.getAttribute('aria-label'))).toEqual([
      '启用 未分类 全部技能',
      '代码审查（code-review）',
      'PRD 写作（prd）',
    ]);
    // 勾选 → onChange.skills 加入（tools / mcps 原样带回）；取消 → 移除
    fireEvent.click(chip('代码审查（code-review）'));
    expect(onChange).toHaveBeenLastCalledWith({ tools: [], mcps: ['github'], skills: ['code-review'] });
    rerenderPanel({ value: caps([], ['github'], ['code-review']) });
    expect(chip('代码审查（code-review）')).toBeChecked();
    fireEvent.click(chip('代码审查（code-review）'));
    expect(onChange).toHaveBeenLastCalledWith({ tools: [], mcps: ['github'], skills: [] });
    // 组头全选 = 整组并入（已有项在前）
    fireEvent.click(chip('启用 未分类 全部技能'));
    expect(onChange).toHaveBeenLastCalledWith({ tools: [], mcps: ['github'], skills: ['code-review', 'prd'] });
  });
});

/**
 * 技能页签按分类分组（技能库界面优化 2026-12-04，规格 §6.4 / 预览定值 C9）：
 * 分组依据从来源换成分类（groupSkillsByCategory），组头图标统一文件夹，
 * 组头勾选框一键勾整组——勾的是当下这一批 slug，不引入按分类绑定。
 * MCP 页签一行不改，回归锁见本 describe 末条与上方「MCP 页签」段。
 */
describe('CapabilityPanel — 技能页签按分类分组（C9）', () => {
  /** 组头勾选框旁的图标（label 的下一个兄弟，同「MCP 页签」段的 iconOf） */
  const headIcon = (head: string): Element => {
    const icon = chip(head).closest('label')?.nextElementSibling;
    if (!icon) throw new Error(`未找到组头「${head}」的图标`);
    return icon;
  };

  it('技能页签按分类分组，组顺序与组头计数正确；组头图标统一为文件夹', async () => {
    mockResources(
      [],
      [
        // 输入顺序故意打乱：组序 = 系统预置 → 其余按名称（拉丁开头在前、CJK 之间按拼音）→ 未分类，组内保持候选顺序
        resource('skill', 'custom', 'db-helper', '数据库助手', { skillCategory: '数据库' }),
        resource('skill', 'marketplace', 'writer', '写作助手', { skillCategory: '写作' }),
        resource('skill', 'custom', 'agent-ops', 'Agent 运维', { skillCategory: 'agent-ops' }),
        resource('skill', 'plugin', 'cg-usage', 'cg-usage', { skillCategory: '插件技能' }),
        resource('skill', 'builtin', 'code-review', '代码审查', { skillCategory: '系统预置' }),
        resource('skill', 'custom', 'sql-lint', 'SQL 检查', { skillCategory: '数据库' }),
        resource('skill', 'custom', 'no-cat', '无分类技能'),
      ],
    );
    await renderPanel();
    await awaitCatalog();
    fireEvent.click(tabRadio(/^技能/));
    await screen.findByRole('checkbox', { name: '代码审查（code-review）' });
    // DOM 顺序 = 组头 + 该组名牌（与来源无关——marketplace / 插件来源的技能同样按分类落组）
    expect(within(screen.getByRole('tabpanel')).getAllByRole('checkbox').map((el) => el.getAttribute('aria-label'))).toEqual([
      '启用 系统预置 全部技能',
      '代码审查（code-review）',
      '启用 agent-ops 全部技能',
      'Agent 运维（agent-ops）',
      '启用 插件技能 全部技能',
      'cg-usage（cg-usage）',
      '启用 数据库 全部技能',
      '数据库助手（db-helper）',
      'SQL 检查（sql-lint）',
      '启用 写作 全部技能',
      '写作助手（writer）',
      '启用 未分类 全部技能',
      '无分类技能（no-cat）',
    ]);
    // 组头计数 = 已启用 / 总数（按整组算）
    expect(within(headOf('启用 数据库 全部技能')).getByText('0/2')).toBeInTheDocument();
    // 组头图标统一为文件夹（不按来源区分——「系统预置」分类的组也是文件夹，不是 Package）
    for (const head of [
      '启用 系统预置 全部技能',
      '启用 agent-ops 全部技能',
      '启用 插件技能 全部技能',
      '启用 数据库 全部技能',
      '启用 写作 全部技能',
      '启用 未分类 全部技能',
    ]) {
      expect(headIcon(head)).toHaveClass('lucide-folder');
    }
    expect(headIcon('启用 系统预置 全部技能')).not.toHaveClass('lucide-package');
  });

  it('组头超长分类名单行截断（D3 修复轮）：组名 span 带 min-w-0 truncate + title 全名，计数 shrink-0 恒在、行高 h-7', async () => {
    const long = '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十'; // 30 码点
    mockResources(
      [],
      [resource('skill', 'custom', 'db-helper', '数据库助手', { skillCategory: long })],
    );
    await renderPanel();
    await awaitCatalog();
    fireEvent.click(tabRadio(/^技能/));
    await screen.findByRole('checkbox', { name: '数据库助手（db-helper）' });
    const head = headOf(`启用 ${long} 全部技能`); // 全选框的可访问名仍是全名（只有文案截断）
    expect(head.classList.contains('h-7')).toBe(true); // 行高不变（28px）
    const label = head.querySelector('span.min-w-0.truncate');
    expect(label, '组头应有截断的组名 span').not.toBeNull();
    expect(label!.textContent).toBe(long);
    expect(label!.getAttribute('title')).toBe(long); // 悬停见全名
    const count = label!.nextElementSibling;
    expect(count?.classList.contains('shrink-0')).toBe(true); // 计数不被挤掉
    expect(count?.textContent).toBe('0/1');
  });

  it('组头勾选框：勾整组 = 组内全部 slug 进 value.skills；取消 = 全部移除', async () => {
    mockResources(
      [],
      [
        resource('skill', 'custom', 'db-helper', '数据库助手', { skillCategory: '数据库' }),
        resource('skill', 'custom', 'sql-lint', 'SQL 检查', { skillCategory: '数据库' }),
        resource('skill', 'marketplace', 'writer', '写作助手', { skillCategory: '写作' }),
      ],
    );
    const { onChange, rerenderPanel } = await renderPanel({ value: caps([], ['github'], ['writer']) });
    await awaitCatalog();
    fireEvent.click(tabRadio(/^技能/));
    await screen.findByRole('checkbox', { name: '数据库助手（db-helper）' });
    const db = () => chip('启用 数据库 全部技能') as HTMLInputElement;
    // 未勾 → 点全选 = 整组并入（已有项在前，组内按候选顺序）；tools / mcps 原样带回
    expect(db().checked).toBe(false);
    expect(db().indeterminate).toBe(false);
    fireEvent.click(db());
    expect(onChange).toHaveBeenLastCalledWith({ tools: [], mcps: ['github'], skills: ['writer', 'db-helper', 'sql-lint'] });

    // 全勾 → checked；点取消 = 整组移除，别的组不受影响
    rerenderPanel({ value: caps([], ['github'], ['writer', 'db-helper', 'sql-lint']) });
    expect(db().checked).toBe(true);
    expect(db().indeterminate).toBe(false);
    fireEvent.click(db());
    expect(onChange).toHaveBeenLastCalledWith({ tools: [], mcps: ['github'], skills: ['writer'] });

    // 部分勾选 → indeterminate
    rerenderPanel({ value: caps([], ['github'], ['db-helper']) });
    expect(db().checked).toBe(false);
    expect(db().indeterminate).toBe(true);
    // 提交载荷仍是 slug 数组：勾整组不产生任何「按分类」的中间概念
    expect(onChange).not.toHaveBeenCalledWith(expect.objectContaining({ skills: expect.arrayContaining(['category:数据库']) }));
  });

  it('搜索命中分类名时整组全部露出；说明条脚注是「分类：X · 来源：Y」', async () => {
    mockResources(
      [],
      [
        resource('skill', 'custom', 'db-helper', '数据库助手', { skillCategory: '数据库' }),
        resource('skill', 'custom', 'sql-lint', 'SQL 检查', { skillCategory: '数据库' }),
        resource('skill', 'marketplace', 'writer', '写作助手', { skillCategory: '写作' }),
      ],
    );
    await renderPanel();
    await awaitCatalog();
    fireEvent.click(tabRadio(/^技能/));
    await screen.findByRole('checkbox', { name: '数据库助手（db-helper）' });
    const search = screen.getByRole('searchbox', { name: '搜索技能' });

    // 分类名命中 = 整组全部露出（两个名牌都在），没有命中的「写作」组整组隐藏
    fireEvent.change(search, { target: { value: '数据库' } });
    expect(chip('数据库助手（db-helper）')).toBeInTheDocument();
    expect(chip('SQL 检查（sql-lint）')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: '写作助手（writer）' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: '启用 写作 全部技能' })).toBeNull();
    // 组头计数仍按整组算
    expect(within(headOf('启用 数据库 全部技能')).getByText('0/2')).toBeInTheDocument();

    // 分类名未命中 → 退回 name / slug 过滤，只留命中的名牌；组头照常
    fireEvent.change(search, { target: { value: 'sql' } });
    expect(chip('SQL 检查（sql-lint）')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: '数据库助手（db-helper）' })).toBeNull();
    expect(chip('启用 数据库 全部技能')).toBeInTheDocument();

    // 无命中 → 本页签的「无匹配技能」；清空 → 全部回来
    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(screen.getByText('无匹配技能')).toBeInTheDocument();
    fireEvent.change(search, { target: { value: '' } });
    expect(chip('数据库助手（db-helper）')).toBeInTheDocument();
    expect(chip('写作助手（writer）')).toBeInTheDocument();

    // 说明条脚注 =「分类：X · 来源：Y」（默认 = 第一行；悬停另一名牌 → 随之切换）；
    // 说明条图标 = 技能类型图标 Package（已批准预览第 2 节；文件夹只在组头，C9）
    expect(within(strip()).getByText('分类：数据库 · 来源：自定义')).toBeInTheDocument();
    expect(strip().querySelector('svg')).toHaveClass('lucide-package');
    expect(strip().querySelector('svg')).not.toHaveClass('lucide-folder');
    fireEvent.pointerEnter(chipRow('写作助手（writer）'));
    expect(within(strip()).getByText('分类：写作 · 来源：网络资源')).toBeInTheDocument();
    expect(within(strip()).queryByText('分类：数据库 · 来源：自定义')).toBeNull();
  });

  it('候选不带 skillCategory 字段时归入「未分类」组', async () => {
    mockResources(
      [],
      [
        resource('skill', 'builtin', 'code-review', '代码审查'),
        resource('skill', 'custom', 'prd', 'PRD 写作'),
        // 纯空白同缺字段处理（skillCategoryOf trim 后落「未分类」）
        resource('skill', 'marketplace', 'blank', '空白分类', { skillCategory: '   ' }),
      ],
    );
    await renderPanel();
    await awaitCatalog();
    fireEvent.click(tabRadio(/^技能/));
    await screen.findByRole('checkbox', { name: '代码审查（code-review）' });
    // 缺字段 / 纯空白同落「未分类」，一组到底；组内保持候选顺序
    expect(within(screen.getByRole('tabpanel')).getAllByRole('checkbox').map((el) => el.getAttribute('aria-label'))).toEqual([
      '启用 未分类 全部技能',
      '代码审查（code-review）',
      'PRD 写作（prd）',
      '空白分类（blank）',
    ]);
  });

  it('MCP 页签仍按来源分组（回归锁）；只读模式技能页签同样按分类、无勾选框', async () => {
    mockResources(
      [resource('mcp', 'custom', 'github', 'GitHub'), resource('mcp', 'builtin', 'figma', 'Figma')],
      [
        resource('skill', 'custom', 'db-helper', '数据库助手', { skillCategory: '数据库' }),
        resource('skill', 'marketplace', 'writer', '写作助手', { skillCategory: '写作' }),
        resource('skill', 'custom', 'no-cat', '无分类技能'),
      ],
    );
    const { onChange, rerenderPanel } = await renderPanel({ value: caps([], [], ['db-helper', 'writer']) });
    await awaitCatalog();
    // MCP 回归锁：仍是来源分组与来源图标，说明条脚注仍是「来源：X」（无「分类：」前缀）
    fireEvent.click(tabRadio(/^MCP/));
    await screen.findByRole('checkbox', { name: 'GitHub（github）' });
    expect(within(headOf('启用 自定义 全部 MCP')).getByText('自定义')).toBeInTheDocument();
    expect(within(headOf('启用 系统预置 全部 MCP')).getByText('系统预置')).toBeInTheDocument();
    expect(headIcon('启用 自定义 全部 MCP')).toHaveClass('lucide-wrench');
    expect(within(strip()).getByText('来源：自定义')).toBeInTheDocument();
    expect(within(strip()).queryByText(/分类：/)).toBeNull();

    // 只读技能页签：同样按分类分组；只列已启用（「未分类」组 0 启用 → 整组隐藏）；无勾选框
    fireEvent.click(tabRadio(/^技能/));
    await screen.findByRole('checkbox', { name: '数据库助手（db-helper）' });
    rerenderPanel({ mode: 'readonly', value: caps([], [], ['db-helper', 'writer']) });
    await screen.findByText('数据库助手', { selector: '.chip span' });
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(within(screen.getByRole('tabpanel')).getByText('数据库')).toBeInTheDocument();
    expect(within(screen.getByRole('tabpanel')).getByText('写作')).toBeInTheDocument();
    expect(within(screen.getByRole('tabpanel')).queryByText('未分类')).toBeNull();
    expect(chipByText('数据库助手')).toHaveClass('chip-ro');
    expect(chipByText('写作助手')).toBeInTheDocument();
    expect(screen.queryByText('无分类技能')).toBeNull();
    // 说明条脚注仍是「分类：X · 来源：Y」（默认 = 第一个已启用行）；点击名牌不触发 onChange
    expect(within(strip()).getByText('分类：数据库 · 来源：自定义')).toBeInTheDocument();
    fireEvent.click(chipByText('数据库助手'));
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('CapabilityPanel — MCP / 技能搜索', () => {
  it('MCP / 技能搜索：按 name / slug 过滤，空组隐藏', async () => {
    mockResources(
      [
        resource('mcp', 'custom', 'github', 'GitHub'),
        resource('mcp', 'custom', 'db-query', '序列数据库查询'),
        resource('mcp', 'builtin', 'figma', 'Figma'),
        resource('mcp', 'builtin', 'slack', 'Slack'),
      ],
      [resource('skill', 'builtin', 'code-review', '代码审查'), resource('skill', 'custom', 'prd', 'PRD 写作')],
    );
    const { onChange } = await renderPanel();
    await awaitCatalog();
    fireEvent.click(tabRadio(/^MCP/));
    await screen.findByRole('checkbox', { name: 'GitHub（github）' });
    const mcpSearch = screen.getByRole('searchbox', { name: '搜索 MCP' });
    expect(mcpSearch).toHaveAttribute('placeholder', '搜索 MCP…');
    expect(screen.queryByRole('tablist')).toBeNull();

    // slug 通道：只剩「序列数据库查询」；没有命中的「系统预置」整组隐藏（组头也不留）
    fireEvent.change(mcpSearch, { target: { value: 'db-q' } });
    expect(chip('序列数据库查询（db-query）')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'GitHub（github）' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: '启用 系统预置 全部 MCP' })).toBeNull();
    expect(screen.queryByText('系统预置')).toBeNull();
    // 组头计数与全选仍按整组算（与工具页签搜索态一致）：0/2，点全选 = 整组并入（含被搜索藏起的 GitHub）
    expect(within(headOf('启用 自定义 全部 MCP')).getByText('0/2')).toBeInTheDocument();
    fireEvent.click(chip('启用 自定义 全部 MCP'));
    expect(onChange).toHaveBeenLastCalledWith({ tools: [], mcps: ['github', 'db-query'], skills: [] });

    // name 通道（大小写不敏感）
    fireEvent.change(mcpSearch, { target: { value: '序列' } });
    expect(chip('序列数据库查询（db-query）')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'GitHub（github）' })).toBeNull();
    fireEvent.change(mcpSearch, { target: { value: 'GITHUB' } });
    expect(chip('GitHub（github）')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: '序列数据库查询（db-query）' })).toBeNull();
    // 无命中 →「无匹配 MCP」（按页签区分，裁定 R-P19；不借用工具页签的措辞）：组头、名牌、说明条都不留
    fireEvent.change(mcpSearch, { target: { value: 'zzz' } });
    expect(screen.getByText('无匹配 MCP')).toBeInTheDocument();
    expect(screen.queryByText(NO_MATCH)).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByTestId('capability-strip')).toBeNull();
    // 清空 → 两组全部回来（2 个组头 + 4 个名牌）
    fireEvent.change(mcpSearch, { target: { value: '' } });
    expect(screen.getAllByRole('checkbox')).toHaveLength(6);

    // 关键字各页签独立：MCP 的关键字不带到技能 / 工具页签；切回 MCP 仍在
    fireEvent.change(mcpSearch, { target: { value: 'slack' } });
    fireEvent.click(tabRadio(/^技能/));
    await screen.findByRole('checkbox', { name: '代码审查（code-review）' });
    const skillSearch = screen.getByRole('searchbox', { name: '搜索技能' });
    expect(skillSearch).toHaveAttribute('placeholder', '搜索技能…');
    expect(skillSearch).toHaveValue('');
    expect(chip('PRD 写作（prd）')).toBeInTheDocument();
    // 技能搜索：slug 片段命中 代码审查；分类名「未分类」未命中 → 只留命中的名牌，组头照常（计数按整组算）
    fireEvent.change(skillSearch, { target: { value: 'code-re' } });
    expect(chip('代码审查（code-review）')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'PRD 写作（prd）' })).toBeNull();
    expect(chip('启用 未分类 全部技能')).toBeInTheDocument();
    expect(within(headOf('启用 未分类 全部技能')).getByText('0/2')).toBeInTheDocument();
    fireEvent.click(tabRadio(/^MCP/));
    expect(screen.getByRole('searchbox', { name: '搜索 MCP' })).toHaveValue('slack');
    expect(chip('Slack（slack）')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'GitHub（github）' })).toBeNull();
    // 工具页签的搜索框没有被 MCP 的关键字污染，目录照常
    fireEvent.click(tabRadio(/^工具/));
    expect(screen.getByRole('searchbox', { name: '搜索工具' })).toHaveValue('');
    expect(screen.getAllByRole('tab')).toHaveLength(4);
  });
});

describe('CapabilityPanel — MCP / 技能候选拉取失败', () => {
  it('MCP / 技能候选拉取失败 → 行内错误（含「加载失败」）且不崩', async () => {
    // 两个 type 各自失败：错误文案带页签名，互不影响
    mockResourceList.mockImplementation((filter?: ResourceFilter): Promise<ResourceItem[]> =>
      filter?.type === 'skill' ? Promise.reject(new Error('skill 挂了')) : Promise.reject(new Error('mcp 挂了')),
    );
    await renderPanel({ value: caps([], ['github']) });
    await awaitCatalog();
    fireEvent.click(tabRadio(/^MCP/));
    const err = await screen.findByText(/^MCP 候选加载失败：\s*mcp 挂了$/);
    expect(err).toHaveClass('text-status-error');
    expect(err).not.toHaveClass('text-tertiary');
    // 错误 ≠ 空态：不出空态文案、不出名牌；不崩：页签、页脚说明行、面板根节点照常
    expect(screen.queryByText(MCP_EMPTY)).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByText(FOOTNOTE_TEXT)).toBeInTheDocument();
    expect(screen.getByTestId('capability-panel')).toBeInTheDocument();
    // 不阻塞别的页签：技能页签的错误是自己的那一行；工具页签照常可勾
    fireEvent.click(tabRadio(/^技能/));
    expect(await screen.findByText(/^技能候选加载失败：\s*skill 挂了$/)).toHaveClass('text-status-error');
    expect(screen.queryByText(/MCP 候选加载失败/)).toBeNull();
    fireEvent.click(tabRadio(/^工具/));
    expect(await screen.findByRole('checkbox', { name: '读取文件（read_file）' })).not.toBeDisabled();
  });

  it('候选拉取失败与成功互不影响：MCP 失败时技能页签的候选照常列出；被拒的不是 Error（字符串）也能落到错误行', async () => {
    mockResourceList.mockImplementation((filter?: ResourceFilter): Promise<ResourceItem[]> => {
      if (filter?.type === 'skill') {
        return Promise.resolve([resource('skill', 'builtin', 'code-review', '代码审查', { removable: false })]);
      }
      return Promise.reject('network down');
    });
    await renderPanel();
    await awaitCatalog();
    fireEvent.click(tabRadio(/^技能/));
    expect(await screen.findByRole('checkbox', { name: '代码审查（code-review）' })).toBeInTheDocument();
    expect(screen.queryByText(/加载失败/)).toBeNull();
    fireEvent.click(tabRadio(/^MCP/));
    expect(await screen.findByText(/^MCP 候选加载失败：\s*network down$/)).toHaveClass('text-status-error');
  });
});

describe('CapabilityPanel — 只读模式（配置预置）', () => {
  it('只读：无 checkbox 角色；只列已启用名牌；组内 0 启用 →「未启用任何工具」；点击名牌不触发 onChange；无快速填充', async () => {
    mockResources(
      [resource('mcp', 'custom', 'github', 'GitHub'), resource('mcp', 'builtin', 'figma', 'Figma')],
      [resource('skill', 'builtin', 'code-review', '代码审查')],
    );
    const { onChange, rerenderPanel } = await renderPanel({
      mode: 'readonly',
      quickFill: true,
      value: caps(['bash'], ['github']),
    });
    await awaitCatalog();
    // 目录计数照常；初始选中第一个有已启用工具的组（Shell）
    expect(selectedTab()).toHaveAccessibleName('Shell 1/1');
    expect(screen.getByRole('tab', { name: '文件 0/2' })).toBeInTheDocument();
    // 无 checkbox 角色：组头全选框与名牌勾选框都不渲染（不再是 disabled 的 checkbox）
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(within(screen.getByRole('tabpanel')).getByText('1 个工具 · 已启用 1')).toBeInTheDocument();
    // 只列已启用名牌：只读外观（chip-ro、内部无 input）；未启用的不列
    const bash = chipByText('终端命令');
    expect(bash).toHaveClass('chip', 'chip-ro', 'bg-surface-2');
    expect(bash.querySelector('input')).toBeNull();
    expect(within(screen.getByRole('tabpanel')).queryByText(/读取文件|写入文件/)).toBeNull();
    // 说明条照常：默认显示本组（唯一的）已启用名牌
    expect(within(strip()).getByText('终端命令')).toBeInTheDocument();
    // 点击名牌不触发 onChange
    fireEvent.click(within(bash).getByText('终端命令'));
    expect(onChange).not.toHaveBeenCalled();
    // 组内 0 启用 → 内容区「未启用任何工具」；该组名牌不出现
    fireEvent.click(tab('文件 0/2'));
    expect(screen.getByText(READONLY_EMPTY)).toHaveClass('text-tertiary');
    expect(screen.queryByText('读取文件')).toBeNull();
    expect(screen.queryByText('写入文件')).toBeNull();
    expect(screen.queryByTestId('capability-strip')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    // 无快速填充（即便传了 quickFill）
    expect(screen.queryByRole('button', { name: /^标准/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^全部/ })).toBeNull();
    expect(screen.queryByRole('button', { name: '清空' })).toBeNull();
    // MCP / 技能页签同样只读：只列已启用；0 启用的组不出现
    fireEvent.click(tabRadio(/^MCP/));
    await screen.findByText('GitHub', { selector: '.chip span' });
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(chipByText('GitHub')).toHaveClass('chip-ro');
    expect(screen.queryByText('Figma')).toBeNull();
    expect(screen.queryByText('系统预置')).toBeNull();
    expect(within(screen.getByRole('tabpanel')).getByText('来源：自定义')).toBeInTheDocument();
    // 一个都没启用 →「未启用任何 MCP」（按页签区分，裁定 R-P19；组头也不留）
    rerenderPanel({ value: caps(['bash']) });
    expect(screen.getByText('未启用任何 MCP')).toBeInTheDocument();
    expect(screen.queryByText(READONLY_EMPTY)).toBeNull();
    expect(screen.queryByText('自定义')).toBeNull();
    expect(screen.queryByTestId('capability-strip')).toBeNull();
  });

  it('只读搜索：只在已启用名牌里过滤；命中组里没有已启用的命中行 → 该组不出现；清空搜索回到之前选中的组', async () => {
    await renderPanel({ mode: 'readonly', value: caps(['read_file', 'grep', 'bash']) });
    await awaitCatalog();
    expect(selectedTab()).toHaveAccessibleName('文件 1/2');
    const search = screen.getByRole('searchbox', { name: '搜索工具' });
    // 「写入」只命中未启用的 write_file → 等同无匹配（目录只剩「全部结果 0/0」，与编辑模式无命中时同款）
    fireEvent.change(search, { target: { value: '写入' } });
    expect(screen.getByText(NO_MATCH)).toBeInTheDocument();
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    expect(selectedTab()).toHaveAccessibleName('全部结果 0/0');
    // 「re」命中三组（read_file / grep / create_task）：有已启用命中行的两组留下，任务组没有 → 不出现
    fireEvent.change(search, { target: { value: 're' } });
    expect(screen.getAllByRole('tab')).toHaveLength(3);
    expect(selectedTab()).toHaveAccessibleName('全部结果 2/3');
    expect(tab('文件 1/2')).toBeInTheDocument();
    expect(tab('搜索 1/1')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /^任务/ })).toBeNull();
    expect(chipByText('读取文件')).toBeInTheDocument();
    expect(chipByText('内容搜索')).toBeInTheDocument();
    expect(screen.queryByText('写入文件')).toBeNull();
    // 分组行的组头不带全选框，计数照常
    expect(within(screen.getByRole('tabpanel')).getByText('1/2')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
    // 清空搜索 → 回到之前选中的组
    fireEvent.change(search, { target: { value: '' } });
    expect(selectedTab()).toHaveAccessibleName('文件 1/2');
    expect(chipByText('读取文件')).toBeInTheDocument();
    expect(screen.getByText('2 个工具 · 已启用 1')).toBeInTheDocument();
  });

  it('例外标记只在 override 模式画：edit / readonly 传了 markers 也不带标记、不出图例（R-P10）', async () => {
    const markers = { added: new Set(['bash']), removed: new Set(['write_file']) };
    const edit = await renderPanel({ mode: 'edit', markers });
    await awaitCatalog();
    expect(chipLabel('写入文件（write_file）')).not.toHaveAttribute('data-marker');
    expect(chipLabel('写入文件（write_file）')).not.toHaveClass('marker-removed', 'border-dashed');
    expect(screen.queryByText(OVERRIDE_LEGEND)).toBeNull();
    edit.unmount();

    await renderPanel({ mode: 'readonly', markers, value: caps(['bash']) });
    expect((await screen.findByText('终端命令', { selector: '.chip span' })).closest('label')).not.toHaveAttribute(
      'data-marker',
    );
    expect(screen.queryByText(OVERRIDE_LEGEND)).toBeNull();
  });
});

describe('CapabilityPanel — override 模式（成员编辑）', () => {
  it('override：图例行文案逐字；markers.added 含某行 → marker-added；markers.removed 含某行 → marker-removed；可交互；无快速填充', async () => {
    mockResources(
      [resource('mcp', 'custom', 'github', 'GitHub'), resource('mcp', 'builtin', 'figma', 'Figma')],
      [],
    );
    const onPluginToggle = vi.fn();
    const { onChange } = await renderPanel({
      mode: 'override',
      quickFill: true,
      value: caps(['read_file', 'bash'], ['github']),
      pluginTools: PLUGIN_TOOLS,
      pluginChecked: ['plugin:p/a', 'plugin:q/c'],
      onPluginToggle,
      markers: { added: new Set(['bash', 'plugin:q/c', 'github']), removed: new Set(['write_file', 'figma']) },
    });
    await awaitCatalog();
    // 图例行逐字（取代旧的「默认（def + workspace）：… 勾选 = 保留/添加；取消 = 移除」提示）
    expect(screen.getByText(OVERRIDE_LEGEND)).toBeInTheDocument();
    expect(screen.queryByText(/默认（def \+ workspace）/)).toBeNull();
    expect(screen.queryByText(/勾选 = 保留\/添加/)).toBeNull();
    // 初始选中文件组：write_file 在 markers.removed → 虚线（marker-removed），title 由名牌追加标记说明；
    // read_file 不在任一集合 → 无标记（data-marker 不落）
    expect(chipLabel('写入文件（write_file）')).toHaveClass('marker-removed', 'border-dashed');
    expect(chipLabel('写入文件（write_file）')).toHaveAttribute('data-marker', 'removed');
    expect(chipLabel('写入文件（write_file）').title).toBe('写入文件（write_file） · 默认启用，已在此移除');
    expect(chipLabel('读取文件（read_file）')).not.toHaveClass('marker-added', 'marker-removed');
    expect(chipLabel('读取文件（read_file）')).not.toHaveAttribute('data-marker');
    expect(chipLabel('读取文件（read_file）').title).toBe('读取文件（read_file）');
    // 弱行为锁（自 CapabilityTabs.test.tsx:295 迁入）：在 value 里但不在 markers.added 的行
    // 仍按 value 勾选——「没有追加标记」不等于「没勾」
    expect(screen.getByRole('checkbox', { name: '读取文件（read_file）' })).toBeChecked();
    // 可交互：不 disabled；点击按最终值走 onChange（标记由调用方换算，面板只画）
    expect(chip('写入文件（write_file）')).not.toBeDisabled();
    fireEvent.click(chip('写入文件（write_file）'));
    expect(onChange).toHaveBeenLastCalledWith(caps(['read_file', 'bash', 'write_file'], ['github']));
    // markers.added 含某行 → marker-added（右上 +）：Shell 组的 bash
    fireEvent.click(tab('Shell 1/1'));
    expect(chipLabel('终端命令（bash）')).toHaveClass('marker-added');
    expect(chipLabel('终端命令（bash）')).toHaveAttribute('data-marker', 'added');
    expect(chipLabel('终端命令（bash）').title).toBe('终端命令（bash） · 本成员追加');
    // 插件行按全名：plugin:q/c 追加、plugin:p/a 无标记；插件勾选仍只走 onPluginToggle
    fireEvent.click(tab('插件Q 1/1'));
    expect(chipLabel('启用 plugin:q/c')).toHaveClass('marker-added');
    fireEvent.click(chip('启用 plugin:q/c'));
    expect(onPluginToggle).toHaveBeenLastCalledWith('plugin:q/c', false);
    fireEvent.click(tab('插件P 1/2'));
    expect(chipLabel('启用 plugin:p/a')).not.toHaveClass('marker-added', 'marker-removed');
    // MCP 页签：按 slug 标记；图例同样在场
    fireEvent.click(tabRadio(/^MCP/));
    await screen.findByRole('checkbox', { name: 'GitHub（github）' });
    expect(chipLabel('GitHub（github）')).toHaveClass('marker-added');
    expect(chipLabel('Figma（figma）')).toHaveClass('marker-removed', 'border-dashed');
    expect(screen.getByText(OVERRIDE_LEGEND)).toBeInTheDocument();
    // 无快速填充（即便传了 quickFill：override 下用户精细调整，不提供批量操作）
    expect(screen.queryByRole('button', { name: /^标准/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^全部/ })).toBeNull();
    expect(screen.queryByRole('button', { name: '清空' })).toBeNull();
  });
});

describe('CapabilityPanel — 页签计数', () => {
  it('页签计数：工具 = 内置已选 + pluginChecked.length（传 pluginChecked 时同时传 pluginTools）；MCP / 技能 = 已选数', async () => {
    const { rerenderPanel } = await renderPanel({
      value: caps(['read_file', 'write_file'], ['github', 'figma'], ['code-review']),
      pluginTools: PLUGIN_TOOLS,
      pluginChecked: ['plugin:p/a', 'plugin:q/c'],
    });
    const count = (name: RegExp): string => within(tabRadio(name)).getByText(/^\d+$/).textContent ?? '';
    expect(count(/^工具/)).toBe('4');
    expect(count(/^MCP/)).toBe('2');
    expect(count(/^技能/)).toBe('1');
    // value.tools 里的 plugin: 引用归插件侧、不计入内置；计数只跟 value / pluginChecked 走（与目录是否就绪、候选多少无关）
    rerenderPanel({
      value: caps(['read_file', 'plugin:p/b'], ['figma'], []),
      pluginTools: PLUGIN_TOOLS,
      pluginChecked: ['plugin:p/a', 'plugin:q/c'],
    });
    expect(count(/^工具/)).toBe('3');
    expect(count(/^MCP/)).toBe('1');
    expect(count(/^技能/)).toBe('0');
  });

  it('工具页签计数排除协作机制工具（R-P33）：旧定义残留的机制工具名不计入、也不出未识别提示', async () => {
    await renderPanel({ value: caps(['read_file', 'submit_task', 'request_human']) });
    await awaitCatalog();
    const count = (name: RegExp): string => within(tabRadio(name)).getByText(/^\d+$/).textContent ?? '';
    expect(count(/^工具/)).toBe('1');
    expect(screen.queryByTestId('unrecognized-tools')).toBeNull();
  });
});

describe('CapabilityPanel — MCP / 技能页签的说明条与布局', () => {
  it('MCP 说明条 = 名称 · slug · description · 来源；pointerenter / focus 换名牌；悬停目标是生成盒子的元素', async () => {
    mockResources(
      [
        resource('mcp', 'custom', 'github', 'GitHub', { description: '代码托管平台：仓库、Issue、PR 与评审流。' }),
        resource('mcp', 'builtin', 'figma', 'Figma'),
      ],
      [],
    );
    await renderPanel();
    await awaitCatalog();
    fireEvent.click(tabRadio(/^MCP/));
    await screen.findByRole('checkbox', { name: 'GitHub（github）' });
    // 默认 = 第一个候选；来源图标随组（GitHub 在「自定义」→ Wrench）
    expect(within(strip()).getByText('GitHub')).toBeInTheDocument();
    expect(within(strip()).getByText('github')).toBeInTheDocument();
    expect(within(strip()).getByText('代码托管平台：仓库、Issue、PR 与评审流。')).toBeInTheDocument();
    expect(within(strip()).getByText('来源：自定义')).toBeInTheDocument();
    expect(strip().querySelector('svg')).toHaveClass('lucide-wrench');
    // 悬停另一个名牌 → 切换；description 为空不出说明行；图标换成「系统预置」的 Package
    fireEvent.pointerEnter(chipRow('Figma（figma）'));
    expect(within(strip()).getByText('Figma')).toBeInTheDocument();
    expect(within(strip()).getByText('figma')).toBeInTheDocument();
    expect(within(strip()).getByText('来源：系统预置')).toBeInTheDocument();
    expect(within(strip()).queryByText(/代码托管平台/)).toBeNull();
    expect(strip().querySelector('svg')).toHaveClass('lucide-package');
    // 键盘聚焦同样切换
    fireEvent.focus(chip('GitHub（github）'));
    expect(within(strip()).getByText('GitHub')).toBeInTheDocument();
    // 包裹层：生成盒子的元素（不是 display: contents），是名牌区的直接 flex 项、只包这一个名牌
    const wrapper = chipRow('GitHub（github）');
    expect(wrapper).not.toHaveClass('contents');
    expect(wrapper).toHaveClass('flex');
    expect(wrapper.parentElement).toHaveClass('flex-wrap');
    expect(wrapper.children).toHaveLength(1);
  });

  it('MCP / 技能页签：面板不跳高——根节点类名不变、无目录、滚动区由页签自带且说明条常驻其外（类名契约，同工具页签）', async () => {
    mockResources(
      [resource('mcp', 'custom', 'github', 'GitHub'), resource('mcp', 'builtin', 'figma', 'Figma')],
      [resource('skill', 'builtin', 'code-review', '代码审查')],
    );
    await renderPanel();
    await awaitCatalog();
    const root = screen.getByTestId('capability-panel');
    const rootClass = root.className;
    fireEvent.click(tabRadio(/^MCP/));
    await screen.findByRole('checkbox', { name: 'GitHub（github）' });
    // 切页签不换根节点类名（flex: 1 1 628px / min-height 0 / 内边距 12 …）
    expect(root.className).toBe(rootClass);
    expect(root).toHaveClass('min-h-0', 'shrink', 'grow', 'basis-[628px]', 'p-3');
    // 不设目录；内容区撑满剩余高度、可收缩
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByRole('tabpanel')).toHaveClass('min-h-0', 'flex-1');
    expect(screen.getByRole('tabpanel')).not.toHaveClass('shrink-0');
    // 名牌区自带滚动（min-h-10 max-h-max flex-1 overflow-y-auto，有名牌时保底一行）、四周留 6px、组间距 12；说明条不在滚动容器里
    const chipScroll = chip('GitHub（github）').closest('.overflow-y-auto');
    expect(chipScroll).toHaveClass('min-h-10', 'max-h-max', 'flex-1', 'overflow-y-auto');
    expect(chipScroll?.firstElementChild).toHaveClass('flex-col', 'gap-3', 'p-1.5');
    expect(headOf('启用 自定义 全部 MCP')).toHaveClass('h-7');
    // 说明条：原锁的意图是「说明条常驻、不跟着名牌滚」——这一点仍然成立；2026-12-08 改的是「放不下时怎么办」：
    // 可收缩的纵向 flex 容器，放不下时收进可用高度、只有说明正文内滚。closest 含自身（同工具页签那条的理由）
    expect(strip().closest('.overflow-y-auto')).toBeNull();
    expect(chipScroll?.contains(strip())).toBe(false);
    expect(strip()).not.toHaveClass('overflow-y-auto');
    expect(strip()).toHaveClass('flex', 'min-h-0', 'flex-col');
    expect(strip()).not.toHaveClass('shrink-0');
    // 搜索框高 30；页脚说明行常驻
    expect(screen.getByRole('searchbox', { name: '搜索 MCP' }).parentElement).toHaveClass('h-[30px]');
    expect(screen.getByText(FOOTNOTE_TEXT).closest('p')).toHaveClass('shrink-0');
    // 技能页签同款
    fireEvent.click(tabRadio(/^技能/));
    await screen.findByRole('checkbox', { name: '代码审查（code-review）' });
    expect(root.className).toBe(rootClass);
    expect(screen.getByRole('tabpanel')).toHaveClass('min-h-0', 'flex-1');
    expect(chip('代码审查（code-review）').closest('.overflow-y-auto')).toHaveClass('min-h-10', 'max-h-max', 'flex-1', 'overflow-y-auto');
  });
});

/**
 * 空态文案按页签区分（裁定 R-P19）：搜索无命中 / 只读一个都没启用时，MCP / 技能页签把「工具」换成页签名，
 * 不借用工具页签的措辞（工具页签的两句仍是计划「文案（逐字）」）。候选为空的页签空态文案另见「空态文案逐字」用例。
 */
describe('CapabilityPanel — 空态文案按页签区分（R-P19）', () => {
  /** 两类候选各一条，夹具同款 */
  const oneEach = (): void => {
    mockResources(
      [resource('mcp', 'custom', 'github', 'GitHub')],
      [resource('skill', 'builtin', 'code-review', '代码审查', { removable: false })],
    );
  };

  // [页签名, 搜索无命中, 页签单选钮, 搜索框可访问名, 候选名牌, 另一个页签的搜索无命中]
  it.each([
    ['MCP', '无匹配 MCP', /^MCP/, '搜索 MCP', 'GitHub（github）', '无匹配技能'],
    ['技能', '无匹配技能', /^技能/, '搜索技能', '代码审查（code-review）', '无匹配 MCP'],
  ] as const)('%s 页签：搜索无命中 →「%s」', async (_tab, noMatch, radio, searchLabel, candidate, otherNoMatch) => {
    oneEach();
    await renderPanel();
    await awaitCatalog();
    fireEvent.click(tabRadio(radio));
    await screen.findByRole('checkbox', { name: candidate });
    const search = screen.getByRole('searchbox', { name: searchLabel });
    fireEvent.change(search, { target: { value: 'zzz' } });
    // 三级文字色（不是错误色）；不出现工具页签 / 另一个页签的措辞
    expect(screen.getByText(noMatch)).toHaveClass('text-tertiary');
    expect(screen.queryByText(NO_MATCH)).toBeNull();
    expect(screen.queryByText(otherNoMatch)).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    // 清空搜索 → 候选回来
    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getByRole('checkbox', { name: candidate })).toBeInTheDocument();
    expect(screen.queryByText(noMatch)).toBeNull();
  });

  // [页签名, 只读且一个都没启用, 页签单选钮, 另一个页签的同一状态]
  it.each([
    ['MCP', '未启用任何 MCP', /^MCP/, '未启用任何技能'],
    ['技能', '未启用任何技能', /^技能/, '未启用任何 MCP'],
  ] as const)('%s 页签：只读且一个都没启用 →「%s」', async (_tab, noneEnabled, radio, otherNoneEnabled) => {
    oneEach();
    // MCP / 技能一个都没启用（只勾了 bash）
    await renderPanel({ mode: 'readonly', value: caps(['bash']) });
    await awaitCatalog();
    fireEvent.click(tabRadio(radio));
    // 等候选落定：加载中不出文案，落定后才是这一行
    expect(await screen.findByText(noneEnabled)).toHaveClass('text-tertiary');
    expect(screen.queryByText(READONLY_EMPTY)).toBeNull();
    expect(screen.queryByText(otherNoneEnabled)).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByTestId('capability-strip')).toBeNull();
  });

  it('工具页签的两句不变：搜索无命中「无匹配工具」、只读组内 0 启用「未启用任何工具」', async () => {
    await renderPanel({ mode: 'readonly', value: caps(['bash']) });
    await awaitCatalog();
    // 只读、组内 0 个启用
    fireEvent.click(tab('文件 0/2'));
    expect(screen.getByText('2 个工具 · 已启用 0')).toBeInTheDocument();
    expect(screen.getByText(READONLY_EMPTY)).toBeInTheDocument();
    // 搜索无命中（「zzz」不命中任何行）
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索工具' }), { target: { value: 'zzz' } });
    expect(screen.getByText(NO_MATCH)).toBeInTheDocument();
    // 不出现 MCP / 技能页签的措辞
    expect(screen.queryByText('无匹配 MCP')).toBeNull();
    expect(screen.queryByText('无匹配技能')).toBeNull();
    expect(screen.queryByText('未启用任何 MCP')).toBeNull();
    expect(screen.queryByText('未启用任何技能')).toBeNull();
  });

  it('只读：已选 slug 都不在候选池 →「未在候选中找到（N 个引用）」，不写「未启用任何 …」（修复波 N2）', async () => {
    oneEach();
    // 引用里有 mcp / skill 各 1 个，但候选池里只有 github / code-review——一个都对不上
    await renderPanel({ mode: 'readonly', value: caps(['bash'], ['ghost-mcp'], ['ghost-skill']) });
    await awaitCatalog();

    // 页签计数照常显示已选数（N = 2 各自 1）
    expect(within(tabRadio(/^MCP/)).getByText(/^\d+$/)).toHaveTextContent('1');
    fireEvent.click(tabRadio(/^MCP/));
    expect(await screen.findByText('未在候选中找到（1 个引用）')).toHaveClass('text-tertiary');
    expect(screen.queryByText('未启用任何 MCP')).toBeNull();

    fireEvent.click(tabRadio(/^技能/));
    expect(await screen.findByText('未在候选中找到（1 个引用）')).toBeInTheDocument();
    expect(screen.queryByText('未启用任何技能')).toBeNull();
  });

  it('只读：已选 slug 为空 → 仍是「未启用任何 MCP / 技能」（真·空选，不走候选缺失文案）', async () => {
    oneEach();
    await renderPanel({ mode: 'readonly', value: caps(['bash']) });
    await awaitCatalog();
    fireEvent.click(tabRadio(/^MCP/));
    expect(await screen.findByText('未启用任何 MCP')).toBeInTheDocument();
    expect(screen.queryByText(/未在候选中找到/)).toBeNull();
  });
});
