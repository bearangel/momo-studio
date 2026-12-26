// renderer/src/components/im/BubbleToolbar.test.tsx
//
// 气泡工具条测试（2026-09-28）：动作簇 + 撤回挂载条件透传。
// P2 停止切片（spec 2026-11-24 §8）：streaming 停止按钮退役——气泡级停止
// 入口删除，会话级急停收敛输入框；本文件锁「停止按钮不在场」退役面。
//   - 终态 → 复制按钮（常显——与撤回统一可见）；canUndo=true 时含撤回按钮
//   - canUndo=false（如 aborted）→ 仅复制
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ImMessage, SessionSummary } from '../../ipc/types';
import { useSessionStore } from '../../stores/session.store';
import { BubbleToolbar } from './BubbleToolbar';

const mockApi = {
  journal: { list: vi.fn(), revert: vi.fn(), scan: vi.fn(), rollbackFileBefore: vi.fn(), preview: vi.fn() },
  session: { getMessages: vi.fn(), deleteMessages: vi.fn() },
};
(globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;

function makeMessage(overrides: Partial<ImMessage> = {}): ImMessage {
  return {
    id: 'a1',
    sessionId: 'ses-1',
    sender: 'agent-x',
    body: '回答内容',
    eventType: 'm.room.message',
    streamSessionId: 's-1',
    parentStreamSessionId: null,
    segmentOf: null,
    segmentIndex: null,
    status: 'done',
    source: 'local',
    workspaceId: 'ws-1',
    taskId: null,
    contextJson: null,
    createdAt: 1757000000000,
    updatedAt: 1757000000000,
    rowId: 1,
    ...overrides,
  };
}

function seedLatest(): void {
  useSessionStore.setState({
    activeSessionId: 'ses-1',
    messagesBySession: new Map([
      [
        'ses-1',
        [
          { ...makeMessage(), id: 'u1', sender: 'owner', streamSessionId: null },
          makeMessage(),
        ],
      ],
    ]),
    eventsByMessage: new Map(),
  });
}

describe('BubbleToolbar — 动作簇', () => {
  beforeEach(() => {
    mockApi.journal.list.mockReset().mockResolvedValue([]);
    seedLatest();
  });

  it('退役锁：无停止按钮（P2 停止切片——气泡级停止退役，急停收敛输入框）', () => {
    render(<BubbleToolbar message={makeMessage()} canUndo={false} />);
    expect(screen.queryByRole('button', { name: /停止/ })).not.toBeInTheDocument();
  });

  it('终态 + canUndo → 工具条含撤回（会话最新组）与复制', () => {
    render(<BubbleToolbar message={makeMessage()} canUndo />);
    const toolbar = screen.getByTestId('bubble-toolbar');
    expect(toolbar).toContainElement(screen.getByTestId('turn-undo-button'));
    expect(toolbar).toContainElement(screen.getByRole('button', { name: /复制/ }));
  });

  it('终态 + canUndo=false（aborted）→ 仅复制，无撤回', () => {
    render(<BubbleToolbar message={makeMessage()} canUndo={false} />);
    expect(screen.getByRole('button', { name: /复制/ })).toBeInTheDocument();
    expect(screen.queryByTestId('turn-undo-button')).not.toBeInTheDocument();
  });

  it('非会话最新消息（撤回自判）→ 工具条仅复制', () => {
    useSessionStore.setState({
      activeSessionId: 'ses-1',
      messagesBySession: new Map([
        [
          'ses-1',
          [
            { ...makeMessage(), id: 'u1', sender: 'owner', streamSessionId: null },
            makeMessage(),
            { ...makeMessage(), id: 'u2', sender: 'owner', streamSessionId: null },
          ],
        ],
      ]),
      eventsByMessage: new Map(),
    });
    render(<BubbleToolbar message={makeMessage()} canUndo />);
    expect(screen.getByRole('button', { name: /复制/ })).toBeInTheDocument();
    expect(screen.queryByTestId('turn-undo-button')).not.toBeInTheDocument();
  });
});

// ── 远端会话撤回闸（任务 12，设计 §7.7：撤回是本机整组事务——镜像行撤的是对端
// 的数据，远端会话不渲染撤回入口；复制照常）────────────────────────────────
describe('BubbleToolbar — 远端会话撤回闸（任务 12）', () => {
  const remoteSummary = {
    id: 'ses-remote',
    workspaceId: 'ws-1',
    title: 'r',
    kind: 'chat',
    members: [],
    remote: {
      origin: 'delegation',
      groupId: 'g-1',
      nodeId: 'n1',
      nodeName: '办公机',
      workspaceName: '投标项目部',
      state: 'live',
      agents: [],
    },
  } as unknown as SessionSummary;

  beforeEach(() => {
    useSessionStore.setState({
      activeSessionId: 'ses-remote',
      messagesBySession: new Map([['ses-remote', [makeMessage({ sessionId: 'ses-remote' })]]]),
      sessions: [remoteSummary],
      eventsByMessage: new Map(),
    });
  });

  it('远端会话 canUndo=true → 不渲染撤回按钮，复制照常', () => {
    render(<BubbleToolbar message={makeMessage({ sessionId: 'ses-remote' })} canUndo />);
    expect(screen.queryByTestId('turn-undo-button')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /复制/ })).toBeInTheDocument();
  });

  it('非远端会话（同夹具、无 remote）→ 撤回按钮照常（对照）', () => {
    useSessionStore.setState({
      activeSessionId: 'ses-1',
      messagesBySession: new Map([['ses-1', [makeMessage()]]]),
      sessions: [],
      eventsByMessage: new Map(),
    });
    render(<BubbleToolbar message={makeMessage()} canUndo />);
    expect(screen.getByTestId('turn-undo-button')).toBeInTheDocument();
  });
});
