// renderer/src/components/im/CycleSummaryCard.test.tsx
//
// 周期汇总卡契约（C3 T1，spec §8.4）：verdicts 逐链三色行（accepted 绿 /
// rejected 红 / escalated 紫 + note）、变体徽章（normal 绿勾 / 其余 warn）、
// questionBundleRef 提示行、conclusion；锚点头合并形态（锚点头 + 汇总体）。
// C4 affordance：合并形态锚点头「在面板查看」接 focusCycle 真交互（点击/键盘）。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { TaskRow } from '../../ipc/types';
import { useRunPanelStore } from '../../stores/run-panel.store';
import { CycleSummaryCard } from './CycleSummaryCard';
import type { CycleSummaryBody } from '../../lib/cycle-rows';

function makeTask(id: string, title: string): TaskRow {
  return {
    id,
    workspaceId: 'ws-1',
    title,
    description: '',
    status: 'completed',
    sourceSessionId: 'ses-c',
    sourceMessageId: null,
    creatorUserId: 'agent:pm',
    executionSessionId: null,
    assigneeAgentId: null,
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
  };
}

function makeSummary(overrides: Partial<CycleSummaryBody> & { cycleNo: number }): CycleSummaryBody {
  return {
    variant: 'normal',
    verdicts: [
      { taskId: 'T-a', outcome: 'accepted', note: '验收通过' },
      { taskId: 'T-b', outcome: 'rejected', note: '任务失败：接口 500' },
      { taskId: 'T-c', outcome: 'escalated', note: '周期闭合时未获验收结论，升级人工' },
    ],
    conclusion: '周期 #1 正常收尾——3 条链：1 验收 / 1 驳回 / 1 升级人工。',
    ...overrides,
  };
}

const emptyMaps = { tasksById: new Map<string, TaskRow>(), laneStatusByTask: new Map() };

beforeEach(() => {
  useRunPanelStore.setState({ collapsed: false, focus: null });
});

describe('CycleSummaryCard verdicts 三色行', () => {
  it('accepted/rejected/escalated 逐链行各按语义色渲染 + note 可见', () => {
    render(<CycleSummaryCard summary={makeSummary({ cycleNo: 1 })} {...emptyMaps} />);
    const acc = screen.getByTestId('verdict-T-a');
    expect(acc.className).toContain('text-status-success');
    const rej = screen.getByTestId('verdict-T-b');
    expect(rej.className).toContain('text-status-error');
    const esc = screen.getByTestId('verdict-T-c');
    expect(esc.className).toContain('text-status-violet');
    expect(screen.getByText('任务失败：接口 500')).toBeInTheDocument();
    expect(screen.getByText('周期闭合时未获验收结论，升级人工')).toBeInTheDocument();
  });

  it('verdict 行带链短标题（task store 对账命中）', () => {
    render(
      <CycleSummaryCard
        summary={makeSummary({ cycleNo: 1 })}
        tasksById={new Map([['T-a', makeTask('T-a', '实现登录页')]])}
        laneStatusByTask={new Map()}
      />,
    );
    expect(screen.getByText('实现登录页')).toBeInTheDocument();
  });

  it('空 verdicts 不渲染逐链区（零链周期）', () => {
    render(<CycleSummaryCard summary={makeSummary({ cycleNo: 1, verdicts: [] })} {...emptyMaps} />);
    expect(screen.queryByTestId(/^verdict-/)).not.toBeInTheDocument();
  });
});

describe('CycleSummaryCard 变体徽章', () => {
  it('normal = 绿勾「正常收尾」；conclusion 原文呈现', () => {
    render(<CycleSummaryCard summary={makeSummary({ cycleNo: 1 })} {...emptyMaps} />);
    const badge = screen.getByTestId('cycle-variant-badge');
    expect(badge.textContent).toContain('正常收尾');
    expect(badge.className).toContain('bg-status-success-tint');
    expect(screen.getByTestId('cycle-conclusion').textContent).toContain('1 验收 / 1 驳回 / 1 升级人工');
  });

  it.each([
    ['user_ended', '用户结束'],
    ['timeout', '超时收尾'],
    ['guard', '守卫升级闭合'],
  ] as const)('变体 %s = warn tone + 对应副标题', (variant, label) => {
    render(
      <CycleSummaryCard summary={makeSummary({ cycleNo: 1, variant })} {...emptyMaps} />,
    );
    const badge = screen.getByTestId('cycle-variant-badge');
    expect(badge.textContent).toContain(label);
    expect(badge.className).toContain('bg-status-warning-tint');
    expect(screen.getByTestId('cycle-variant-subtitle')).toBeInTheDocument();
  });
});

describe('CycleSummaryCard 问题包提示行', () => {
  it('questionBundleRef 在场 → 「本周期有 N 件事等你决定」（N=escalated 数）', () => {
    render(<CycleSummaryCard summary={makeSummary({ cycleNo: 1, questionBundleRef: 42 })} {...emptyMaps} />);
    expect(screen.getByTestId('cycle-question-hint').textContent).toContain('本周期有 1 件事等你决定');
  });

  it('questionBundleRef 缺省 → 不渲染提示行', () => {
    render(<CycleSummaryCard summary={makeSummary({ cycleNo: 1 })} {...emptyMaps} />);
    expect(screen.queryByTestId('cycle-question-hint')).not.toBeInTheDocument();
  });
});

describe('CycleSummaryCard 锚点合并形态', () => {
  it('anchorBody 在场 → 卡内渲染锚点头（周期 #N · 已闭合 + 迷你点）+ 汇总体', () => {
    render(
      <CycleSummaryCard
        summary={makeSummary({ cycleNo: 5 })}
        anchorBody={{ cycleNo: 5, taskIds: ['T-a', 'T-b', 'T-c'], status: 'closed' }}
        {...emptyMaps}
      />,
    );
    expect(screen.getByText(/周期 #5 · 已闭合/)).toBeInTheDocument();
    expect(screen.getAllByTestId(/anchor-dot-/)).toHaveLength(3);
    // 汇总体同卡在场（verdict 行 + 结论）
    expect(screen.getByTestId('verdict-T-a')).toBeInTheDocument();
    expect(screen.getByTestId('cycle-conclusion')).toBeInTheDocument();
  });

  it('合并形态锚点头「在面板查看」= 真交互（C4）：点击 → focusCycle(周期号)（scrollIntoView 桩）', () => {
    window.HTMLElement.prototype.scrollIntoView = () => {};
    useRunPanelStore.setState({ collapsed: true, focus: null });
    render(
      <CycleSummaryCard
        summary={makeSummary({ cycleNo: 5 })}
        anchorBody={{ cycleNo: 5, taskIds: ['T-a'], status: 'closed' }}
        {...emptyMaps}
      />,
    );
    fireEvent.click(screen.getByText(/周期 #5 · 已闭合/));
    const st = useRunPanelStore.getState();
    expect(st.focus?.cycleNo).toBe(5);
    expect(st.focus?.targetTaskId).toBeNull();
    expect(st.collapsed).toBe(false);
    // 键盘路径（Enter）同款定位
    useRunPanelStore.getState().clearFocus();
    fireEvent.keyDown(screen.getByText(/周期 #5 · 已闭合/), { key: 'Enter' });
    expect(useRunPanelStore.getState().focus?.cycleNo).toBe(5);
  });

  it('独立形态（anchorBody 缺省）：卡内无锚点头，点击汇总体不触发面板定位', () => {
    const focusSpy = vi.fn();
    const unsub = useRunPanelStore.subscribe((s) => {
      if (s.focus !== null) focusSpy(s.focus);
    });
    try {
      render(<CycleSummaryCard summary={makeSummary({ cycleNo: 9 })} {...emptyMaps} />);
      fireEvent.click(screen.getByTestId('cycle-conclusion'));
      expect(focusSpy).not.toHaveBeenCalled();
      expect(useRunPanelStore.getState().focus).toBeNull();
    } finally {
      unsub();
    }
  });
});
