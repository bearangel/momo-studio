// renderer/src/components/agent/TeamCapabilityPicker.test.tsx
//
// 团队附加能力选择器测试（2026-12-01 团队作用域设计 §8）：
//   - 两页签「MCP / 技能」与候选渲染（installed=false 不出现）
//   - 写穿勾选：勾 → addTeamCapability(teamId, type, slug)，随后 onChanged
//   - 失败回落：addTeamCapability reject → 行内错误 + onChanged 仍被调
//   - 取消勾选 → removeTeamCapability(teamId, type, slug)
//   - 不可用引用（T5 / 措辞统一 T6）：unresolved* 与不在候选的 ref 合并单列
//     「不可用（N）」组、可移除（行内小标区分「已失效 / 不可用」，组头与移除
//     aria-label 统一「不可用」口径）；页签计数排除不可用（不出现「已选 > 候选」）；
//     空态文案带不可用计数（deadRefs 口径）；候选拉取失败时已选项单列「无法核对」。
//
// Mock 策略（momo-test-rules）：store 用真实 zustand 实例（setState 注入
// action 桩）；ipc.resource.list 在 ipc client 层替身（vi.hoisted +
// vi.mock，CapabilityPanel.test.tsx 先例）。不 mock 整个 store 模块。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { ResourceItem, TeamCapabilities, Workspace } from '../../ipc/types';

const { TeamCapabilityPicker } = await import('./TeamCapabilityPicker');
const { useAgentStore } = await import('../../stores/agent.store');
const { useWorkspaceStore } = await import('../../stores/workspace.store');

// vi.hoisted 保证 mock fn 在 vi.mock 工厂（提升到文件顶部）执行时已存在
const { mockResourceList } = vi.hoisted(() => ({ mockResourceList: vi.fn() }));

vi.mock('../../ipc/client', () => ({
  ipc: { resource: { list: mockResourceList } },
}));

const WS: Workspace = {
  id: 'ws-1',
  name: '测试工作空间',
  description: '',
  directoryPath: '/tmp/ws',
  gitInitialized: true,
  createdAt: '',
  ownerId: 'u',
  iconEmoji: '📁',
  defaultAgentInstanceId: null,
};

const MCP_A: ResourceItem = {
  id: 'custom-mcp-a', type: 'mcp', source: 'custom', slug: 'mcp-alpha', name: 'MCP 甲',
  description: '', installed: true, installable: false, removable: true,
};
const MCP_B: ResourceItem = {
  id: 'custom-mcp-b', type: 'mcp', source: 'custom', slug: 'mcp-beta', name: 'MCP 乙',
  description: '', installed: true, installable: false, removable: true,
};
const SKILL_OK: ResourceItem = {
  id: 'builtin-skill-one', type: 'skill', source: 'builtin', slug: 'skill-one', name: '技能一',
  description: '', installed: true, installable: false, removable: false,
};
const SKILL_NOT_INSTALLED: ResourceItem = {
  id: 'market-skill-two', type: 'skill', source: 'marketplace', slug: 'skill-two', name: '技能二',
  description: '', installed: false, installable: true, removable: false,
};

// ===== 任务 12（技能库界面优化）夹具：带分类的技能候选 =====
// 文档 ×3（整组勾选的顺序 / 即停用例需要 ≥3 条）+ 系统预置 ×2 + 插件来源 ×1
//（插件技能挂不上团队，不应出现在候选里）。
const SKILL_DOC_A: ResourceItem = {
  id: 'custom-skill-doc-a', type: 'skill', source: 'custom', slug: 'skill-doc-a', name: '文档技能甲',
  description: '', installed: true, installable: false, removable: false, skillCategory: '文档',
};
const SKILL_DOC_B: ResourceItem = {
  id: 'custom-skill-doc-b', type: 'skill', source: 'custom', slug: 'skill-doc-b', name: '文档技能乙',
  description: '', installed: true, installable: false, removable: false, skillCategory: '文档',
};
const SKILL_DOC_C: ResourceItem = {
  id: 'custom-skill-doc-c', type: 'skill', source: 'custom', slug: 'skill-doc-c', name: '文档技能丙',
  description: '', installed: true, installable: false, removable: false, skillCategory: '文档',
};
const SKILL_SYS_D: ResourceItem = {
  id: 'builtin-skill-sys-d', type: 'skill', source: 'builtin', slug: 'skill-sys-d', name: '系统技能丁',
  description: '', installed: true, installable: false, removable: false, skillCategory: '系统预置',
};
const SKILL_SYS_F: ResourceItem = {
  id: 'builtin-skill-sys-f', type: 'skill', source: 'builtin', slug: 'skill-sys-f', name: '系统技能己',
  description: '', installed: true, installable: false, removable: false, skillCategory: '系统预置',
};
const SKILL_PLUGIN_E: ResourceItem = {
  id: 'plugin-skill-plug-e', type: 'skill', source: 'plugin', slug: 'skill-plug-e', name: '插件技能戊',
  description: '', installed: true, installable: false, removable: false, skillCategory: '插件',
};

/** 任务 12 候选池：1 个 MCP + 文档 ×3 + 系统预置 ×2 + 插件 ×1（插件不应进候选） */
function mockGroupCandidates(): void {
  mockResourceList.mockImplementation(async (filter?: { type?: string }) => {
    if (filter?.type === 'mcp') return [MCP_A];
    return [SKILL_DOC_A, SKILL_DOC_B, SKILL_DOC_C, SKILL_SYS_D, SKILL_SYS_F, SKILL_PLUGIN_E];
  });
}

const addTeamCapability = vi.fn();
const removeTeamCapability = vi.fn();

/** 默认候选池：2 个 MCP + 1 个已装技能 + 1 个未装技能（不应出现） */
function mockCandidates(): void {
  mockResourceList.mockImplementation(async (filter?: { type?: string }) => {
    if (filter?.type === 'mcp') return [MCP_A, MCP_B];
    if (filter?.type === 'skill') return [SKILL_OK, SKILL_NOT_INSTALLED];
    return [];
  });
}

function renderPicker(value: TeamCapabilities = { skills: [], mcps: [] }, onChanged = vi.fn().mockResolvedValue(undefined)): ReturnType<typeof render> {
  return render(<TeamCapabilityPicker teamId="team-1" value={value} onChanged={onChanged} />);
}

beforeEach(() => {
  mockResourceList.mockReset().mockResolvedValue([]);
  addTeamCapability.mockReset().mockResolvedValue(undefined);
  removeTeamCapability.mockReset().mockResolvedValue(undefined);

  useWorkspaceStore.setState({
    workspaces: [WS],
    activeWorkspaceId: 'ws-1',
    loading: false,
    error: null,
  });

  useAgentStore.setState({
    teams: [],
    loading: false,
    error: null,
    loadTeams: vi.fn(),
    listTeamCapabilities: vi.fn().mockResolvedValue({ skills: [], mcps: [] }),
    addTeamCapability,
    removeTeamCapability,
  });
});

describe('TeamCapabilityPicker — 已失效引用（unresolved，T5）', () => {
  /** 1 个可解析 + 1 个已失效，两类各一组 */
  const MIXED: TeamCapabilities = {
    skills: ['skill-one', 'dead-skill'],
    mcps: ['mcp-alpha', 'dead-mcp'],
    unresolvedSkills: ['dead-skill'],
    unresolvedMcps: ['dead-mcp'],
  };

  it('未解析 ref 单列「不可用（N）」组：slug + 已失效小标 + 移除按钮（aria-label 带 slug）', async () => {
    mockCandidates();
    renderPicker(MIXED);
    // MCP 页签默认激活：dead-mcp 不在候选池（已注销），单列在不可用组
    //（组标签「不可用」如实覆盖两类：unresolved* 标「已失效」，见行内小标）
    expect(await screen.findByText('不可用（1）')).toBeInTheDocument();
    expect(screen.getByText('dead-mcp')).toBeInTheDocument();
    expect(screen.getByText('已失效')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '移除不可用引用：dead-mcp' })).toBeInTheDocument();
  });

  it('点移除 → removeTeamCapability(teamId, type, slug)，随后 onChanged 重读', async () => {
    mockCandidates();
    const onChanged = vi.fn().mockResolvedValue(undefined);
    renderPicker(MIXED, onChanged);
    fireEvent.click(await screen.findByRole('button', { name: '移除不可用引用：dead-mcp' }));
    await waitFor(() => expect(removeTeamCapability).toHaveBeenCalledWith('team-1', 'mcp', 'dead-mcp'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('技能页签的已失效组同理（type 传 skill）', async () => {
    mockCandidates();
    renderPicker(MIXED);
    fireEvent.click(screen.getByRole('button', { name: /^技能/ }));
    expect(await screen.findByText('dead-skill')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '移除不可用引用：dead-skill' }));
    await waitFor(() => expect(removeTeamCapability).toHaveBeenCalledWith('team-1', 'skill', 'dead-skill'));
  });

  it('页签计数排除已失效：可解析已选 1 / 候选 1，不出现「已选 > 候选」', async () => {
    // 只挂 1 个候选；value 带 1 个可解析 + 1 个已失效 → 计数 1/1
    //（把已失效算进已选会得到 2/1，正是要避免的形态）
    mockResourceList.mockImplementation(async (filter?: { type?: string }) =>
      filter?.type === 'mcp' ? [MCP_A] : [],
    );
    renderPicker({ skills: [], mcps: ['mcp-alpha', 'dead-mcp'], unresolvedMcps: ['dead-mcp'] });
    expect(await screen.findByText('1/1')).toBeInTheDocument();
    expect(screen.queryByText('2/1')).not.toBeInTheDocument();
  });

  it('候选为空但存在不可用引用 → 空态文案带计数（T6：deadRefs 口径，两类合并）', async () => {
    renderPicker({
      skills: ['dead-skill', 'dead-skill-2'],
      mcps: ['dead-mcp'],
      unresolvedSkills: ['dead-skill', 'dead-skill-2'],
      unresolvedMcps: ['dead-mcp'],
    });
    expect(await screen.findByText('尚未注册任何 MCP；另有 1 个不可用引用')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^技能/ }));
    expect(await screen.findByText('尚未安装任何技能；另有 2 个不可用引用')).toBeInTheDocument();
  });

  it('空态计数用 deadRefs 口径：形态 A 的不在候选引用也计入（T6）', async () => {
    // 技能候选拉空 + selected 里有 2 个不在候选也不在 unresolved* 的 ref（形态 A
    // 拉取成功后判 ②）→ 空态文案计 2（改前只数 unresolved* 会漏掉这类）
    mockResourceList.mockImplementation(async (filter?: { type?: string }) =>
      filter?.type === 'mcp' ? [MCP_A] : [],
    );
    renderPicker({ skills: ['ghost-a', 'ghost-b'], mcps: [] });
    fireEvent.click(screen.getByRole('button', { name: /^技能/ }));
    expect(await screen.findByText('尚未安装任何技能；另有 2 个不可用引用')).toBeInTheDocument();
  });

  it('移除失败 → 行内错误文案（与写穿错误同一处）+ onChanged 仍被调', async () => {
    mockCandidates();
    removeTeamCapability.mockRejectedValue(new Error('该引用已不存在'));
    const onChanged = vi.fn().mockResolvedValue(undefined);
    renderPicker(MIXED, onChanged);
    fireEvent.click(await screen.findByRole('button', { name: '移除不可用引用：dead-mcp' }));
    expect(await screen.findByText('该引用已不存在')).toBeInTheDocument();
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });
});

describe('TeamCapabilityPicker — 形态 A：不在候选的引用并入「不可用」（评审修复）', () => {
  it('插件停用的 MCP（不在候选也不在 unresolved*）→ 出现在不可用组、可移除；计数 1/1', async () => {
    // 候选池滤掉 pluginDisabled → plugin-mcp 无候选行；主进程口径里它仍「可解析」
    //（unresolvedMcps 为空）——picker 侧结构性兜底：并入不可用组，可见、可移除
    mockResourceList.mockImplementation(async (filter?: { type?: string }) =>
      filter?.type === 'mcp' ? [MCP_A] : [],
    );
    const onChanged = vi.fn().mockResolvedValue(undefined);
    renderPicker({ skills: [], mcps: ['mcp-alpha', 'plugin-mcp'] }, onChanged);
    expect(await screen.findByText('不可用（1）')).toBeInTheDocument();
    expect(screen.getByText('plugin-mcp')).toBeInTheDocument();
    // 小标是「不可用」（非主进程 unresolved* 的「已失效」）
    expect(screen.getByText('不可用')).toBeInTheDocument();
    // 计数 = selected ∩ 候选 slug = 1/1（把 plugin-mcp 算进 X 会得到 2/1）
    expect(screen.getByText('1/1')).toBeInTheDocument();
    expect(screen.queryByText('2/1')).not.toBeInTheDocument();
    // 可移除（写穿同款）
    fireEvent.click(screen.getByRole('button', { name: '移除不可用引用：plugin-mcp' }));
    await waitFor(() => expect(removeTeamCapability).toHaveBeenCalledWith('team-1', 'mcp', 'plugin-mcp'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('候选拉取失败 → 已选项不被判为不可用（不误杀），行内错误显示', async () => {
    mockResourceList.mockRejectedValue(new Error('资源库拉取失败'));
    renderPicker({ skills: [], mcps: ['mcp-alpha'] });
    expect(await screen.findByText('资源库拉取失败')).toBeInTheDocument();
    // 候选域未成功落定 → 不判不可用（拉取失败窗口把已选项全判死是假阳性）
    expect(screen.queryByText('不可用（1）')).not.toBeInTheDocument();
    expect(screen.queryByText('不可用')).not.toBeInTheDocument();
  });

  it('候选拉取在途不判不可用（loaded 闸）；落定后才出现不可用组', async () => {
    // MCP / 技能两类候选一起拉（Promise.all）——收齐全部 resolve 再放行
    const resolvers: Array<(items: ResourceItem[]) => void> = [];
    mockResourceList.mockImplementation(
      () => new Promise<ResourceItem[]>((resolve) => { resolvers.push(resolve); }),
    );
    renderPicker({ skills: [], mcps: ['mcp-alpha', 'plugin-mcp'] });
    // 在途窗口：已选项不闪成「不可用」——断言 plugin-mcp 本身不在文档、且
    // 不出现任何「不可用（N）」组头（T6 加固：原只查「不可用（1）」字面，对
    // 「摘掉 loaded 闸」的变异空洞——候选为空时组头计数会变 2，字面断言照样过）
    expect(screen.queryByText('plugin-mcp')).not.toBeInTheDocument();
    expect(screen.queryByText(/不可用（\d+）/)).not.toBeInTheDocument();
    for (const resolve of resolvers) resolve([MCP_A]);
    expect(await screen.findByText('不可用（1）')).toBeInTheDocument();
    expect(screen.getByText('plugin-mcp')).toBeInTheDocument();
  });
});

describe('TeamCapabilityPicker — 页签与候选渲染', () => {
  it('渲染两页签「MCP / 技能」（无工具页签）与说明文案', async () => {
    mockCandidates();
    renderPicker();
    // 页签按钮 accessible name 含计数（如「MCP 0/0」），按前缀匹配
    expect(screen.getByRole('button', { name: /^MCP/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^技能/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^工具/ })).not.toBeInTheDocument();
    expect(
      await screen.findByText('团队附加能力只在从本团队发起的会话里生效；成员自身的配置不变。改动在该团队的空闲回合后生效。'),
    ).toBeInTheDocument();
  });

  it('候选只列 installed && !pluginDisabled 项；候选带 workspaceId 拉取', async () => {
    mockCandidates();
    renderPicker({ skills: [], mcps: [] });
    // MCP 页签默认激活：2 个 MCP 候选按名称渲染
    expect(await screen.findByText('MCP 甲')).toBeInTheDocument();
    expect(screen.getByText('MCP 乙')).toBeInTheDocument();
    // 切到技能页签：未安装技能不出现
    fireEvent.click(screen.getByRole('button', { name: /^技能/ }));
    expect(await screen.findByText('技能一')).toBeInTheDocument();
    expect(screen.queryByText('技能二')).not.toBeInTheDocument();
    // 候选拉取照 CapabilityPanel 先例：type 分流 + workspaceId 上下文
    expect(mockResourceList).toHaveBeenCalledWith({ type: 'mcp', workspaceId: 'ws-1' });
    expect(mockResourceList).toHaveBeenCalledWith({ type: 'skill', workspaceId: 'ws-1' });
  });

  it('页签右侧计数「已选/总数」按当前 value 与候选总数', async () => {
    mockCandidates();
    renderPicker({ skills: ['skill-one'], mcps: ['mcp-alpha'] });
    expect(await screen.findByText('1/2')).toBeInTheDocument(); // MCP：1 已选 / 2 候选
    fireEvent.click(screen.getByRole('button', { name: /^技能/ }));
    // 技能：1 已选 / 1 已装候选。分组后（任务 12）组头也显示 n/m——「1/1」同时
    // 出现在页签头与未分类组头，页签计数在页签按钮范围内断言
    const skillTab = await screen.findByRole('button', { name: /^技能/ });
    expect(within(skillTab).getByText('1/1')).toBeInTheDocument();
  });

  it('空态：无候选显示「尚未注册任何 MCP」/「尚未安装任何技能」', async () => {
    renderPicker();
    expect(await screen.findByText('尚未注册任何 MCP')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^技能/ }));
    expect(await screen.findByText('尚未安装任何技能')).toBeInTheDocument();
  });
});

describe('TeamCapabilityPicker — 写穿勾选', () => {
  it('勾选 MCP → addTeamCapability(teamId, "mcp", slug)，随后 onChanged', async () => {
    mockCandidates();
    const onChanged = vi.fn().mockResolvedValue(undefined);
    renderPicker({ skills: [], mcps: [] }, onChanged);
    const box = await screen.findByLabelText('mcp-alpha') as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    await waitFor(() => expect(addTeamCapability).toHaveBeenCalledWith('team-1', 'mcp', 'mcp-alpha'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    // 请求进行中 checkbox 禁用（防连点乱序）；结束后恢复
    await waitFor(() => expect(screen.getByLabelText('mcp-alpha')).toBeEnabled());
  });

  it('取消勾选技能 → removeTeamCapability(teamId, "skill", slug)', async () => {
    mockCandidates();
    renderPicker({ skills: ['skill-one'], mcps: [] });
    fireEvent.click(screen.getByRole('button', { name: /^技能/ }));
    const box = (await screen.findByLabelText('skill-one')) as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    await waitFor(() => expect(removeTeamCapability).toHaveBeenCalledWith('team-1', 'skill', 'skill-one'));
    expect(addTeamCapability).not.toHaveBeenCalled();
  });

  it('addTeamCapability reject → 行内错误文案 + onChanged 仍被调（勾选态回落）', async () => {
    mockCandidates();
    addTeamCapability.mockRejectedValue(new Error('该 MCP 已下线，无法添加'));
    const onChanged = vi.fn().mockResolvedValue(undefined);
    renderPicker({ skills: [], mcps: [] }, onChanged);
    fireEvent.click(await screen.findByLabelText('mcp-alpha'));
    expect(await screen.findByText('该 MCP 已下线，无法添加')).toBeInTheDocument();
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(addTeamCapability).toHaveBeenCalledWith('team-1', 'mcp', 'mcp-alpha');
  });

  it('busy 闸门覆盖 onChanged 重读窗口（评审 I-3）：resolve 前禁用、重读落定前仍禁用、二次点击不触发第二次 store 调用', async () => {
    mockCandidates();
    // 手控 deferred promise：分别挂起 store 调用与重读两个阶段
    let resolveAdd!: () => void;
    let resolveOnChanged!: () => void;
    addTeamCapability.mockImplementation(
      () => new Promise<void>((resolve) => { resolveAdd = resolve; }),
    );
    const onChanged = vi.fn().mockImplementation(
      () => new Promise<void>((resolve) => { resolveOnChanged = resolve; }),
    );
    renderPicker({ skills: [], mcps: [] }, onChanged);
    const box = (await screen.findByLabelText('mcp-alpha')) as HTMLInputElement;

    fireEvent.click(box);
    expect(addTeamCapability).toHaveBeenCalledTimes(1);
    // store 调用挂起 → 全部 checkbox 禁用
    expect(screen.getByLabelText('mcp-alpha')).toBeDisabled();

    // store 调用 resolve、重读在途：busy 仍覆盖重读窗口（修复前此处已恢复可用）
    resolveAdd();
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText('mcp-alpha')).toBeDisabled();

    // 挂起窗口内的第二次点击不触发第二次 store 调用
    fireEvent.click(screen.getByLabelText('mcp-alpha'));
    expect(addTeamCapability).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledTimes(1);

    // 重读完成 → 闸门放开
    resolveOnChanged();
    await waitFor(() => expect(screen.getByLabelText('mcp-alpha')).toBeEnabled());
  });
});

describe('TeamCapabilityPicker — 候选拉取失败的「无法核对」组（T6 可选项落地）', () => {
  it('拉取失败：已选但不在 unresolved* 的 ref 单列「无法核对」组、保留移除按钮；空态不声称「尚未注册」', async () => {
    mockResourceList.mockRejectedValue(new Error('资源库拉取失败'));
    const onChanged = vi.fn().mockResolvedValue(undefined);
    renderPicker({ skills: [], mcps: ['mcp-alpha', 'gone-mcp'], unresolvedMcps: ['gone-mcp'] }, onChanged);

    // 行内错误照旧；空态不声称「尚未注册任何 MCP」（候选域不完整 ≠ 没有候选）
    expect(await screen.findByText('资源库拉取失败')).toBeInTheDocument();
    expect(screen.getByText('候选清单拉取失败，已选项暂无法核对（可移除）')).toBeInTheDocument();
    // 「无法核对」组只列已选但无主进程口径可对照的 ref；gone-mcp 有主进程口径
    //（unresolved*）→ 走「不可用」组照常可见，不重复进「无法核对」
    expect(screen.getByText('无法核对（1）')).toBeInTheDocument();
    expect(screen.getByText('mcp-alpha')).toBeInTheDocument();
    expect(screen.getByText('不可用（1）')).toBeInTheDocument();
    expect(screen.getByText('gone-mcp')).toBeInTheDocument();
    // 保留移除按钮（引用不可见则永远清不掉）
    fireEvent.click(screen.getByRole('button', { name: '移除无法核对引用：mcp-alpha' }));
    await waitFor(() => expect(removeTeamCapability).toHaveBeenCalledWith('team-1', 'mcp', 'mcp-alpha'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('写穿成功后的 setError(null) 不清掉「无法核对」组与拉取失败空态（修复波 M7：组派生自独立 candidatesFailed）', async () => {
    mockResourceList.mockRejectedValue(new Error('资源库拉取失败'));
    const onChanged = vi.fn().mockResolvedValue(undefined);
    renderPicker({ skills: [], mcps: ['mcp-alpha'] }, onChanged);
    fireEvent.click(await screen.findByRole('button', { name: '移除无法核对引用：mcp-alpha' }));
    await waitFor(() => expect(removeTeamCapability).toHaveBeenCalledWith('team-1', 'mcp', 'mcp-alpha'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));

    // 改前：组从共用的 error 派生——移除入口开局 setError(null) 后组消失、空态
    // 又声称「尚未注册」（候选明明是拉取失败而非没有）。改后：组与空态派生自
    // 独立的拉取失败态，写穿错误清不掉它
    expect(await screen.findByText('无法核对（1）')).toBeInTheDocument();
    expect(screen.getByText('候选清单拉取失败，已选项暂无法核对（可移除）')).toBeInTheDocument();
    expect(screen.queryByText('尚未注册任何 MCP')).not.toBeInTheDocument();
  });

  it('拉取成功落定后「无法核对」组消失（ref 归入「不可用」判定面）', async () => {
    mockResourceList.mockImplementation(async (filter?: { type?: string }) =>
      filter?.type === 'mcp' ? [MCP_A] : [],
    );
    renderPicker({ skills: [], mcps: ['mcp-alpha', 'plugin-mcp'] });
    // 拉取落定：plugin-mcp 进「不可用」组；无「无法核对」组
    expect(await screen.findByText('不可用（1）')).toBeInTheDocument();
    expect(screen.queryByText(/无法核对/)).not.toBeInTheDocument();
  });
});

describe('TeamCapabilityPicker — 技能页签按分类分组与整组勾选（任务 12）', () => {
  it('候选不含插件技能；按分类分组，组头带三态勾选框与计数', async () => {
    mockGroupCandidates();
    renderPicker({ skills: ['skill-doc-a'], mcps: [] });
    fireEvent.click(screen.getByRole('button', { name: /^技能/ }));

    // 插件来源技能不进候选（主进程团队能力校验只认 listInstalled——内置 / hub /
    // 自定义，插件技能挂不上团队；现状是列出来但勾了必报错）
    expect(await screen.findByText('文档技能甲')).toBeInTheDocument();
    expect(screen.queryByLabelText('skill-plug-e')).not.toBeInTheDocument();

    // 分组渲染：组头 = 三态勾选框（aria-label「启用 <分类> 全部技能」）+ 组名 + 计数
    const docHead = screen.getByRole('checkbox', { name: '启用 文档 全部技能' }) as HTMLInputElement;
    const sysHead = screen.getByRole('checkbox', { name: '启用 系统预置 全部技能' }) as HTMLInputElement;
    expect(screen.getByText('文档')).toBeInTheDocument();
    expect(screen.getByText('系统预置')).toBeInTheDocument();
    // 组序：系统预置 → 其余按名称（C9/C10 口径；组序模型单测另锁，这里锁接线）
    const sysLabel = screen.getByText('系统预置');
    const docLabel = screen.getByText('文档');
    expect(sysLabel.compareDocumentPosition(docLabel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 计数 n/m 按「组内全部候选」：文档 1/3（部分选中 → indeterminate）、系统预置 0/2
    expect(screen.getByText('1/3')).toBeInTheDocument();
    expect(screen.getByText('0/2')).toBeInTheDocument();
    expect(docHead.indeterminate).toBe(true);
    expect(docHead.checked).toBe(false);
    expect(sysHead.checked).toBe(false);
    expect(sysHead.indeterminate).toBe(false);

    // 行样式不变：复选框（aria-label = slug）+ 名称 + 括号里的 slug
    expect(screen.getByLabelText('skill-doc-a')).toBeInTheDocument();
    expect(screen.getByText('(skill-doc-a)')).toBeInTheDocument();
  });

  it('组头类名契约（D3 修复轮）：组名 span 单行截断（min-w-0 truncate）+ title 全名，计数 shrink-0 恒在、行高 h-7', async () => {
    mockGroupCandidates();
    renderPicker({ skills: [], mcps: [] });
    fireEvent.click(screen.getByRole('button', { name: /^技能/ }));
    await screen.findByText('文档');
    const head = screen.getByText('文档').closest('.h-7') as HTMLElement;
    expect(head.classList.contains('h-7')).toBe(true);
    const label = head.querySelector('span.min-w-0.truncate');
    expect(label, '组头应有截断的组名 span').not.toBeNull();
    expect(label!.textContent).toBe('文档');
    expect(label!.getAttribute('title')).toBe('文档');
    const count = label!.nextElementSibling;
    expect(count?.classList.contains('shrink-0')).toBe(true);
    expect(count?.textContent).toBe('0/3');
  });

  it('勾整组：组内未选中的逐条 addTeamCapability，按顺序；全程 busy；onChanged 只调一次', async () => {
    mockGroupCandidates();
    // 首条 add 挂起（deferred）、后续立即 resolve——观察中途 busy 与写序
    let releaseFirst!: () => void;
    let first = true;
    addTeamCapability.mockImplementation(() => {
      if (first) {
        first = false;
        return new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      return Promise.resolve();
    });
    const onChanged = vi.fn().mockResolvedValue(undefined);
    renderPicker({ skills: [], mcps: [] }, onChanged);
    fireEvent.click(screen.getByRole('button', { name: /^技能/ }));

    fireEvent.click(await screen.findByRole('checkbox', { name: '启用 文档 全部技能' }));

    // 逐条写：首条已在途，不是一把梭整组一次调用
    expect(addTeamCapability).toHaveBeenCalledTimes(1);
    expect(addTeamCapability).toHaveBeenCalledWith('team-1', 'skill', 'skill-doc-a');
    // 全程 busy：首条在途时组头勾选框与每行复选框一律禁用（含别的组）
    expect(screen.getByRole('checkbox', { name: '启用 文档 全部技能' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: '启用 系统预置 全部技能' })).toBeDisabled();
    expect(screen.getByLabelText('skill-doc-a')).toBeDisabled();
    expect(screen.getByLabelText('skill-sys-d')).toBeDisabled();

    releaseFirst();
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    // 组内 3 条按列表顺序逐条写（invocationCallOrder 全局单调；跨 mock 断言全部写完才重读）
    expect(addTeamCapability).toHaveBeenCalledTimes(3);
    expect(addTeamCapability).toHaveBeenNthCalledWith(1, 'team-1', 'skill', 'skill-doc-a');
    expect(addTeamCapability).toHaveBeenNthCalledWith(2, 'team-1', 'skill', 'skill-doc-b');
    expect(addTeamCapability).toHaveBeenNthCalledWith(3, 'team-1', 'skill', 'skill-doc-c');
    // 逐条按列表顺序（invocationCallOrder 全局单调，末次调用序最大）；跨 mock 断言
    // 三条全部写完才走收尾重读
    const [firstOrder, secondOrder, thirdOrder] = addTeamCapability.mock.invocationCallOrder;
    expect(firstOrder!).toBeLessThan(secondOrder!);
    expect(secondOrder!).toBeLessThan(thirdOrder!);
    expect(thirdOrder!).toBeLessThan(onChanged.mock.invocationCallOrder[0]!);
    expect(removeTeamCapability).not.toHaveBeenCalled();
    // 重读落定后闸门放开
    await waitFor(() => expect(screen.getByLabelText('skill-doc-a')).toBeEnabled());
  });

  it('部分选中的组点组头 = 补齐全选：只写未选中的，已选的不重写', async () => {
    mockGroupCandidates();
    const onChanged = vi.fn().mockResolvedValue(undefined);
    renderPicker({ skills: ['skill-doc-b'], mcps: [] }, onChanged);
    fireEvent.click(screen.getByRole('button', { name: /^技能/ }));
    // some 态（1/3，indeterminate）→ 点击 → 全选方向：只补未选中的两条
    const head = (await screen.findByRole('checkbox', { name: '启用 文档 全部技能' })) as HTMLInputElement;
    expect(head.indeterminate).toBe(true);
    fireEvent.click(head);
    await waitFor(() => expect(addTeamCapability).toHaveBeenCalledTimes(2));
    expect(addTeamCapability).toHaveBeenCalledWith('team-1', 'skill', 'skill-doc-a');
    expect(addTeamCapability).toHaveBeenCalledWith('team-1', 'skill', 'skill-doc-c');
    // 已处于目标状态的那条不重写
    expect(addTeamCapability).not.toHaveBeenCalledWith('team-1', 'skill', 'skill-doc-b');
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('取消整组：组内已选中的逐条 removeTeamCapability', async () => {
    mockGroupCandidates();
    const onChanged = vi.fn().mockResolvedValue(undefined);
    renderPicker({ skills: ['skill-doc-a', 'skill-doc-b', 'skill-doc-c'], mcps: [] }, onChanged);
    fireEvent.click(screen.getByRole('button', { name: /^技能/ }));

    const head = (await screen.findByRole('checkbox', { name: '启用 文档 全部技能' })) as HTMLInputElement;
    expect(head.checked).toBe(true); // 全选态
    fireEvent.click(head); // → 取消整组
    await waitFor(() => expect(removeTeamCapability).toHaveBeenCalledTimes(3));
    expect(removeTeamCapability).toHaveBeenNthCalledWith(1, 'team-1', 'skill', 'skill-doc-a');
    expect(removeTeamCapability).toHaveBeenNthCalledWith(2, 'team-1', 'skill', 'skill-doc-b');
    expect(removeTeamCapability).toHaveBeenNthCalledWith(3, 'team-1', 'skill', 'skill-doc-c');
    const [firstOrder, secondOrder, thirdOrder] = removeTeamCapability.mock.invocationCallOrder;
    expect(firstOrder!).toBeLessThan(secondOrder!);
    expect(secondOrder!).toBeLessThan(thirdOrder!);
    expect(addTeamCapability).not.toHaveBeenCalled();
    // 整组取消也只重读一次
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('整组勾选中途失败即停：显示那条错误，onChanged 调一次，后面的不再写', async () => {
    mockGroupCandidates();
    // 第二条失败：错误停在这一条，第三条不再写
    addTeamCapability.mockImplementation((_teamId: unknown, _type: unknown, slug: unknown) =>
      slug === 'skill-doc-b'
        ? Promise.reject(new Error('技能乙已被删除，无法添加'))
        : Promise.resolve(),
    );
    const onChanged = vi.fn().mockResolvedValue(undefined);
    renderPicker({ skills: [], mcps: [] }, onChanged);
    fireEvent.click(screen.getByRole('button', { name: /^技能/ }));

    fireEvent.click(await screen.findByRole('checkbox', { name: '启用 文档 全部技能' }));
    // 行内错误显示的是失败那一条的文案
    expect(await screen.findByText('技能乙已被删除，无法添加')).toBeInTheDocument();
    // 即停：只写了前两条，第三条没写
    expect(addTeamCapability).toHaveBeenCalledTimes(2);
    expect(addTeamCapability).toHaveBeenNthCalledWith(2, 'team-1', 'skill', 'skill-doc-b');
    expect(addTeamCapability).not.toHaveBeenCalledWith('team-1', 'skill', 'skill-doc-c');
    // 失败也只重读一次；闸门放开（busy 不卡死）
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByLabelText('skill-doc-c')).toBeEnabled());
  });
});
