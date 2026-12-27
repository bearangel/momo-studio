// renderer/src/lib/remote-session.test.ts
//
// 远端会话判定单源单测（远端会话 · 步 1 任务 10，spec §7.3 / §7.7）：
// isRemoteSession / remoteOnline / remoteSendCapable / peerProtoVerOf / shortNodeId。
import { describe, it, expect } from 'vitest';
import {
  isRemoteSession,
  peerProtoVerOf,
  remoteOnline,
  remoteSendCapable,
  shortNodeId,
} from './remote-session';
import type { SessionSummary } from '../ipc/types';

/** 构造远端投影（缺省 delegation 来源、组路由、对端节点在场） */
function mkRemote(
  overrides: Partial<NonNullable<SessionSummary['remote']>> = {},
): NonNullable<SessionSummary['remote']> {
  return {
    origin: 'delegation',
    groupId: 'g-1',
    nodeId: 'node-abcd1234',
    nodeName: '子节点甲',
    workspaceName: 'peer-ws',
    state: 'live',
    agents: [],
    ...overrides,
  };
}

/** 构造完整会话摘要（只填判定所需的 remote，其余字段按最小合法形状） */
function mkSummary(remote: SessionSummary['remote']): SessionSummary {
  return {
    id: 's1',
    workspaceId: 'ws-a',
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
    remote,
  };
}

describe('isRemoteSession', () => {
  it('remote 为 null / undefined / 缺键 → 假；有值 → 真', () => {
    expect(isRemoteSession(null)).toBe(false);
    expect(isRemoteSession(undefined)).toBe(false);
    expect(isRemoteSession({})).toBe(false);
    expect(isRemoteSession({ remote: null })).toBe(false);
    expect(isRemoteSession({ remote: mkRemote() })).toBe(true);
  });
});

describe('remoteOnline', () => {
  const NODE_IDS = new Set(['node-abcd1234']);

  it('hub 不在线 → 假', () => {
    expect(remoteOnline(mkSummary(mkRemote()), { online: false, nodeIds: NODE_IDS })).toBe(false);
  });

  it('hub 在线但 nodeIds 不含对端 nodeId → 假', () => {
    expect(remoteOnline(mkSummary(mkRemote()), { online: true, nodeIds: new Set() })).toBe(false);
  });

  it('在线且含对端 nodeId → 真', () => {
    expect(remoteOnline(mkSummary(mkRemote()), { online: true, nodeIds: NODE_IDS })).toBe(true);
  });

  it('remote.nodeId 为 null（绑定行还没有对端节点）→ 假', () => {
    expect(
      remoteOnline(mkSummary(mkRemote({ nodeId: null })), { online: true, nodeIds: NODE_IDS }),
    ).toBe(false);
  });

  it('非远端会话 / 空摘要 → 假', () => {
    expect(remoteOnline(null, { online: true, nodeIds: NODE_IDS })).toBe(false);
    expect(remoteOnline(mkSummary(null), { online: true, nodeIds: NODE_IDS })).toBe(false);
  });
});

describe('remoteSendCapable', () => {
  it('hub 与对端都 ≥ 1.15 → 真', () => {
    expect(remoteSendCapable('1.15.0', '1.15.0')).toBe(true);
    expect(remoteSendCapable('1.16.0', '1.15.0')).toBe(true);
  });

  it('hub < 1.15 → 假（对端再新也没用）', () => {
    expect(remoteSendCapable('1.14.0', '1.15.0')).toBe(false);
  });

  it('对端已知且 < 1.15 → 假', () => {
    expect(remoteSendCapable('1.15.0', '1.14.0')).toBe(false);
  });

  it('hub 版本未知（null）→ 假', () => {
    expect(remoteSendCapable(null, '1.15.0')).toBe(false);
  });

  it('对端版本未知（null / undefined）→ 真（不拦，交给 RPC）', () => {
    expect(remoteSendCapable('1.15.0', null)).toBe(true);
    expect(remoteSendCapable('1.15.0', undefined)).toBe(true);
  });
});

describe('peerProtoVerOf', () => {
  const GROUPS = [
    {
      groupId: 'g-1',
      members: [{ nodeId: 'node-abcd1234', protoVer: '1.13.0' }, { nodeId: 'node-other' }],
    },
    { groupId: 'g-2', members: [{ nodeId: 'node-no-proto' }] },
  ];

  it('在 remote.groupId 的组里找到 remote.nodeId → 它的 protoVer', () => {
    expect(peerProtoVerOf(mkRemote(), GROUPS)).toBe('1.13.0');
  });

  it('组不存在 → null', () => {
    expect(peerProtoVerOf(mkRemote({ groupId: 'g-missing' }), GROUPS)).toBe(null);
  });

  it('成员不在组里 → null', () => {
    expect(peerProtoVerOf(mkRemote({ nodeId: 'node-ghost' }), GROUPS)).toBe(null);
  });

  it('成员没有 protoVer → null', () => {
    expect(peerProtoVerOf(mkRemote({ groupId: 'g-2', nodeId: 'node-no-proto' }), GROUPS)).toBe(null);
  });

  it('groupId 为空串（节点直连路由，无组）→ null', () => {
    expect(peerProtoVerOf(mkRemote({ groupId: '' }), GROUPS)).toBe(null);
  });

  it('remote 为 null / undefined → null', () => {
    expect(peerProtoVerOf(null, GROUPS)).toBe(null);
    expect(peerProtoVerOf(undefined, GROUPS)).toBe(null);
  });
});

describe('shortNodeId', () => {
  it('超过 8 位 → 前 4…后 4', () => {
    expect(shortNodeId('abcd1234wxyz')).toBe('abcd…wxyz');
  });

  it('不超过 8 位 → 原样', () => {
    expect(shortNodeId('ab')).toBe('ab');
    expect(shortNodeId('12345678')).toBe('12345678');
  });
});
