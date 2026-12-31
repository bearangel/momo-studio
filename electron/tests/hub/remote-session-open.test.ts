// electron/tests/hub/remote-session-open.test.ts
//
// 远端会话步 3「直接新建」主进程纯逻辑（设计 docs/specs/2026-12-30-remote-session-step2-step3
// §5.2）：expandMembersPayload / checkRemoteOpenPreconditions / createRemoteSession。
// 端口全用内存替身（mock 收窄铁律：DB、hub RPC、广播都是边界；复核 / 翻译 / 次序是真实实现）。
// 「生产端口接线 + 真实库的行形状」另由 tests/im/session-create-remote.test.ts 对真实 SQLite 锁定。
import { describe, it, expect, vi } from 'vitest';
import {
  SESSION_RPC,
  SESSION_OPEN_MEMBER_NAME_MAX,
  SESSION_OPEN_TITLE_MAX,
  SESSION_OPEN_WORKSPACE_MAX,
  type SessionRemoteAgent,
} from '../../src/main/hub/session-wire';
import { SESSION_RPC_TRANSMIT_MARGIN_MS } from '../../src/main/hub/remote-session-engine';
// expandMembersPayload 的家在 dispatch-submit（与 expandTeamPayload 同源）；
// remote-session-open 只消费、不 re-export
import { expandMembersPayload } from '../../src/main/hub/dispatch-submit';
import type { GroupInfo, GroupMode, GroupMember, GroupListRes } from '../../src/main/hub/protocol';
import type { RemoteBindingRow } from '../../src/main/storage/sessions/remote-bindings';
import type { MirrorRegistryRow } from '../../src/main/hub/mirror-registry';
import type { SessionRow } from '../../src/main/storage/sessions/repo';
import {
  SESSION_OPEN_REQUIRED_MINOR,
  checkRemoteOpenPreconditions,
  createRemoteSession,
  type CreateRemoteOpenPorts,
} from '../../src/main/hub/remote-session-open';

// ── 夹具 ────────────────────────────────────────────────────────────────────

/** session.open 应答的成员快照（子节点按对端会话成头回） */
const OPEN_AGENTS: SessionRemoteAgent[] = [
  { slug: 'general-assistant', name: '甲', isLeader: true, modelName: null },
  { slug: 'planner', name: '乙', isLeader: false, modelName: 'm-2' },
];

/** 组内成员（协议 GroupMember + 1.16 面的 allowsView——旧 hub 不回键，替身按扩展形状给） */
type StubGroupMember = GroupMember & { allowsView?: boolean };

/** 满足全部复核条件的组（组长 = node-a 自己；node-b 在线、1.16、查看开）。
 *  形状按协议 GroupInfo 给（listGroups 端口的真实返回形态），复核视图取窄投影。 */
function makeGroup(
  overrides?: Partial<GroupInfo & { members: StubGroupMember[] }>,
): GroupInfo & { members: StubGroupMember[] } {
  return {
    groupId: 'g-1',
    groupName: '山海小队',
    // 终审修复 B3：组判定与 hub 同口径（mode !== 'leader-follower' 拒）——基座给
    // leader-follower；mode 缺省 / peer / 其它值的负向用例在 checkRemoteOpenPreconditions 组
    mode: 'leader-follower',
    leaderNodeId: 'node-a',
    members: [
      { nodeId: 'node-a', name: '本机', online: true, protoVer: '1.16.0' },
      { nodeId: 'node-b', name: '工作站', online: true, protoVer: '1.16.0', allowsView: true },
    ],
    ...overrides,
  };
}

function sessionRowOf(id: string, title: string, titleAuto: boolean): SessionRow {
  return {
    id,
    workspaceId: 'ws-1',
    title,
    titleAuto,
    kind: 'chat',
    settingsJson: null,
    createdAt: 1,
    updatedAt: 1,
    lastMessageAt: null,
    pinnedAt: null,
    groupId: null,
    sessionType: null,
    teamId: null,
  };
}

function bindingRowOf(sessionId: string): RemoteBindingRow {
  return {
    sessionId,
    origin: 'direct',
    nodeId: 'node-b',
    groupId: 'g-1',
    workspaceName: '真实空间',
    remoteSessionId: 'rs-1',
    agentsJson: null,
    gone: false,
    lastRemoteSeq: 0,
    historyExhausted: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

const MIRROR_ROWS: MirrorRegistryRow[] = [
  { id: 1, groupId: 'g-1', targetNodeId: 'node-b', workspaceName: '真实空间', snapshotId: 's1', mirroredAt: 1 },
];

/** session.open 的成功应答载荷（子节点建会成功后经 hub 透传的形状） */
const OPEN_RES = { session: { sessionId: 'rs-1', title: '新会话', agents: OPEN_AGENTS } };

interface PortsSpy {
  hubRequest: ReturnType<typeof vi.fn>;
  insertSession: ReturnType<typeof vi.fn>;
  insertRemoteBinding: ReturnType<typeof vi.fn>;
  updateRemoteBinding: ReturnType<typeof vi.fn>;
  touchSessionLastMessage: ReturnType<typeof vi.fn>;
  broadcastSessionListChanged: ReturnType<typeof vi.fn>;
  identityOfInstance: ReturnType<typeof vi.fn>;
  getMemberByInstanceId: ReturnType<typeof vi.fn>;
  getTeamSnapshot: ReturnType<typeof vi.fn>;
  listGroups: ReturnType<typeof vi.fn>;
  mirrorRegistry: ReturnType<typeof vi.fn>;
  transaction: ReturnType<typeof vi.fn>;
}

/** 内存替身端口（默认满足全部复核条件 + session.open 成功）；带 spies 供逐项断言。
 *  hubRequest 走「raw mock + 泛型适配器」两件套：vi.fn 会把泛型实现放宽成非泛型
 *  Mock（返回 Promise<unknown>），直接塞进端口对不上 `<T>… => Promise<T>` 的签名；
 *  适配器让 T 原样透传，断言对着 raw mock（参数逐个透传，调用记录不失真）。 */
function makePorts(overrides: Partial<CreateRemoteOpenPorts> = {}): { ports: CreateRemoteOpenPorts; spies: PortsSpy } {
  const hubRequest = vi.fn(
    async (_method: string, _payload: unknown, _timeoutMs?: number): Promise<unknown> => OPEN_RES,
  );
  const insertSession = vi.fn(
    (input: { workspaceId: string; title: string; kind: 'chat'; titleAuto: boolean }): SessionRow =>
      sessionRowOf('sess-1', input.title, input.titleAuto),
  );
  const insertRemoteBinding = vi.fn((input: { sessionId: string }): RemoteBindingRow =>
    bindingRowOf(input.sessionId),
  );
  const updateRemoteBinding = vi.fn((_sessionId: string, _patch: unknown): void => undefined);
  const touchSessionLastMessage = vi.fn((_sessionId: string): void => undefined);
  const broadcastSessionListChanged = vi.fn((): void => undefined);
  const identityOfInstance = vi.fn((instanceId: string): { slug: string; name: string } | null => {
    if (instanceId === 'm-1') return { slug: 'general-assistant', name: '甲' };
    if (instanceId === 'm-2') return { slug: 'planner', name: '乙' };
    return null;
  });
  const getMemberByInstanceId = vi.fn((instanceId: string): { agentName: string } | null => {
    if (instanceId === 'm-1') return { agentName: '甲' };
    if (instanceId === 'm-2') return { agentName: '乙' };
    return null;
  });
  const getTeamSnapshot = vi.fn(
    (
      _workspaceId: string,
      teamId: string,
    ): { name: string; members: Array<{ agentName: string; isLeader: boolean }> } | null =>
      teamId === 't-1'
        ? {
            name: '投标团队',
            members: [
              { agentName: '甲', isLeader: true },
              { agentName: '乙', isLeader: false },
            ],
          }
        : null,
  );
  const listGroups = vi.fn(async (): Promise<GroupListRes> => ({ groups: [makeGroup()] }));
  const mirrorRegistry = vi.fn((_workspaceName?: string): MirrorRegistryRow[] => MIRROR_ROWS);
  // transaction 走 raw mock + 泛型适配器（vi.fn 会把泛型实现放宽成非泛型 Mock，
  // 塞不进端口的 <T>(fn: () => T) => T 签名；断言对着 raw mock）
  const transaction = vi.fn((fn: () => unknown): unknown => fn());
  const ports: CreateRemoteOpenPorts = {
    status: () => ({ state: 'online', hubProtoVer: '1.16.0', clientProtoVer: '1.16.0', nodeId: 'node-a' }),
    listGroups,
    mirrorRegistry,
    workspaceById: (workspaceId: string) =>
      workspaceId === 'ws-1' ? { id: 'ws-1', name: '真实空间' } : null,
    identityOfInstance,
    getMemberByInstanceId,
    listMembers: (workspaceId: string): ReadonlyArray<{ instanceId: string }> =>
      workspaceId === 'ws-1'
        ? [{ instanceId: 'm-1' }, { instanceId: 'm-2' }]
        : [],
    getTeamSnapshot,
    hubRequest: <T>(method: string, payload: unknown, timeoutMs?: number): Promise<T> =>
      hubRequest(method, payload, timeoutMs) as Promise<T>,
    transaction: <T>(fn: () => T): T => transaction(fn) as T,
    insertSession,
    insertRemoteBinding,
    updateRemoteBinding,
    touchSessionLastMessage,
    broadcastSessionListChanged,
    protocolVersion: () => '1.16.0',
    ...overrides,
  };
  return {
    ports,
    spies: {
      hubRequest,
      insertSession,
      insertRemoteBinding,
      updateRemoteBinding,
      touchSessionLastMessage,
      broadcastSessionListChanged,
      identityOfInstance,
      getMemberByInstanceId,
      getTeamSnapshot,
      listGroups,
      mirrorRegistry,
      transaction,
    },
  };
}

/** 复核入参基座：全满足；用例按需覆写单条 */
function precheckArgs(
  overrides?: Partial<Parameters<typeof checkRemoteOpenPreconditions>[0]>,
): Parameters<typeof checkRemoteOpenPreconditions>[0] {
  return {
    workspace: { id: 'ws-1', name: '真实空间' },
    status: { state: 'online', hubProtoVer: '1.16.0', clientProtoVer: '1.16.0', nodeId: 'node-a' },
    protocolVersion: '1.16.0',
    group: makeGroup(),
    nodeId: 'node-b',
    mirroredNodeIds: ['node-b'],
    ...overrides,
  };
}

// ── expandMembersPayload ────────────────────────────────────────────────────

describe('expandMembersPayload', () => {
  it('两个成员一个队长 → 按所选顺序展开，队长标记恰一个', () => {
    const res = expandMembersPayload('ws-1', ['m-1', 'm-2'], 'm-1', {
      getMemberByInstanceId: (instanceId: string) =>
        instanceId === 'm-1' ? { agentName: '甲' } : instanceId === 'm-2' ? { agentName: '乙' } : null,
      listMembers: () => [{ instanceId: 'm-1' }, { instanceId: 'm-2' }],
    });
    expect(res).toEqual({
      members: [
        { name: '甲', isLeader: true },
        { name: '乙', isLeader: false },
      ],
    });
  });

  it('队长不在 ids 里 → 抛「主 agent 必须是所选成员之一」', () => {
    expect(() =>
      expandMembersPayload('ws-1', ['m-1', 'm-2'], 'm-9', {
        getMemberByInstanceId: () => ({ agentName: '甲' }),
        listMembers: () => [{ instanceId: 'm-1' }, { instanceId: 'm-2' }],
      }),
    ).toThrow('主 agent 必须是所选成员之一');
  });

  it('成员解析不到 → 抛含该 instanceId 的人话', () => {
    expect(() =>
      expandMembersPayload('ws-1', ['m-1', 'm-404'], 'm-1', {
        getMemberByInstanceId: (instanceId: string) =>
          instanceId === 'm-1' ? { agentName: '甲' } : null,
        listMembers: () => [{ instanceId: 'm-1' }, { instanceId: 'm-404' }],
      }),
    ).toThrow(/m-404/);
  });

  it('9 人 → 抛（人数上限 8）', () => {
    const ids = Array.from({ length: 9 }, (_, i) => `m-${i}`);
    expect(() =>
      expandMembersPayload('ws-1', ids, 'm-0', {
        getMemberByInstanceId: () => ({ agentName: '甲' }),
        listMembers: () => ids.map((instanceId) => ({ instanceId })),
      }),
    ).toThrow(/1\.\.8/);
  });

  it('0 人 → 抛（下限 1）', () => {
    expect(() =>
      expandMembersPayload('ws-1', [], 'm-1', {
        getMemberByInstanceId: () => ({ agentName: '甲' }),
        listMembers: () => [{ instanceId: 'm-1' }],
      }),
    ).toThrow(/1\.\.8/);
  });

  it('8 人恰一队长 → 通过（上限边界）', () => {
    const ids = Array.from({ length: 8 }, (_, i) => `m-${i}`);
    const res = expandMembersPayload('ws-1', ids, 'm-3', {
      getMemberByInstanceId: (instanceId: string) => ({ agentName: instanceId }),
      listMembers: () => ids.map((instanceId) => ({ instanceId })),
    });
    expect(res.members).toHaveLength(8);
    expect(res.members.filter((m) => m.isLeader)).toEqual([{ name: 'm-3', isLeader: true }]);
  });

  // ── 终审修复 B8 / B10 ──────────────────────────────────────────────────────

  it('B8：重复选择的成员按去重后的名单展开——不占人数上限、名单无重复行', () => {
    const res = expandMembersPayload('ws-1', ['m-1', 'm-2', 'm-1', 'm-2'], 'm-1', {
      getMemberByInstanceId: (instanceId: string) => ({ agentName: instanceId === 'm-1' ? '甲' : '乙' }),
      listMembers: () => [{ instanceId: 'm-1' }, { instanceId: 'm-2' }],
    });
    expect(res.members).toEqual([
      { name: '甲', isLeader: true },
      { name: '乙', isLeader: false },
    ]);
  });

  it('B8：去重后只剩 1 人也成立（leader 去重后仍在名单里）', () => {
    const res = expandMembersPayload('ws-1', ['m-1', 'm-1', 'm-1'], 'm-1', {
      getMemberByInstanceId: () => ({ agentName: '甲' }),
      listMembers: () => [{ instanceId: 'm-1' }],
    });
    expect(res.members).toEqual([{ name: '甲', isLeader: true }]);
  });
});

// ── checkRemoteOpenPreconditions ────────────────────────────────────────────

describe('checkRemoteOpenPreconditions', () => {
  it('九条全满足 → null', () => {
    expect(checkRemoteOpenPreconditions(precheckArgs())).toBeNull();
  });

  it('工作空间不存在', () => {
    expect(checkRemoteOpenPreconditions(precheckArgs({ workspace: null }))).toBe('工作空间不存在');
  });

  it('hub 未连接', () => {
    expect(
      checkRemoteOpenPreconditions(precheckArgs({ status: { state: 'disconnected', hubProtoVer: null, nodeId: 'node-a' } })),
    ).toBe('hub 未连接');
  });

  it('自身版本 < 1.16 → 当前版本不支持（pin 未升的窗口挡在这里）', () => {
    expect(checkRemoteOpenPreconditions(precheckArgs({ protocolVersion: '1.15.0' }))).toBe(
      '当前版本不支持在远端节点上新建会话，请升级',
    );
  });

  it('门槛常量 = 16（session.open 的 minor，步 1 三方法仍是 15）', () => {
    expect(SESSION_OPEN_REQUIRED_MINOR).toBe(16);
  });

  it('hubProtoVer 缺失 / 过旧 → hub 版本过低', () => {
    expect(
      checkRemoteOpenPreconditions(precheckArgs({ status: { state: 'online', hubProtoVer: null, nodeId: 'node-a' } })),
    ).toBe('hub 版本过低');
    expect(
      checkRemoteOpenPreconditions(precheckArgs({ status: { state: 'online', hubProtoVer: '1.15.0', nodeId: 'node-a' } })),
    ).toBe('hub 版本过低');
  });

  it('组不存在 / 不是组长 / 平行组 → 所选工作组不存在或你不是组长', () => {
    expect(checkRemoteOpenPreconditions(precheckArgs({ group: undefined }))).toBe(
      '所选工作组不存在或你不是组长',
    );
    expect(
      checkRemoteOpenPreconditions(precheckArgs({ group: makeGroup({ leaderNodeId: 'node-x' }) })),
    ).toBe('所选工作组不存在或你不是组长');
    expect(checkRemoteOpenPreconditions(precheckArgs({ group: makeGroup({ mode: 'peer' }) }))).toBe(
      '所选工作组不存在或你不是组长',
    );
  });

  // 终审修复 B3：组判定与 hub 同口径（mode !== 'leader-follower' 拒）——mode 缺省
  // （旧 hub 不回该字段）与异形值同样拒，不再只有 peer 被挡
  it('mode 缺省 / 异形值 → 同样按非 leader-follower 拒（B3）', () => {
    expect(checkRemoteOpenPreconditions(precheckArgs({ group: makeGroup({ mode: undefined }) }))).toBe(
      '所选工作组不存在或你不是组长',
    );
    // 异形值在类型层不可表达（GroupMode 是字面量联合）——断言运行时白名单，与
    // origin-answer-routing 的 scope 异形用例同口径
    expect(
      checkRemoteOpenPreconditions(
        precheckArgs({ group: makeGroup({ mode: 'mesh' as GroupMode }) }),
      ),
    ).toBe('所选工作组不存在或你不是组长');
  });

  // 终审修复 B4：主节点自指守卫——所选 nodeId 是本机 → 「所选节点不能是本机」
  //（此前自指节点会走完全部成员判定并真的对本机发 session.open）
  it('nodeId = 本机 nodeId → 所选节点不能是本机（B4）', () => {
    expect(checkRemoteOpenPreconditions(precheckArgs({ nodeId: 'node-a' }))).toBe(
      '所选节点不能是本机',
    );
  });

  it('所选节点不在成员里 / 在线位为假 → 所选节点不在线', () => {
    expect(checkRemoteOpenPreconditions(precheckArgs({ nodeId: 'node-z' }))).toBe('所选节点不在线');
    expect(
      checkRemoteOpenPreconditions(
        precheckArgs({
          group: makeGroup({
            members: [
              { nodeId: 'node-a', name: '本机', online: true, protoVer: '1.16.0' },
              { nodeId: 'node-b', name: '工作站', online: false, protoVer: '1.16.0' },
            ],
          }),
        }),
      ),
    ).toBe('所选节点不在线');
  });

  it('所选节点版本缺省 / 过旧 → 所选节点版本过低，请升级', () => {
    expect(
      checkRemoteOpenPreconditions(
        precheckArgs({
          group: makeGroup({
            members: [
              { nodeId: 'node-a', name: '本机', online: true, protoVer: '1.16.0' },
              { nodeId: 'node-b', name: '工作站', online: true },
            ],
          }),
        }),
      ),
    ).toBe('所选节点版本过低，请升级');
    expect(
      checkRemoteOpenPreconditions(
        precheckArgs({
          group: makeGroup({
            members: [
              { nodeId: 'node-a', name: '本机', online: true, protoVer: '1.16.0' },
              { nodeId: 'node-b', name: '工作站', online: true, protoVer: '1.15.0' },
            ],
          }),
        }),
      ),
    ).toBe('所选节点版本过低，请升级');
  });

  it('allowsView 缺省不判关（旧 hub 不回键）；显式 false → 所选节点已关闭本组查看', () => {
    expect(
      checkRemoteOpenPreconditions(
        precheckArgs({
          group: makeGroup({
            members: [
              { nodeId: 'node-a', name: '本机', online: true, protoVer: '1.16.0' },
              { nodeId: 'node-b', name: '工作站', online: true, protoVer: '1.16.0' },
            ],
          }),
        }),
      ),
    ).toBeNull();
    expect(
      checkRemoteOpenPreconditions(
        precheckArgs({
          group: makeGroup({
            members: [
              { nodeId: 'node-a', name: '本机', online: true, protoVer: '1.16.0' },
              { nodeId: 'node-b', name: '工作站', online: true, protoVer: '1.16.0', allowsView: false },
            ],
          }),
        }),
      ),
    ).toBe('所选节点已关闭本组查看');
  });

  it('镜像登记不含该节点 → 所选节点尚未镜像工作空间「X」', () => {
    expect(checkRemoteOpenPreconditions(precheckArgs({ mirroredNodeIds: [] }))).toBe(
      '所选节点尚未镜像工作空间「真实空间」',
    );
  });

  it('返回第一条不满足的人话（工作空间 > 在线 > 自身版本）', () => {
    expect(
      checkRemoteOpenPreconditions(
        precheckArgs({
          workspace: null,
          status: { state: 'disconnected', hubProtoVer: null, nodeId: null },
          protocolVersion: '1.15.0',
        }),
      ),
    ).toBe('工作空间不存在');
    expect(
      checkRemoteOpenPreconditions(
        precheckArgs({
          status: { state: 'disconnected', hubProtoVer: null, nodeId: 'node-a' },
          protocolVersion: '1.15.0',
        }),
      ),
    ).toBe('hub 未连接');
    expect(
      checkRemoteOpenPreconditions(
        precheckArgs({
          status: { state: 'online', hubProtoVer: null, nodeId: 'node-a' },
          protocolVersion: '1.15.0',
        }),
      ),
    ).toBe('当前版本不支持在远端节点上新建会话，请升级');
  });
});

// ── createRemoteSession ─────────────────────────────────────────────────────

describe('createRemoteSession', () => {
  it('agent 目标 → identityOfInstance 解析 slug，target = { agentSlug }', async () => {
    const { ports, spies } = makePorts();
    await createRemoteSession(
      { workspaceId: 'ws-1', title: undefined, target: { type: 'agent', instanceId: 'm-1' }, nodeId: 'node-b', groupId: 'g-1' },
      ports,
    );
    expect(spies.identityOfInstance).toHaveBeenCalledWith('m-1');
    expect(spies.hubRequest).toHaveBeenCalledWith(
      SESSION_RPC.open,
      expect.objectContaining({ target: { agentSlug: 'general-assistant' } }),
      expect.any(Number),
    );
  });

  it('team 目标 → getTeamSnapshot 展开，target = { team: { members } }（与 expandTeamPayload 同形）', async () => {
    const { ports, spies } = makePorts();
    await createRemoteSession(
      { workspaceId: 'ws-1', title: undefined, target: { type: 'team', teamId: 't-1' }, nodeId: 'node-b', groupId: 'g-1' },
      ports,
    );
    expect(spies.getTeamSnapshot).toHaveBeenCalledWith('ws-1', 't-1');
    expect(spies.hubRequest).toHaveBeenCalledWith(
      SESSION_RPC.open,
      expect.objectContaining({
        target: {
          team: {
            members: [
              { name: '甲', isLeader: true },
              { name: '乙', isLeader: false },
            ],
          },
        },
      }),
      expect.any(Number),
    );
  });

  it('members 目标 → expandMembersPayload 展开，target = { team: { members } }', async () => {
    const { ports, spies } = makePorts();
    await createRemoteSession(
      {
        workspaceId: 'ws-1',
        title: undefined,
        target: { type: 'members', instanceIds: ['m-1', 'm-2'], leaderInstanceId: 'm-2' },
        nodeId: 'node-b',
        groupId: 'g-1',
      },
      ports,
    );
    expect(spies.hubRequest).toHaveBeenCalledWith(
      SESSION_RPC.open,
      expect.objectContaining({
        target: {
          team: {
            members: [
              { name: '甲', isLeader: false },
              { name: '乙', isLeader: true },
            ],
          },
        },
      }),
      expect.any(Number),
    );
  });

  it('请求载荷 = { groupId, targetNodeId, workspaceName, target }（无标题不带 title 键）；超时 = 转发超时 + 传输余量', async () => {
    const { ports, spies } = makePorts();
    await createRemoteSession(
      { workspaceId: 'ws-1', title: undefined, target: { type: 'agent', instanceId: 'm-1' }, nodeId: 'node-b', groupId: 'g-1' },
      ports,
    );
    expect(spies.hubRequest).toHaveBeenCalledTimes(1);
    const [method, payload, timeoutMs] = spies.hubRequest.mock.calls[0] as [string, Record<string, unknown>, number];
    expect(method).toBe(SESSION_RPC.open);
    expect(payload).toEqual({
      groupId: 'g-1',
      targetNodeId: 'node-b',
      workspaceName: '真实空间',
      target: { agentSlug: 'general-assistant' },
    });
    expect(Object.prototype.hasOwnProperty.call(payload, 'title')).toBe(false);
    // 超时 = 引擎单源的 SESSION_CONTROL_RPC_TIMEOUT_MS（终审修复 B6：协议转发超时 +
    // 传输余量在此不再第二份推导）——15s + 60s = 75s
    expect(SESSION_RPC_TRANSMIT_MARGIN_MS).toBe(60_000);
    expect(timeoutMs).toBe(75_000);
  });

  it('有标题：载荷带 title 键；insertSession 用实名、titleAuto=false', async () => {
    const { ports, spies } = makePorts();
    const row = await createRemoteSession(
      { workspaceId: 'ws-1', title: '投标', target: { type: 'agent', instanceId: 'm-1' }, nodeId: 'node-b', groupId: 'g-1' },
      ports,
    );
    const [, payload] = spies.hubRequest.mock.calls[0] as [string, { title?: string }];
    expect(payload.title).toBe('投标');
    expect(spies.insertSession).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      title: '投标',
      kind: 'chat',
      titleAuto: false,
    });
    expect(row.title).toBe('投标');
    expect(row.titleAuto).toBe(false);
  });

  it('标题归一与 createCollabSession 同款（评审 Minor ⑥）：trim 后传对端；纯空白当无标题', async () => {
    const { ports, spies } = makePorts();
    await createRemoteSession(
      { workspaceId: 'ws-1', title: '  投标  ', target: { type: 'agent', instanceId: 'm-1' }, nodeId: 'node-b', groupId: 'g-1' },
      ports,
    );
    const [, payload] = spies.hubRequest.mock.calls[0] as [string, { title?: string }];
    expect(payload.title).toBe('投标');
    expect(spies.insertSession).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      title: '投标',
      kind: 'chat',
      titleAuto: false,
    });

    // 纯空白 → 不带 title 键、本地占位标题 + titleAuto=true（与 session-ops 的 || null 归一一致）
    const trimmed = makePorts();
    await createRemoteSession(
      { workspaceId: 'ws-1', title: '   ', target: { type: 'agent', instanceId: 'm-1' }, nodeId: 'node-b', groupId: 'g-1' },
      trimmed.ports,
    );
    const [, blankPayload] = trimmed.spies.hubRequest.mock.calls[0] as [string, { title?: string }];
    expect(Object.prototype.hasOwnProperty.call(blankPayload, 'title')).toBe(false);
    expect(trimmed.spies.insertSession).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      title: '新会话',
      kind: 'chat',
      titleAuto: true,
    });
  });

  // ── 终审修复 B5：hub 三条上限的转发前人话预检（零发请求）──

  it('B5：标题 > 200 码元 → 「标题过长（最多 200 字符）」、hubRequest 零调用', async () => {
    const { ports, spies } = makePorts();
    await expect(
      createRemoteSession(
        { workspaceId: 'ws-1', title: '长'.repeat(SESSION_OPEN_TITLE_MAX + 1), target: { type: 'agent', instanceId: 'm-1' }, nodeId: 'node-b', groupId: 'g-1' },
        ports,
      ),
    ).rejects.toThrow(`标题过长（最多 ${SESSION_OPEN_TITLE_MAX} 字符）`);
    expect(spies.hubRequest).not.toHaveBeenCalled();
    expect(spies.insertSession).not.toHaveBeenCalled();
  });

  it('B5：workspaceName > 255 码元 → 人话拒绝、hubRequest 零调用（mirrorRegistry 都不查）', async () => {
    const { ports, spies } = makePorts({
      workspaceById: (workspaceId: string) =>
        workspaceId === 'ws-1' ? { id: 'ws-1', name: '空'.repeat(SESSION_OPEN_WORKSPACE_MAX + 1) } : null,
    });
    await expect(
      createRemoteSession(
        { workspaceId: 'ws-1', title: undefined, target: { type: 'agent', instanceId: 'm-1' }, nodeId: 'node-b', groupId: 'g-1' },
        ports,
      ),
    ).rejects.toThrow('工作空间名称过长，无法在远端节点上新建会话');
    expect(spies.hubRequest).not.toHaveBeenCalled();
  });

  it('B5：成员名 > 64 码元 → 「成员名过长：X」、hubRequest 零调用；恰 64 不拦（边界）', async () => {
    const { ports, spies } = makePorts({
      getMemberByInstanceId: (instanceId: string) =>
        instanceId === 'm-1' ? { agentName: '长'.repeat(SESSION_OPEN_MEMBER_NAME_MAX + 1) } : { agentName: '乙' },
    });
    await expect(
      createRemoteSession(
        {
          workspaceId: 'ws-1',
          title: undefined,
          target: { type: 'members', instanceIds: ['m-1', 'm-2'], leaderInstanceId: 'm-1' },
          nodeId: 'node-b',
          groupId: 'g-1',
        },
        ports,
      ),
    ).rejects.toThrow(`成员名过长：${'长'.repeat(SESSION_OPEN_MEMBER_NAME_MAX + 1)}`);
    expect(spies.hubRequest).not.toHaveBeenCalled();

    // 边界：恰 64 码元 → 照常转发
    const boundary = makePorts({
      getMemberByInstanceId: (instanceId: string) =>
        instanceId === 'm-1' ? { agentName: '名'.repeat(SESSION_OPEN_MEMBER_NAME_MAX) } : { agentName: '乙' },
    });
    await createRemoteSession(
      {
        workspaceId: 'ws-1',
        title: undefined,
        target: { type: 'members', instanceIds: ['m-1', 'm-2'], leaderInstanceId: 'm-1' },
        nodeId: 'node-b',
        groupId: 'g-1',
      },
      boundary.ports,
    );
    expect(boundary.spies.hubRequest).toHaveBeenCalledTimes(1);
  });

  it('成功：insertSession（占位 titleAuto=true）→ insertRemoteBinding(direct) → updateRemoteBinding(agentsJson) → touch → 广播，次序固定，返回会话行', async () => {
    const { ports, spies } = makePorts();
    const row = await createRemoteSession(
      { workspaceId: 'ws-1', title: undefined, target: { type: 'agent', instanceId: 'm-1' }, nodeId: 'node-b', groupId: 'g-1' },
      ports,
    );
    expect(spies.insertSession).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      title: '新会话',
      kind: 'chat',
      titleAuto: true,
    });
    expect(spies.insertRemoteBinding).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      origin: 'direct',
      nodeId: 'node-b',
      groupId: 'g-1',
      workspaceName: '真实空间',
      remoteSessionId: 'rs-1',
    });
    expect(spies.updateRemoteBinding).toHaveBeenCalledWith('sess-1', {
      agentsJson: JSON.stringify(OPEN_AGENTS),
    });
    expect(spies.touchSessionLastMessage).toHaveBeenCalledWith('sess-1');
    expect(spies.broadcastSessionListChanged).toHaveBeenCalledTimes(1);
    // 次序锁：四步写入包进单事务（transaction 先于并包住四步），广播在事务提交之后
    const at = (fn: ReturnType<typeof vi.fn>): number => fn.mock.invocationCallOrder[0]!;
    expect(at(spies.transaction)).toBeLessThan(at(spies.insertSession));
    expect(at(spies.insertSession)).toBeLessThan(at(spies.insertRemoteBinding));
    expect(at(spies.insertRemoteBinding)).toBeLessThan(at(spies.updateRemoteBinding));
    expect(at(spies.updateRemoteBinding)).toBeLessThan(at(spies.touchSessionLastMessage));
    expect(at(spies.touchSessionLastMessage)).toBeLessThan(at(spies.broadcastSessionListChanged));
    expect(row.id).toBe('sess-1');
  });

  it('落库中途失败 → 错误上抛、广播零调用（广播在事务之外，事务抛错不广播）', async () => {
    const { ports, spies } = makePorts({
      updateRemoteBinding: vi.fn((_sessionId: string, _patch: unknown): void => {
        throw new Error('成员快照写失败');
      }),
    });
    await expect(
      createRemoteSession(
        { workspaceId: 'ws-1', title: undefined, target: { type: 'agent', instanceId: 'm-1' }, nodeId: 'node-b', groupId: 'g-1' },
        ports,
      ),
    ).rejects.toThrow('成员快照写失败');
    expect(spies.broadcastSessionListChanged).not.toHaveBeenCalled();
  });

  it('hubRequest reject → 抛原话、insertSession / insertRemoteBinding 零调用（hub 成功之前零本地写入）', async () => {
    const { ports, spies } = makePorts({
      hubRequest: async <T>(): Promise<T> => {
        throw new Error('hub 转发失败');
      },
    });
    await expect(
      createRemoteSession(
        { workspaceId: 'ws-1', title: undefined, target: { type: 'agent', instanceId: 'm-1' }, nodeId: 'node-b', groupId: 'g-1' },
        ports,
      ),
    ).rejects.toThrow('hub 转发失败');
    expect(spies.insertSession).not.toHaveBeenCalled();
    expect(spies.insertRemoteBinding).not.toHaveBeenCalled();
    expect(spies.updateRemoteBinding).not.toHaveBeenCalled();
    expect(spies.touchSessionLastMessage).not.toHaveBeenCalled();
    expect(spies.broadcastSessionListChanged).not.toHaveBeenCalled();
  });

  it('复核不通过 → 抛人话、hubRequest 零调用、四步本地写入与广播零调用', async () => {
    const { ports, spies } = makePorts({
      listGroups: vi.fn(async (): Promise<GroupListRes> => ({
        groups: [makeGroup({ members: [{ nodeId: 'node-a', name: '本机', online: true, protoVer: '1.16.0' }] })],
      })),
    });
    await expect(
      createRemoteSession(
        { workspaceId: 'ws-1', title: undefined, target: { type: 'agent', instanceId: 'm-1' }, nodeId: 'node-b', groupId: 'g-1' },
        ports,
      ),
    ).rejects.toThrow('所选节点不在线');
    expect(spies.hubRequest).not.toHaveBeenCalled();
    expect(spies.insertSession).not.toHaveBeenCalled();
    expect(spies.insertRemoteBinding).not.toHaveBeenCalled();
    expect(spies.updateRemoteBinding).not.toHaveBeenCalled();
    expect(spies.touchSessionLastMessage).not.toHaveBeenCalled();
    expect(spies.broadcastSessionListChanged).not.toHaveBeenCalled();
  });

  it('本机定论排最前（评审 Minor ④）：离线在 listGroups 往返之前以「hub 未连接」拒绝，组清单零调用', async () => {
    const { ports, spies } = makePorts({
      status: () => ({ state: 'disconnected', hubProtoVer: null, nodeId: 'node-a' }),
    });
    await expect(
      createRemoteSession(
        { workspaceId: 'ws-1', title: undefined, target: { type: 'agent', instanceId: 'm-1' }, nodeId: 'node-b', groupId: 'g-1' },
        ports,
      ),
    ).rejects.toThrow('hub 未连接');
    expect(spies.listGroups).not.toHaveBeenCalled();
    expect(spies.hubRequest).not.toHaveBeenCalled();
    expect(spies.insertSession).not.toHaveBeenCalled();
  });

  it('本机定论排最前：自身版本过旧（pin 未升）在 listGroups 往返之前拒绝', async () => {
    const { ports, spies } = makePorts({
      protocolVersion: () => '1.15.0',
    });
    await expect(
      createRemoteSession(
        { workspaceId: 'ws-1', title: undefined, target: { type: 'agent', instanceId: 'm-1' }, nodeId: 'node-b', groupId: 'g-1' },
        ports,
      ),
    ).rejects.toThrow('当前版本不支持在远端节点上新建会话，请升级');
    expect(spies.listGroups).not.toHaveBeenCalled();
  });

  it('未知目标类型 → 人话拒绝（含类型名）、hubRequest 零调用（评审 Minor ⑨）', async () => {
    const { ports, spies } = makePorts();
    await expect(
      createRemoteSession(
        {
          workspaceId: 'ws-1',
          title: undefined,
          // IPC 面形状不可信：未知 type 此前会落到 members 分支对 instanceIds.length 抛 TypeError
          target: { type: 'party' } as unknown as Parameters<typeof createRemoteSession>[0]['target'],
          nodeId: 'node-b',
          groupId: 'g-1',
        },
        ports,
      ),
    ).rejects.toThrow(/目标类型.*party|party.*目标类型/);
    expect(spies.hubRequest).not.toHaveBeenCalled();
    expect(spies.insertSession).not.toHaveBeenCalled();
  });

  it('agent 目标解析不到 → 抛含 instanceId 的人话、hubRequest 零调用', async () => {
    const { ports, spies } = makePorts({
      identityOfInstance: vi.fn((_instanceId: string) => null),
    });
    await expect(
      createRemoteSession(
        { workspaceId: 'ws-1', title: undefined, target: { type: 'agent', instanceId: 'm-404' }, nodeId: 'node-b', groupId: 'g-1' },
        ports,
      ),
    ).rejects.toThrow(/m-404/);
    expect(spies.hubRequest).not.toHaveBeenCalled();
  });

  it('team 目标快照不存在 → 抛 expandTeamPayload 的人话、hubRequest 零调用', async () => {
    const { ports, spies } = makePorts();
    await expect(
      createRemoteSession(
        { workspaceId: 'ws-1', title: undefined, target: { type: 'team', teamId: 't-404' }, nodeId: 'node-b', groupId: 'g-1' },
        ports,
      ),
    ).rejects.toThrow(/团队不存在/);
    expect(spies.hubRequest).not.toHaveBeenCalled();
  });

  it('members 目标展开失败（队长不在所选里）→ 抛人话、hubRequest 零调用', async () => {
    const { ports, spies } = makePorts();
    await expect(
      createRemoteSession(
        {
          workspaceId: 'ws-1',
          title: undefined,
          target: { type: 'members', instanceIds: ['m-1', 'm-2'], leaderInstanceId: 'm-9' },
          nodeId: 'node-b',
          groupId: 'g-1',
        },
        ports,
      ),
    ).rejects.toThrow('主 agent 必须是所选成员之一');
    expect(spies.hubRequest).not.toHaveBeenCalled();
  });

  it('应答不成形 → 抛「session.open 应答不成形」、零本地写入', async () => {
    const { ports, spies } = makePorts({
      hubRequest: async <T>(): Promise<T> => ({ session: {} }) as unknown as T,
    });
    await expect(
      createRemoteSession(
        { workspaceId: 'ws-1', title: undefined, target: { type: 'agent', instanceId: 'm-1' }, nodeId: 'node-b', groupId: 'g-1' },
        ports,
      ),
    ).rejects.toThrow('session.open 应答不成形');
    expect(spies.insertSession).not.toHaveBeenCalled();
    expect(spies.insertRemoteBinding).not.toHaveBeenCalled();
  });

  // ── 终审修复 B9 / B10 ──────────────────────────────────────────────────────

  it('B9：入参形状先验——target 缺失 / members 缺 instanceIds / workspaceId 空 → 人话错误，不抛裸 TypeError、hubRequest 零调用', async () => {
    const { ports, spies } = makePorts();
    await expect(
      createRemoteSession(
        { workspaceId: 'ws-1', title: undefined, target: null as unknown as Parameters<typeof createRemoteSession>[0]['target'], nodeId: 'node-b', groupId: 'g-1' },
        ports,
      ),
    ).rejects.toThrow('入参格式不正确');
    await expect(
      createRemoteSession(
        // {type:'members'} 缺 instanceIds——此前在 translateTarget 的 instanceIds.length 抛裸 TypeError
        { workspaceId: 'ws-1', title: undefined, target: { type: 'members' } as unknown as Parameters<typeof createRemoteSession>[0]['target'], nodeId: 'node-b', groupId: 'g-1' },
        ports,
      ),
    ).rejects.toThrow('members 目标须带 instanceIds 数组');
    await expect(
      createRemoteSession(
        { workspaceId: '', title: undefined, target: { type: 'agent', instanceId: 'm-1' }, nodeId: 'node-b', groupId: 'g-1' },
        ports,
      ),
    ).rejects.toThrow('workspaceId 须为非空字符串');
    expect(spies.hubRequest).not.toHaveBeenCalled();
    expect(spies.listGroups).not.toHaveBeenCalled();
  });

  it('B9（复审后小项 ⑥）：title 非字符串 / null → 「title 须为字符串或省略」人话错误，不静默丢标题、hubRequest 零调用', async () => {
    const { ports, spies } = makePorts();
    // 数字形态——此前会落到归一处之后才出错（或类型面静默放过）
    await expect(
      createRemoteSession(
        { workspaceId: 'ws-1', title: 123 as unknown as string, target: { type: 'agent', instanceId: 'm-1' }, nodeId: 'node-b', groupId: 'g-1' },
        ports,
      ),
    ).rejects.toThrow('title 须为字符串或省略');
    // null 不在协议可选里（string | undefined）——此前会经归一处（title?.trim() || null）静默丢成占位标题
    await expect(
      createRemoteSession(
        { workspaceId: 'ws-1', title: null as unknown as string, target: { type: 'agent', instanceId: 'm-1' }, nodeId: 'node-b', groupId: 'g-1' },
        ports,
      ),
    ).rejects.toThrow('title 须为字符串或省略');
    expect(spies.hubRequest).not.toHaveBeenCalled();
    expect(spies.insertSession).not.toHaveBeenCalled();
  });

  it('B10：members 目标里混入别的空间的成员 → 「所选成员不属于工作空间」人话拒绝、hubRequest 零调用', async () => {
    // getMemberByInstanceId 生产按 instance_id 全局查、不看工作空间——跨空间 id 能解析到
    // 名字；归属校验（listMembers 端口）在此把它挡下
    const { ports, spies } = makePorts({
      getMemberByInstanceId: (instanceId: string) => ({ agentName: `别空间成员-${instanceId}` }),
      listMembers: (workspaceId: string): ReadonlyArray<{ instanceId: string }> =>
        workspaceId === 'ws-1' ? [{ instanceId: 'm-1' }] : [],
    });
    await expect(
      createRemoteSession(
        {
          workspaceId: 'ws-1',
          title: undefined,
          target: { type: 'members', instanceIds: ['m-1', 'm-evil'], leaderInstanceId: 'm-1' },
          nodeId: 'node-b',
          groupId: 'g-1',
        },
        ports,
      ),
    ).rejects.toThrow('所选成员不属于工作空间');
    expect(spies.hubRequest).not.toHaveBeenCalled();
    expect(spies.insertSession).not.toHaveBeenCalled();
  });
});
