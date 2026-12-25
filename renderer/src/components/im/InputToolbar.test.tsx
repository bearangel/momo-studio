// renderer/src/components/im/InputToolbar.test.tsx
// 输入框工具按钮组（2026-12-25 悬浮输入框）：五个仅图标选择按钮（定序
// Agent/技能/文件/会话/任务）+ Tooltip 悬停提示；无文字标签、无成员按钮
// （成员入口改由会话标题胶囊打开）；创建任务按钮下线；按钮经
// bumpMentionTrigger 发信号，mentionScope 驱动激活态高亮。
// P2 停止切片（spec 2026-11-24 §8）：「结束周期」按钮退役——周期控制点
// 从工具条删除（停止收敛输入框底行），退役面由文末 describe 锁「不在场」。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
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

const SELECTOR_LABELS = ['Agent', '技能', '文件', '会话', '任务'];
const SELECTOR_TIPS = [
  '选择 Agent',
  '选择技能',
  '引用文件 / 从电脑导入',
  '引用其他会话',
  '引用任务',
];

// 文件级复位（覆盖两个平级 describe——reset 收敛在单点防 spy 跨用例泄漏）
beforeEach(() => {
  sessionState.mentionScope = null;
  sessionState.activeSessionReadOnly = false;
  sessionState.activeSessionId = null;
  sessionState.messagesBySession = new Map();
  sessionState.bumpMentionTrigger = vi.fn();
});

describe('InputToolbar', () => {
  it('渲染五个仅图标选择按钮（定序）；无成员按钮、无可见文字、无原生 title、初始无 Tooltip 文案污染 DOM', () => {
    render(<InputToolbar disabled={false} />);
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(SELECTOR_LABELS);
    for (const b of buttons) {
      expect(b.textContent).toBe('');
      expect(b.className).toContain('h-7');
      expect(b.className).toContain('w-7');
      expect(b).not.toHaveAttribute('title');
    }
    expect(screen.queryByRole('button', { name: '成员' })).toBeNull();
    expect(screen.queryAllByRole('tooltip')).toHaveLength(0);
    for (const tip of SELECTOR_TIPS) expect(screen.queryByText(tip)).toBeNull();
  });

  it('悬停 / 聚焦各工具按钮显示对应 Tooltip（名称），离开 / 失焦后移除', () => {
    render(<InputToolbar disabled={false} />);
    SELECTOR_LABELS.forEach((label, i) => {
      const btn = screen.getByRole('button', { name: label });
      const wrap = btn.parentElement as HTMLElement;
      fireEvent.mouseEnter(wrap);
      expect(screen.getByRole('tooltip')).toHaveTextContent(SELECTOR_TIPS[i]!);
      expect(btn).toHaveAttribute('aria-describedby', screen.getByRole('tooltip').id);
      fireEvent.mouseLeave(wrap);
      expect(screen.queryByRole('tooltip')).toBeNull();
    });
    const skill = screen.getByRole('button', { name: '技能' });
    fireEvent.focus(skill);
    expect(screen.getByRole('tooltip')).toHaveTextContent('选择技能');
    fireEvent.blur(skill);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('创建任务按钮已下线', () => {
    render(<InputToolbar disabled={false} />);
    expect(screen.queryByRole('button', { name: '创建任务' })).toBeNull();
  });

  it('点击选择按钮 → bumpMentionTrigger(kind)', () => {
    render(<InputToolbar disabled={false} />);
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
    render(<InputToolbar disabled={false} />);
    const file = screen.getByRole('button', { name: '文件' });
    const agent = screen.getByRole('button', { name: 'Agent' });
    expect(file.className).toContain('surface-active');
    expect(file.getAttribute('aria-pressed')).toBe('true');
    expect(agent.className).not.toContain('surface-active');
    expect(agent.getAttribute('aria-pressed')).toBe('false');
  });

  it('disabled=true 时全部按钮禁用', () => {
    render(<InputToolbar disabled={true} />);
    for (const name of SELECTOR_LABELS) expect(screen.getByRole('button', { name })).toBeDisabled();
  });

  it('会话只读（activeSessionReadOnly）→ 五个选择按钮全禁用', () => {
    sessionState.activeSessionReadOnly = true;
    render(<InputToolbar disabled={false} />);
    for (const name of SELECTOR_LABELS) expect(screen.getByRole('button', { name })).toBeDisabled();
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
    render(<InputToolbar disabled={false} />);
    expect(screen.queryByTestId('end-cycle-button')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(5);
  });

  it('闭合 / 无锚点同样无「结束周期」；无确认弹层（退役后无残留交互）', () => {
    sessionState.messagesBySession = new Map([['sess-1', [makeAnchor('a1', 'closed')]]]);
    render(<InputToolbar disabled={false} />);
    expect(screen.queryByTestId('end-cycle-button')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
