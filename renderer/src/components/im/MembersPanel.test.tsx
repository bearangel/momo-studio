// renderer/src/components/im/MembersPanel.test.tsx
// MembersPanel 成员列表测试（v2.0 P1 Task 9：成员语义 SessionMemberInfo）：
//   - 在线/离线 badge 经 lib/member-status 三态判定（插件总闸 Task 14 前直接读 lastRunning）
//   - 主智能体徽标（isLeader；v2.1 P2 Task 13 👑 emoji 改 lucide-react Crown；
//     2026-12-15 成员级模型配置 §9.6 文案「Leader」→「主智能体」）
//   - 成员图标与名称来自三表 JOIN（iconEmoji / agentName）
//   - 插件总闸（spec 2026-12-05 R6）：所属插件在本工作空间停用的成员被挂起但保留在侧栏
//     （管理面：保留并标），徽标换成「插件已停用」（Badge 的 warning 档）——不是在线 / 离线
//   - 会话成员面板的单成员换模型（spec 2026-12-15-member-session-model-override §9.6，定值 §10）：
//     宽 288、每行第二行模型控件三态、底部「N 个成员临时切换」+「全部恢复默认」、
//     点某行展开浮层（portal、右缘对齐、向左展开）、选择后只对该成员调用
//
// Mock 策略（momo-test-rules）：只 mock IPC 边界（window.api.session / provider）；session.store、
// Toast、浮层都走真实实现——断言落在 IPC 调用参数与真实 store 状态上。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { AgentDefinition, ModelProvider, ProviderModel, SessionMemberInfo, SessionSummary } from '../../ipc/types';
import { useSessionStore } from '../../stores/session.store';
import { useAgentStore } from '../../stores/agent.store';
import { Toast, dismissToast } from '../ui/Toast';

import { MembersPanel } from './MembersPanel';
import { TEMP_TAG_CLASS } from './SessionModelChip';

const SESSION_ID = 'sess-1';

const getSession = vi.fn();
const setModelOverride = vi.fn();
const listProviders = vi.fn();
const listModels = vi.fn();

const CFG = { providerId: 'p-glm', modelName: 'glm-4.7' };
const TEMP = { providerId: 'p-oai', modelName: 'gpt-5.2' };

function mkMember(instanceId: string, agentName: string, extra: Partial<SessionMemberInfo> = {}): SessionMemberInfo {
  return {
    instanceId,
    agentName,
    iconEmoji: '🤖',
    lastRunning: true,
    isLeader: false,
    unavailableReason: null,
    sessionModel: null,
    configuredModel: null,
    ...extra,
  };
}

/**
 * 成员定义夹具工厂（任务 13a 前置小项 ②⑤，SessionLauncher.test 的 makeDef 同款）：
 * 全部必填字段给中性缺省，测试只覆写关心的字段——远端名字 / 头像解析读
 * definitions 的 slug / name，成员表取 iconEmoji。
 */
function makeDef(id: string, name: string, extra: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id,
    name,
    slug: id,
    version: '1.0.0',
    runtime: 'declarative',
    systemPrompt: '',
    defaultTools: [],
    source: 'custom',
    description: '',
    iconEmoji: '🤖',
    defaultMcps: [],
    defaultSkills: [],
    workspaceId: null,
    modelProviderId: null,
    modelName: '',
    ...extra,
  };
}

const mockMembers: SessionMemberInfo[] = [
  mkMember('inst-online', '在线Agent', { iconEmoji: '🤖', lastRunning: true, configuredModel: CFG }),
  mkMember('inst-offline', '离线Agent', { iconEmoji: '🧑‍💻', lastRunning: false }),
  mkMember('inst-coord', '协调Agent', { iconEmoji: '🦸', lastRunning: true, isLeader: true, configuredModel: CFG }),
];

function mkProvider(id: string, name: string): ModelProvider {
  return {
    id,
    name,
    baseUrl: `https://${id}.example.com`,
    defaultModel: null,
    isDefault: false,
    createdAt: '',
    platform: 'openai',
    presetKey: null,
    maxConcurrency: null,
  };
}

function pm(providerId: string, modelId: string): ProviderModel {
  return {
    providerId,
    modelId,
    enabled: true,
    addedAt: 0,
    contextWindow: null,
    thinkingJson: null,
    reasoning: { kind: 'none' },
    effectiveWindow: null,
    vision: false,
    kind: 'chat',
    kindOverride: null,
    effectiveVision: false,
  };
}

/** 主进程 setModelOverride 的边界桩：返回更新后的会话成员清单（sessionModel 按入参落） */
function overrideReducer(sessionId: string, ids: string[], model: { providerId: string; modelName: string } | null) {
  expect(sessionId).toBe(SESSION_ID);
  return useSessionStore
    .getState()
    .members.map((m) => (ids.includes(m.instanceId) ? { ...m, sessionModel: model } : m));
}

/** 当前夹具落进 store（详情成员 + 会话列表行同源，和 selectSession 之后一致） */
function syncStore(members: SessionMemberInfo[]): void {
  const summary: SessionSummary = {
    id: SESSION_ID,
    workspaceId: 'ws-1',
    title: '会话',
    titleAuto: false,
    kind: 'chat',
    lastMessageAt: null,
    pinnedAt: null,
    groupId: null,
    groupName: null,
    sessionType: 'collab',
    teamId: null,
    teamName: null,
    delegationRole: null,
    readOnly: false,
    taskId: null,
    members,
  };
  useSessionStore.setState({
    sessions: [summary],
    activeSessionId: SESSION_ID,
    members: [...members],
    // store 记录「这份成员清单属于哪个会话」——和 selectSession → loadMembers 落地之后一致
    membersSessionId: SESSION_ID,
    error: null,
  });
}

beforeEach(() => {
  getSession.mockReset().mockImplementation(async () => ({
    session: {},
    members: [...useSessionStore.getState().members],
  }));
  setModelOverride.mockReset().mockImplementation(overrideReducer);
  listProviders.mockReset().mockResolvedValue([mkProvider('p-glm', '智谱 GLM'), mkProvider('p-oai', 'OpenAI')]);
  listModels.mockReset().mockImplementation(async (id: string) =>
    id === 'p-glm' ? [pm('p-glm', 'glm-4.7')] : [pm('p-oai', 'gpt-5.2')],
  );
  (globalThis.window as unknown as { api: unknown }).api = {
    session: { get: getSession, setModelOverride },
    provider: { list: listProviders, listModels },
  };
  mockMembers.splice(
    0,
    mockMembers.length,
    mkMember('inst-online', '在线Agent', { iconEmoji: '🤖', lastRunning: true, configuredModel: CFG }),
    mkMember('inst-offline', '离线Agent', { iconEmoji: '🧑‍💻', lastRunning: false }),
    mkMember('inst-coord', '协调Agent', { iconEmoji: '🦸', lastRunning: true, isLeader: true, configuredModel: CFG }),
  );
  useSessionStore.getState().reset();
  syncStore(mockMembers);
  dismissToast();
});

afterEach(() => {
  dismissToast();
  // 还原 mockRect 装在 Element.prototype 上的 getBoundingClientRect 间谍——不还原会漏进后面的用例文件
  //（vitest 3 下只还原 vi.spyOn 的间谍，不动 window.api 那些 vi.fn 桩的实现）
  vi.restoreAllMocks();
});

/** 类名按空白拆开排序后比对（与类名书写顺序无关） */
function classes(className: string): string[] {
  return className.split(/\s+/).filter((c) => c !== '').sort();
}

function expectClasses(el: Element, expected: string): void {
  const own = new Set(classes(el.getAttribute('class') ?? ''));
  for (const c of classes(expected)) {
    expect(own.has(c), `类名缺「${c}」（实际：${el.getAttribute('class')}）`).toBe(true);
  }
}

/** 成员行第一行（按名字定位） */
function rowOf(name: string): HTMLElement {
  return screen.getByText(name).closest('div') as HTMLElement;
}

/** 某成员的模型控件（第二行） */
function controlOf(name: string): HTMLElement {
  const row = rowOf(name).parentElement as HTMLElement;
  return within(row).getByTestId('member-model-control');
}

describe('MembersPanel 在线/离线标签', () => {
  it('运行中的成员显示"在线"标签', () => {
    render(<MembersPanel />);
    expect(screen.getByText('在线Agent')).toBeInTheDocument();
    // 在线Agent 与 协调Agent 都 lastRunning=true → 两个「在线」badge
    expect(screen.getAllByText('在线')).toHaveLength(2);
  });

  it('已停止的成员显示"离线"标签', () => {
    render(<MembersPanel />);
    expect(screen.getByText('离线Agent')).toBeInTheDocument();
    expect(screen.getAllByText('离线')).toHaveLength(1);
  });

  it('主智能体（isLeader）显示「主智能体」徽标（Crown 图标；文案不再是「Leader」）', () => {
    render(<MembersPanel />);
    expect(screen.getByText('协调Agent')).toBeInTheDocument();
    // v2.1 P2 Task 13：👑 emoji → lucide-react Crown SVG；2026-12-15 §9.6：文案「主智能体」
    const badge = screen.getByTestId('leader-badge');
    expect(badge).toBeInTheDocument();
    expect(within(badge).getByText('主智能体')).toBeInTheDocument();
    expect(badge.querySelector('svg.lucide-crown')).toBeInTheDocument();
    expect(screen.queryByText('Leader')).not.toBeInTheDocument();
  });

  it('成员图标使用 iconEmoji（空值回退 Bot 图标）', () => {
    render(<MembersPanel />);
    expect(screen.getByText('🧑‍💻')).toBeInTheDocument();
    expect(screen.getByText('🦸')).toBeInTheDocument();
  });

  it('显示成员数量标题', () => {
    render(<MembersPanel />);
    expect(screen.getByText(/成员（3）/)).toBeInTheDocument();
  });

  it('浮层定位为 absolute right-0（覆盖模式）；宽 288px（w-72，原 w-56）', () => {
    const { container } = render(<MembersPanel />);
    const aside = container.querySelector('aside');
    expect(aside?.className).toContain('absolute');
    expect(aside?.className).toContain('right-0');
    expect(aside?.className).toContain('z-30');
    expect(aside).toHaveClass('w-72');
    expect(aside).not.toHaveClass('w-56');
  });
});

// ═══ 插件总闸（spec 2026-12-05-plugin-master-switch-agents R6）：会话成员侧栏是管理面 ═══
// 不可用成员保留在侧栏、徽标换成「插件已停用」。夹具的不可用成员 lastRunning 仍是 true
// （被挂起的成员保留在线意图，插件重新启用后原样恢复）——只读 lastRunning 会把它显示成「在线」。
describe('MembersPanel 不可用成员（插件总闸 R6：保留并标「插件已停用」）', () => {
  const baseline = [...mockMembers];

  afterEach(() => {
    mockMembers.splice(0, mockMembers.length, ...baseline);
    syncStore(mockMembers);
  });

  /** 不可用成员夹具（默认是主智能体）：所属插件在本工作空间停用，lastRunning 保留 true */
  function unavailable(overrides: Partial<SessionMemberInfo> = {}): SessionMemberInfo {
    return {
      instanceId: 'inst-unavailable',
      agentName: '导航员',
      iconEmoji: '🧭',
      lastRunning: true,
      isLeader: true,
      unavailableReason: 'plugin_disabled',
      ...overrides,
    };
  }

  function push(member: SessionMemberInfo): void {
    mockMembers.push(member);
    syncStore(mockMembers);
  }

  it('不可用成员显示「插件已停用」而不是在线 / 离线；徽标带 warning 档类名、无图标', () => {
    push(unavailable());
    render(<MembersPanel />);
    const badge = screen.getByText('插件已停用');
    // 徽标（定值清单 §2 形状 B）= 既有布局类 + Badge 的 warning 档
    expect(classes(badge.className)).toEqual(
      classes('text-[10px] px-1.5 py-0.5 rounded shrink-0 bg-status-warning-tint text-status-warning'),
    );
    // 无图标
    expect(badge.querySelector('svg')).toBeNull();

    // 这一行既不是「在线」也不是「离线」
    const row = rowOf('导航员');
    expect(within(row).queryByText('在线')).toBeNull();
    expect(within(row).queryByText('离线')).toBeNull();
    // 「在线」只剩基线里那两个可用成员（在线Agent、协调Agent）——不可用成员不计入
    expect(screen.getAllByText('在线')).toHaveLength(2);
    expect(screen.getAllByText('离线')).toHaveLength(1);
    expect(screen.getAllByText('插件已停用')).toHaveLength(1);
  });

  it('主智能体标识照旧：不可用的主智能体仍有「主智能体」徽标（Crown），排在状态徽标左边', () => {
    push(unavailable());
    render(<MembersPanel />);
    const row = rowOf('导航员');
    const leader = within(row).getByTestId('leader-badge');
    expect(within(leader).getByText('主智能体')).toBeInTheDocument();
    expect(leader.querySelector('svg.lucide-crown')).not.toBeNull();
    // 主智能体徽标在 DOM 里先于状态徽标（= 视觉上在它左边）
    const badge = within(row).getByText('插件已停用');
    expect(leader.compareDocumentPosition(badge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('可用的在线 / 离线成员与改前一致（文案与类名不变，不带「插件已停用」）', () => {
    push(unavailable());
    render(<MembersPanel />);
    const online = within(rowOf('在线Agent')).getByText('在线');
    expect(classes(online.className)).toEqual(
      classes('text-[10px] px-1.5 py-0.5 rounded shrink-0 bg-status-success/20 text-status-success'),
    );
    expect(within(rowOf('在线Agent')).queryByText('插件已停用')).not.toBeInTheDocument();

    const offline = within(rowOf('离线Agent')).getByText('离线');
    expect(classes(offline.className)).toEqual(
      classes('text-[10px] px-1.5 py-0.5 rounded shrink-0 bg-surface-3 text-tertiary'),
    );
    expect(within(rowOf('离线Agent')).queryByText('插件已停用')).not.toBeInTheDocument();
  });

  it('头部「成员（N）」仍数全部成员（含不可用）', () => {
    push(unavailable());
    render(<MembersPanel />);
    expect(screen.getByText(/成员（4）/)).toBeInTheDocument();
  });
});

// ═══ 单成员换模型（spec 2026-12-15 §9.6，定值 §10）═══
describe('MembersPanel · 第二行模型控件三态（§9.6）', () => {
  it('跟随配置：「跟随配置」+ 配置里的模型名；临时：模型名 +「临时」；未配置（旧载荷缺键）：「未配置」', () => {
    render(<MembersPanel />);
    const follow = controlOf('在线Agent');
    expect(follow).toHaveAttribute('data-state', 'follow');
    expect(follow).toHaveTextContent('跟随配置glm-4.7');
    expect(within(follow).getByText('跟随配置')).toBeInTheDocument();
    expect(within(follow).getByText('glm-4.7')).toBeInTheDocument();
    expect(within(follow).queryByText('临时')).not.toBeInTheDocument();

    // 离线Agent 的夹具没有 sessionModel / configuredModel（旧载荷缺键）
    const unconfigured = controlOf('离线Agent');
    expect(unconfigured).toHaveAttribute('data-state', 'unconfigured');
    expect(unconfigured).toHaveTextContent('未配置');
    expect(within(unconfigured).queryByText('跟随配置')).not.toBeInTheDocument();
  });

  it('有临时模型：第二行显示模型名 +「临时」标记，文字用主色', () => {
    syncStore([
      mkMember('inst-online', '在线Agent', { sessionModel: TEMP, configuredModel: CFG }),
      ...mockMembers.slice(1),
    ]);
    render(<MembersPanel />);
    const control = controlOf('在线Agent');
    expect(control).toHaveAttribute('data-state', 'temp');
    expect(within(control).getByText('gpt-5.2')).toBeInTheDocument();
    expect(within(control).getByText('临时')).toBeInTheDocument();
    // 临时态文字用主色：经 cn（twMerge）合并，text-secondary 被 text-primary 顶掉、不残留
    expect(control).toHaveClass('text-primary');
    expect(control).not.toHaveClass('text-secondary');
    expect(within(control).queryByText('跟随配置')).not.toBeInTheDocument();
  });

  it('「临时」标记与头部芯片是同一份定值（TEMP_TAG_CLASS 从 SessionModelChip 导出，两个显示面不各写一份）', () => {
    syncStore([
      mkMember('inst-online', '在线Agent', { sessionModel: TEMP, configuredModel: CFG }),
      ...mockMembers.slice(1),
    ]);
    render(<MembersPanel />);
    const tag = within(controlOf('在线Agent')).getByText('临时');
    expect(tag.getAttribute('class')).toBe(TEMP_TAG_CLASS);
  });

  it('定值：第二行 mt-1 pl-5；控件 inline-flex items-center gap-1 -ml-1.5 rounded px-1.5 py-0.5 text-xs text-secondary hover:bg-surface-2', () => {
    render(<MembersPanel />);
    const control = controlOf('在线Agent');
    expectClasses(control, 'inline-flex items-center gap-1 -ml-1.5 rounded px-1.5 py-0.5 text-xs text-secondary hover:bg-surface-2');
    // 第二行容器是 flex（与预览 .mrow-2 { display: flex } 同构；顺带消掉行内按钮多出的 1px 行高）
    expectClasses(control.parentElement as Element, 'mt-1 flex pl-5');
    const cpu = control.querySelector('svg.lucide-cpu') as Element;
    expect(cpu).toHaveAttribute('width', '12');
    expectClasses(cpu, 'shrink-0 text-tertiary');
    const chevron = control.querySelector('svg.lucide-chevron-down') as Element;
    expect(chevron).toHaveAttribute('width', '12');
    expectClasses(chevron, 'shrink-0 text-tertiary');
    expectClasses(within(control).getByText('跟随配置'), 'text-tertiary');
  });

  it('主智能体徽标定值：Crown 10px 强调色 +「主智能体」10px 强调色', () => {
    render(<MembersPanel />);
    const badge = screen.getByTestId('leader-badge');
    expectClasses(badge, 'text-[10px] text-accent-600 dark:text-accent-300');
    const crown = badge.querySelector('svg.lucide-crown') as Element;
    expect(crown).toHaveAttribute('width', '10');
    expectClasses(crown, 'shrink-0');
  });

  it('面板里所有图标 strokeWidth 1.75、shrink-0', () => {
    const { container } = render(<MembersPanel />);
    const svgs = Array.from(container.querySelectorAll('svg'));
    expect(svgs.length).toBeGreaterThan(0);
    for (const svg of svgs) {
      expect(svg.getAttribute('stroke-width')).toBe('1.75');
      expect(svg.getAttribute('class') ?? '').toContain('shrink-0');
    }
  });
});

describe('MembersPanel · 底部「N 个成员临时切换」+「全部恢复默认」', () => {
  it('底部固定一条：计数 + 按钮；定值 border-t border-subtle px-3 py-2，按钮 h-7 rounded-md px-3 text-[13px] font-medium text-secondary + RotateCcw 12px', () => {
    render(<MembersPanel />);
    const footer = screen.getByTestId('members-panel-footer');
    expectClasses(footer, 'flex items-center justify-between gap-2 border-t border-subtle px-3 py-2');
    expect(screen.getByText('0 个成员临时切换')).toBeInTheDocument();
    const button = screen.getByRole('button', { name: '全部恢复默认' });
    expectClasses(button, 'inline-flex h-7 items-center gap-1 rounded-md px-3 text-[13px] font-medium text-secondary');
    const rotate = button.querySelector('svg.lucide-rotate-ccw') as Element;
    expect(rotate).toHaveAttribute('width', '12');
    expectClasses(rotate, 'shrink-0');
  });

  it('点「全部恢复默认」→ 以全部成员 id + null 调用；计数归零、各行回到跟随配置 / 未配置', async () => {
    syncStore([
      mkMember('inst-online', '在线Agent', { sessionModel: TEMP, configuredModel: CFG }),
      mkMember('inst-offline', '离线Agent', { lastRunning: false, sessionModel: TEMP }),
      { ...mockMembers[2]! },
    ]);
    render(<MembersPanel />);
    expect(screen.getByText('2 个成员临时切换')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '全部恢复默认' }));
    await waitFor(() => expect(screen.getByText('0 个成员临时切换')).toBeInTheDocument());
    expect(setModelOverride).toHaveBeenCalledTimes(1);
    expect(setModelOverride).toHaveBeenCalledWith(SESSION_ID, ['inst-online', 'inst-offline', 'inst-coord'], null);
    expect(controlOf('在线Agent')).toHaveAttribute('data-state', 'follow');
    expect(controlOf('离线Agent')).toHaveAttribute('data-state', 'unconfigured');
  });

  it('没有任何成员 →「全部恢复默认」禁用（否则以空数组调用，主进程会抛「请至少选择一个成员」）', async () => {
    syncStore([]);
    render(
      <>
        <MembersPanel />
        <Toast />
      </>,
    );
    expect(screen.getByText(/成员（0）/)).toBeInTheDocument();
    const button = screen.getByRole('button', { name: '全部恢复默认' });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(setModelOverride).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="ui-toast"]')).toBeNull();
  });

  it('「全部恢复默认」失败 → toast 主进程原话', async () => {
    setModelOverride.mockRejectedValueOnce(new Error('只读会话（委派跟踪）不支持切换模型'));
    render(
      <>
        <MembersPanel />
        <Toast />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: '全部恢复默认' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      '恢复默认失败：只读会话（委派跟踪）不支持切换模型',
    );
  });
});

describe('MembersPanel · 成员行单独切换（§9.6：点击展开两级联动浮层）', () => {
  it('点某行 → 浮层经 portal 挂载、右缘对齐该行第二行容器（与确认过的预览截图一致）、整体向左展开；打开时后台重拉当前会话成员', async () => {
    render(<MembersPanel />);
    const control = controlOf('离线Agent');
    // 锚 = 第二行容器（模型控件在它的最左边，右缘到面板内边距）
    const line2 = control.parentElement as HTMLElement;
    mockRect(line2, { top: 100, bottom: 120, left: 436, right: 700 });
    fireEvent.click(control);
    const popover = await screen.findByTestId('model-cascade-popover');
    expect(popover).toHaveAttribute('data-align', 'right');
    // 右缘对齐第二行容器：700 − 352 = 348；顶部 = 容器底 120 + 4
    expect(popover.style.left).toBe('348px');
    expect(popover.style.top).toBe('124px');
    // portal：不在面板里
    expect(screen.getByTestId('members-panel-footer').closest('aside')).not.toContainElement(popover);
    // 无条件后台重拉（空会话上删供应商清掉临时行时不落提示行——靠这一步与主进程的会话列表广播对齐）
    expect(getSession).toHaveBeenCalledWith(SESSION_ID);
    expect(control).toHaveAttribute('aria-expanded', 'true');
  });

  it('选择后只对该成员调用；浮层关闭；该行变为临时态', async () => {
    render(<MembersPanel />);
    fireEvent.click(controlOf('离线Agent'));
    // 该成员未配置 → 浮层默认展开第一个供应商；要选的在 OpenAI → 点过去
    fireEvent.click(await screen.findByTestId('model-provider-p-oai'));
    await screen.findByTestId('model-option-gpt-5.2');
    fireEvent.click(screen.getByTestId('model-option-gpt-5.2'));
    await waitFor(() => expect(screen.queryByTestId('model-cascade-popover')).not.toBeInTheDocument());
    expect(setModelOverride).toHaveBeenCalledTimes(1);
    expect(setModelOverride).toHaveBeenCalledWith(SESSION_ID, ['inst-offline'], TEMP);
    expect(controlOf('离线Agent')).toHaveAttribute('data-state', 'temp');
    expect(controlOf('在线Agent')).toHaveAttribute('data-state', 'follow');
    expect(screen.getByText('1 个成员临时切换')).toBeInTheDocument();
  });

  it('浮层里的「恢复默认（跟随配置 X）」只对该成员生效；未切换的成员那一行置灰', async () => {
    syncStore([mkMember('inst-online', '在线Agent', { sessionModel: TEMP, configuredModel: CFG }), ...mockMembers.slice(1)]);
    render(<MembersPanel />);
    fireEvent.click(controlOf('在线Agent'));
    const reset = await screen.findByTestId('model-cascade-reset');
    expect(reset).toHaveTextContent('恢复默认（跟随配置 glm-4.7）');
    expect(reset).not.toBeDisabled();
    fireEvent.click(reset);
    expect(setModelOverride).toHaveBeenCalledWith(SESSION_ID, ['inst-online'], null);

    await waitFor(() => expect(screen.queryByTestId('model-cascade-popover')).not.toBeInTheDocument());
    fireEvent.click(controlOf('在线Agent'));
    expect(await screen.findByTestId('model-cascade-reset')).toBeDisabled();
  });

  // 真浏览器里浮层的透明遮罩会先接住「点另一行」的这一下点击——只关不开，要点第二下才换行。
  // jsdom 没有命中测试，这里点得到另一行的控件，验证的是状态模型：至多一行展开，换行时上一行收起。
  it('至多一行展开（状态模型）：另一行的控件被点到时，上一行收起、新行展开', async () => {
    render(<MembersPanel />);
    fireEvent.click(controlOf('在线Agent'));
    await screen.findByTestId('model-option-glm-4.7');
    expect(screen.getAllByTestId('model-cascade-popover')).toHaveLength(1);
    fireEvent.click(controlOf('离线Agent'));
    await waitFor(() => expect(screen.getAllByTestId('model-cascade-popover')).toHaveLength(1));
    expect(controlOf('在线Agent')).toHaveAttribute('aria-expanded', 'false');
    expect(controlOf('离线Agent')).toHaveAttribute('aria-expanded', 'true');
  });

  it('再点一次同一行 → 收起', async () => {
    render(<MembersPanel />);
    fireEvent.click(controlOf('在线Agent'));
    await screen.findByTestId('model-cascade-popover');
    fireEvent.click(controlOf('在线Agent'));
    await waitFor(() => expect(screen.queryByTestId('model-cascade-popover')).not.toBeInTheDocument());
  });
});

/** 给指定元素装一个固定的 getBoundingClientRect（其余元素回零尺寸） */
function mockRect(el: Element, rect: { top: number; bottom: number; left: number; right: number }): void {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const base = { x: 0, y: 0, top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, toJSON: () => ({}) };
    return (this === el ? { ...base, ...rect } : base) as unknown as DOMRect;
  });
}

// ═══ 远端会话成员浮层（任务 12，设计 §7.7：成员浮层只读列出对端智能体）═══
// 数据源 = 会话摘要的 remote.agents（队长在前），显示名字与模型名；没有模型控件、
// 没有「全部恢复默认」底条、没有「暂无成员」类空态。本机成员行不渲染（远端会话
// members 为空，启动 / 停止 / 移除类控件本来就不基于本面板，核对不出现半截控件）。
describe('MembersPanel — 远端会话只读变体（任务 12）', () => {
  /** 远端会话摘要落进 store（members 恒空——成员浮层的数据源只有 remote.agents） */
  function syncRemoteStore(agents: Array<{ slug: string; name: string; isLeader: boolean; modelName: string | null }>): void {
    const summary = {
      id: SESSION_ID,
      workspaceId: 'ws-1',
      title: '远端会话',
      titleAuto: false,
      kind: 'chat',
      lastMessageAt: null,
      pinnedAt: null,
      groupId: null,
      groupName: null,
      sessionType: null,
      teamId: null,
      teamName: null,
      delegationRole: null,
      readOnly: false,
      taskId: null,
      members: [],
      remote: {
        origin: 'delegation',
        groupId: 'g-1',
        nodeId: 'node-abcd1234',
        nodeName: '办公机',
        workspaceName: '投标项目部',
        state: 'live',
        agents,
      },
    } as unknown as SessionSummary;
    useSessionStore.setState({
      sessions: [summary],
      activeSessionId: SESSION_ID,
      members: [],
      membersSessionId: SESSION_ID,
      error: null,
    });
  }

  afterEach(() => {
    // 复位回本机成员夹具（防泄漏进其他 describe）
    syncStore(mockMembers);
    // 远端名字 / 头像解析读 agent store（任务 13a 前置小项 ②）——用完复位
    useAgentStore.setState({ members: [], definitions: [] });
  });

  it('只读列出对端智能体（队长在前），显示名字与模型名；本机成员行不出现', () => {
    syncRemoteStore([
      { slug: 'coder', name: '编码员', isLeader: false, modelName: null },
      { slug: 'navigator', name: '导航员', isLeader: true, modelName: 'gpt-5.2' },
    ]);
    render(<MembersPanel />);
    // 两个对端智能体都在（fixture 故意把队长放第二位——断言排序把它提到前面）
    expect(screen.getByText('编码员')).toBeInTheDocument();
    expect(screen.getByText('导航员')).toBeInTheDocument();
    // 队长在前：fixture 故意把队长放第二位——排序后导航员行在 DOM 序上先于编码员行
    const coder = screen.getByText('编码员');
    const navigator = screen.getByText('导航员');
    expect(navigator.compareDocumentPosition(coder) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 队长徽标照常（复用主智能体徽标）
    expect(screen.getByTestId('leader-badge')).toBeInTheDocument();
    // 对端给的模型名与未配置占位
    expect(screen.getByText('gpt-5.2')).toBeInTheDocument();
    expect(screen.getByText('未配置')).toBeInTheDocument();
    // 本机成员（members 恒空）不出现
    expect(screen.queryByText('在线Agent')).not.toBeInTheDocument();
  });

  it('本地有同 slug 成员 → 行名与头像用本地的名字与 emoji（与时间线同口径，任务 13a 前置小项 ②）', () => {
    // 本地定义 / 成员的名字（「本地导航员」）与对端给的 name（「导航员」）刻意不同——
    // 「本地名优先」失效（回落对端名）时这条断言红
    useAgentStore.setState({
      definitions: [makeDef('def-1', '本地导航员', { slug: 'navigator', iconEmoji: '🧭' })],
      members: [
        {
          instanceId: 'inst-1', workspaceId: 'ws-1', agentDefinitionId: 'def-1',
          agentUserId: '@navigator:local', agentName: '本地导航员', iconEmoji: '🧭',
          hasApiKeyOverride: false, lastRunning: true, createdAt: '',
        },
      ],
    });
    syncRemoteStore([{ slug: 'navigator', name: '导航员', isLeader: true, modelName: 'gpt-5.2' }]);
    render(<MembersPanel />);
    expect(screen.getByText('本地导航员')).toBeInTheDocument();
    expect(screen.queryByText('导航员')).not.toBeInTheDocument();
    const row = screen.getByText('本地导航员').closest('[data-testid="member-row"]')!;
    // 头像取本地成员的 iconEmoji——头像槽是 emoji 文本、不再渲染 Bot 图标
    const avatar = row.querySelector('span.shrink-0');
    expect(avatar?.textContent).toBe('🧭');
    expect(avatar?.querySelector('svg')).toBeNull();
  });

  it('本地没有同 slug 成员（对端独有智能体）→ 用对端 name，头像回落 Bot 图标（成员浮层不用时间线的哈希头像）', () => {
    syncRemoteStore([{ slug: 'outsider', name: '外部顾问', isLeader: false, modelName: null }]);
    render(<MembersPanel />);
    expect(screen.getByText('外部顾问')).toBeInTheDocument();
    const row = screen.getByText('外部顾问').closest('[data-testid="member-row"]')!;
    const avatar = row.querySelector('span.shrink-0');
    expect(avatar?.querySelector('svg')).not.toBeNull();
    expect(avatar?.textContent).not.toContain('🧭');
  });

  it('没有模型控件、没有「全部恢复默认」底条（只读）', () => {
    syncRemoteStore([{ slug: 'navigator', name: '导航员', isLeader: true, modelName: 'gpt-5.2' }]);
    render(<MembersPanel />);
    expect(screen.queryByTestId('member-model-control')).not.toBeInTheDocument();
    expect(screen.queryByTestId('members-panel-footer')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '全部恢复默认' })).not.toBeInTheDocument();
    // 头部计数 = 对端智能体数
    expect(screen.getByText(/成员（1）/)).toBeInTheDocument();
  });

  it('对端 agents 为空 → 无「暂无成员」类空态（浮层只读、空体）', () => {
    syncRemoteStore([]);
    render(<MembersPanel />);
    expect(screen.getByText(/成员（0）/)).toBeInTheDocument();
    expect(screen.queryByTestId('member-row')).not.toBeInTheDocument();
    expect(screen.queryByText(/暂无/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '全部恢复默认' })).not.toBeInTheDocument();
  });
});
