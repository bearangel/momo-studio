// electron/tests/im/session-update-target.test.ts
//
// 会话创建类型收口、空会话原地换目标与无团多人 leader 重配测试
// （spec 2026-12-14-session-creation-ux §4.1–§4.3）：
//   1. createCollabSession 单成员规则：agent / 去重后 1 人的 members 落 quick；team / ≥2 人 members 落 collab
//   2. updateEmptySessionTarget 正常流：单人→单人、单人→团队（剔除停用插件非队长）、团队→单人、单人→无团多人
//   3. updateEmptySessionTarget 五道守卫（Review Focus #1）：不存在 / task_execution / 已有消息 / 已被任务关联 / 目标成员或团队队长插件停用（均零变更副作用）
//   4. registerSessionIpcHandlers 接线锁：session:createCollab 与 session:updateTarget 落成无团多人时
//      fire-and-forget 调一次 reconfigureScopeRuntime({ instanceId: leaderId, teamId: null })；
//      落成单人或挂团会话时不调用基础作用域重配。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { ipcHandlers, reconfigureScopeRuntimeSpy, loggerWarnSpy } = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  reconfigureScopeRuntimeSpy: vi.fn<(scope: { instanceId: string; teamId: string | null }) => Promise<boolean>>(
    () => Promise.resolve(true),
  ),
  loggerWarnSpy: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    },
  },
}));

vi.mock('../../src/main/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: loggerWarnSpy,
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../../src/main/agent/runtime-registry', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/main/agent/runtime-registry')>();
  return {
    ...actual,
    reconfigureScopeRuntime: reconfigureScopeRuntimeSpy,
  };
});

import { maybeReconfigureBaseLeader } from '../../src/main/im/session-service';
import { runMigrations, closeDb } from '../../src/main/storage/db';
import {
  getSession,
  listSessionMembers,
  insertSessionGroup,
  setSessionGroup,
} from '../../src/main/storage/sessions/repo';
import { insertMessage } from '../../src/main/storage/messages/repo';
import { insertTask } from '../../src/main/storage/tasks/repo';
import {
  createCollabSession,
  updateEmptySessionTarget,
  type SessionSummary,
} from '../../src/main/im/session-ops';
import { registerSessionIpcHandlers } from '../../src/main/im/session.ipc.handlers';
import { createTeam } from '../../src/main/agent/team';
import { AgentUnavailableError } from '../../src/main/agent/definition-availability';
import {
  AV,
  disablePluginIn,
  seedWorkspaces,
  seedProvider,
  seedPluginAgentDef,
  seedCustomDef,
  seedMember,
} from '../agent/availability-fixture';

const WS = 'ws-target';
const INST_A = 'inst-a';
const INST_B = 'inst-b';
const INST_C = 'inst-c';
const INST_DISABLED = 'inst-disabled';

let tmpRoot = '';

function seedWorld(): void {
  seedWorkspaces([WS]);
  seedProvider();
  disablePluginIn(WS);
  seedCustomDef('def-a', 'Alpha');
  seedCustomDef('def-b', 'Beta');
  seedCustomDef('def-c', 'Gamma');
  seedPluginAgentDef(AV.pluginDef, 'DisabledPluginAgent');
  seedMember(INST_A, WS, 'def-a');
  seedMember(INST_B, WS, 'def-b');
  seedMember(INST_C, WS, 'def-c');
  seedMember(INST_DISABLED, WS, AV.pluginDef);
}

beforeEach(() => {
  closeDb();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-session-update-target-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  seedWorld();
  ipcHandlers.clear();
  reconfigureScopeRuntimeSpy.mockReset();
  reconfigureScopeRuntimeSpy.mockResolvedValue(true);
  loggerWarnSpy.mockClear();
  registerSessionIpcHandlers();
});

afterEach(() => {
  closeDb();
  if (tmpRoot) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    tmpRoot = '';
  }
  delete process.env.AP_USER_DATA_DIR;
});

describe('createCollabSession 单成员类型收口（spec §4.1）', () => {
  it('agent 单选与去重后 1 人的 members 均落 sessionType=quick', () => {
    const sAgent = createCollabSession(WS, null, { type: 'agent', instanceId: INST_A });
    expect(sAgent.sessionType).toBe('quick');
    expect(getSession(sAgent.id)!.sessionType).toBe('quick');

    const sDedupOne = createCollabSession(WS, null, {
      type: 'members',
      instanceIds: [INST_A, INST_A],
      leaderInstanceId: INST_A,
    });
    expect(sDedupOne.sessionType).toBe('quick');
    expect(getSession(sDedupOne.id)!.sessionType).toBe('quick');
    expect(listSessionMembers(sDedupOne.id)).toMatchObject([{ instanceId: INST_A, isLeader: true }]);
  });

  it('team 目标与去重后 ≥2 人的 members 落 sessionType=collab', () => {
    const team = createTeam(WS, '研发组', '👥', [INST_A, INST_B], INST_A);
    const sTeam = createCollabSession(WS, null, { type: 'team', teamId: team.id });
    expect(sTeam.sessionType).toBe('collab');
    expect(getSession(sTeam.id)!.sessionType).toBe('collab');
    expect(sTeam.teamId).toBe(team.id);

    // 即使团队过滤停用非队长后只剩 1 人，因 target.type === 'team' 仍落 collab
    const soloTeam = createTeam(WS, '单可用队', '👥', [INST_A, INST_DISABLED], INST_A);
    const sSoloTeam = createCollabSession(WS, null, { type: 'team', teamId: soloTeam.id });
    expect(sSoloTeam.sessionType).toBe('collab');
    expect(listSessionMembers(sSoloTeam.id)).toMatchObject([{ instanceId: INST_A, isLeader: true }]);

    const sMulti = createCollabSession(WS, null, {
      type: 'members',
      instanceIds: [INST_A, INST_B, INST_A],
      leaderInstanceId: INST_B,
    });
    expect(sMulti.sessionType).toBe('collab');
    expect(getSession(sMulti.id)!.sessionType).toBe('collab');
  });
});

describe('updateEmptySessionTarget 正常切换流（spec §4.2）', () => {
  it('单人空会话 → 换另一单人（保持 quick、teamId=null）', () => {
    const s = createCollabSession(WS, null, { type: 'agent', instanceId: INST_A });
    const updated = updateEmptySessionTarget(s.id, { type: 'agent', instanceId: INST_B });

    expect(updated.sessionType).toBe('quick');
    expect(updated.teamId).toBeNull();
    expect(getSession(s.id)!.sessionType).toBe('quick');
    expect(getSession(s.id)!.teamId).toBeNull();
    expect(listSessionMembers(s.id)).toMatchObject([{ instanceId: INST_B, isLeader: true }]);
  });

  it('单人空会话 → 换团队（转 collab、teamId=team.id、展开可用成员并剔除停用插件非队长）', () => {
    const s = createCollabSession(WS, null, { type: 'agent', instanceId: INST_A });
    const team = createTeam(WS, '混合小队', '👥', [INST_B, INST_C, INST_DISABLED], INST_B);

    const updated = updateEmptySessionTarget(s.id, { type: 'team', teamId: team.id });

    expect(updated.sessionType).toBe('collab');
    expect(updated.teamId).toBe(team.id);
    const members = listSessionMembers(s.id);
    expect(members.map((m) => m.instanceId).sort()).toEqual([INST_B, INST_C].sort());
    expect(members.find((m) => m.instanceId === INST_B)!.isLeader).toBe(true);
    expect(members.find((m) => m.instanceId === INST_C)!.isLeader).toBe(false);
    expect(members.some((m) => m.instanceId === INST_DISABLED)).toBe(false);
  });

  it('团队空会话 → 换单人（转 quick、teamId=null）', () => {
    const team = createTeam(WS, '后端队', '👥', [INST_A, INST_B], INST_A);
    const s = createCollabSession(WS, null, { type: 'team', teamId: team.id });
    expect(s.sessionType).toBe('collab');
    expect(s.teamId).toBe(team.id);

    const updated = updateEmptySessionTarget(s.id, { type: 'agent', instanceId: INST_C });

    expect(updated.sessionType).toBe('quick');
    expect(updated.teamId).toBeNull();
    expect(listSessionMembers(s.id)).toMatchObject([{ instanceId: INST_C, isLeader: true }]);
  });

  it('单人空会话 → 换无团多人（转 collab、teamId=null、isLeader 精确匹配）', () => {
    const s = createCollabSession(WS, null, { type: 'agent', instanceId: INST_A });

    const updated = updateEmptySessionTarget(s.id, {
      type: 'members',
      instanceIds: [INST_A, INST_B, INST_C],
      leaderInstanceId: INST_C,
    });

    expect(updated.sessionType).toBe('collab');
    expect(updated.teamId).toBeNull();
    const members = listSessionMembers(s.id);
    expect(members).toHaveLength(3);
    expect(members.find((m) => m.instanceId === INST_C)!.isLeader).toBe(true);
    expect(members.find((m) => m.instanceId === INST_A)!.isLeader).toBe(false);
    expect(members.find((m) => m.instanceId === INST_B)!.isLeader).toBe(false);
  });
});

describe('updateEmptySessionTarget 五道守卫（Review Focus #1）', () => {
  it('① 会话不存在 → 抛含「会话不存在」', () => {
    expect(() =>
      updateEmptySessionTarget('sess-not-found', { type: 'agent', instanceId: INST_A }),
    ).toThrow('会话不存在');
  });

  it('② kind=task_execution → 抛含「任务执行会话不支持更换成员」且零变更', () => {
    const s = createCollabSession(
      WS,
      '执行任务',
      { type: 'agent', instanceId: INST_A },
      { kind: 'task_execution' },
    );

    expect(() =>
      updateEmptySessionTarget(s.id, { type: 'agent', instanceId: INST_B }),
    ).toThrow('任务执行会话不支持更换成员');

    expect(listSessionMembers(s.id)).toMatchObject([{ instanceId: INST_A, isLeader: true }]);
  });

  it('③ 已有消息（模拟并发发送落库）→ 抛含「已有消息的会话不支持更换成员」且原成员与 teamId 零变更', () => {
    const team = createTeam(WS, '原班底', '👥', [INST_A, INST_B], INST_A);
    const s = createCollabSession(WS, null, { type: 'team', teamId: team.id });
    insertMessage({
      sessionId: s.id,
      sender: '@owner:local',
      eventType: 'm.room.message',
      body: '你好',
      workspaceId: WS,
    });

    expect(() =>
      updateEmptySessionTarget(s.id, { type: 'agent', instanceId: INST_C }),
    ).toThrow('已有消息的会话不支持更换成员');

    expect(getSession(s.id)!.teamId).toBe(team.id);
    expect(getSession(s.id)!.sessionType).toBe('collab');
    expect(listSessionMembers(s.id).map((m) => m.instanceId).sort()).toEqual([INST_A, INST_B].sort());
  });

  it('④ 已被任务关联（tasks.execution_session_id = sessionId）→ 抛含「已关联任务的会话不支持更换成员」且零变更', () => {
    const s = createCollabSession(WS, null, { type: 'agent', instanceId: INST_A });
    insertTask({
      workspaceId: WS,
      title: '关联任务',
      creatorUserId: '@owner:local',
      executionSessionId: s.id,
    });

    expect(() =>
      updateEmptySessionTarget(s.id, { type: 'agent', instanceId: INST_B }),
    ).toThrow('已关联任务的会话不支持更换成员');

    expect(listSessionMembers(s.id)).toMatchObject([{ instanceId: INST_A, isLeader: true }]);
    expect(getSession(s.id)!.teamId).toBeNull();
  });

  it('⑤ 目标成员或团队队长所属插件已停用 → 抛 AgentUnavailableError 且原成员零变更', () => {
    const s = createCollabSession(WS, null, { type: 'agent', instanceId: INST_A });

    // agent 目标不可用
    expect(() =>
      updateEmptySessionTarget(s.id, { type: 'agent', instanceId: INST_DISABLED }),
    ).toThrow(AgentUnavailableError);
    expect(listSessionMembers(s.id)).toMatchObject([{ instanceId: INST_A, isLeader: true }]);

    // members 目标含不可用成员
    expect(() =>
      updateEmptySessionTarget(s.id, {
        type: 'members',
        instanceIds: [INST_A, INST_DISABLED],
        leaderInstanceId: INST_A,
      }),
    ).toThrow(AgentUnavailableError);
    expect(listSessionMembers(s.id)).toMatchObject([{ instanceId: INST_A, isLeader: true }]);

    // team 队长不可用
    const disabledLeaderTeam = createTeam(WS, '停用队长队', '👥', [INST_DISABLED, INST_B], INST_DISABLED);
    expect(() =>
      updateEmptySessionTarget(s.id, { type: 'team', teamId: disabledLeaderTeam.id }),
    ).toThrow(AgentUnavailableError);
    expect(listSessionMembers(s.id)).toMatchObject([{ instanceId: INST_A, isLeader: true }]);
    expect(getSession(s.id)!.teamId).toBeNull();
  });
});

describe('registerSessionIpcHandlers 接线锁：无团多人 leader 重配（spec §4.3）', () => {
  it('session:createCollab 落成无团多人时调一次 reconfigureScopeRuntime({ instanceId: leaderId, teamId: null })', async () => {
    const handler = ipcHandlers.get('session:createCollab');
    expect(handler).toBeDefined();

    const summary = (await handler!(
      {} as never,
      WS,
      undefined,
      { type: 'members', instanceIds: [INST_A, INST_B], leaderInstanceId: INST_B },
    )) as SessionSummary;

    expect(summary.sessionType).toBe('collab');
    expect(summary.teamId).toBeNull();
    expect(reconfigureScopeRuntimeSpy).toHaveBeenCalledTimes(1);
    expect(reconfigureScopeRuntimeSpy).toHaveBeenCalledWith({ instanceId: INST_B, teamId: null });
  });

  it('session:updateTarget 落成无团多人时调一次 reconfigureScopeRuntime({ instanceId: leaderId, teamId: null })', async () => {
    const s = createCollabSession(WS, null, { type: 'agent', instanceId: INST_A });
    const handler = ipcHandlers.get('session:updateTarget');
    expect(handler).toBeDefined();

    const summary = (await handler!(
      {} as never,
      s.id,
      { type: 'members', instanceIds: [INST_A, INST_C], leaderInstanceId: INST_C },
    )) as SessionSummary;

    expect(summary.id).toBe(s.id);
    expect(summary.sessionType).toBe('collab');
    expect(summary.teamId).toBeNull();
    expect(summary.members).toHaveLength(2);
    expect(reconfigureScopeRuntimeSpy).toHaveBeenCalledTimes(1);
    expect(reconfigureScopeRuntimeSpy).toHaveBeenCalledWith({ instanceId: INST_C, teamId: null });
  });

  it('落成单人会话或挂团会话时不调用基础作用域重配', async () => {
    const createCollab = ipcHandlers.get('session:createCollab')!;
    const updateTarget = ipcHandlers.get('session:updateTarget')!;
    const team = createTeam(WS, '产品组', '👥', [INST_A, INST_B], INST_A);

    // 单人 agent 建会
    const s1 = (await createCollab({} as never, WS, undefined, {
      type: 'agent',
      instanceId: INST_A,
    })) as SessionSummary;
    expect(s1.sessionType).toBe('quick');

    // 去重后单人 members 建会
    const s2 = (await createCollab({} as never, WS, undefined, {
      type: 'members',
      instanceIds: [INST_A, INST_A],
      leaderInstanceId: INST_A,
    })) as SessionSummary;
    expect(s2.sessionType).toBe('quick');

    // 挂团建会
    const s3 = (await createCollab({} as never, WS, undefined, {
      type: 'team',
      teamId: team.id,
    })) as SessionSummary;
    expect(s3.teamId).toBe(team.id);

    // 换目标到另一单人
    await updateTarget({} as never, s1.id, { type: 'agent', instanceId: INST_B });
    // 换目标到挂团
    await updateTarget({} as never, s2.id, { type: 'team', teamId: team.id });

    expect(reconfigureScopeRuntimeSpy).not.toHaveBeenCalled();
  });

  it('session:updateTarget 对已归组的空会话换目标后保留 groupId 与 groupName', async () => {
    const group = insertSessionGroup(WS, '研发分组');
    const s = createCollabSession(WS, null, { type: 'agent', instanceId: INST_A });
    setSessionGroup(s.id, group.id);

    const updateTarget = ipcHandlers.get('session:updateTarget')!;
    const summary = (await updateTarget({} as never, s.id, {
      type: 'agent',
      instanceId: INST_B,
    })) as SessionSummary;

    expect(summary.groupId).toBe(group.id);
    expect(summary.groupName).toBe('研发分组');
    expect(summary.sessionType).toBe('quick');
    expect(summary.members).toMatchObject([{ instanceId: INST_B, isLeader: true }]);
  });

  it('reconfigureScopeRuntime 失败时仅记录 warn，不阻塞 IPC 返回', async () => {
    reconfigureScopeRuntimeSpy.mockRejectedValueOnce(new Error('reconfigure boom'));
    const createCollab = ipcHandlers.get('session:createCollab')!;

    const summary = (await createCollab({} as never, WS, undefined, {
      type: 'members',
      instanceIds: [INST_A, INST_B],
      leaderInstanceId: INST_A,
    })) as SessionSummary;

    expect(summary.sessionType).toBe('collab');
    await Promise.resolve();
    expect(loggerWarnSpy).toHaveBeenCalled();
  });
});

// ── 终审修复 B2（= 验收 D3）：maybeReconfigureBaseLeader 抽成共享导出 ──────────
// 此前只有两个 IPC handler 走这里——子节点 session.open 建出的无团多成员会话与
// M5.3 团队外派建会都缺这一步（leader 池在会话建立前已热起时队长拿不到派发面）。
// 本组直接锁共享函数本身的判定面；IPC 接线锁在上一组，子节点端口锁在
// session-server.test.ts 的 session.open 组。
describe('maybeReconfigureBaseLeader（共享导出，终审修复 B2）', () => {
  it('无团多成员会话 → 调一次 { instanceId: leader, teamId: null }（真库现读成员与 leader）', () => {
    const s = createCollabSession(WS, null, {
      type: 'members',
      instanceIds: [INST_A, INST_B],
      leaderInstanceId: INST_B,
    });
    maybeReconfigureBaseLeader(s.id);
    expect(reconfigureScopeRuntimeSpy).toHaveBeenCalledTimes(1);
    expect(reconfigureScopeRuntimeSpy).toHaveBeenCalledWith({ instanceId: INST_B, teamId: null });
  });

  it('单成员 / 挂团会话 / 会话不存在 → 不调（判定面与原 summary 版同口径）', () => {
    const single = createCollabSession(WS, null, { type: 'agent', instanceId: INST_A });
    maybeReconfigureBaseLeader(single.id);
    const team = createTeam(WS, '产品组', '👥', [INST_A, INST_B], INST_A);
    const grouped = createCollabSession(WS, null, { type: 'team', teamId: team.id });
    maybeReconfigureBaseLeader(grouped.id);
    // 会话不存在：total 语义——不抛、不调
    expect(maybeReconfigureBaseLeader('s-not-exist')).toBeUndefined();
    expect(reconfigureScopeRuntimeSpy).not.toHaveBeenCalled();
  });
});
