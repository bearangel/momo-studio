// renderer/src/components/im/SubAgentEntry.test.tsx
//
// SubAgentEntry 组件契约（P3 spec 2026-11-24-single-turn-response §9.1-§9.3，锁 9 组件面）：
//   - 8 主态 + 回落 7 值的图标/色调渲染（icon/label/tone 单源 entryVisualFor——
//     组件零映射表；label 不进可见文本〔§9.1 行形态五段无状态文字位，预览 A/D 组
//     同口径〕，只作整行 aria-label 的状态位来源（终审 M-6）；测试按 svg 类名 +
//     容器 toneCls 逐值断言，另有一条可达名断言锁 label 接线）
//   - 不可展开（无 chevron / 无 aria-expanded / 点击无展开区——§9.4）
//   - 点击调 focusChain(taskId, cycleNo)（真实 run-panel.store 消费；空窗 no-op
//     留 Task 4 扩展 focusCycle）
//   - taskId 缺（派单空窗）→ fallback 段状态视觉；delegated 段 Send 中性（锁 12）
//   - 失败格原因首行占摘要位（error 色）
//   - 元信息：进行中「X分 Y秒 · 工具 N 次」/ 已结束「X分 Y秒」/ 缺数据不显示
//
// mock 纪律：store 边界真实 zustand store（setState 种入 task/lane/run-panel——
// 渲染期不触发 ipc 调用，ipc Proxy 延迟求值零依赖）；纯函数真实执行不 mock。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { AggregatedDispatch } from '../../lib/stream-aggregator';
import type { LaneStatus, TaskRow } from '../../ipc/types';
import { useTaskStore } from '../../stores/task.store';
import { useLaneStore } from '../../stores/lane.store';
import { useRunPanelStore } from '../../stores/run-panel.store';
import { useRightDockStore } from '../../stores/right-dock.store';
import { SubAgentEntry } from './SubAgentEntry';

/** 派发段（聚合器平铺形状） */
function makeDispatch(overrides: Partial<AggregatedDispatch> = {}): AggregatedDispatch {
  return {
    callId: 'd-1',
    toolName: 'dispatch:coder',
    subStreamSessionId: 'ss-sub-1',
    subAgentName: 'coder',
    task: '为登录页补齐 E2E 断言并修复登录重定向',
    status: 'executing',
    ...overrides,
  };
}

/** 链簿记行（origin='dispatch'——id 即链 id） */
function makeTask(overrides: Partial<TaskRow> & { id: string }): TaskRow {
  return {
    workspaceId: 'ws-1',
    title: '登录页 E2E 断言补齐',
    description: '',
    status: 'in_progress',
    sourceSessionId: 'ses-1',
    sourceMessageId: null,
    creatorUserId: 'u-leader',
    executionSessionId: 'ses-sub',
    assigneeAgentId: 'agent-coder',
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

function makeLane(overrides: Partial<LaneStatus> & { taskId: string }): LaneStatus {
  return {
    sessionId: 'ses-1',
    toolCalls: 0,
    fileChanges: 0,
    phase: 'active',
    updatedAt: 0,
    ...overrides,
  };
}

/** 种入单链 store（task 行 + lane live 推送） */
function seedChain(task: TaskRow, live?: LaneStatus): void {
  useTaskStore.setState({ tasks: [task] });
  useLaneStore.setState({
    laneStatusByTask: live !== undefined ? new Map([[task.id, live]]) : new Map(),
  });
}

const TASK_ID = 't-chain-1';

beforeEach(() => {
  useTaskStore.setState({ tasks: [] });
  useLaneStore.setState({ laneStatusByTask: new Map() });
  useRunPanelStore.setState({ focus: null });
});

afterEach(() => {
  useTaskStore.setState({ tasks: [] });
  useLaneStore.setState({ laneStatusByTask: new Map() });
  useRunPanelStore.setState({ focus: null });
});

describe('SubAgentEntry — 行形态定值（§9.1 + 预览 A 组）', () => {
  it('容器类名照 ToolCallChip 折叠行：结构类 + accent toneCls，无 border 无紫底', () => {
    seedChain(
      makeTask({ id: TASK_ID, status: 'in_progress' }),
      makeLane({ taskId: TASK_ID, phase: 'active' }),
    );
    const { container } = render(
      <SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={2} />,
    );
    const row = container.querySelector('button');
    expect(row).not.toBeNull();
    // 行容器结构类（ToolCallChip L116-119 同款）
    expect(row!.className).toContain('flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs');
    // 执行中 accent（预览定值：BADGE_TONE_CLASSES.accent 同对 token——P3-R6 不新造色）
    expect(row!.className).toContain('bg-surface-active text-accent-600');
    // 退役锁：无 border 类、无紫底
    expect(row!.className).not.toContain('border');
    expect(row!.className).not.toContain('bg-status-violet-tint');
  });

  it('neutral 行底 = surface-3（P3-R12：与生产气泡 surface-2 拉出色差，徽章 neutral 同源 token）', () => {
    // 排队格（neutral）——此前 surface-2 与 AgentStreamBubble 气泡底色同色，
    // 四格中性行面消失（Task 3 评审 Minor 0）；补丁预览方案 B 定值 bg-surface-3
    seedChain(makeTask({ id: TASK_ID, status: 'assigned' }));
    const { container } = render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    const row = container.querySelector('button');
    expect(row!.className).toContain('bg-surface-3 text-secondary');
    expect(row!.className).not.toContain('bg-surface-2');
  });

  it('子 agent 名占工具名位：text-primary 非等宽（无 font-mono）', () => {
    seedChain(makeTask({ id: TASK_ID, status: 'in_progress' }));
    render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    const nameEl = screen.getByText('coder');
    expect(nameEl.className).toContain('text-primary');
    expect(nameEl.className).not.toContain('font-mono');
  });

  it('摘要：任务行 title 优先，title 缺省回落段 task 首行', () => {
    // title 在场：摘要显示任务行 title（spec §9.1「取派发的 title」）
    seedChain(makeTask({ id: TASK_ID, title: '登录页 E2E 断言补齐' }));
    const { rerender } = render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(screen.getByText('登录页 E2E 断言补齐')).toBeInTheDocument();
    // title 缺（空标题）+ 段 task 多行 → 摘要取首行（多行压首行 + CSS truncate 收口）
    seedChain(makeTask({ id: TASK_ID, title: '' }));
    rerender(
      <SubAgentEntry
        segment={makeDispatch({ task: '第一行任务描述\n第二行补充' })}
        taskId={TASK_ID}
        cycleNo={null}
      />,
    );
    expect(screen.getByText('第一行任务描述')).toBeInTheDocument();
  });

  it('最右 PanelRightOpen 12px（代替展开箭头）', () => {
    seedChain(makeTask({ id: TASK_ID, status: 'in_progress' }));
    const { container } = render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(container.querySelector('svg.lucide-panel-right-open')).not.toBeNull();
  });

  it('整行可达名（终审 M-6）：子 agent 名 + 状态文字（lib label）+ 摘要 + 元信息 + 动作；状态文字不进可见文本', () => {
    seedChain(
      makeTask({ id: TASK_ID, status: 'in_progress', title: '登录页 E2E 断言补齐' }),
      makeLane({ taskId: TASK_ID, phase: 'active', toolCalls: 5 }),
    );
    const { container, rerender } = render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={2} />);
    const row = container.querySelector('button')!;
    // 可达名五段（lib entryVisualFor 的 label 在场 = 「lib 有 label、组件不读」漂移已收）
    expect(row).toHaveAccessibleName('coder，执行中，登录页 E2E 断言补齐，工具 5 次，打开运行面板');
    // 行形态仍是五段（§9.1）：状态文字只作可达名，不进可见文本
    expect(row.textContent).not.toContain('执行中');
    // 状态切换后可达名的状态位同步（不是写死一句文案）；重种未带 live 推送
    // → lane store 清空 → 元信息段如实消失（可达名随可见元信息增减）
    seedChain(makeTask({ id: TASK_ID, status: 'submitted', title: '登录页 E2E 断言补齐' }));
    rerender(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={2} />);
    expect(container.querySelector('button')).toHaveAccessibleName(
      'coder，等待裁决，登录页 E2E 断言补齐，打开运行面板',
    );
  });

  it('可达名含可见元信息（Label in Name）：耗时/「工具 N 次」进可达名，无元信息时省略', () => {
    // 执行中 + live 推送 → 「工具 N 次」可见 → 必须进可达名（P4 C5）
    seedChain(
      makeTask({ id: TASK_ID, status: 'in_progress', title: '' }),
      makeLane({ taskId: TASK_ID, phase: 'active', toolCalls: 7 }),
    );
    const { container } = render(<SubAgentEntry segment={makeDispatch({ task: '' })} taskId={TASK_ID} cycleNo={null} />);
    const row = container.querySelector('button')!;
    expect(row.textContent).toContain('工具 7 次');
    expect(row).toHaveAccessibleName('coder，执行中，工具 7 次，打开运行面板');
    // 无 lane 推送且 startedAt 缺 → 元信息为空 → 可达名不含空段
    seedChain(makeTask({ id: TASK_ID, status: 'failed', title: '', errorMessage: null }));
    const { container: c2 } = render(
      <SubAgentEntry segment={makeDispatch({ task: '' })} taskId={TASK_ID} cycleNo={null} />,
    );
    expect(c2.querySelector('button')).toHaveAccessibleName('coder，失败，打开运行面板');
  });

  it('可达名兜底：摘要缺（title 与段 task 皆空）时不含空段，仍是三段', () => {
    seedChain(makeTask({ id: TASK_ID, status: 'failed', title: '', errorMessage: null }));
    const { container } = render(
      <SubAgentEntry segment={makeDispatch({ task: '' })} taskId={TASK_ID} cycleNo={null} />,
    );
    expect(container.querySelector('button')).toHaveAccessibleName('coder，失败，打开运行面板');
  });

  it('不可展开（锁 9）：无 chevron 图标、无 aria-expanded、点击不产生展开区', () => {
    seedChain(makeTask({ id: TASK_ID, status: 'failed', errorMessage: 'boom' }));
    const { container } = render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    // 无展开指示（旧 chip 的 ChevronDown/ChevronRight 退役）
    expect(container.querySelector('svg.lucide-chevron-down')).toBeNull();
    expect(container.querySelector('svg.lucide-chevron-right')).toBeNull();
    const row = container.querySelector('button');
    expect(row).not.toHaveAttribute('aria-expanded');
    // 点击整行走定位（§9.3），不展开内联工作区（§9.4 退役）
    fireEvent.click(row!);
    expect(container.querySelector('[data-testid="dispatch-activity"]')).toBeNull();
    // 作用域查询（不扫 document 全局——其他挂载残留会让断言失真）
    expect(container.querySelector('.border-l-2')).toBeNull();
  });
});

describe('SubAgentEntry — 8 主态渲染（§9.2 表一：icon + toneCls 逐值）', () => {
  const cases: Array<{
    name: string;
    task: Partial<TaskRow> & { id: string };
    live?: LaneStatus;
    icon: string;
    toneCls: string;
    spin?: boolean;
  }> = [
    { name: '排队（assigned→phase queued）', task: { id: TASK_ID, status: 'assigned' }, icon: 'lucide-clock', toneCls: 'bg-surface-3 text-secondary' },
    { name: '执行中（in_progress + live active）', task: { id: TASK_ID, status: 'in_progress' }, live: makeLane({ taskId: TASK_ID, phase: 'active' }), icon: 'lucide-loader-circle', toneCls: 'bg-surface-active text-accent-600', spin: true },
    { name: '等待答复（waiting_human）', task: { id: TASK_ID, status: 'waiting_human' }, icon: 'lucide-hourglass', toneCls: 'bg-status-warning-tint text-status-warning' },
    { name: '等待裁决（submitted→waiting_leader）', task: { id: TASK_ID, status: 'submitted' }, icon: 'lucide-circle-check', toneCls: 'bg-status-warning-tint text-status-warning' },
    { name: '暂停（paused→standby）', task: { id: TASK_ID, status: 'paused' }, icon: 'lucide-circle-pause', toneCls: 'bg-status-violet-tint text-status-violet' },
    { name: '已验收（completed 终态）', task: { id: TASK_ID, status: 'completed' }, icon: 'lucide-circle-check', toneCls: 'bg-status-success-tint text-status-success' },
    { name: '已中断（cancelled 终态）', task: { id: TASK_ID, status: 'cancelled' }, icon: 'lucide-circle-slash', toneCls: 'bg-surface-3 text-secondary' },
    { name: '失败（failed 终态）', task: { id: TASK_ID, status: 'failed' }, icon: 'lucide-circle-x', toneCls: 'bg-status-error-tint text-status-error' },
  ];

  it.each(cases)('$name → $icon + $toneCls', ({ task, live, icon, toneCls, spin }) => {
    seedChain(makeTask(task), live);
    const { container } = render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    const row = container.querySelector('button');
    expect(row!.className).toContain(toneCls);
    const iconEl = row!.querySelector(`svg.${icon}`);
    expect(iconEl).not.toBeNull();
    if (spin) {
      expect(iconEl!.getAttribute('class')).toContain('animate-spin');
    } else {
      expect(iconEl!.getAttribute('class') ?? '').not.toContain('animate-spin');
    }
  });
});

describe('SubAgentEntry — 回落 7 值（§9.2 表二：派单空窗/历史会话）', () => {
  const cases: Array<{
    status: AggregatedDispatch['status'];
    icon: string;
    toneCls: string;
    spin?: boolean;
  }> = [
    { status: 'queued', icon: 'lucide-clock', toneCls: 'bg-surface-3 text-secondary' },
    // 回落 executing 为 warning（表二口径；主路径执行中才是 accent——预览 C 组 note）
    { status: 'executing', icon: 'lucide-loader-circle', toneCls: 'bg-status-warning-tint text-status-warning', spin: true },
    { status: 'completed', icon: 'lucide-circle-check', toneCls: 'bg-status-success-tint text-status-success' },
    { status: 'failed', icon: 'lucide-circle-x', toneCls: 'bg-status-error-tint text-status-error' },
    // P3-R9：timeout 独立格（不与 failed 归并）
    { status: 'timeout', icon: 'lucide-circle-x', toneCls: 'bg-status-error-tint text-status-error' },
    { status: 'aborted', icon: 'lucide-circle-slash', toneCls: 'bg-surface-3 text-secondary' },
    { status: 'delegated', icon: 'lucide-send', toneCls: 'bg-surface-3 text-secondary' },
  ];

  it.each(cases)('taskId 缺 + 段 status=$status → $icon + $toneCls（不崩溃）', ({ status, icon, toneCls, spin }) => {
    const { container } = render(
      <SubAgentEntry segment={makeDispatch({ status })} taskId={undefined} cycleNo={null} />,
    );
    const row = container.querySelector('button');
    expect(row!.className).toContain(toneCls);
    const iconEl = row!.querySelector(`svg.${icon}`);
    expect(iconEl).not.toBeNull();
    if (spin) expect(iconEl!.getAttribute('class')).toContain('animate-spin');
  });

  it('delegated 历史段（锁 12）：Send 图标 + 中性色，渲染不崩溃', () => {
    // 任务行在场也不覆盖 delegated？——chain 优先：任务行在场即走链状态；
    // delegated 历史段的常态是任务行已不可查（归档/重导出），本用例锁定该形态
    const { container } = render(
      <SubAgentEntry segment={makeDispatch({ status: 'delegated' })} taskId={undefined} cycleNo={null} />,
    );
    expect(container.querySelector('svg.lucide-send')).not.toBeNull();
    expect(container.querySelector('button')!.className).toContain('bg-surface-3 text-secondary');
  });
});

describe('SubAgentEntry — 点击定位（focusChain 接通；Task 4 前置形态）', () => {
  it('点击整行 → run-panel.store 收到链级定位请求（targetTaskId + cycleNo）且 Dock reveal run', () => {
    seedChain(makeTask({ id: TASK_ID, status: 'in_progress' }));
    const { container } = render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={3} />);
    fireEvent.click(container.querySelector('button')!);
    const focus = useRunPanelStore.getState().focus;
    expect(focus).toEqual({ cycleNo: 3, targetTaskId: TASK_ID, seq: expect.any(Number) });
    // focusChain 内置 reveal('run')（run-panel.store L48-51）——真实 store 副作用一并锁定
    expect(useRightDockStore.getState().activeTab).toBe('run');
  });

  it('cycleNo=null（未分组兜底组）照常透传', () => {
    seedChain(makeTask({ id: TASK_ID, status: 'in_progress' }));
    const { container } = render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    fireEvent.click(container.querySelector('button')!);
    expect(useRunPanelStore.getState().focus).toEqual({
      cycleNo: null,
      targetTaskId: TASK_ID,
      seq: expect.any(Number),
    });
  });

  it('派单空窗（taskId 缺）+ cycleNo 在场 → focusCycle 定位所属周期分组（§9.3 空窗回退）', () => {
    const { container } = render(
      <SubAgentEntry segment={makeDispatch()} taskId={undefined} cycleNo={4} />,
    );
    fireEvent.click(container.querySelector('button')!);
    // 组级定位：targetTaskId 为 null（焦点落在周期分组条，非链卡）
    expect(useRunPanelStore.getState().focus).toEqual({
      cycleNo: 4,
      targetTaskId: null,
      seq: expect.any(Number),
    });
    expect(useRightDockStore.getState().activeTab).toBe('run');
  });

  it('派单空窗 + cycleNo 缺失（null）→ 点击 no-op，且整行降级为不可点（cursor-default + aria-disabled）', () => {
    const { container } = render(
      <SubAgentEntry segment={makeDispatch()} taskId={undefined} cycleNo={null} />,
    );
    const row = container.querySelector('button')!;
    fireEvent.click(row);
    expect(useRunPanelStore.getState().focus).toBeNull();
    // 无定位目标（空窗且会话无 open 周期）：不宣称可点——终审 I-1 顺带项
    expect(row.className).toContain('cursor-default');
    expect(row.className).not.toContain('cursor-pointer');
    expect(row).toHaveAttribute('aria-disabled', 'true');
  });

  it('有定位目标（链级 / 空窗组级）→ 正常可点形态，无 aria-disabled（对照）', () => {
    seedChain(makeTask({ id: TASK_ID, status: 'in_progress' }));
    const blocked = render(<SubAgentEntry segment={makeDispatch()} taskId={undefined} cycleNo={null} />);
    // 派单空窗 + 组级定位键在场：可点（I-1 修复后的主路径）
    const groupTarget = render(<SubAgentEntry segment={makeDispatch()} taskId={undefined} cycleNo={1} />);
    expect(groupTarget.container.querySelector('button')).not.toHaveAttribute('aria-disabled');
    expect(blocked.container.querySelector('button')).toHaveAttribute('aria-disabled', 'true');
  });

  it('键盘可达：Enter / Space keydown 不被 preventDefault 掐断（原生 button 激活链完整）', () => {
    // 旧实现 onKeyDown 对 Space 调 preventDefault，掐掉原生 Space→click 激活链，
    // 键盘用户失去定位入口（Task 3 评审）。jsdom 不合成原生钥匙激活后的 click，
    // 故此处锁「事件未被取消」这一实际根因，click 通路由上方用例锁死。
    seedChain(makeTask({ id: TASK_ID, status: 'in_progress' }));
    const { container } = render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={2} />);
    const row = container.querySelector('button')!;
    // 真原生 button（type=button）+ 无自定义 onKeyDown：事件照常派发且不被取消
    // （P3 Task 5 顺带项：旧断言 `row.onkeydown === null` 在 React 17+ 委托下恒真，
    //  改为直接锁「事件未被 preventDefault」这一实际根因）
    expect(row.getAttribute('type')).toBe('button');
    expect(fireEvent.keyDown(row, { key: 'Enter' })).toBe(true);
    expect(fireEvent.keyDown(row, { key: ' ' })).toBe(true);
    // 原生激活链的终点 click 仍然直达定位（Enter/Space 在浏览器里都落成 click）
    fireEvent.click(row);
    expect(useRunPanelStore.getState().focus).toEqual({
      cycleNo: 2,
      targetTaskId: TASK_ID,
      seq: expect.any(Number),
    });
  });
});

describe('SubAgentEntry — 失败格原因首行占摘要位（§9.2 表一）', () => {
  it('chain failed + errorMessage 多行 → 摘要 = 原因首行，error 色', () => {
    seedChain(
      makeTask({
        id: TASK_ID,
        status: 'failed',
        errorMessage: 'AssertionError: expected 200, got 403（登录接口）\n断言栈第二行',
      }),
    );
    render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    const summary = screen.getByText('AssertionError: expected 200, got 403（登录接口）');
    // 预览 .e-error .sum 定值：失败格摘要转 error 色
    expect(summary.className).toContain('text-status-error');
    expect(screen.queryByText(/断言栈第二行/)).not.toBeInTheDocument();
  });

  it('errorMessage 缺（无原因字段值）→ 摘要回落 title ?? task 首行，secondary 色（不硬造文案）', () => {
    seedChain(makeTask({ id: TASK_ID, status: 'failed', errorMessage: null }));
    render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    const summary = screen.getByText('登录页 E2E 断言补齐');
    expect(summary.className).toContain('text-secondary');
    expect(summary.className).not.toContain('text-status-error');
  });

  it('errorMessage 仅空白（空串/换行）→ 视同无原因：摘要回落 title，secondary 色（不渲染空白条）', () => {
    seedChain(makeTask({ id: TASK_ID, status: 'failed', errorMessage: '  \n\t\n ' }));
    render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    const summary = screen.getByText('登录页 E2E 断言补齐');
    expect(summary.className).toContain('text-secondary');
    expect(summary.className).not.toContain('text-status-error');
  });

  it('fallback failed（无任务行）→ 摘要走段 task 首行（段无原因载荷——如实省略）', () => {
    render(<SubAgentEntry segment={makeDispatch({ status: 'failed' })} taskId={undefined} cycleNo={null} />);
    const summary = screen.getByText('为登录页补齐 E2E 断言并修复登录重定向');
    // 无任务行即无 errorMessage 真值来源：摘要保持常规 secondary 色（宁降级不造假）
    expect(summary.className).toContain('text-secondary');
  });
});

describe('SubAgentEntry — 元信息（§9.1 右侧：进行中/已结束/缺数据不显示）', () => {
  /**
   * 精确秒值断言基准时刻：冻结系统时钟（P4 A5 体检——`now - 65_000` 与
   * `12分 34秒` 依赖「seed 时刻 ≈ 渲染时刻」的亚秒窗口，慢机/并发下秒值
   * 漂移假红）。冻结后 startedAt 差值恒定（同文件「冻结快照」describe 同款）。
   */
  let NOW = Date.now();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-25T08:00:00Z'));
    NOW = Date.now();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('进行中：startedAt + live.toolCalls →「X分 Y秒 · 工具 N 次」', () => {
    seedChain(
      makeTask({ id: TASK_ID, status: 'in_progress', startedAt: NOW - 754_000 }),
      makeLane({ taskId: TASK_ID, phase: 'active', toolCalls: 5 }),
    );
    render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(screen.getByText('12分 34秒 · 工具 5 次')).toBeInTheDocument();
  });

  it('进行中：工具次数回落 task.toolCallsUsed（live 缺）', () => {
    seedChain(makeTask({ id: TASK_ID, status: 'in_progress', startedAt: NOW - 65_000, toolCallsUsed: 2 }));
    render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(screen.getByText('1分 05秒 · 工具 2 次')).toBeInTheDocument();
  });

  it('已结束（terminal）：completedAt 定格 →「X分 Y秒」，无工具段', () => {
    seedChain(
      makeTask({ id: TASK_ID, status: 'completed', startedAt: 1000, completedAt: 1_121_000 }),
    );
    render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(screen.getByText('18分 40秒')).toBeInTheDocument();
    expect(screen.queryByText(/工具 \d+ 次/)).not.toBeInTheDocument();
  });

  it('已结束：acceptedAt / submittedAt 界点同样定格总耗时（两段式验收）', () => {
    seedChain(
      makeTask({ id: TASK_ID, status: 'completed', startedAt: 1000, acceptedAt: 493_000 }),
    );
    render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(screen.getByText('8分 12秒')).toBeInTheDocument();
  });

  it('缺数据不显示：startedAt null（旧链）→ 无耗时段；空窗双缺（无 task 无 live）→ 元信息整体不渲染', () => {
    // startedAt 缺 + 工具次数在场 → 只显示「工具 N 次」（无耗时段——P3-R3 旧链授权）
    seedChain(
      makeTask({ id: TASK_ID, status: 'in_progress', startedAt: null }),
      makeLane({ taskId: TASK_ID, phase: 'active', toolCalls: 3 }),
    );
    const { rerender } = render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(screen.getByText('工具 3 次')).toBeInTheDocument();
    expect(screen.queryByText(/分 \d+秒/)).not.toBeInTheDocument();
    // 双缺（派单空窗：无任务行无 live 推送）→ 元信息整体不渲染
    // （task.toolCallsUsed 是 NOT NULL 列，真值 0 属「工具 0 次」诚实显示——双缺
    //  只发生在 fallback 空窗，entryToolCount(undefined, undefined) = null）
    rerender(<SubAgentEntry segment={makeDispatch()} taskId={undefined} cycleNo={null} />);
    expect(screen.queryByText(/工具 \d+ 次/)).not.toBeInTheDocument();
    expect(screen.queryByText(/分 \d+秒/)).not.toBeInTheDocument();
  });

  it('P3-R11：工具次数仅「执行中」（accent）显示——排队/等待答复/暂停/等待裁决只给耗时', () => {
    // 排队（assigned）：有 live 工具计数也不显示
    seedChain(
      makeTask({ id: TASK_ID, status: 'assigned', startedAt: NOW - 65_000 }),
      makeLane({ taskId: TASK_ID, phase: 'queued', toolCalls: 2 }),
    );
    const { rerender } = render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(screen.getByText('1分 05秒')).toBeInTheDocument();
    expect(screen.queryByText(/工具 \d+ 次/)).not.toBeInTheDocument();
    // 等待答复（waiting_human）
    seedChain(
      makeTask({ id: TASK_ID, status: 'waiting_human', startedAt: NOW - 65_000 }),
      makeLane({ taskId: TASK_ID, phase: 'waiting_human', toolCalls: 7 }),
    );
    rerender(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(screen.getByText('1分 05秒')).toBeInTheDocument();
    expect(screen.queryByText(/工具 \d+ 次/)).not.toBeInTheDocument();
    // 等待裁决（submitted → waiting_leader）
    seedChain(makeTask({ id: TASK_ID, status: 'submitted', startedAt: NOW - 65_000 }));
    rerender(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(screen.getByText('1分 05秒')).toBeInTheDocument();
    expect(screen.queryByText(/工具 \d+ 次/)).not.toBeInTheDocument();
    // 暂停（paused → standby）
    seedChain(makeTask({ id: TASK_ID, status: 'paused', startedAt: NOW - 65_000 }));
    rerender(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(screen.getByText('1分 05秒')).toBeInTheDocument();
    expect(screen.queryByText(/工具 \d+ 次/)).not.toBeInTheDocument();
    // 对照：执行中（accent）——工具次数照常显示
    seedChain(
      makeTask({ id: TASK_ID, status: 'in_progress', startedAt: NOW - 65_000 }),
      makeLane({ taskId: TASK_ID, phase: 'active', toolCalls: 5 }),
    );
    rerender(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(screen.getByText('1分 05秒 · 工具 5 次')).toBeInTheDocument();
  });

  it('P3-R11：耗时缺失（startedAt null）且非执行中 → 元信息整体不渲染', () => {
    seedChain(makeTask({ id: TASK_ID, status: 'waiting_human', startedAt: null }));
    const { container } = render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(container.querySelector('.ml-auto')).toBeNull();
    expect(screen.queryByText(/工具 \d+ 次/)).not.toBeInTheDocument();
    expect(screen.queryByText(/分 \d+秒/)).not.toBeInTheDocument();
  });

  it('P3-R10：终态且三界点全缺 → 耗时不显示（不再「越等越久」）', () => {
    // 终态（failed）+ startedAt 在场但 completedAt/acceptedAt/submittedAt 全缺 →
    // entryElapsedMs 返回 null——旧实现 ?? now 会随 now 增长渲染出越等越久的已终条目
    seedChain(
      makeTask({ id: TASK_ID, status: 'failed', startedAt: 1000, errorMessage: 'boom' }),
    );
    render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(screen.queryByText(/分 \d+秒/)).not.toBeInTheDocument();
  });
});

describe('SubAgentEntry — 冻结快照（Task 5 气泡断开衔接：capture-on-flip）', () => {
  /**
   * 定格断言基准时刻：冻结系统时钟（Task 6 双 ws 并发实测——collect→run 间隔
   * 可达数秒，`12分 34秒` 会漂成 `35秒` 假红）。冻结后 startedAt 差值恒定。
   */
  let NOW = Date.now();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-25T08:00:00Z'));
    NOW = Date.now();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** 断开时刻的链路：执行中 + 工具 5 次 */
  function seedActiveChain(): void {
    seedChain(
      makeTask({ id: TASK_ID, status: 'in_progress', startedAt: NOW - 754_000 }),
      makeLane({ taskId: TASK_ID, phase: 'active', toolCalls: 5 }),
    );
  }

  /** 链推进后的链路：已验收（terminal/completed）+ 工具 9 次。
   *  终审 M-2：区间必须物理可能（完成晚于开始）——旧 fixture 的 completedAt
   *  早于 startedAt，被 clamp 成「0分 00秒」，使下方 `queryByText('18分 40秒')`
   *  负断言恒真（不校验任何东西）。真实区间 = 18分 40秒，负断言才有效对照。 */
  function seedCompletedChain(): void {
    seedChain(
      makeTask({
        id: TASK_ID,
        status: 'completed',
        startedAt: NOW - 1_120_000,
        completedAt: NOW,
      }),
      makeLane({ taskId: TASK_ID, phase: 'terminal', toolCalls: 9 }),
    );
  }

  it('frozen：mount 时快照 visual + 元信息，链随后推进行不变（旧气泡定格）', () => {
    seedActiveChain();
    const { container, rerender } = render(
      <SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={2} frozen />,
    );
    expect(container.querySelector('button')!.className).toContain('bg-surface-active');
    expect(screen.getByText('12分 34秒 · 工具 5 次')).toBeInTheDocument();
    // 定格条目不再转（评审 Minor：已断开的旧气泡不该还在「活」转——冻结即静止）
    const frozenIcon = container.querySelector('svg.lucide-loader-circle');
    expect(frozenIcon).not.toBeNull();
    expect(frozenIcon!.getAttribute('class') ?? '').not.toContain('animate-spin');

    act(() => {
      seedCompletedChain();
    });
    rerender(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={2} frozen />);

    // 定格：仍执行中视觉 + 断开时刻元信息（不被链推进改写为已验收 / 18分 40秒）
    expect(container.querySelector('button')!.className).toContain('bg-surface-active');
    expect(container.querySelector('button')!.className).not.toContain('bg-status-success-tint');
    expect(screen.getByText('12分 34秒 · 工具 5 次')).toBeInTheDocument();
    expect(screen.queryByText('18分 40秒')).not.toBeInTheDocument();
  });

  it('对照：frozen 缺省（false）时随链推进更新（accent → success）', () => {
    seedActiveChain();
    const { container, rerender } = render(
      <SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />,
    );
    expect(container.querySelector('button')!.className).toContain('bg-surface-active');
    act(() => {
      seedCompletedChain();
    });
    rerender(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(container.querySelector('button')!.className).toContain('bg-status-success-tint');
  });

  it('capture-on-flip：frozen 由 false 翻 true 时取翻转那一刻的值（此后不再跟随）', () => {
    seedActiveChain();
    const { container, rerender } = render(
      <SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />,
    );
    // 翻转前链已推进一档（工具 7 次）——快照应取翻转时刻的 7 而非 mount 时的 5
    act(() => {
      useLaneStore.setState({
        laneStatusByTask: new Map([[TASK_ID, makeLane({ taskId: TASK_ID, phase: 'active', toolCalls: 7 })]]),
      });
    });
    rerender(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} frozen />);
    expect(screen.getByText('12分 34秒 · 工具 7 次')).toBeInTheDocument();

    // 翻转后再推进 → 冻结
    act(() => {
      seedCompletedChain();
    });
    rerender(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} frozen />);
    expect(container.querySelector('button')!.className).toContain('bg-surface-active');
    expect(screen.getByText('12分 34秒 · 工具 7 次')).toBeInTheDocument();
  });

  it('frozen + 派单空窗（taskId 缺 → 回落段状态）同样定格段状态视觉', () => {
    const { container } = render(
      <SubAgentEntry segment={makeDispatch({ status: 'executing' })} taskId={undefined} cycleNo={null} frozen />,
    );
    // 回落 executing = warning + Loader2（快照不改变回落路径）
    expect(container.querySelector('button')!.className).toContain('bg-status-warning-tint');
    expect(container.querySelector('svg.lucide-loader-circle')).not.toBeNull();
  });
});

describe('SubAgentEntry — 退役锁（§9.4 旧 chip 能力不复活）', () => {
  it('忙态无单链停止按钮（单链停止唯一保留面 = 在途任务面板）', () => {
    seedChain(
      makeTask({ id: TASK_ID, status: 'in_progress' }),
      makeLane({ taskId: TASK_ID, phase: 'active' }),
    );
    render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(screen.queryByRole('button', { name: /停止/ })).not.toBeInTheDocument();
  });

  it('无活动提示 / 无最后活动指示（dispatch-activity / last-activity 退役）', () => {
    seedChain(
      makeTask({ id: TASK_ID, status: 'in_progress' }),
      makeLane({ taskId: TASK_ID, phase: 'active' }),
    );
    const { container } = render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(container.querySelector('[data-testid="dispatch-activity"]')).toBeNull();
    expect(container.querySelector('[data-testid="last-activity"]')).toBeNull();
    expect(screen.queryByText(/等待启动/)).not.toBeInTheDocument();
  });

  it('无需子 agent 消息行（subStream 接线退役——条目状态走 task/lane store）', () => {
    // 反查键 = taskId（§9.3），子消息行是否在场与本组件无关：只按 props.taskId 工作
    const { container } = render(<SubAgentEntry segment={makeDispatch()} taskId={TASK_ID} cycleNo={null} />);
    expect(container.querySelector('button')).not.toBeNull();
  });
});
