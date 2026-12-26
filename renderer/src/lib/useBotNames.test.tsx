// renderer/src/lib/useBotNames.test.tsx
//
// useBotNameMap 的镜像行名字登记（任务 13a 前置小项 ④）：
//   - remote-operator:unknown / remote-agent:unknown 两种「unknown 形态」键——
//     投影器在「senderSlug 与 senderName 都缺」/「绑定行还没有对端节点 id」时写入，
//     键不在 agents / nodeId 的枚举里，映射表不登记的话头部回落成英文 unknown
//     （operator 行连节点名都丢）
//   - 本地会话（remote 缺）不登记任何 unknown 键
// 走真实 store（setState 种入 + 复位），hook 经 renderHook 调用。
import { describe, it, expect, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { SessionSummary } from '../ipc/types';
import { useSessionStore } from '../stores/session.store';
import { useAgentStore } from '../stores/agent.store';
import { useBotNameMap } from './useBotNames';

/** 远端会话摘要落进 store（agents / nodeId 按用例给） */
function syncRemote(
  agents: NonNullable<SessionSummary['remote']>['agents'],
  nodeId: string | null,
  nodeName: string | null,
): void {
  const summary = {
    id: 'sess-1',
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
      nodeId,
      nodeName,
      workspaceName: '投标项目部',
      state: 'live',
      agents,
    },
  } as unknown as SessionSummary;
  useSessionStore.setState({ sessions: [summary], activeSessionId: 'sess-1' });
}

afterEach(() => {
  useSessionStore.setState({ sessions: [], activeSessionId: null });
  useAgentStore.setState({ members: [], definitions: [] });
});

describe('useBotNameMap — unknown 形态登记（任务 13a 前置小项 ④）', () => {
  it('remote-operator:unknown（绑定行还没有对端节点 id）→ 登记节点名，不再回落英文 unknown', () => {
    syncRemote([], null, '办公机');
    const { result } = renderHook(() => useBotNameMap());
    expect(result.current.get('remote-operator:unknown')).toBe('办公机');
  });

  it('对端节点名缺（nodeName null）→ 回落节点短 id（shortNodeId）', () => {
    syncRemote([], null, null);
    const { result } = renderHook(() => useBotNameMap());
    expect(result.current.get('remote-operator:unknown')).toBe('unknown');
  });

  it('remote-agent:unknown（slug 与 name 都缺的 agent 行）→ 登记字面 unknown', () => {
    syncRemote([{ slug: 'architect', name: '架构师', isLeader: true, modelName: null }], 'n1', '办公机');
    const { result } = renderHook(() => useBotNameMap());
    expect(result.current.get('remote-agent:unknown')).toBe('unknown');
  });

  it('本地会话（remote 缺）→ 不登记任何 unknown 键', () => {
    useSessionStore.setState({ sessions: [], activeSessionId: null });
    const { result } = renderHook(() => useBotNameMap());
    expect(result.current.get('remote-agent:unknown')).toBeUndefined();
    expect(result.current.get('remote-operator:unknown')).toBeUndefined();
  });
});
