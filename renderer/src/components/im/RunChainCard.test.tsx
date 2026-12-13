// renderer/src/components/im/RunChainCard.test.tsx
//
// UX rev2 ③：链卡头契约——agent 名 · 标题（UUID 从头部退役，tooltip 保留
// 完整 taskId 供排查）；agentName 缺失 / 簿记行缺席的降级形态。
// Task 4（P3-R2）：展开态**全受控**——expanded/onToggle 由 RunPanel 单一持有，
// 组件内部无 useState；头行与 chevron 双入口都只发 onToggle（不自切换）。
// MessageBubble 桩化（展开体另有 RunPanel 套件锁）。
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ImMessage, LaneStatus, TaskRow } from '../../ipc/types';
import { lanePhaseStyle } from '../../lib/task-status';
import { RunChainCard } from './RunChainCard';

vi.mock('./MessageBubble', () => ({
  MessageBubble: ({ message, compact }: { message: ImMessage; compact?: boolean }) => (
    <div data-testid="bubble" data-msg-id={message.id} data-compact={compact === true ? '1' : '0'}>
      {message.body}
    </div>
  ),
}));

const TASK_ID = 'ea6c3a42-80e3-43e4-8032-7ac350c61e6f';

function makeTask(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: TASK_ID,
    workspaceId: 'ws-1',
    title: '审查 IAM 策略与密钥管理',
    description: '',
    status: 'in_progress',
    sourceSessionId: 'ses-collab',
    sourceMessageId: null,
    creatorUserId: 'agent:pm',
    executionSessionId: null,
    assigneeAgentId: 'inst-coder',
    targetTeamId: null,
    targetSessionId: null,
    recurrenceParentId: null,
    recurrenceChainRoot: null,
    priority: 0,
    scheduledAt: null,
    recurrenceRule: null,
    deadlineAt: null,
    queuePosition: null,
    runtimeInstanceId: null,
    estimatedTokens: null,
    actualTokens: null,
    toolCallsUsed: 0,
    errorMessage: null,
    sourceNodeId: null,
    createdAt: 0,
    updatedAt: 0,
    startedAt: null,
    completedAt: null,
    currentRunId: null,
    submittedAt: null,
    acceptedAt: null,
    delegationRole: null,
    autoAccept: false,
    groupId: null,
    pinnedAt: null,
    archivedAt: null,
    routing: { mode: 'local' },
    delegationId: null,
    origin: 'dispatch',
    parentTaskId: null,
    ...overrides,
  };
}

function makeMsg(overrides: Partial<ImMessage> & { id: string }): ImMessage {
  return {
    sessionId: 'ses-collab',
    sender: 'agent-sub',
    body: '',
    eventType: 'm.room.message',
    streamSessionId: null,
    parentStreamSessionId: null,
    segmentOf: null,
    segmentIndex: null,
    status: 'done',
    source: 'local',
    workspaceId: null,
    taskId: TASK_ID,
    contextJson: null,
    createdAt: 0,
    updatedAt: 0,
    rowId: 1,
    ...overrides,
  };
}

/** 受控壳：expanded/onToggle 由调用方持有（生产由 RunPanel expandedChains 持有）。
 *  Task 11 起支持传 status（lane-status 推送）与 task 覆盖——不传时行为与既有用例一致。 */
function renderCard(overrides: {
  expanded?: boolean;
  messages?: ImMessage[];
  status?: LaneStatus | undefined;
  task?: TaskRow | undefined;
} = {}) {
  const onToggle = vi.fn();
  const view = render(
    <RunChainCard
      taskId={TASK_ID}
      task={overrides.task ?? makeTask()}
      messages={overrides.messages ?? []}
      status={overrides.status}
      agentName="coder"
      botNameByUserId={new Map()}
      expanded={overrides.expanded ?? false}
      onToggle={onToggle}
    />,
  );
  return { ...view, onToggle };
}

describe('RunChainCard 链卡头（UX rev2 ③）', () => {
  it('头 = agent 名 · 标题；完整 taskId 不出现在正文，tooltip 保留', () => {
    renderCard();
    const header = screen.getByTestId('run-chain-header');
    expect(header.textContent).toContain('coder');
    expect(header.textContent).toContain('审查 IAM 策略与密钥管理');
    expect(header.textContent).not.toContain(TASK_ID);
    expect(header.title).toContain(TASK_ID);
  });

  it('agentName 为 null → 降级「未知成员」', () => {
    render(
      <RunChainCard
        taskId={TASK_ID}
        task={makeTask()}
        messages={[]}
        status={undefined}
        agentName={null}
        botNameByUserId={new Map()}
        expanded={false}
        onToggle={() => {}}
      />,
    );
    const header = screen.getByTestId('run-chain-header');
    expect(header.textContent).toContain('未知成员');
    expect(header.textContent).toContain('审查 IAM 策略与密钥管理');
  });

  it('簿记行缺席（task=undefined）→ 纯「未知成员」chip，tooltip 含 taskId', () => {
    render(
      <RunChainCard
        taskId={TASK_ID}
        task={undefined}
        messages={[]}
        status={undefined}
        agentName={null}
        botNameByUserId={new Map()}
        expanded={false}
        onToggle={() => {}}
      />,
    );
    const header = screen.getByTestId('run-chain-header');
    expect(header.textContent).toContain('未知成员');
    expect(header.textContent).not.toContain('审查');
    expect(header.title).toContain(TASK_ID);
  });
});

describe('RunChainCard 受控展开（Task 4 / P3-R2：内部 useState 删除）', () => {
  const messages = [
    makeMsg({ id: 'sub-1', body: '子 agent 中间产出' }),
    makeMsg({ id: 'sub-2', body: '正在写测试' }),
  ];

  it('expanded=false → 无展开体，保留最新事件一行（收拢形态）', () => {
    renderCard({ expanded: false, messages });
    expect(screen.queryByTestId('run-chain-body')).not.toBeInTheDocument();
    expect(screen.getByTestId('run-chain-latest').textContent).toContain('正在写测试');
    expect(screen.getByTestId('run-chain-toggle')).toHaveAttribute('aria-expanded', 'false');
  });

  it('expanded=true → 展开体平铺过程事件，最新事件一行退场（props 驱动）', () => {
    renderCard({ expanded: true, messages });
    const body = screen.getByTestId('run-chain-body');
    expect(body.textContent).toContain('子 agent 中间产出');
    expect(body.textContent).toContain('正在写测试');
    expect(screen.queryByTestId('run-chain-latest')).not.toBeInTheDocument();
    expect(screen.getByTestId('run-chain-toggle')).toHaveAttribute('aria-expanded', 'true');
  });

  it('头行点击只发 onToggle（不自切换——expanded 恒由外部持有）', () => {
    const { onToggle } = renderCard({ expanded: false, messages });
    fireEvent.click(screen.getByTestId('run-chain-header'));
    expect(onToggle).toHaveBeenCalledTimes(1);
    // 未受控改写：外部未更新 expanded → 展开体仍不在（内部无 state 自开）
    expect(screen.queryByTestId('run-chain-body')).not.toBeInTheDocument();
  });

  it('chevron 按钮点击只发一次 onToggle（stopPropagation 不与头行双触发）', () => {
    const { onToggle } = renderCard({ expanded: false, messages });
    fireEvent.click(screen.getByTestId('run-chain-toggle'));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('run-chain-body')).not.toBeInTheDocument();
  });

  it('props 驱动切换：外部把 expanded 翻成 true → 展开体出现（同一实例）', () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <RunChainCard
        taskId={TASK_ID}
        task={makeTask()}
        messages={messages}
        status={undefined}
        agentName="coder"
        botNameByUserId={new Map()}
        expanded={false}
        onToggle={onToggle}
      />,
    );
    expect(screen.queryByTestId('run-chain-body')).not.toBeInTheDocument();
    rerender(
      <RunChainCard
        taskId={TASK_ID}
        task={makeTask()}
        messages={messages}
        status={undefined}
        agentName="coder"
        botNameByUserId={new Map()}
        expanded
        onToggle={onToggle}
      />,
    );
    expect(screen.getByTestId('run-chain-body')).toBeInTheDocument();
  });
});

// === Task 11（并发上限 spec §5.9）：排队链的位次徽标与计数隐藏 ===
describe('RunChainCard 排队位次（并发上限 spec §5.9）', () => {
  /** 排队链的 lane-status 推送（phase=queued + 位次；位次 0 = 下一个开始） */
  const queuedStatus: LaneStatus = {
    sessionId: 'ses-collab',
    taskId: TASK_ID,
    toolCalls: 0,
    fileChanges: 0,
    phase: 'queued',
    updatedAt: 1_700_000_000_000,
    queuePosition: 2,
  };

  it('排队且前面有 2 个：显示「排队 · 前面 2 个」', () => {
    renderCard({ status: queuedStatus });
    const badge = screen.getByTestId('lane-phase');
    // 间隔点是 U+00B7，前后各一个半角空格
    expect(badge.textContent).toBe('排队 \u00b7 前面 2 个');
    // C2：class 断言是集合相等锁——shrink-0 + gap-1 + lanePhaseStyle('queued') 全集，
    // 多一个少一个都红（类集一致的手写串也绿：锁的是集合不是拼装来源，裁定 T11-3）
    const badgeClasses = badge.className.split(/\s+/);
    expect(new Set(badgeClasses)).toEqual(
      new Set(['shrink-0', 'gap-1', ...lanePhaseStyle('queued').className.split(/\s+/)]),
    );
    // C3：时钟图标 12px / stroke 1.75，是徽标第一个子元素
    const icon = badge.firstElementChild;
    expect(icon?.tagName.toLowerCase()).toBe('svg');
    expect(icon).toHaveAttribute('width', '12');
    expect(icon).toHaveAttribute('height', '12');
    expect(icon).toHaveAttribute('stroke-width', '1.75');
  });

  it('排队且位次为 0：显示「排队 · 下一个开始」', () => {
    renderCard({ status: { ...queuedStatus, queuePosition: 0 } });
    expect(screen.getByTestId('lane-phase').textContent).toBe('排队 \u00b7 下一个开始');
  });

  it('排队中的链卡不渲染右侧计数区', () => {
    renderCard({ status: { ...queuedStatus, toolCalls: 7, fileChanges: 3 } });
    expect(screen.queryByTestId('lane-counts')).toBeNull();
    expect(screen.queryByTitle('工具调用累计')).toBeNull();
    expect(screen.queryByTitle('文件变更累计')).toBeNull();
  });

  it('执行中的链卡显示计数，不显示位次', () => {
    const activeStatus: LaneStatus = {
      sessionId: 'ses-collab',
      taskId: TASK_ID,
      toolCalls: 4,
      fileChanges: 1,
      phase: 'active',
      updatedAt: 1_700_000_000_000,
    };
    renderCard({ status: activeStatus });
    expect(screen.getByTestId('lane-counts')).toBeInTheDocument();
    expect(screen.getByTestId('lane-phase').textContent).toBe('执行中');
    const card = screen.getByTestId(`run-chain-${TASK_ID}`);
    expect(card.textContent).not.toContain('前面');
    expect(card.textContent).not.toContain('下一个开始');
  });

  it('排队但没有位次：徽标仍是「排队」，同样不渲染计数区', () => {
    // (a) live 相位 queued、没有位次——lane-status 的真实形态是**不带 queuePosition 键**
    //（主进程按位次是不是数字条件展开；在途视图同口径，DPC-R18）：冷启动拉起子 agent 的
    // 那几秒。锁「键不存在」这一形态
    const noPositionStatus: LaneStatus = {
      sessionId: 'ses-collab',
      taskId: TASK_ID,
      toolCalls: 7,
      fileChanges: 0,
      phase: 'queued',
      updatedAt: 1_700_000_000_000,
    };
    expect('queuePosition' in noPositionStatus).toBe(false);
    const first = renderCard({ status: noPositionStatus });
    expect(screen.getByTestId('lane-phase').textContent).toBe('排队');
    expect(screen.getByTestId('lane-phase').querySelector('svg')).toBeNull();
    expect(screen.queryByTestId('lane-counts')).toBeNull();
    first.unmount();

    // (a') 防御性夹具：键在、值不是数字（undefined）——生产载荷不会这样拼，保留它是为了
    // 锁「位次只认数字」：`in` 判断对这种夹具会误判成有位次
    const undefinedKeyStatus: LaneStatus = { ...noPositionStatus, queuePosition: undefined };
    const second = renderCard({ status: undefinedKeyStatus });
    expect(screen.getByTestId('lane-phase').textContent).toBe('排队');
    expect(screen.getByTestId('lane-phase').querySelector('svg')).toBeNull();
    expect(screen.queryByTestId('lane-counts')).toBeNull();
    second.unmount();

    // (b) 切会话/重启后的历史态：无 live，任务行 assigned → queued
    renderCard({ status: undefined, task: makeTask({ status: 'assigned' }) });
    expect(screen.getByTestId('lane-phase').textContent).toBe('排队');
    expect(screen.getByTestId('lane-phase').querySelector('svg')).toBeNull();
    expect(screen.queryByTestId('lane-counts')).toBeNull();
  });
});

// === 2026-11-30 验收反馈：终态徽标按任务结果细分 + 展开体紧凑 ===
describe('RunChainCard 终态徽标与紧凑展开体（2026-11-30 验收）', () => {
  it.each([
    ['completed', '已完成'],
    ['failed', '失败'],
    ['cancelled', '已取消'],
  ] as const)('任务行 %s（无 live）→ 徽标「%s」，不再统一叫「终态」', (status, label) => {
    renderCard({ status: undefined, task: makeTask({ status }) });
    expect(screen.getByTestId('lane-phase').textContent).toBe(label);
  });

  it('live 已终态但簿记行缺席 → 泛化「已结束」（不猜完成/失败）', () => {
    const terminalStatus: LaneStatus = {
      sessionId: 'ses-collab',
      taskId: TASK_ID,
      toolCalls: 3,
      fileChanges: 1,
      phase: 'terminal',
      updatedAt: Date.now(),
    };
    render(
      <RunChainCard
        taskId={TASK_ID}
        task={undefined}
        messages={[]}
        status={terminalStatus}
        agentName={null}
        botNameByUserId={new Map()}
        expanded={false}
        onToggle={() => {}}
      />,
    );
    expect(screen.getByTestId('lane-phase').textContent).toBe('已结束');
  });

  it('展开体消息以 compact 形态渲染（链卡头已给身份，不再重复头像/名字/时间）', () => {
    renderCard({ expanded: true, messages: [makeMsg({ id: 'sub-1', body: '中间产出' })] });
    expect(screen.getByTestId('bubble')).toHaveAttribute('data-compact', '1');
  });
});

// === 运行面板链卡：委派任务书与追问行（2026-12-10） ===
describe('RunChainCard 委派任务书与追问行', () => {
  function renderCardWithBrief(overrides: {
    expanded?: boolean;
    messages?: ImMessage[];
    task?: TaskRow | undefined;
    delegationTask?: string;
  } = {}) {
    const onToggle = vi.fn();
    render(
      <RunChainCard
        taskId={TASK_ID}
        task={overrides.task ?? makeTask()}
        messages={overrides.messages ?? []}
        status={undefined}
        agentName="coder"
        botNameByUserId={new Map()}
        expanded={overrides.expanded ?? true}
        onToggle={onToggle}
        delegationTask={overrides.delegationTask}
      />,
    );
  }

  it('展开且取到任务书 → 显示完整任务书正文', () => {
    renderCardWithBrief({ delegationTask: '请实现登录页，并补齐测试。\n第二段细节。' });
    expect(screen.getByTestId('run-chain-brief')).toBeInTheDocument();
    expect(screen.getByTestId('run-chain-brief-body').textContent).toContain('请实现登录页');
    expect(screen.getByTestId('run-chain-brief-body').textContent).toContain('第二段细节');
    expect(screen.queryByTestId('run-chain-brief-missing')).toBeNull();
  });

  it('取不到任务书 → 回退任务标题并明确提示', () => {
    renderCardWithBrief({});
    expect(screen.getByTestId('run-chain-brief-missing').textContent).toContain('完整任务书不可用');
    expect(screen.getByTestId('run-chain-brief-missing').textContent).toContain('审查 IAM 策略与密钥管理');
  });

  it('追问行按对话形态渲染，不走 MessageBubble', () => {
    const followup = makeMsg({
      id: 'f1', sender: 'system', taskId: TASK_ID, parentStreamSessionId: 's-pm',
      body: '把结论展开成表格',
    });
    renderCardWithBrief({ messages: [followup] });
    expect(screen.getByTestId('run-chain-followup')).toBeInTheDocument();
    expect(screen.getByTestId('run-chain-followup-body').textContent).toContain('把结论展开成表格');
    expect(screen.queryByTestId('bubble')).toBeNull();
  });

  it('回执行仍走系统卡（MessageBubble 桩），不被当成追问', () => {
    const receipt = makeMsg({
      id: 'r1', sender: 'system', taskId: TASK_ID, parentStreamSessionId: null,
      body: '【dispatch 回执自动送达】任务链 T-1（第 1 轮）已完成。',
      contextJson: JSON.stringify({ kind: 'receipt', taskId: TASK_ID, round: 1, status: 'completed' }),
    });
    renderCardWithBrief({ messages: [receipt] });
    expect(screen.getByTestId('bubble')).toBeInTheDocument();
    expect(screen.queryByTestId('run-chain-followup')).toBeNull();
  });

  it('任务书与追问正文都有滚动上限（定值以设计文档「实施定值」节为准）', () => {
    renderCardWithBrief({
      delegationTask: '长任务书',
      messages: [makeMsg({
        id: 'f1', sender: 'system', taskId: TASK_ID, parentStreamSessionId: 's-pm', body: '长追问',
      })],
    });
    expect(screen.getByTestId('run-chain-brief-body')).toHaveClass(
      'max-h-[200px]', 'overflow-auto', 'break-words', 'leading-[1.5]', 'md-body-compact',
    );
    expect(screen.getByTestId('run-chain-followup-body')).toHaveClass(
      'max-h-[200px]', 'overflow-auto', 'break-words', 'leading-[1.5]', 'md-body-compact',
    );
  });
});

