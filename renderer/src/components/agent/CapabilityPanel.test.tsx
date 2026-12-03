// renderer/src/components/agent/CapabilityPanel.test.tsx
//
// 能力面板测试（agent 配置界面统一计划 Task 4：工具页签 = 分组目录 + 名牌 + 说明条）。
// 行为锁迁移（保留每一条行为锁，只换查询方式）：
//   - ToolPickerPanel.test.tsx（19 条）→ 目录导航 / 组头三态 / 名牌勾选 / 伴随 / 搜索 / 插件分组 / 状态 / 说明行
//   - CapabilityTabs.test.tsx 的页签结构、加载态与错误态、edit 模式勾选与快捷按钮
// MCP / 技能页签、只读、override 例外标记由 Task 5 追加。
//
// Mock 策略（裁定 R-P2，CapabilityTabs.test.tsx 同款）：全文件只用 vi.mock('../../ipc/client') + vi.hoisted 桩，
// 夹具经 mockGetCatalog.mockResolvedValue(...) 注入。useToolCatalog 是模块级缓存——beforeEach resetModules +
// renderPanel 动态 import 取 fresh module。不混用 window.api 注入（vi.mock 提升后全文件生效，混用互相顶掉）。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { PluginToolInfo, ToolCatalogEntry } from '../../ipc/types';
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
/** mock 目录派生：全集（6）与 defaultOn 集（3），快速填充断言用这两份 */
const ALL_TOOLS = ['read_file', 'write_file', 'grep', 'bash', 'create_task', 'list_delegation_targets'];
const SAFE_MINIMUM = ['read_file', 'write_file', 'grep'];

const PLUGIN_TOOLS: PluginToolInfo[] = [
  { pluginId: 'p', pluginName: '插件P', toolName: 'a', fullName: 'plugin:p/a', description: '工具A' },
  { pluginId: 'p', pluginName: '插件P', toolName: 'b', fullName: 'plugin:p/b', description: '工具B' },
  { pluginId: 'q', pluginName: '插件Q', toolName: 'c', fullName: 'plugin:q/c', description: '工具C' },
];

beforeEach(() => {
  // 清模块注册表：配合 renderPanel 的动态 import 拿全新 useToolCatalog（cache = null）
  vi.resetModules();
  // 默认空：MCP / 技能候选查询都返回空数组（Task 5 接线前的缺省）
  mockResourceList.mockResolvedValue([]);
  mockGetCatalog.mockResolvedValue(MOCK_CATALOG);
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

  it('面板根节点与滚动区类名契约（预览定值；jsdom 算不了布局，只能锁类名）', async () => {
    await renderPanel();
    await awaitCatalog();
    // 面板：basis 628、不随内容增高（grow 0）、min-height 0、内边距 12、圆角 8、border-subtle、bg-canvas
    //（能否在矮窗口里收缩见下一条用例）
    const root = screen.getByTestId('capability-panel');
    for (const cls of ['flex', 'min-h-0', 'grow-0', 'basis-[628px]', 'flex-col', 'gap-2.5', 'rounded-lg', 'border', 'border-subtle', 'bg-canvas', 'p-3']) {
      expect(root).toHaveClass(cls);
    }
    // 目录宽 148；右栏的滚动区由面板自带：目录与名牌区各自 min-h-0 overflow-y-auto，说明条不在滚动容器里
    const list = screen.getByRole('tablist', { name: '工具分组' });
    const grid = list.parentElement?.parentElement;
    expect(grid).toHaveClass('grid', 'min-h-0', 'flex-1', 'grid-cols-[148px_minmax(0,1fr)]', 'gap-3');
    expect(list).toHaveClass('min-h-0', 'overflow-y-auto');
    expect(screen.getByRole('tabpanel')).toHaveClass('min-h-0');
    const chipScroll = chip('读取文件（read_file）').closest('.overflow-y-auto');
    expect(chipScroll).toHaveClass('min-h-0', 'overflow-y-auto');
    expect(chipScroll).not.toBe(list);
    expect(chipScroll?.contains(list)).toBe(false);
    // 名牌区：四周 6px（「+」徽标外凸 6px、焦点环外占 4px）
    expect(chipScroll?.firstElementChild).toHaveClass('flex-wrap', 'gap-1.5', 'p-1.5');
    expect(strip().closest('.overflow-y-auto')).toBeNull();
    expect(strip()).toHaveClass('shrink-0');
    // 搜索框高 30
    expect(screen.getByRole('searchbox', { name: '搜索工具' }).parentElement).toHaveClass('h-[30px]', 'bg-surface-2', 'rounded-md');
  });

  it('短窗口可收缩：面板根节点 flex: 0 1 628px（shrink，非 shrink-0），内层网格行受面板高度约束（裁定 R-P15 / R-P16）', async () => {
    await renderPanel();
    await awaitCatalog();
    // 面板随可用高度收缩：右栏容器被 Dialog 的 max-height + overflow-hidden 限死，shrink-0 会让 628px 的面板
    // 溢出右栏、底部（说明条 / 页脚说明行）被裁掉。toHaveClass 按 class 记号精确匹配——shrink 不会被 shrink-0 蒙混
    const root = screen.getByTestId('capability-panel');
    expect(root).toHaveClass('min-h-0', 'shrink', 'basis-[628px]');
    expect(root).not.toHaveClass('shrink-0');

    // 内层网格（目录 | 内容）的行显式有界：隐式 auto 行会长到内容高度，目录条目一多 / 窗口一矮就溢出面板
    const list = screen.getByRole('tablist', { name: '工具分组' });
    const grid = list.parentElement?.parentElement;
    expect(grid).toHaveClass('grid-rows-[minmax(0,1fr)]');
    expect(grid).not.toBeNull();
    // 行有界之后，真正滚动的是目录与名牌区（各自 min-h-0 overflow-y-auto），且都挂在这条有界的行里
    expect(list).toHaveClass('min-h-0', 'overflow-y-auto');
    const chipScroll = chip('读取文件（read_file）').closest('.overflow-y-auto');
    expect(chipScroll).toHaveClass('min-h-0', 'overflow-y-auto');
    expect(chipScroll).not.toBe(list);
    expect(grid?.contains(list)).toBe(true);
    expect(grid?.contains(chipScroll ?? null)).toBe(true);
    // 搜索态的名牌区是另一个滚动容器，同样挂在有界的行里
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索工具' }), { target: { value: '文件' } });
    const searchChipScroll = chip('读取文件（read_file）').closest('.overflow-y-auto');
    expect(searchChipScroll).toHaveClass('min-h-0', 'overflow-y-auto');
    expect(searchChipScroll).not.toBe(list);
    expect(grid?.contains(searchChipScroll ?? null)).toBe(true);
  });
});
