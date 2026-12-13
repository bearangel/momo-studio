// renderer/src/components/im/InputToolbar.test.tsx
// InputToolbar 工具条（2026-11-05 工具条可视化）：五个选择按钮（定序
// Agent/技能/文件/会话/任务）+ 成员贴右；创建任务按钮下线；按钮经
// bumpMentionTrigger 发信号，mentionScope 驱动激活态高亮。
// P2 停止切片（spec 2026-11-24 §8）：「结束周期」按钮退役——周期控制点
// 从工具条删除（停止收敛输入框底行），退役面由文末 describe 锁「不在场」。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import type { ImMessage } from '../../ipc/types';
import { InputToolbar } from './InputToolbar';

// mock 收窄到 store 模块（与 MentionInput.test 同款形态）：组件只消费
// mentionScope / activeSessionReadOnly / activeSessionId / messagesBySession
// 读面 + bumpMentionTrigger 一个动作
const { sessionState } = vi.hoisted(() => ({
  sessionState: {
    mentionScope: null as string | null,
    activeSessionReadOnly: false,
    activeSessionId: null as string | null,
    messagesBySession: new Map<string, ImMessage[]>(),
    bumpMentionTrigger: vi.fn(),
  },
}));
vi.mock('../../stores/session.store', () => ({
  useSessionStore: Object.assign(
    (selector: (s: typeof sessionState) => unknown) => selector(sessionState),
    { getState: () => sessionState },
  ),
}));

/** 构造周期锚点行（载荷契约对齐主进程 cycle-state.ts insertCycleAnchor） */
function makeAnchor(id: string, status: 'open' | 'closed'): ImMessage {
  return {
    sessionId: 'sess-1',
    sender: 'system',
    body: JSON.stringify({ cycleNo: 1, taskIds: ['T-1'], status }),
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
    rowId: 1,
    id,
  };
}

function toolbarButtons(): HTMLElement[] {
  // 工具条容器 = 五选择按钮 + 成员的共同父级（border-t bg-surface-1）
  const member = screen.getByRole('button', { name: '成员' });
  const bar = member.parentElement as HTMLElement;
  return within(bar).getAllByRole('button');
}

// 文件级复位（覆盖两个平级 describe——reset 收敛在单点防 spy 跨用例泄漏）
beforeEach(() => {
  sessionState.mentionScope = null;
  sessionState.activeSessionReadOnly = false;
  sessionState.activeSessionId = null;
  sessionState.messagesBySession = new Map();
  sessionState.bumpMentionTrigger = vi.fn();
});

describe('InputToolbar', () => {
  it('渲染五个选择按钮（预览合同定序）+ 成员，且成员排最后', () => {
    render(<InputToolbar showMembers={false} onToggleMembers={() => {}} disabled={false} />);
    const buttons = toolbarButtons();
    const labels = buttons.map((b) => b.getAttribute('aria-label'));
    expect(labels).toEqual(['Agent', '技能', '文件', '会话', '任务', '成员']);
    // 成员贴右（ml-auto 分区）
    expect(buttons[5]!.className).toContain('ml-auto');
  });

  it('创建任务按钮已下线', () => {
    render(<InputToolbar showMembers={false} onToggleMembers={() => {}} disabled={false} />);
    expect(screen.queryByRole('button', { name: '创建任务' })).toBeNull();
  });

  it('点击选择按钮 → bumpMentionTrigger(kind)', () => {
    render(<InputToolbar showMembers={false} onToggleMembers={() => {}} disabled={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent' }));
    fireEvent.click(screen.getByRole('button', { name: '技能' }));
    fireEvent.click(screen.getByRole('button', { name: '文件' }));
    fireEvent.click(screen.getByRole('button', { name: '会话' }));
    fireEvent.click(screen.getByRole('button', { name: '任务' }));
    expect(sessionState.bumpMentionTrigger).toHaveBeenNthCalledWith(1, 'agent');
    expect(sessionState.bumpMentionTrigger).toHaveBeenNthCalledWith(2, 'skill');
    expect(sessionState.bumpMentionTrigger).toHaveBeenNthCalledWith(3, 'file');
    expect(sessionState.bumpMentionTrigger).toHaveBeenNthCalledWith(4, 'session');
    expect(sessionState.bumpMentionTrigger).toHaveBeenNthCalledWith(5, 'task');
  });

  it('mentionScope 匹配的按钮高亮（surface-active），其余不高亮', () => {
    sessionState.mentionScope = 'file';
    render(<InputToolbar showMembers={false} onToggleMembers={() => {}} disabled={false} />);
    const file = screen.getByRole('button', { name: '文件' });
    const agent = screen.getByRole('button', { name: 'Agent' });
    expect(file.className).toContain('surface-active');
    expect(file.getAttribute('aria-pressed')).toBe('true');
    expect(agent.className).not.toContain('surface-active');
    expect(agent.getAttribute('aria-pressed')).toBe('false');
  });

  it('disabled=true 时全部按钮禁用', () => {
    render(<InputToolbar showMembers={false} onToggleMembers={() => {}} disabled={true} />);
    for (const b of toolbarButtons()) expect(b).toBeDisabled();
  });

  it('会话只读（activeSessionReadOnly）→ 选择按钮禁用、成员按钮仍可用（成员面板可看）', () => {
    sessionState.activeSessionReadOnly = true;
    render(<InputToolbar showMembers={false} onToggleMembers={() => {}} disabled={false} />);
    expect(screen.getByRole('button', { name: 'Agent' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '成员' })).toBeEnabled();
  });

  it('点击成员按钮触发 onToggleMembers；showMembers=true 高亮', () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <InputToolbar showMembers={false} onToggleMembers={onToggle} disabled={false} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '成员' }));
    expect(onToggle).toHaveBeenCalledOnce();
    rerender(<InputToolbar showMembers={true} onToggleMembers={onToggle} disabled={false} />);
    expect(screen.getByRole('button', { name: '成员' }).className).toContain('surface-active');
  });
});

describe('InputToolbar 「结束周期」退役（P2 停止切片，spec 2026-11-24 §8）', () => {
  beforeEach(() => {
    // activeSessionId 必须落位——组件按它取 messagesBySession 才走 open 锚点
    // 判定（不设则恒无周期，退役断言成假绿）
    sessionState.activeSessionId = 'sess-1';
  });

  it('open 周期也不渲染「结束周期」按钮（停止入口收敛输入框底行）', () => {
    sessionState.messagesBySession = new Map([['sess-1', [makeAnchor('a1', 'open')]]]);
    render(<InputToolbar showMembers={false} onToggleMembers={() => {}} disabled={false} />);
    expect(screen.queryByTestId('end-cycle-button')).not.toBeInTheDocument();
    // 周期控制点退役后，工具条按钮恒为六个（五选择 + 成员）
    expect(toolbarButtons()).toHaveLength(6);
  });

  it('闭合 / 无锚点同样无「结束周期」；无确认弹层（退役后无残留交互）', () => {
    sessionState.messagesBySession = new Map([['sess-1', [makeAnchor('a1', 'closed')]]]);
    render(<InputToolbar showMembers={false} onToggleMembers={() => {}} disabled={false} />);
    expect(screen.queryByTestId('end-cycle-button')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
