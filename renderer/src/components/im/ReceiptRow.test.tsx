// renderer/src/components/im/ReceiptRow.test.tsx
//
// 回执行组件契约（spec 2026-11-26-autonomous-leader-continuous-reply §7.3）：
//   - 四态状态词渲染（icon/tone/状态词语义单源 = lib receiptRowModel——§7.3 定值表）
//   - 四态图标逐格（L43：failed→circle-x / cancelled→circle-slash /
//     needs_input→hourglass，circle-check 既有——锁 RECEIPT_VISUAL 的图标映射）
//   - 容器定值：状态 tint 淡底 + 左侧 2px 同色相实色条 + 状态词同状态色 + 最右 PanelRightOpen
//   - 摘要 = 任务行标题首行；耗时口径同 entryElapsedMs；无任务行时两段如实省略
//   - 点击整行 → focusChain(taskId, cycleNo)（spy 沿用 SubAgentEntry 点击定位的验证面）
//   - 可达名 = 名字，状态词，摘要，耗时，时刻，打开运行面板（摘要/耗时缺省整段
//     省略，时刻恒在——AL-R27 六段口径）
//   - 结构化标记不合法 → 不渲染（维持旧口径不进对话流）
//   - 不解析正文标题：展示信息只取结构化标记与任务行（message.body 的标题措辞
//     属主进程，且 SystemEventCard 的旧标题渲染不属于本组件——§7.6 退役面之外）
// mock 纪律：store 边界真实 zustand store（setState 种入 task/run-panel——渲染期
// 不触发 ipc 调用）；纯函数真实执行不 mock。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ImMessage, TaskRow } from '../../ipc/types';
import { RECEIPT_ROW_PREFIX, type ReceiptStatus } from '../../lib/receipt-meta';
import { receiptRowModel, type EntryTone } from '../../lib/sub-agent-entry';
import { BADGE_TONE_CLASSES } from '../ui/Badge';
import { useTaskStore } from '../../stores/task.store';
import { useRunPanelStore } from '../../stores/run-panel.store';
import { ReceiptRow } from './ReceiptRow';

/** 链簿记行（origin='dispatch'——与 SubAgentEntry.test 同形状） */
function makeTask(overrides: Partial<TaskRow> & { id: string }): TaskRow {
  return {
    workspaceId: 'ws-1',
    title: '子任务标题',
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

/** 回执行落库时刻（本地时区 2026-06-15 14:05——用本地 Date 构造，断言写死 HH:MM 与 lib/time.test.ts 同款时区无关写法） */
const RECEIPT_AT = new Date(2026, 5, 15, 14, 5).getTime();

function makeMsg(overrides: Partial<ImMessage> = {}): ImMessage {
  return {
    id: 'm-1', sessionId: 'ses-1', sender: 'system', body: '', eventType: 'm.room.message',
    streamSessionId: null, parentStreamSessionId: null, segmentOf: null, segmentIndex: null,
    status: 'done', source: 'local', workspaceId: 'ws-1', taskId: null, contextJson: null,
    createdAt: RECEIPT_AT, updatedAt: RECEIPT_AT, rowId: 1, ...overrides,
  };
}

/** 回执行消息（正文前缀 + 结构化标记，键序与主进程 buildReceiptMeta 同序） */
function receipt(taskId: string, round: number, status: ReceiptStatus): ImMessage {
  return makeMsg({
    sender: 'system',
    taskId,
    body: `${RECEIPT_ROW_PREFIX}任务链 ${taskId}（第 ${round} 轮）已返回。`,
    contextJson: JSON.stringify({ kind: 'receipt', taskId, round, status }),
  });
}

/** 种入单条任务行（回执行的摘要/耗时来源） */
function seedTask(task: Partial<TaskRow> & { id: string }): void {
  useTaskStore.setState({ tasks: [makeTask(task)] });
}

/** 渲染一行回执行并返回那行按钮（cycleNo 传 null = 未分组兜底组） */
function renderRow(taskId: string, round: number, status: ReceiptStatus) {
  const { container } = render(
    <ReceiptRow message={receipt(taskId, round, status)} name="coder-fix" cycleNo={null} />,
  );
  return container.querySelector('button')!;
}

beforeEach(() => {
  useTaskStore.setState({ tasks: [] });
  useRunPanelStore.setState({ focus: null });
});

afterEach(() => {
  useTaskStore.setState({ tasks: [] });
  useRunPanelStore.setState({ focus: null });
  vi.restoreAllMocks();
});

describe('ReceiptRow — 四态状态词（§7.3 定值表；语义单源 receiptRowModel）', () => {
  it('四种状态各显示对应的状态词', () => {
    expect(renderRow('t-1', 1, 'completed')).toHaveTextContent('已返回');
    expect(renderRow('t-1', 1, 'failed')).toHaveTextContent('失败');
    expect(renderRow('t-1', 1, 'cancelled')).toHaveTextContent('已中断');
    expect(renderRow('t-1', 1, 'needs_input')).toHaveTextContent('待你裁决');
  });
});

describe('ReceiptRow — 容器定值（§7.3：淡底 / 左条 / 图标 / 文字分色）', () => {
  it('完成态：success tint 淡底 + 左侧 2px 同色相实色条 + CircleCheck + 最右 PanelRightOpen', () => {
    seedTask({ id: 't-1', title: '修复回调' });
    const row = renderRow('t-1', 1, 'completed');
    // 淡底 + 状态色文字（BADGE_TONE_CLASSES.success 同对 token）+ 左条同色相实色
    expect(row.className).toContain('bg-status-success-tint');
    expect(row.className).toContain('text-status-success');
    expect(row.className).toContain('border-l-2');
    expect(row.className).toContain('border-status-success');
    expect(row.querySelector('svg.lucide-circle-check')).not.toBeNull();
    expect(row.querySelector('svg.lucide-panel-right-open')).not.toBeNull();
  });

  it('其余三态图标逐格（L43）：failed→CircleX、cancelled→CircleSlash、needs_input→Hourglass——回执行可达的四个图标键（lib RECEIPT_VISUAL × entry-icon ENTRY_ICON 映射）在组件层全覆盖', () => {
    seedTask({ id: 't-1', title: '修复回调' });
    const cases: Array<[ReceiptStatus, string]> = [
      ['failed', 'svg.lucide-circle-x'],
      ['cancelled', 'svg.lucide-circle-slash'],
      ['needs_input', 'svg.lucide-hourglass'],
    ];
    for (const [status, icon] of cases) {
      expect(renderRow('t-1', 1, status).querySelector(icon)).not.toBeNull();
    }
  });

  it('四态左条/淡底逐格同色相（§7.3「状态色调的淡底 + 同色相左条」）', () => {
    seedTask({ id: 't-1', title: '修复回调' });
    const cases: Array<[ReceiptStatus, string, string]> = [
      ['completed', 'bg-status-success-tint', 'border-status-success'],
      ['failed', 'bg-status-error-tint', 'border-status-error'],
      ['cancelled', 'bg-surface-3', 'border-strong'],
      ['needs_input', 'bg-status-warning-tint', 'border-status-warning'],
    ];
    for (const [status, tint, bar] of cases) {
      const row = renderRow('t-1', 1, status);
      expect(row.className).toContain(tint);
      expect(row.className).toContain(bar);
    }
  });

  it('淡底与文字色引用徽章同源常量（I-1：断引用关系本身——期望值从 BADGE_TONE_CLASSES 动态取，徽章改色回执行自动跟随；实现若手抄副本，徽章一改即红）', () => {
    seedTask({ id: 't-1', title: '修复回调' });
    const cases: Array<[ReceiptStatus, EntryTone]> = [
      ['completed', 'success'],
      ['failed', 'error'],
      ['cancelled', 'neutral'],
      ['needs_input', 'warning'],
    ];
    for (const [status, tone] of cases) {
      const row = renderRow('t-1', 1, status);
      // 该状态的 tone 与 §7.3 定值表（lib receiptRowModel）对齐
      expect(receiptRowModel(status, undefined, 0).tone).toBe(tone);
      // 容器类名包含徽章同源常量串（底色 + 文字色同一段）——引用关系的直接断言
      expect(row.className).toContain(BADGE_TONE_CLASSES[tone]);
    }
  });

  it('文字分色照 §7.3：名字 text-primary 500、状态词吃容器状态色、摘要 11px text-secondary、右侧「耗时 · 时刻」11px text-tertiary', () => {
    seedTask({ id: 't-1', title: '修复回调', startedAt: 1_000, submittedAt: 1_000 + 125_000 });
    const row = renderRow('t-1', 1, 'completed');
    const nameEl = screen.getByText('coder-fix');
    expect(nameEl.className).toContain('text-primary');
    expect(nameEl.className).toContain('font-medium');
    // 状态词 span 不自带颜色类——继承容器的 text-status-*（预览 .rt 同构）
    expect(screen.getByText('已返回').className).not.toContain('text-');
    const summaryEl = screen.getByText('修复回调');
    expect(summaryEl.className).toContain('text-secondary');
    expect(summaryEl.className).toContain('truncate');
    // 右侧一段（AL-R27 预览定值）：耗时与落库时刻同 span、同款 11px text-tertiary、分隔符「 · 」
    const metaEl = screen.getByText('2分 05秒 · 14:05');
    expect(metaEl.className).toContain('text-tertiary');
    expect(metaEl.className).toContain('text-[11px]');
    // 行基字号 12px（§7.3「文本 12px」）
    expect(row.className).toContain('text-xs');
  });
});

describe('ReceiptRow — 摘要/耗时/点击定位（§7.3 右侧与点击行）', () => {
  it('显示耗时并点击定位到链', () => {
    seedTask({ id: 't-1', startedAt: 1_000, submittedAt: 1_000 + 125_000, title: '修复回调' });
    vi.spyOn(useRunPanelStore.getState(), 'focusChain');
    render(<ReceiptRow message={receipt('t-1', 1, 'completed')} name="coder-fix" cycleNo={2} />);
    expect(screen.getByRole('button', { name: 'coder-fix，已返回，修复回调，2分 05秒，14:05，打开运行面板' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button'));
    expect(useRunPanelStore.getState().focusChain).toHaveBeenCalledWith('t-1', 2);
  });

  it('cycleNo=null（未分组兜底组）照常透传（同 SubAgentEntry 链级定位口径）', () => {
    seedTask({ id: 't-1', title: '修复回调' });
    vi.spyOn(useRunPanelStore.getState(), 'focusChain');
    const row = renderRow('t-1', 1, 'completed');
    fireEvent.click(row);
    expect(useRunPanelStore.getState().focusChain).toHaveBeenCalledWith('t-1', null);
  });

  it('没有任务行（派单空窗/归档）→ 摘要与耗时段如实省略，时刻仍在（来自消息行落库时间），可达名只剩名字、状态词、时刻、打开运行面板', () => {
    const row = renderRow('t-1', 1, 'completed');
    expect(row).toHaveAccessibleName('coder-fix，已返回，14:05，打开运行面板');
    expect(screen.getByText('14:05').className).toContain('text-tertiary');
  });

  it('多行标题 → 摘要取首行（与条目摘要同纪律：CSS truncate 收口）', () => {
    seedTask({ id: 't-1', title: '修复回调\n第二行补充' });
    const row = renderRow('t-1', 1, 'completed');
    expect(row).toHaveAccessibleName('coder-fix，已返回，修复回调，14:05，打开运行面板');
    expect(screen.queryByText(/第二行补充/)).not.toBeInTheDocument();
  });
});

describe('ReceiptRow — 标记门（§8：形状不合按无标记处理）', () => {
  it('标记不合法时不渲染', () => {
    const { container } = render(
      <ReceiptRow
        message={{ ...receipt('t-1', 1, 'completed'), contextJson: 'not json' }}
        name="coder-fix"
        cycleNo={null}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('无标记（contextJson null）不渲染；handoff 标记（交接行）同样不渲染', () => {
    const { container: c1 } = render(
      <ReceiptRow message={{ ...receipt('t-1', 1, 'completed'), contextJson: null }} name="coder-fix" cycleNo={null} />,
    );
    expect(c1.firstChild).toBeNull();
    const { container: c2 } = render(
      <ReceiptRow
        message={{
          ...receipt('t-1', 1, 'completed'),
          contextJson: '{"kind":"handoff","taskId":"t-1","state":"submitted"}',
        }}
        name="coder-fix"
        cycleNo={null}
      />,
    );
    expect(c2.firstChild).toBeNull();
  });
});
