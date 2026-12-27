// renderer/src/components/im/RemoteSessionPill.test.tsx
//
// 头部连接状态胶囊（远端会话 · 步 1 任务 11，设计 §9 第 2 项；前身
// 旧 hub 面板时代状态内联的在线 / 离线两套类名与文案原样沿用）：
//   - 在线 → 「实时」（bg-status-success-tint + text-status-success + 圆点）
//   - 离线 → 「已断开 · 重连后恢复」（bg-surface-3 + text-tertiary + bg-text-disabled 圆点）
//   - 非远端会话 → 不渲染
// 在线判定经 lib/use-remote-session-hub 的专用快照（现取 + 订阅推送 + 聚焦刷新），
// ipc 边界全 mock（momo-test-rules：只 mock 边界，组件走真实实现）。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import type { SessionSummary } from '../../ipc/types';
import { RemoteSessionPill } from './RemoteSessionPill';

const REMOTE_NODE_ID = 'node-abcd1234';

const mockApi = {
  hub: {
    getStatus: vi.fn(),
    getNodes: vi.fn(),
    groupList: vi.fn(),
    onStateChanged: vi.fn().mockReturnValue(() => {}),
    onNodePresence: vi.fn().mockReturnValue(() => {}),
  },
};

function makeRemoteSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-remote',
    workspaceId: 'ws-1',
    title: '#T-009 · → 办公机',
    titleAuto: false,
    kind: 'task_execution',
    lastMessageAt: null,
    pinnedAt: null,
    groupId: null,
    groupName: null,
    sessionType: null,
    teamId: null,
    teamName: null,
    delegationRole: 'out',
    readOnly: false,
    taskId: 'T-9',
    members: [],
    remote: {
      origin: 'delegation',
      groupId: 'g-1',
      nodeId: REMOTE_NODE_ID,
      nodeName: '办公机',
      workspaceName: '投标项目部',
      state: 'live',
      agents: [],
    },
    ...overrides,
  };
}

function armHub(opts: { state?: 'online' | 'disconnected'; onlineNodeIds?: string[] } = {}): void {
  mockApi.hub.getStatus.mockResolvedValue({
    configured: true,
    state: opts.state ?? 'online',
    hubUrl: 'http://x',
    nodeName: '主节点',
    nodeId: 'node-self',
    lastError: null,
    lastErrorCode: null,
    hubProtoVer: (opts.state ?? 'online') === 'online' ? '1.15.0' : null,
  });
  mockApi.hub.getNodes.mockResolvedValue(
    (opts.onlineNodeIds ?? [REMOTE_NODE_ID]).map((nodeId) => ({ nodeId, nodeName: nodeId })),
  );
  mockApi.hub.groupList.mockResolvedValue({ groups: [] });
}

beforeEach(() => {
  (globalThis.window as unknown as { api: unknown }).api = mockApi;
  mockApi.hub.getStatus.mockReset();
  mockApi.hub.getNodes.mockReset();
  mockApi.hub.groupList.mockReset();
  mockApi.hub.onStateChanged.mockClear();
  mockApi.hub.onStateChanged.mockReturnValue(() => {});
  mockApi.hub.onNodePresence.mockClear();
  mockApi.hub.onNodePresence.mockReturnValue(() => {});
});

describe('RemoteSessionPill（设计 §9 第 2 项）', () => {
  it('首份本地快照未到（getStatus 悬停）→ 不渲染任何文案（评审修复 N-4）', () => {
    mockApi.hub.getStatus.mockImplementation(() => new Promise<never>(() => {}));
    mockApi.hub.getNodes.mockImplementation(() => new Promise<never>(() => {}));
    mockApi.hub.groupList.mockImplementation(() => new Promise<never>(() => {}));
    render(<RemoteSessionPill session={makeRemoteSession()} />);
    // 同步断言：状态未知 ≠ 已断开——不渲染「已断开 · 重连后恢复」（删掉
    // RemoteSessionPill 的 !loaded 早退时本条红）
    expect(screen.queryByTestId('remote-session-pill')).not.toBeInTheDocument();
    expect(screen.queryByText('已断开 · 重连后恢复')).not.toBeInTheDocument();
  });

  it('对端在线 → 文案「实时」，定值 h-5 / rounded-full / px-2 / text-[11px] / 状态 token', async () => {
    armHub({ state: 'online' });
    render(<RemoteSessionPill session={makeRemoteSession()} />);
    const pill = await screen.findByTestId('remote-session-pill');
    await waitFor(() => {
      expect(pill).toHaveTextContent('实时');
    });
    expect(pill).toHaveAttribute('data-online', 'true');
    expect(pill.className).toContain('bg-status-success-tint');
    expect(pill.className).toContain('text-status-success');
    expect(pill.className).toContain('h-5');
    expect(pill.className).toContain('rounded-full');
    expect(pill.className).toContain('px-2');
    expect(pill.className).toContain('text-[11px]');
  });

  it('对端离线 → 文案「已断开 · 重连后恢复」，离线套类名（bg-surface-3 + text-tertiary）', async () => {
    armHub({ state: 'online', onlineNodeIds: ['node-other'] });
    render(<RemoteSessionPill session={makeRemoteSession()} />);
    const pill = await screen.findByTestId('remote-session-pill');
    await waitFor(() => {
      expect(pill).toHaveTextContent('已断开 · 重连后恢复');
    });
    expect(pill).toHaveAttribute('data-online', 'false');
    expect(pill.className).toContain('bg-surface-3');
    expect(pill.className).toContain('text-tertiary');
  });

  it('hub 断连 → 同样「已断开 · 重连后恢复」', async () => {
    armHub({ state: 'disconnected' });
    render(<RemoteSessionPill session={makeRemoteSession()} />);
    const pill = await screen.findByTestId('remote-session-pill');
    await waitFor(() => {
      expect(pill).toHaveTextContent('已断开 · 重连后恢复');
    });
  });

  it('非远端会话 → 不渲染（不订阅、不取数）', () => {
    armHub();
    render(<RemoteSessionPill session={makeRemoteSession({ remote: null })} />);
    expect(screen.queryByTestId('remote-session-pill')).not.toBeInTheDocument();
    expect(mockApi.hub.getStatus).not.toHaveBeenCalled();
  });
});
