// renderer/src/components/im/CycleAnchorRow.test.tsx
//
// 周期锚点行契约（C3 T1，spec §8.2）：单行卡 = 周期徽章（进行中/已闭合）+
// 链群迷你点（状态色单源 lanePhaseDotClass）+「在面板查看」入口；点击发
// 定位事件（run-panel.store 桥——契约测试直连真实 store 断言）。
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ImMessage, LaneStatus, TaskRow } from '../../ipc/types';
import { useRunPanelStore } from '../../stores/run-panel.store';
import { CycleAnchorRow } from './CycleAnchorRow';
import { parseCycleAnchorBody } from '../../lib/cycle-rows';

/** 与 message 同源解析锚点载荷（消费方 MessageList 同法——解析层已单测锁定） */
function anchorBodyOf(msg: ImMessage) {
  return parseCycleAnchorBody(msg.body)!;
}

function makeTask(id: string, status: TaskRow['status'], title = '链'): TaskRow {
  return {
    id,
    workspaceId: 'ws-1',
    title,
    description: '',
    status,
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

function makeMsg(id: string, body: string): ImMessage {
  return {
    sessionId: 'ses-c',
    sender: 'system',
    body,
    eventType: 'cycle_anchor',
    streamSessionId: null,
    parentStreamSessionId: null,
    segmentOf: null,
    segmentIndex: null,
    status: 'done',
    source: 'local',
    workspaceId: null,
    taskId: null,
    contextJson: null,
    createdAt: 0,
    updatedAt: 0,
    id,
  };
}

beforeEach(() => {
  useRunPanelStore.setState({ collapsed: false, focus: null });
});

describe('CycleAnchorRow', () => {
  it('进行中锚点：周期徽章「周期 #N · 进行中」+ 链群迷你点数 = taskIds 数', () => {
    const msg = makeMsg('a1', JSON.stringify({ cycleNo: 7, taskIds: ['T-a', 'T-b', 'T-c'], status: 'open' }));
    render(
      <CycleAnchorRow
        message={msg}
        anchorBody={anchorBodyOf(msg)}
        tasksById={new Map([['T-a', makeTask('T-a', 'in_progress')]])}
        laneStatusByTask={new Map<string, LaneStatus>()}
      />,
    );
    expect(screen.getByText(/周期 #7 · 进行中/)).toBeInTheDocument();
    // 三条链 → 三个迷你点（taskIds 全量，缺簿记行的链也有点位）
    expect(screen.getAllByTestId(/anchor-dot-/)).toHaveLength(3);
    // 「在面板查看」入口在场
    expect(screen.getByText('在面板查看')).toBeInTheDocument();
  });

  it('已闭合锚点：徽章翻「已闭合」；迷你点状态色按三源合成（task 终态压过 live）', () => {
    const msg = makeMsg('a2', JSON.stringify({ cycleNo: 2, taskIds: ['T-done', 'T-live'], status: 'closed' }));
    render(
      <CycleAnchorRow
        message={msg}
        anchorBody={anchorBodyOf(msg)}
        tasksById={
          new Map([
            ['T-done', makeTask('T-done', 'completed', '已验收链')],
            ['T-live', makeTask('T-live', 'in_progress', '在途链')],
          ])
        }
        laneStatusByTask={
          new Map<string, LaneStatus>([
            // live 停在陈旧 waiting，task 已 completed → 终态灰点（deriveLanePhase 口径）
            ['T-done', { sessionId: 's', taskId: 'T-done', toolCalls: 0, fileChanges: 0, phase: 'waiting_leader', updatedAt: 0 }],
          ])
        }
      />,
    );
    expect(screen.getByText(/周期 #2 · 已闭合/)).toBeInTheDocument();
    const doneDot = screen.getByTestId('anchor-dot-T-done');
    expect(doneDot.className).toContain('bg-tertiary');
    const liveDot = screen.getByTestId('anchor-dot-T-live');
    expect(liveDot.className).toContain('bg-accent-500');
  });

  it('点击锚点行 → run-panel 桥收到定位事件（focusCycle + 展开面板）', () => {
    const msg = makeMsg('a3', JSON.stringify({ cycleNo: 9, taskIds: ['T-a'], status: 'open' }));
    render(
      <CycleAnchorRow
        message={msg}
        anchorBody={anchorBodyOf(msg)}
        tasksById={new Map()}
        laneStatusByTask={new Map()}
      />,
    );
    useRunPanelStore.setState({ collapsed: true });
    fireEvent.click(screen.getByTestId('cycle-anchor-row'));
    const st = useRunPanelStore.getState();
    expect(st.focus?.cycleNo).toBe(9);
    expect(st.collapsed).toBe(false);
  });

  it('已闭合但缺汇总卡的锚点行（C2 fail-soft 降级态）仍可定位面板看历史', () => {
    const msg = makeMsg('a4', JSON.stringify({ cycleNo: 4, taskIds: ['T-a'], status: 'closed' }));
    render(
      <CycleAnchorRow
        message={msg}
        anchorBody={anchorBodyOf(msg)}
        tasksById={new Map()}
        laneStatusByTask={new Map()}
      />,
    );
    fireEvent.click(screen.getByTestId('cycle-anchor-row'));
    expect(useRunPanelStore.getState().focus?.cycleNo).toBe(4);
  });
});
