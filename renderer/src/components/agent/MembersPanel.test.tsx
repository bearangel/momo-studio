// renderer/src/components/agent/MembersPanel.test.tsx
//
// v25 Task 12：AgentsView Tab 1「智能体成员」面板测试（spec §6.1）。
// 2026-10-22 卡片化流式布局：成员卡片 = icon emoji + 名称 + 模型 + ⭐默认会话标记
// + 状态徽标 + 说明（def.description 直出，空 →「暂无说明」占位）
// + 卡内 hover 操作（启动/停止、设为默认会话、编辑、移出工作空间）。
// 移出被 leader 守卫拦截时 alert blockedTeams 团队名（spec §7）。
//
// Mock 策略（momo-test-rules）：
//   - 子弹窗（MemberEditDialog）桩化，隔离 panel ↔ dialog 耦合，
//     聚焦按钮渲染与回调传递；
//   - store 为真实 zustand 实例，setState 注入状态与 action 桩（不 mock store 模块）；
//   - 成员操作全部走 store action（startMember/stopMember/removeMember/setDefaultAgent），
//     断言生产消费的字段（instanceId / workspaceId）。
//
// 插件总闸 Task 13（2026-12-05 设计 R6；预览定值 §1）：成员卡片是管理面——所属插件在当前
// 工作空间停用的成员**保留并标「插件已停用」**：状态胶囊第三态、不渲染启动 / 停止、「设为默认」
// 禁用，编辑 / 移出照常。在线 / 不可用一律经 lib/member-status 判（被挂起的成员仍保留
// lastRunning = true，夹具照此造，才能杀死「仍按 lastRunning 判」的变异）。
//
// 卡片的模型名（2026-12-15 成员级模型配置，spec §9.2）：显示生效模型（member.effectiveModel =
// 成员配置 ?? 定义，electron rowToMember 恒带键），不再读 def.modelName；成员单独设置了模型时
// 带「单独设置」中性徽标（右缘、不进文档流、悬停让位——底行右端是 hover 操作行的常驻占位）。
// 夹具按真实载荷形状带 modelOverride / effectiveModel / apiKeyOverrideProviderId。
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { AgentDefinition, Team, Workspace, WorkspaceAgentMember } from '../../ipc/types';
import { BADGE_TONE_CLASSES } from '../ui/Badge';
import { cn } from '../../lib/cn';

// ---- 子弹窗桩：占位渲染 + 暴露 onClose 触发点 ----
const editDialogMock = vi.fn();
vi.mock('./MemberEditDialog', () => ({
  MemberEditDialog: (props: {
    member: WorkspaceAgentMember;
    def: AgentDefinition;
    onClose: () => void;
  }) => {
    editDialogMock(props);
    return (
      <div data-testid="member-edit-dialog">
        <span>编辑成员：{props.def.name}</span>
        <button type="button" onClick={props.onClose}>close-edit-dialog</button>
      </div>
    );
  },
}));

// 统一配置弹窗桩：记录 mode / source，避免在面板测试里拉起整张表单
const configDialogMock = vi.fn();
vi.mock('./AgentConfigDialog', () => ({
  AgentConfigDialog: (props: { mode: string; source: string; onClose: () => void }) => {
    configDialogMock(props);
    return <div data-testid="agent-config-dialog">{`${props.mode}:${props.source}`}</div>;
  },
}));

// 延迟导入，确保 mock 已注册
const { MembersPanel } = await import('./MembersPanel');
const { useAgentStore } = await import('../../stores/agent.store');
const { useWorkspaceStore } = await import('../../stores/workspace.store');
const { useSessionStore } = await import('../../stores/session.store');
const { useUiStore } = await import('../../stores/ui.store');

const WS: Workspace = {
  id: 'ws-1',
  name: '测试工作空间',
  description: '',
  directoryPath: '/tmp/ws',
  gitInitialized: true,
  createdAt: '',
  ownerId: 'u',
  iconEmoji: '📁',
  defaultAgentInstanceId: 'inst-1',
};

const DEF_1: AgentDefinition = {
  id: 'def-1',
  name: '编码助手',
  slug: 'coder',
  version: '1.0.0',
  runtime: 'declarative',
  systemPrompt: '',
  defaultTools: [{ kind: 'builtin', ref: 'read_file' }],
  source: 'custom',
  description: '根据需求实现代码并遵循项目规范',
  iconEmoji: '🤖',
  defaultMcps: [],
  defaultSkills: [],
  workspaceId: null,
  modelProviderId: 'p1',
  modelName: 'gpt-4o',
};

const DEF_2: AgentDefinition = {
  ...DEF_1,
  id: 'def-2',
  name: '评审员',
  slug: 'reviewer',
  iconEmoji: '🔍',
  description: '',
  modelProviderId: 'p2',
  modelName: 'claude-sonnet',
};

/** 默认会话智能体（inst-1，运行中）；模型跟随定义 def-1（p1 / gpt-4o） */
const MEMBER_DEFAULT: WorkspaceAgentMember = {
  instanceId: 'inst-1',
  workspaceId: 'ws-1',
  agentDefinitionId: 'def-1',
  agentUserId: '@coder:local',
  agentName: '编码助手',
  iconEmoji: '🤖',
  hasApiKeyOverride: false,
  lastRunning: true,
  createdAt: '',
  modelOverride: null,
  effectiveModel: { providerId: 'p1', modelName: 'gpt-4o', thinkingJson: null },
  apiKeyOverrideProviderId: null,
};

/** 普通成员（inst-2，已停止）；模型跟随定义 def-2（p2 / claude-sonnet） */
const MEMBER_NORMAL: WorkspaceAgentMember = {
  ...MEMBER_DEFAULT,
  instanceId: 'inst-2',
  agentDefinitionId: 'def-2',
  agentUserId: '@reviewer:local',
  agentName: '评审员',
  lastRunning: false,
  effectiveModel: { providerId: 'p2', modelName: 'claude-sonnet', thinkingJson: null },
};

/**
 * 单独设置了模型的成员（inst-4；定义 def-2 是 p2 / claude-sonnet，成员覆盖成 p1 / deepseek-chat）：
 * 卡片要显示的是生效模型 deepseek-chat，不是定义的 claude-sonnet——两者不同的夹具才杀得掉
 * 「仍读 def.modelName」的变异。
 */
const MEMBER_OVERRIDE: WorkspaceAgentMember = {
  ...MEMBER_NORMAL,
  instanceId: 'inst-4',
  agentUserId: '@reviewer-2:local',
  modelOverride: { providerId: 'p1', modelName: 'deepseek-chat', thinkingJson: null },
  effectiveModel: { providerId: 'p1', modelName: 'deepseek-chat', thinkingJson: null },
};

/** 导航员（插件自带的智能体；def 行——成员卡片的能力 / 模型 / 说明来源） */
const DEF_NAV: AgentDefinition = {
  ...DEF_1,
  id: 'def-nav',
  name: '导航员',
  slug: 'navigator',
  iconEmoji: '🧭',
  description: '熟悉代码图谱的导航员：按符号查定义与引用',
  modelName: 'glm-4.6',
};

/**
 * 所属插件在本工作空间停用的成员（插件总闸 Task 13）：被挂起，但 lastRunning 仍是 true
 * ——那是用户的在线意图，裸读 lastRunning 会把它显示成「运行中」。
 */
const MEMBER_UNAVAILABLE: WorkspaceAgentMember = {
  ...MEMBER_DEFAULT,
  instanceId: 'inst-3',
  agentDefinitionId: 'def-nav',
  agentUserId: '@navigator:local',
  agentName: '导航员',
  lastRunning: true,
  unavailableReason: 'plugin_disabled',
};

// store action 桩
const loadMembersMock = vi.fn();
const startMemberMock = vi.fn();
const stopMemberMock = vi.fn();
const removeMemberMock = vi.fn();
const setDefaultAgentMock = vi.fn();

let confirmSpy: MockInstance<typeof window.confirm>;
let alertSpy: MockInstance<typeof window.alert>;

beforeEach(() => {
  editDialogMock.mockReset();
  configDialogMock.mockReset();
  loadMembersMock.mockReset().mockResolvedValue(undefined);
  startMemberMock.mockReset().mockResolvedValue(undefined);
  stopMemberMock.mockReset().mockResolvedValue(undefined);
  removeMemberMock.mockReset().mockResolvedValue({ ok: true });
  setDefaultAgentMock.mockReset().mockResolvedValue(undefined);

  useWorkspaceStore.setState({
    workspaces: [WS],
    activeWorkspaceId: 'ws-1',
    loading: false,
    error: null,
    setDefaultAgent: setDefaultAgentMock,
  });

  useAgentStore.setState({
    definitions: [DEF_1, DEF_2],
    members: [MEMBER_DEFAULT, MEMBER_NORMAL],
    teams: [] as Team[],
    builtinSuggestions: {},
    loading: false,
    error: null,
    loadDefinitions: vi.fn(),
    loadMembers: loadMembersMock,
    loadBuiltinSuggestions: vi.fn(),
    addMember: vi.fn(),
    removeMember: removeMemberMock,
    deleteDefinition: vi.fn(),
    updateMemberApiKey: vi.fn(),
    getMemberDeltas: vi.fn(),
    setMemberDeltas: vi.fn(),
    stopMember: stopMemberMock,
    startMember: startMemberMock,
    reset: vi.fn(),
  });

  confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
  alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
});

afterEach(() => {
  confirmSpy.mockRestore();
  alertSpy.mockRestore();
});

async function renderLoaded(): Promise<void> {
  render(<MembersPanel />);
  await waitFor(() => {
    expect(loadMembersMock).toHaveBeenCalledWith('ws-1');
  });
}

/** 定位某成员所在的卡片容器（data-member-card），用于卡内按钮作用域查询 */
function cardOf(name: string): HTMLElement {
  const card = screen.getByText(name).closest<HTMLElement>('[data-member-card]');
  if (!card) throw new Error(`未找到成员卡片：${name}`);
  return card;
}

describe('MembersPanel — 成员卡片渲染', () => {
  it('挂载时按当前 workspace 加载成员列表', async () => {
    await renderLoaded();
    expect(loadMembersMock).toHaveBeenCalledWith('ws-1');
  });

  it('成员卡片渲染 icon emoji、名称、模型与状态徽标', async () => {
    await renderLoaded();
    // icon emoji + 名称
    expect(screen.getByText('编码助手')).toBeInTheDocument();
    expect(screen.getByText('评审员')).toBeInTheDocument();
    // 模型（次级文本）
    expect(screen.getByText('gpt-4o')).toBeInTheDocument();
    expect(screen.getByText('claude-sonnet')).toBeInTheDocument();
    // 状态：inst-1 运行中（Play）/ inst-2 已停止（Pause）——v2.1 P3 图标 lucide 化
    expect(screen.getByText('运行中')).toBeInTheDocument();
    expect(screen.getByText('已停止')).toBeInTheDocument();
  });

  it('卡片直出智能体说明（def.description），无需切资源库查看', async () => {
    await renderLoaded();
    // DEF_1 有说明 → 卡片正文直出
    expect(screen.getByText('根据需求实现代码并遵循项目规范')).toBeInTheDocument();
    // 整卡 title 悬停可见全文（截断不丢信息）
    expect(cardOf('编码助手')).toHaveAttribute('title', '根据需求实现代码并遵循项目规范');
  });

  it('空说明显示「暂无说明」占位且不带 title', async () => {
    await renderLoaded();
    // 仅 DEF_2（description 为空串）一张卡片出现占位
    expect(screen.getAllByText('暂无说明')).toHaveLength(1);
    expect(cardOf('评审员')).not.toHaveAttribute('title');
  });

  it('定义缺失的成员卡片显示「未知」与「暂无说明」，不崩', async () => {
    useAgentStore.setState({
      members: [
        { ...MEMBER_NORMAL, instanceId: 'inst-3', agentDefinitionId: 'def-missing' },
      ],
    });
    render(<MembersPanel />);
    await waitFor(() => {
      expect(loadMembersMock).toHaveBeenCalledWith('ws-1');
    });
    expect(screen.getByText('未知')).toBeInTheDocument();
    expect(screen.getByText('暂无说明')).toBeInTheDocument();
  });

  it('仅默认会话智能体显示 Star 标记；非默认成员提供「设为默认」按钮', async () => {
    await renderLoaded();
    // Star 标记唯一（inst-1 是 defaultAgentInstanceId，title 语义不变）
    expect(screen.getAllByTitle('默认会话智能体')).toHaveLength(1);
    // 非默认成员才有「设为默认」
    expect(screen.getByText('设为默认')).toBeInTheDocument();
  });

  it('空态：无成员时显示空态提示与「+ 新建智能体」入口', async () => {
    useAgentStore.setState({ members: [] });
    render(<MembersPanel />);
    await waitFor(() => {
      expect(loadMembersMock).toHaveBeenCalledWith('ws-1');
    });
    expect(screen.getByText('本工作空间暂无智能体成员')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ 新建智能体' })).toBeInTheDocument();
  });
});

// ── 卡片显示生效模型（2026-12-15 成员级模型配置，spec §9.2）：成员配置 ?? 定义；有成员覆盖时带「单独设置」中性徽标 ──
describe('MembersPanel — 卡片显示生效模型（spec 2026-12-15 §9.2）', () => {
  /**
   * 「单独设置」徽标：徽章原子件的基类 + 中性档 + 悬停让位。徽标不进文档流——它挂在一个贴底的定位壳里
   * （见下方「卡片底行」一组的 BADGE_ANCHOR_CLASS），不参与「模型名 + hover 操作行」的宽度分配。
   */
  const MODEL_BADGE_CLASS = cn(
    'inline-flex h-5 items-center gap-1 rounded px-2 text-xs font-medium',
    BADGE_TONE_CLASSES.neutral,
    'group-hover:hidden',
  );

  it('跟随定义的成员：显示生效模型（= 定义的模型），不带「单独设置」标记，也不出任何密钥相关文案', async () => {
    await renderLoaded();
    const card = cardOf('编码助手');
    expect(within(card).getByText('gpt-4o')).toBeInTheDocument();
    expect(within(card).queryByText('未配置')).not.toBeInTheDocument();
    expect(within(card).queryByText('单独设置')).not.toBeInTheDocument();
    // 没有覆盖密钥的常态下，卡片上不出现密钥字样（密钥输入入口 557175b7 已移除，本分支不恢复）
    expect(within(card).queryByText(/密钥|API ?key/i)).not.toBeInTheDocument();
  });

  it('单独设置了模型的成员：显示生效模型（成员配置），不是定义的模型；带「单独设置」中性徽标', async () => {
    useAgentStore.setState({ members: [MEMBER_DEFAULT, MEMBER_OVERRIDE] });
    await renderLoaded();
    const card = cardOf('评审员');
    // 生效模型 = 成员覆盖 p1 / deepseek-chat；定义 def-2 的 claude-sonnet 不上卡片
    expect(within(card).getByText('deepseek-chat')).toBeInTheDocument();
    expect(within(card).queryByText('claude-sonnet')).not.toBeInTheDocument();
    const badge = within(card).getByText('单独设置');
    expect(badge.className).toBe(MODEL_BADGE_CLASS);
    expect(badge).toHaveAttribute('title', '已为此成员单独设置模型，不跟随定义');
    // 徽标本身不带定位类：定位在它的壳上（壳不进文档流、悬停让位）
    expect(badge).toHaveClass('group-hover:hidden');
    expect(badge).not.toHaveClass('absolute', 'shrink-0');
    // 同一张卡片只此一处；跟随定义的那张不带标记
    expect(within(card).getAllByText('单独设置')).toHaveLength(1);
    expect(within(cardOf('编码助手')).queryByText('单独设置')).not.toBeInTheDocument();
  });

  it('生效模型为空（定义与成员都没有模型）→ 卡片显示「未配置」，不带标记', async () => {
    useAgentStore.setState({
      definitions: [{ ...DEF_2, modelProviderId: null, modelName: '' }],
      members: [{ ...MEMBER_NORMAL, instanceId: 'inst-nc', modelOverride: null, effectiveModel: null }],
    });
    await renderLoaded();
    const card = cardOf('评审员');
    expect(within(card).getByText('未配置')).toBeInTheDocument();
    expect(within(card).queryByText('claude-sonnet')).not.toBeInTheDocument();
    expect(within(card).queryByText('单独设置')).not.toBeInTheDocument();
  });

  it('生效模型的模型名是空串 → 同样显示「未配置」（空串 / null / 缺键一个口径，经 session-model-label 的 modelLabelOf）', async () => {
    useAgentStore.setState({
      members: [
        {
          ...MEMBER_NORMAL,
          instanceId: 'inst-nc2',
          modelOverride: null,
          effectiveModel: { providerId: 'p2', modelName: '', thinkingJson: null },
        },
      ],
    });
    await renderLoaded();
    const card = cardOf('评审员');
    expect(within(card).getByText('未配置')).toBeInTheDocument();
    expect(within(card).queryByText('单独设置')).not.toBeInTheDocument();
  });

  it('徽标是中性档（引徽章同源常量 BADGE_TONE_CLASSES.neutral）：不用强调色 / 状态色', async () => {
    useAgentStore.setState({ members: [MEMBER_OVERRIDE] });
    await renderLoaded();
    const badge = within(cardOf('评审员')).getByText('单独设置');
    expect(badge.className).toContain(BADGE_TONE_CLASSES.neutral);
    for (const cls of BADGE_TONE_CLASSES.accent.split(' ')) {
      expect(badge).not.toHaveClass(cls);
    }
  });
});

// ── 界面 bug 修复（控制者 2026-12-17 裁定）：卡片的模型名不再被悬停操作行挤没 ──
// 根因（真 Chromium 复现，数字见任务报告）：hover 操作行常驻占位（五个按钮 243px），窄卡片（内容宽
// 216–296px，三列及以上的布局）里模型名分不到宽度，被压成 0–4px 的残笔。
// 修法：底行允许换行 + 模型名保底 80px——「模型名 + 操作行」放得下的卡片仍单行（模型名盒子宽度与改前
// 相同，宽卡片逐像素不变）；放不下时操作行换到下一行，模型名独占一行（静息 / 悬停都可读），悬停不改变
// 卡片高度。按钮的数量、文案与顺序不动（10-22 预览合同的定值）。
// jsdom 算不了布局：这里锁类名契约与结构，实测数字与截图见任务报告。
describe('MembersPanel — 卡片底行：模型名不被悬停操作行挤没', () => {
  /** 底行：列间距 8px 与改前相同；行间距 4px（4px 网格） */
  const ROW_CLASS = 'relative mt-2.5 flex min-h-[22px] flex-wrap items-center gap-x-2 gap-y-1';
  /** 模型名在行上的那一格：flex-basis 与 min-width 同为 80px——换行判断按 basis 算，单行时也不会被压到 80px 以下 */
  const MODEL_CELL_CLASS = 'flex min-h-[22px] min-w-[80px] grow basis-[80px] items-center';
  /** 模型名文字：盒子不撑满那一格（宽度 = 文字自然宽度、超长才截断——与修复前的盒子逐像素相同）、单行截断 */
  const MODEL_TEXT_CLASS = 'min-w-0 truncate text-[11px] text-tertiary';
  /** 徽标的定位壳：贴底、右缘、22px 高、内容居中——单行时徽标位置与改前相同；换行后落在操作行那一行的右端 */
  const BADGE_ANCHOR_CLASS = 'absolute bottom-0 right-0 flex h-[22px] items-center';
  /**
   * 操作行容器：仍是唯一悬停浮现的元素、右对齐不变。min-h + items-center 让 20px 高的按钮在 22px 行里居中
   * （单行时位置与改前相同）；max-w-full + flex-wrap + justify-end：独占一行仍放不下（卡片宽不到约 267px）时
   * 按钮在自己内部折行、右对齐，全部留在卡片内——单行的宽卡片不触发
   */
  const ACTIONS_CLASS =
    'ml-auto flex min-h-[22px] max-w-full flex-wrap items-center justify-end gap-0.5 whitespace-nowrap opacity-0 transition-opacity group-hover:opacity-100';

  /** 评审员卡（可用、已停止、非默认）：五个按钮齐全的那一张；底行 = 卡片的最后一个子块 */
  async function reviewerRow(): Promise<{ card: HTMLElement; row: HTMLElement }> {
    await renderLoaded();
    return { card: cardOf('评审员'), row: bottomRow(cardOf('评审员')) };
  }
  function bottomRow(card: HTMLElement): HTMLElement {
    const row = card.lastElementChild;
    if (!(row instanceof HTMLElement) || row.tagName !== 'DIV') throw new Error('未找到成员卡片底行');
    return row;
  }
  /** 底行的最后一块 = 操作行容器（instanceof 收窄类型，不用断言） */
  function actionsOf(row: HTMLElement): HTMLElement {
    const actions = row.lastElementChild;
    if (!(actions instanceof HTMLElement)) throw new Error('未找到操作行容器');
    return actions;
  }

  it('底行允许换行；模型名格保底 80px、占满剩余宽度，文字盒子宽度 = 自然宽度、超长才单行截断（类名契约）', async () => {
    const { row } = await reviewerRow();
    expect(row.className).toBe(ROW_CLASS);
    const cell = row.firstElementChild!;
    expect(cell.className).toBe(MODEL_CELL_CLASS);
    expect(cell.firstElementChild!.className).toBe(MODEL_TEXT_CLASS);
    expect(cell.firstElementChild).toHaveTextContent('claude-sonnet');
  });

  it('结构（跟随定义的成员）：底行 = 模型名 + 操作行容器，顺序固定', async () => {
    const { row } = await reviewerRow();
    expect(row.children).toHaveLength(2);
    expect(row.firstElementChild).toHaveClass('grow');
    expect(row.lastElementChild!.className).toBe(ACTIONS_CLASS);
  });

  it('结构（单独设置的成员）：模型名 + 徽标定位壳 + 操作行容器；徽标挂在定位壳里、不进文档流、悬停让位', async () => {
    useAgentStore.setState({ members: [MEMBER_DEFAULT, MEMBER_OVERRIDE] });
    await renderLoaded();
    const row = bottomRow(cardOf('评审员'));
    expect(row.className).toBe(ROW_CLASS);
    expect(row.children).toHaveLength(3);
    expect(row.firstElementChild).toHaveClass('grow');
    expect(within(row).getByText('deepseek-chat')).toHaveClass('truncate');
    const anchor = row.children[1]!;
    expect(anchor.className).toBe(BADGE_ANCHOR_CLASS);
    expect(anchor.firstElementChild).toHaveTextContent('单独设置');
    expect(anchor.firstElementChild).toHaveClass('group-hover:hidden');
    expect(anchor.firstElementChild).not.toHaveClass('absolute');
    expect(row.lastElementChild!.className).toBe(ACTIONS_CLASS);
  });

  it('操作行仍是行内元素、悬停才浮现（静息不覆盖模型名）；按钮数量、文案与顺序不变', async () => {
    const { card, row } = await reviewerRow();
    const actions = actionsOf(row);
    expect(actions.className).toBe(ACTIONS_CLASS);
    expect(actions).not.toHaveClass('absolute', 'hidden', 'group-hover:flex');
    expect(actions).toHaveClass('opacity-0', 'group-hover:opacity-100', 'ml-auto');
    expect(within(actions).getAllByRole('button').map((b) => b.textContent)).toEqual([
      '发起会话',
      '启动',
      '设为默认',
      '编辑',
      '移出',
    ]);
    // 模型名不在操作行里（操作行浮现时不盖住它）
    expect(within(actions).queryByText('claude-sonnet')).not.toBeInTheDocument();
    expect(within(card).getByText('claude-sonnet')).toBeInTheDocument();
  });
});

describe('MembersPanel — 新建智能体入口接线（2026-12-03 统一弹窗）', () => {
  it('点「+ 新建智能体」→ 渲染 AgentConfigDialog（mode=create / source=agentView）', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: '+ 新建智能体' }));

    await waitFor(() => expect(configDialogMock).toHaveBeenCalledTimes(1));
    expect(configDialogMock.mock.calls[0]![0]).toMatchObject({
      mode: 'create',
      source: 'agentView',
    });
    expect(await screen.findByTestId('agent-config-dialog')).toHaveTextContent('create:agentView');
  });
});

describe('MembersPanel — 行内操作触发 store action', () => {
  it('运行中成员点「停止」→ stopMember(instanceId)', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByText('停止'));
    expect(stopMemberMock).toHaveBeenCalledWith('inst-1');
  });

  it('已停止成员点「启动」→ startMember(member, workspaceId)', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByText('启动'));
    expect(startMemberMock).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: 'inst-2' }),
      'ws-1',
    );
  });

  it('非默认成员点「设为默认」→ workspace.store.setDefaultAgent(wsId, instanceId)', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByText('设为默认'));
    expect(setDefaultAgentMock).toHaveBeenCalledWith('ws-1', 'inst-2');
  });

  it('点「编辑」→ 渲染 MemberEditDialog（member + def 数据源为该行成员）', async () => {
    await renderLoaded();
    fireEvent.click(within(cardOf('编码助手')).getByText('编辑'));
    await waitFor(() => {
      expect(screen.getByTestId('member-edit-dialog')).toBeInTheDocument();
    });
    const props = editDialogMock.mock.calls[0]![0];
    expect(props.member.instanceId).toBe('inst-1');
    expect(props.member.agentDefinitionId).toBe('def-1');
    expect(props.def.id).toBe('def-1');
  });

  it('旧「更新密钥」「⚙ 调整能力」按钮已随弹窗合并移除', async () => {
    await renderLoaded();
    expect(screen.queryByText('更新密钥')).not.toBeInTheDocument();
    expect(screen.queryByText('⚙ 调整能力')).not.toBeInTheDocument();
  });

  it('关闭编辑弹窗 → loadMembers 刷新（setMemberDeltas 不内部刷新）', async () => {
    await renderLoaded();
    fireEvent.click(within(cardOf('编码助手')).getByText('编辑'));
    await waitFor(() => {
      expect(screen.getByTestId('member-edit-dialog')).toBeInTheDocument();
    });
    loadMembersMock.mockClear();
    fireEvent.click(screen.getByText('close-edit-dialog'));
    await waitFor(() => {
      expect(loadMembersMock).toHaveBeenCalledWith('ws-1');
    });
    expect(screen.queryByTestId('member-edit-dialog')).not.toBeInTheDocument();
  });
});

describe('MembersPanel — 移出工作空间（leader 守卫路径）', () => {
  it('确认后调用 removeMember(instanceId)', async () => {
    await renderLoaded();
    fireEvent.click(within(cardOf('评审员')).getByText('移出'));
    await waitFor(() => {
      expect(removeMemberMock).toHaveBeenCalledWith('inst-2');
    });
    expect(confirmSpy).toHaveBeenCalled();
  });

  it('confirm 取消 → 不调用 removeMember', async () => {
    confirmSpy.mockReturnValue(false);
    await renderLoaded();
    fireEvent.click(within(cardOf('评审员')).getByText('移出'));
    expect(removeMemberMock).not.toHaveBeenCalled();
  });

  it('被 leader 守卫拦截（ok:false）→ alert blockedTeams 团队名', async () => {
    removeMemberMock.mockResolvedValue({ ok: false, blockedTeams: ['攻坚组', '值班组'] });
    await renderLoaded();
    fireEvent.click(within(cardOf('评审员')).getByText('移出'));
    await waitFor(() => {
      expect(alertSpy).toHaveBeenCalled();
    });
    const message = alertSpy.mock.calls[0]![0] as string;
    expect(message).toContain('攻坚组');
    expect(message).toContain('值班组');
    expect(message).toContain('评审员');
  });
});

describe('MembersPanel — 插件总闸：不可用成员卡片（Task 13，R6；管理面：保留并标「插件已停用」）', () => {
  beforeEach(() => {
    useAgentStore.setState({
      definitions: [DEF_1, DEF_2, DEF_NAV],
      members: [MEMBER_UNAVAILABLE],
    });
  });

  /** 状态胶囊形状 A（定值清单 §1）：既有布局类 + warning 档 */
  const PILL_CLASS =
    'inline-flex shrink-0 items-center gap-1 rounded-full px-[7px] py-px text-[11px] bg-status-warning-tint text-status-warning';
  /** 卡片操作钮（可用成员的样子；定值清单 §1「设为默认」= 它 + disabled:* 四个类） */
  const CARD_OP_BTN = 'rounded px-[5px] py-0.5 text-xs text-secondary transition-colors hover:bg-surface-3 hover:text-primary';
  const CARD_OP_BTN_DISABLED =
    'disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-secondary';
  /** 卡片本体（定值清单 §1「卡片本体不变」） */
  const CARD_CLASS =
    'group rounded-lg border border-subtle bg-surface-1 p-3 transition-colors hover:border-strong hover:bg-surface-2';

  it('状态胶囊第三态：文案「插件已停用」+ 形状 A 类名（warning 档）+ Ban 图标 10 / 2；不是「运行中」也不是「已停止」', async () => {
    await renderLoaded();
    const pill = within(cardOf('导航员')).getByText('插件已停用');
    expect(pill.getAttribute('class')).toBe(PILL_CLASS);
    expect(pill).toHaveClass('bg-status-warning-tint', 'text-status-warning');
    // 图标：Ban（lucide），与既有 Play / Pause 同尺寸同线宽
    const icon = pill.querySelector('svg');
    expect(icon).not.toBeNull();
    expect(icon).toHaveClass('lucide-ban');
    expect(icon).toHaveAttribute('width', '10');
    expect(icon).toHaveAttribute('height', '10');
    expect(icon).toHaveAttribute('stroke-width', '2');
    expect(icon).toHaveAttribute('aria-hidden', 'true');
    // 胶囊里只有图标 + 文案
    expect(pill.textContent).toBe('插件已停用');
    // lastRunning 仍是 true 的成员不再显示成「运行中」
    expect(screen.queryByText('运行中')).not.toBeInTheDocument();
    expect(screen.queryByText('已停止')).not.toBeInTheDocument();
  });

  // 整分支评审修复波（定值清单 §0「不在组件里重造状态色映射」）：胶囊的 warning 档改引徽章同源常量
  // BADGE_TONE_CLASSES.warning——这一处的类串与改前逐字相同（cn 不改这一次序），渲染结果分不出
  // 「引常量」与「抄字面量」，所以除动态断言外另有读源码锁
  it('状态胶囊的 warning 档引 BADGE_TONE_CLASSES.warning（徽章同源），组件源码里不写这对状态色字面量', async () => {
    await renderLoaded();
    const pill = within(cardOf('导航员')).getByText('插件已停用');
    // 引用关系本身：期望值从 BADGE_TONE_CLASSES 动态取——徽章的 warning 档改了这里自动跟随
    expect(pill.className).toBe(
      cn('inline-flex shrink-0 items-center gap-1 rounded-full px-[7px] py-px text-[11px]', BADGE_TONE_CLASSES.warning),
    );
    const src = fs.readFileSync(path.resolve(__dirname, 'MembersPanel.tsx'), 'utf-8');
    expect(src).toMatch(/isUnavailable\s*\?\s*BADGE_TONE_CLASSES\.warning/);
    expect(src).not.toContain('bg-status-warning-tint');
    expect(src).not.toContain('text-status-warning');
  });

  it('启动 / 停止按钮不在 DOM（不是禁用）；「设为默认」渲染并 disabled，类名 = CARD_OP_BTN + disabled:*', async () => {
    await renderLoaded();
    const card = cardOf('导航员');
    expect(within(card).queryByRole('button', { name: '启动' })).not.toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: '停止' })).not.toBeInTheDocument();
    expect(screen.queryByText('启动')).not.toBeInTheDocument();
    expect(screen.queryByText('停止')).not.toBeInTheDocument();

    const setDefault = within(card).getByRole('button', { name: '设为默认' });
    expect(setDefault).toBeDisabled();
    expect(setDefault.getAttribute('class')).toBe(`${CARD_OP_BTN} ${CARD_OP_BTN_DISABLED}`);
    // 点了也不生效
    fireEvent.click(setDefault);
    expect(setDefaultAgentMock).not.toHaveBeenCalled();
  });

  it('编辑 / 移出照常可用（收到的是这一个成员）', async () => {
    await renderLoaded();
    const card = cardOf('导航员');
    expect(within(card).getByText('编辑')).toBeInTheDocument();
    expect(within(card).getByText('移出')).toBeInTheDocument();

    fireEvent.click(within(card).getByText('编辑'));
    await waitFor(() => {
      expect(screen.getByTestId('member-edit-dialog')).toBeInTheDocument();
    });
    expect(editDialogMock.mock.calls[0]![0]).toMatchObject({
      member: { instanceId: 'inst-3', unavailableReason: 'plugin_disabled' },
      def: { id: 'def-nav' },
    });

    fireEvent.click(within(card).getByText('移出'));
    await waitFor(() => {
      expect(removeMemberMock).toHaveBeenCalledWith('inst-3');
    });
    expect(confirmSpy).toHaveBeenCalled();
    // 全程没有任何启停 / 设默认
    expect(startMemberMock).not.toHaveBeenCalled();
    expect(stopMemberMock).not.toHaveBeenCalled();
    expect(setDefaultAgentMock).not.toHaveBeenCalled();
  });

  it('卡片本体不加降级样式（类名与可用成员的卡片逐字相同）；它是默认成员时星标照旧、不出「设为默认」', async () => {
    useWorkspaceStore.setState({ workspaces: [{ ...WS, defaultAgentInstanceId: 'inst-3' }] });
    useAgentStore.setState({ members: [MEMBER_UNAVAILABLE, MEMBER_NORMAL] });
    await renderLoaded();
    // 管理面不隐藏：两张卡片都在
    expect(document.querySelectorAll('[data-member-card]')).toHaveLength(2);
    const unavailableCard = cardOf('导航员');
    expect(unavailableCard.getAttribute('class')).toBe(CARD_CLASS);
    expect(cardOf('评审员').getAttribute('class')).toBe(CARD_CLASS);

    expect(within(unavailableCard).getByTitle('默认会话智能体')).toBeInTheDocument();
    // 渲染条件仍是 workspace && !isDefault：默认成员不出「设为默认」
    expect(within(unavailableCard).queryByText('设为默认')).not.toBeInTheDocument();
  });

  it('可用的离线成员不受影响：「已停止」+ 启动可用 +「设为默认」可用（类名与改前逐字相同）', async () => {
    useAgentStore.setState({ members: [MEMBER_UNAVAILABLE, MEMBER_NORMAL] });
    await renderLoaded();
    const card = cardOf('评审员');
    expect(within(card).getByText('已停止')).toBeInTheDocument();
    expect(within(card).getByText('启动')).toBeEnabled();

    const setDefault = within(card).getByRole('button', { name: '设为默认' });
    expect(setDefault).toBeEnabled();
    expect(setDefault.getAttribute('class')).toBe(CARD_OP_BTN);
    fireEvent.click(setDefault);
    expect(setDefaultAgentMock).toHaveBeenCalledWith('ws-1', 'inst-2');
  });
});

describe('MembersPanel — 卡片就近发起会话（spec 2026-12-14 §3.4）', () => {
  const DEF_BUILTIN: AgentDefinition = {
    ...DEF_1,
    id: 'def-builtin',
    name: '通用助手',
    slug: 'general-assistant',
    source: 'builtin',
  };
  const MEMBER_BUILTIN: WorkspaceAgentMember = {
    ...MEMBER_DEFAULT,
    instanceId: 'inst-builtin',
    agentDefinitionId: 'def-builtin',
    agentUserId: '@general-assistant:local',
    agentName: '通用助手',
    lastRunning: true,
  };

  let createCollabMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    createCollabMock = vi.fn().mockResolvedValue(true);
    useSessionStore.setState({ createCollabSession: createCollabMock, error: null });
    useUiStore.setState({ activeView: 'agents' });
    useAgentStore.setState({
      definitions: [DEF_1, DEF_2, DEF_BUILTIN, DEF_NAV],
      members: [MEMBER_DEFAULT, MEMBER_BUILTIN, MEMBER_UNAVAILABLE],
    });
  });

  it('可用成员（含 builtin）卡片悬停操作条首位渲染「发起会话」，点击建会并切回 im 视图', async () => {
    await renderLoaded();
    const card = cardOf('通用助手');
    const buttons = within(card).getAllByRole('button');
    expect(buttons[0]).toHaveTextContent('发起会话');
    expect(buttons[0]).toHaveClass('bg-surface-active', 'text-accent-600');
    const icon = buttons[0]!.querySelector('svg');
    expect(icon).toHaveAttribute('width', '11');
    expect(icon).toHaveAttribute('height', '11');

    fireEvent.click(buttons[0]!);
    await waitFor(() =>
      expect(createCollabMock).toHaveBeenCalledWith('ws-1', undefined, {
        type: 'agent',
        instanceId: 'inst-builtin',
      }),
    );
    await waitFor(() => expect(useUiStore.getState().activeView).toBe('im'));
  });

  it('建会失败（返回 false）时不切视图，并保留错误提示', async () => {
    createCollabMock.mockImplementation(async () => {
      useSessionStore.setState({ error: '智能体不可用' });
      return false;
    });
    await renderLoaded();
    fireEvent.click(within(cardOf('编码助手')).getByRole('button', { name: '发起会话' }));
    await waitFor(() => expect(createCollabMock).toHaveBeenCalledTimes(1));
    expect(useUiStore.getState().activeView).toBe('agents');
    expect(alertSpy).toHaveBeenCalledWith('智能体不可用');
  });

  it('所属插件已停用的不可用成员卡片不渲染「发起会话」按钮', async () => {
    await renderLoaded();
    const card = cardOf('导航员');
    expect(within(card).queryByRole('button', { name: '发起会话' })).not.toBeInTheDocument();
  });
});
