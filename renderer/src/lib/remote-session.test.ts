// renderer/src/lib/remote-session.test.ts
//
// 远端会话判定单源单测（远端会话 · 步 1 任务 10，spec §7.3 / §7.7）：
// isRemoteSession / remoteOnline / remoteSendCapable / peerProtoVerOf / shortNodeId；
// steer 降级通道的可达判定 boundToOutTask / remoteSteerCapable（设计 A25）与两处消费方的
// 同口径源码锁、版本门槛同值锁（整分支终审修复波 S1 / S13）。
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  REMOTE_SESSION_OWN_TOO_OLD_ERROR,
  REMOTE_SESSION_OWN_TOO_OLD_STEER_HINT,
  REMOTE_SESSION_REQUIRED_MINOR,
  boundToOutTask,
  isRemoteSession,
  peerProtoVerOf,
  remoteOnline,
  remoteOwnTooOld,
  remoteSendCapable,
  remoteSteerCapable,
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

// ── 复验残留 D6（hub 1.15 Task 13）：能力判定认得自身协议版本 ──
// 此前渲染层只看 hub 与对端：自身 1.14 接 hub 1.15 时说成「对方节点或 hub 版本过旧」，
// 任务进行中还经 task.steer 旧通道放行。主进程的 hub 状态载荷带 clientProtoVer（协议包的
// PROTOCOL_VERSION）；自身 < 1.15 → 不具备直发能力、输入框占位与发送失败都用引擎的同文
// 「当前 Momo Studio 版本过旧…」，不再降级。
describe('remoteSendCapable · 自身协议版本（复验残留 D6）', () => {
  it('自身 ≥ 1.15：结论与只看 hub / 对端相同', () => {
    expect(remoteSendCapable('1.15.0', '1.15.0', '1.15.0')).toBe(true);
    expect(remoteSendCapable('1.16.0', null, '1.15.0')).toBe(true);
    // hub / 对端过旧的话术与判定不变
    expect(remoteSendCapable('1.14.0', '1.15.0', '1.15.0')).toBe(false);
    expect(remoteSendCapable('1.15.0', '1.14.0', '1.15.0')).toBe(false);
  });

  it('自身 < 1.15 → 不具备直发能力（hub 与对端再新也没用；对端版本未知也不拦不了）', () => {
    expect(remoteSendCapable('1.15.0', '1.15.0', '1.14.0')).toBe(false);
    expect(remoteSendCapable('1.16.0', '1.16.0', '1.14.0')).toBe(false);
    expect(remoteSendCapable('1.15.0', null, '1.14.0')).toBe(false);
    // 修复前（两参判定）：这三条都是 true → 红
  });

  it('自身版本未知（旧主进程的载荷缺字段：undefined / null）→ 不拦，按 hub / 对端的结论', () => {
    expect(remoteSendCapable('1.15.0', '1.15.0', undefined)).toBe(true);
    expect(remoteSendCapable('1.15.0', null, null)).toBe(true);
    expect(remoteSendCapable('1.14.0', '1.15.0', undefined)).toBe(false);
  });
});

describe('remoteOwnTooOld', () => {
  it('自身协议版本已知且 < 1.15 → 真；≥ 1.15 / 未知（null / undefined）→ 假', () => {
    expect(remoteOwnTooOld('1.14.0')).toBe(true);
    expect(remoteOwnTooOld('1.15.0')).toBe(false);
    expect(remoteOwnTooOld('1.16.0')).toBe(false);
    expect(remoteOwnTooOld(null)).toBe(false);
    expect(remoteOwnTooOld(undefined)).toBe(false);
    // 坏值（空串 / 非版本形态）按 hubSupportsMinor 的口径：不支持 → 视为过旧
    expect(remoteOwnTooOld('')).toBe(true);
    expect(remoteOwnTooOld('abc')).toBe(true);
  });
});

// 整分支终审修复波 S1（设计 A25）：steer 降级通道的可达判定收成单源——session.store 的
// 远端分支与 MentionInput 的远端模式共用 remoteSteerCapable，不再各写一份。
describe('boundToOutTask / remoteSteerCapable（steer 降级通道的可达判定）', () => {
  const outTask = mkSummary(mkRemote());
  outTask.delegationRole = 'out';
  outTask.taskId = 'T-9';

  it('boundToOutTask：out 且 taskId 非空 → 真；缺任一条件 / 入站跟踪 / null → 假', () => {
    expect(boundToOutTask(outTask)).toBe(true);
    // 任务已终态（taskId 回填为 null）
    expect(boundToOutTask({ ...outTask, taskId: null })).toBe(false);
    // 入站跟踪（别人派来的）带 taskId 也不算
    expect(boundToOutTask({ ...outTask, delegationRole: 'in' })).toBe(false);
    expect(boundToOutTask({ ...outTask, delegationRole: null })).toBe(false);
    expect(boundToOutTask(null)).toBe(false);
    expect(boundToOutTask(undefined)).toBe(false);
  });

  it('remoteSteerCapable：out 任务 + hub ≥ 1.12 → 真；hub < 1.12 / 未知 / 非外派任务 → 假', () => {
    expect(remoteSteerCapable(outTask, '1.12.0')).toBe(true);
    expect(remoteSteerCapable(outTask, '1.15.0')).toBe(true);
    expect(remoteSteerCapable(outTask, '1.11.0')).toBe(false);
    expect(remoteSteerCapable(outTask, null)).toBe(false);
    expect(remoteSteerCapable({ ...outTask, taskId: null }, '1.15.0')).toBe(false);
    expect(remoteSteerCapable(null, '1.15.0')).toBe(false);
  });

  it('判定不看自身协议版本（设计 A25）：自身过旧与否不进这个函数——输入里没有它', () => {
    // 函数签名只有（会话, hub 协议版本）：自身版本由调用方另行分叉（store 的自身过旧分支、
    // MentionInput 的占位判定），不混进 steer 可达判定。锁住签名形状，防止把自身门槛加回来
    expect(remoteSteerCapable.length).toBe(2);
    const own = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'remote-session.ts'), 'utf8');
    const body = /export function remoteSteerCapable\([\s\S]*?\n\}/.exec(own);
    expect(body, 'remote-session.ts 里找不到 remoteSteerCapable').not.toBeNull();
    expect(body![0]).not.toContain('remoteOwnTooOld');
    expect(body![0]).not.toContain('clientProtoVer');
  });

  it('同一口径（源码读取型）：session.store 与 MentionInput 都经 remoteSteerCapable 判 steer 可达，不各自手写门槛', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const sources: Array<[string, string]> = [
      ['session.store.ts', readFileSync(path.join(here, '../stores/session.store.ts'), 'utf8')],
      ['MentionInput.tsx', readFileSync(path.join(here, '../components/im/MentionInput.tsx'), 'utf8')],
    ];
    for (const [name, src] of sources) {
      expect(src, `${name} 应经 remoteSteerCapable 判 steer 可达`).toContain('remoteSteerCapable(');
      // 手写一份门槛（常量直引或 delegationRole 比较）即红——两处若各写一份就会漂移
      expect(src, `${name} 不得手写 steer 门槛常量`).not.toContain('REMOTE_STEER_REQUIRED_MINOR');
      expect(src, `${name} 不得手写外派任务判定`).not.toMatch(/delegationRole === 'out'/);
    }
  });

  it('steer 提示占位：面向用户、不带版本号；说的是「补充指令照常」而不是劝升级一句了事', () => {
    expect(REMOTE_SESSION_OWN_TOO_OLD_STEER_HINT).toContain('补充指令');
    expect(REMOTE_SESSION_OWN_TOO_OLD_STEER_HINT).not.toMatch(/\d+\.\d+/);
    expect(REMOTE_SESSION_OWN_TOO_OLD_STEER_HINT).not.toContain('协议包');
    expect(REMOTE_SESSION_OWN_TOO_OLD_STEER_HINT).not.toBe(REMOTE_SESSION_OWN_TOO_OLD_ERROR);
  });
});

describe('与主进程的契约（源码读取型）', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const read = (rel: string): string => readFileSync(path.join(here, rel), 'utf8');

  it('REMOTE_SESSION_OWN_TOO_OLD_ERROR 与引擎 remoteOwnVersionTooOldText 的返回值逐字相同（渲染层输入框占位 / 发送失败与主进程预检同一句）', () => {
    const engine = read('../../../electron/src/main/hub/remote-session-engine.ts');
    const match = /export function remoteOwnVersionTooOldText\(\): string \{\s*return '([^']+)';/.exec(engine);
    expect(match, '引擎源码里找不到 remoteOwnVersionTooOldText 的字面量').not.toBeNull();
    expect(REMOTE_SESSION_OWN_TOO_OLD_ERROR).toBe(match![1]);
    // 面向用户：不带版本号与「协议包」字样（Task 11a 评审 E6 同口径）
    expect(REMOTE_SESSION_OWN_TOO_OLD_ERROR).not.toMatch(/\d+\.\d+/);
    expect(REMOTE_SESSION_OWN_TOO_OLD_ERROR).not.toContain('协议包');
  });

  // 整分支终审修复波 S13：直发门槛此前各认各的——渲染层 REMOTE_SESSION_REQUIRED_MINOR 与
  // 主进程镜像 SESSION_RPC_REQUIRED_MINOR 写同一个数字却没有任何东西把它们钉在一起，一边
  // 升了另一边不跟就是「渲染层放行、主进程预检拒绝」（或反过来）。读两份源码的字面量比对。
  it('版本门槛同值：lib/remote-session 的 REMOTE_SESSION_REQUIRED_MINOR 与主进程镜像 hub/session-wire 的 SESSION_RPC_REQUIRED_MINOR 是同一个数字', () => {
    const wire = read('../../../electron/src/main/hub/session-wire.ts');
    const wireMatch = /export const SESSION_RPC_REQUIRED_MINOR = (\d+);/.exec(wire);
    expect(wireMatch, 'session-wire.ts 里找不到 SESSION_RPC_REQUIRED_MINOR 的字面量').not.toBeNull();
    const own = readFileSync(path.join(here, 'remote-session.ts'), 'utf8');
    const ownMatch = /export const REMOTE_SESSION_REQUIRED_MINOR = (\d+);/.exec(own);
    expect(ownMatch, 'remote-session.ts 里找不到 REMOTE_SESSION_REQUIRED_MINOR 的字面量').not.toBeNull();
    expect(Number(ownMatch![1])).toBe(Number(wireMatch![1]));
    // 与导入值也一致（防「源码里一个数、导出的是另一个」的改法）
    expect(REMOTE_SESSION_REQUIRED_MINOR).toBe(Number(wireMatch![1]));
  });

  it('HubStatus.clientProtoVer：主进程必带（hubGetStatus 返回协议包的 PROTOCOL_VERSION）、渲染层可选（旧主进程缺字段 → 未知、不拦）', () => {
    const hubIndex = read('../../../electron/src/main/hub/index.ts');
    const mainInterface = /export interface HubStatus \{[\s\S]*?\n\}/.exec(hubIndex);
    expect(mainInterface, 'hub/index.ts 里找不到 HubStatus 接口').not.toBeNull();
    expect(mainInterface![0]).toMatch(/clientProtoVer:\s*string;/);
    const getStatusBody = /export function hubGetStatus\(\): HubStatus \{[\s\S]*?\n\}/.exec(hubIndex);
    expect(getStatusBody, 'hub/index.ts 里找不到 hubGetStatus').not.toBeNull();
    expect(getStatusBody![0]).toMatch(/clientProtoVer:\s*PROTOCOL_VERSION,/);

    const types = read('../ipc/types.d.ts');
    const rendererInterface = /export interface HubStatus \{[\s\S]*?\n\}/.exec(types);
    expect(rendererInterface, 'types.d.ts 里找不到 HubStatus 接口').not.toBeNull();
    expect(rendererInterface![0]).toMatch(/clientProtoVer\?:\s*string;/);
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
