// electron/tests/task/reception.test.ts
//
// 任务接待者判定回归锁（计划 2026-12-05-plugin-master-switch-agents Task 6；设计
// docs/specs/2026-12-05-plugin-master-switch-agents-design.md §3.4，R17 / R20 / U5）。
//
// 锁四件事（task/reception.ts 是叶子模块——只读库、不写任何状态；生产实现零 mock）：
//   - taskReception：接待者三选一（指派成员 → 目标团队的队长 → 目标会话的队长），都没有 → null
//   - taskReceptionUnavailable：接待者存在且所属插件在本工作空间已停用 → 返回它；可用 / 不存在 → null
//   - assertTaskReceptionAvailable：不可用即抛 AgentUnavailableError，文案逐字（启动 / 恢复）；
//     可用、无接待者、任务行不存在都不抛
//   - sessionLeaderUnavailable：answerHuman 的投递目标（会话队长）同款判定
//   - assertAssignTargetsAvailable（Task 7）：任务写入口（task:create / task:update / agent 工具
//     create_task）的指派目标断言——文案逐字、按入参的工作空间判、可用 / 解析不出来不抛、不写库
//
// 世界由 availability-fixture 建（每个用例一个全新的临时库）：插件 pg 在 ws-on 启用、在 ws-off 停用；
// 成员 inst-on（ws-on，插件智能体 X，可用）/ inst-off（ws-off，插件智能体 X，不可用）/
// inst-cust（ws-off，自定义智能体 Y，可用）。团队与会话按用例种在 ws-off：
// 建团走生产门面 createTeam，启停走生产门面 setPluginEnabled。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { getDb } from '../../src/main/storage/db';
import { insertTask, type TaskRow } from '../../src/main/storage/tasks/repo';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { createTeam } from '../../src/main/agent/team';
import type { Team } from '../../src/main/agent/types';
import { setPluginEnabled } from '../../src/main/plugin/registry';
import { AgentUnavailableError } from '../../src/main/agent/definition-availability';
import {
  AV,
  setupAvailabilityWorld,
  teardownAvailabilityWorld,
} from '../agent/availability-fixture';
import {
  taskReception,
  taskReceptionUnavailable,
  assertTaskReceptionAvailable,
  assertAssignTargetsAvailable,
  sessionLeaderUnavailable,
} from '../../src/main/task/reception';

let tmpRoot = '';
/** 队长是 Y（可用）的团队 / 队长是 X（不可用）的团队——两队成员相同，只有队长不同 */
let teamLedByY: Team;
let teamLedByX: Team;
/** 队长是 Y 的会话 / 队长是 X 的会话 / 有成员但没有队长的会话 */
let sessLedByY: string;
let sessLedByX: string;
let sessNoLeader: string;

beforeEach(() => {
  tmpRoot = setupAvailabilityWorld();
  teamLedByY = createTeam(AV.wsOff, '乙队', '👥', [AV.instCust, AV.instOff], AV.instCust);
  teamLedByX = createTeam(AV.wsOff, '甲队', '👥', [AV.instOff, AV.instCust], AV.instOff);
  sessLedByY = seedSession([
    { instanceId: AV.instOff, isLeader: false },
    { instanceId: AV.instCust, isLeader: true },
  ]);
  sessLedByX = seedSession([
    { instanceId: AV.instCust, isLeader: false },
    { instanceId: AV.instOff, isLeader: true },
  ]);
  sessNoLeader = seedSession([{ instanceId: AV.instCust, isLeader: false }]);
});

afterEach(() => {
  teardownAvailabilityWorld(tmpRoot);
});

/**
 * 按给定次序种会话成员。队长故意晚于非队长入会：接待者必须按 is_leader 取，不能取「最早入会的
 * 那个」；added_at 直接写成递增的定值——生产写法是 Date.now()，同一毫秒内连续入会会并列。
 */
function seedSession(members: Array<{ instanceId: string; isLeader: boolean }>): string {
  const id = insertSession({ workspaceId: AV.wsOff, title: '会话', kind: 'chat' }).id;
  members.forEach((m, i) => {
    addSessionMember(id, m.instanceId, m.isLeader);
    getDb()
      .prepare('UPDATE session_members SET added_at = ? WHERE session_id = ? AND instance_id = ?')
      .run(i + 1, id, m.instanceId);
  });
  return id;
}

/** 种一条任务行（缺省 assigned、标题「等插件」，落在 ws-off）——要手工改目标列时在返回值上展开 */
function mkTask(
  partial: Partial<Parameters<typeof insertTask>[0]> = {},
  workspaceId: string = AV.wsOff,
): TaskRow {
  return insertTask({
    workspaceId,
    title: '等插件',
    creatorUserId: 'o',
    status: 'assigned',
    ...partial,
  });
}

/** 取一次调用抛出的错误（没抛返回 undefined）——错误类型与文案全等分开断言用 */
function errorOf(call: () => unknown): unknown {
  try {
    call();
    return undefined;
  } catch (e) {
    return e;
  }
}

/** 不可用的接待者 X（ws-off 里插件 pg 停用）/ 可用的接待者 Y（自定义智能体） */
const X = { instanceId: AV.instOff, displayName: 'X' };
const Y = { instanceId: AV.instCust, displayName: 'Y' };

describe('taskReception：接待者三选一', () => {
  it('接待者三选一：指派成员 / 目标团队队长 / 目标会话队长；三者皆无 → null', () => {
    // ① 指派成员
    expect(taskReception(mkTask({ assigneeAgentId: AV.instOff }))).toEqual(X);
    expect(taskReception(mkTask({ assigneeAgentId: AV.instCust }))).toEqual(Y);
    // ② 无指派 → 目标团队的队长（teams.leader_instance_id）
    expect(taskReception(mkTask({ targetTeamId: teamLedByY.id }))).toEqual(Y);
    expect(taskReception(mkTask({ targetTeamId: teamLedByX.id }))).toEqual(X);
    // ③ 无指派无团队 → 目标会话的队长（session_members.is_leader）
    expect(taskReception(mkTask({ targetSessionId: sessLedByY }))).toEqual(Y);
    expect(taskReception(mkTask({ targetSessionId: sessLedByX }))).toEqual(X);
    // ④ 三者皆无 → null（三选一不看来源会话——来源会话的队长不在其列；目标会话没有队长也是 null）
    expect(taskReception(mkTask({}))).toBeNull();
    expect(taskReception(mkTask({ sourceSessionId: sessLedByX }))).toBeNull();
    expect(taskReception(mkTask({ targetSessionId: sessNoLeader }))).toBeNull();
  });

  it('非队长成员不算接待者：队长 Y 的团队 / 会话里，不可用的 X 只是普通成员', () => {
    expect(taskReceptionUnavailable(mkTask({ targetTeamId: teamLedByY.id }))).toBeNull();
    expect(taskReceptionUnavailable(mkTask({ targetSessionId: sessLedByY }))).toBeNull();
  });

  it('优先级：指派成员 > 团队队长 > 会话队长（手工构造的行——库里三列互斥，真实行只会有一个）', () => {
    // 库里委派目标三列由 trigger 强制互斥，同带多列的行只能手工构造——锁的是函数自己的取舍次序。
    // 队长 Y 的团队 × 队长 X 的会话：结果才分得出「团队先于会话」
    const teamAndSession = { ...mkTask({}), targetTeamId: teamLedByY.id, targetSessionId: sessLedByX };
    expect(taskReception(teamAndSession)).toEqual(Y);
    expect(taskReception({ ...teamAndSession, assigneeAgentId: AV.instOff })).toEqual(X);
    // 团队解析不出队长（已解散）→ 落到目标会话的队长
    expect(taskReception({ ...mkTask({}), targetTeamId: 'team-nope', targetSessionId: sessLedByX })).toEqual(
      X,
    );
  });

  it('接待者解析不出来 → null：成员行不在 / 团队已解散 / 会话不存在', () => {
    expect(taskReception(mkTask({ assigneeAgentId: 'inst-nope' }))).toBeNull();
    expect(taskReception(mkTask({ targetTeamId: 'team-nope' }))).toBeNull();
    expect(taskReception(mkTask({ targetSessionId: 'sess-nope' }))).toBeNull();
    // 指派了但成员行不在：不落到团队 / 会话（交给既有的「指派 agent 已不在工作空间」）
    expect(
      taskReception({ ...mkTask({}), assigneeAgentId: 'inst-nope', targetSessionId: sessLedByY }),
    ).toBeNull();
  });
});

describe('taskReceptionUnavailable：接待者可用或不存在 → null；不可用 → 返回接待者', () => {
  it('不可用 → 返回接待者（指派成员 / 团队队长 / 会话队长三种来源）', () => {
    expect(taskReceptionUnavailable(mkTask({ assigneeAgentId: AV.instOff }))).toEqual(X);
    expect(taskReceptionUnavailable(mkTask({ targetTeamId: teamLedByX.id }))).toEqual(X);
    expect(taskReceptionUnavailable(mkTask({ targetSessionId: sessLedByX }))).toEqual(X);
  });

  it('可用 → null：插件启用的工作空间里的插件智能体 / 自定义智能体 / 队长可用的团队与会话', () => {
    // 同一个插件智能体 X 的定义：在 ws-on（插件启用）里是可用成员
    expect(taskReceptionUnavailable(mkTask({ assigneeAgentId: AV.instOn }, AV.wsOn))).toBeNull();
    expect(taskReceptionUnavailable(mkTask({ assigneeAgentId: AV.instCust }))).toBeNull();
    expect(taskReceptionUnavailable(mkTask({ targetTeamId: teamLedByY.id }))).toBeNull();
    expect(taskReceptionUnavailable(mkTask({ targetSessionId: sessLedByY }))).toBeNull();
  });

  it('接待者不存在 → null（三目标皆空 / 指派的成员行不在 / 目标会话无队长）', () => {
    expect(taskReceptionUnavailable(mkTask({}))).toBeNull();
    expect(taskReceptionUnavailable(mkTask({ assigneeAgentId: 'inst-nope' }))).toBeNull();
    expect(taskReceptionUnavailable(mkTask({ targetSessionId: sessNoLeader }))).toBeNull();
  });

  it('每次现算：插件启用后同一个接待者不再算不可用，再停用又算', () => {
    const task = mkTask({ assigneeAgentId: AV.instOff });
    expect(taskReceptionUnavailable(task)).toEqual(X);
    setPluginEnabled(AV.pluginId, AV.wsOff, true);
    expect(taskReceptionUnavailable(task)).toBeNull();
    setPluginEnabled(AV.pluginId, AV.wsOff, false);
    expect(taskReceptionUnavailable(task)).toEqual(X);
  });
});

describe('assertTaskReceptionAvailable：文案逐字（启动 / 恢复）；可用不抛', () => {
  it('不可用：抛 AgentUnavailableError（reason=plugin_disabled），文案逐字', () => {
    const task = mkTask({ assigneeAgentId: AV.instOff });

    const startErr = errorOf(() => assertTaskReceptionAvailable(task, '启动'));
    // toThrow(字符串) 只做子串匹配——文案逐字在这里做全等
    expect(startErr).toBeInstanceOf(AgentUnavailableError);
    expect((startErr as AgentUnavailableError).reason).toBe('plugin_disabled');
    expect((startErr as Error).message).toBe(
      '任务「等插件」的执行智能体「X」所属插件在本工作空间已停用，启用插件后再启动',
    );

    const resumeErr = errorOf(() => assertTaskReceptionAvailable(task, '恢复'));
    expect(resumeErr).toBeInstanceOf(AgentUnavailableError);
    expect((resumeErr as Error).message).toBe(
      '任务「等插件」的执行智能体「X」所属插件在本工作空间已停用，启用插件后再恢复',
    );
  });

  it('可用 / 无接待者 / 任务行不存在 → 不抛', () => {
    expect(() =>
      assertTaskReceptionAvailable(mkTask({ assigneeAgentId: AV.instCust }), '启动'),
    ).not.toThrow();
    expect(() => assertTaskReceptionAvailable(mkTask({}), '恢复')).not.toThrow();
    expect(() =>
      assertTaskReceptionAvailable(mkTask({ assigneeAgentId: 'inst-nope' }), '启动'),
    ).not.toThrow();
    // 任务行不存在时不抛——交给调用方既有的「任务不存在」报错路径
    expect(() => assertTaskReceptionAvailable(null, '启动')).not.toThrow();
    expect(() => assertTaskReceptionAvailable(null, '恢复')).not.toThrow();
  });
});

describe('sessionLeaderUnavailable：会话队长不可用 → 返回它；可用 / 无队长 → null', () => {
  it('队长不可用 → 返回队长；队长可用（哪怕成员里有不可用的）→ null', () => {
    expect(sessionLeaderUnavailable(sessLedByX)).toEqual(X);
    expect(sessionLeaderUnavailable(sessLedByY)).toBeNull();
  });

  it('无队长 / 会话不存在 → null；每次现算', () => {
    expect(sessionLeaderUnavailable(sessNoLeader)).toBeNull();
    expect(sessionLeaderUnavailable('sess-nope')).toBeNull();
    setPluginEnabled(AV.pluginId, AV.wsOff, true);
    expect(sessionLeaderUnavailable(sessLedByX)).toBeNull();
  });
});

// Task 7：任务写入口（task:create / task:update / agent 工具 create_task）的指派目标断言。入参只有
// 两个键——指派成员的 instanceId 与目标团队的 id。判定按**入参**的工作空间（控制器裁定）：成员属于
// 本工作空间时，与「按成员自己所在的工作空间判」等价；只有跨工作空间的 id 才有差别——那种指派随后
// 被执行器的 validateTarget 拦下。
describe('assertAssignTargetsAvailable：指派目标不可用 → 抛（文案逐字）；可用 / 解析不出来 → 不抛', () => {
  /** 本模块读到的四张表的行数——断言「可用零副作用 / 拒绝零副作用」用 */
  function rowCounts(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const table of ['tasks', 'workspace_agent_members', 'teams', 'plugin_enablements']) {
      counts[table] = (getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    }
    return counts;
  }

  it('指派成员不可用 → 抛 AgentUnavailableError（reason=plugin_disabled），文案逐字', () => {
    const err = errorOf(() => assertAssignTargetsAvailable(AV.wsOff, { assigneeAgentId: AV.instOff }));
    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as AgentUnavailableError).reason).toBe('plugin_disabled');
    expect((err as Error).message).toBe('指派的智能体「X」所属插件在本工作空间已停用');
  });

  it('目标团队的现任队长不可用 → 抛 AgentUnavailableError，文案逐字（团队名取 teams.name）', () => {
    const err = errorOf(() => assertAssignTargetsAvailable(AV.wsOff, { targetTeamId: teamLedByX.id }));
    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as AgentUnavailableError).reason).toBe('plugin_disabled');
    expect((err as Error).message).toBe('团队「甲队」的队长所属插件在本工作空间已停用');
  });

  it('可用 → 不抛：自定义智能体 / 队长可用的团队 / 插件启用的工作空间里的同一个插件智能体', () => {
    expect(() => assertAssignTargetsAvailable(AV.wsOff, { assigneeAgentId: AV.instCust })).not.toThrow();
    expect(() => assertAssignTargetsAvailable(AV.wsOn, { assigneeAgentId: AV.instOn })).not.toThrow();
    // 乙队的成员里有不可用的 X，但接待的是队长 Y——非队长成员不算（与 taskReception 同向）
    expect(() => assertAssignTargetsAvailable(AV.wsOff, { targetTeamId: teamLedByY.id })).not.toThrow();
  });

  it('没有目标 → 不抛：两个键都缺省 / 都是 null / 都是 undefined', () => {
    expect(() => assertAssignTargetsAvailable(AV.wsOff, {})).not.toThrow();
    expect(() =>
      assertAssignTargetsAvailable(AV.wsOff, { assigneeAgentId: null, targetTeamId: null }),
    ).not.toThrow();
    expect(() =>
      assertAssignTargetsAvailable(AV.wsOff, { assigneeAgentId: undefined, targetTeamId: undefined }),
    ).not.toThrow();
  });

  it('解析不出来 → 不抛（那不是「不可用」，交给调用方既有的报错路径）：成员行不在 / 团队不存在 / 队长的成员行不在', () => {
    expect(() =>
      assertAssignTargetsAvailable(AV.wsOff, { assigneeAgentId: 'inst-nope' }),
    ).not.toThrow();
    expect(() =>
      assertAssignTargetsAvailable(AV.wsOff, { targetTeamId: 'team-nope' }),
    ).not.toThrow();
    // 「队长的成员行不在、团队还在」在外键下造不出来（删队长成员会级联删团队）——关掉外键检查手工构造一行
    getDb().pragma('foreign_keys = OFF');
    try {
      getDb().prepare('UPDATE teams SET leader_instance_id = ? WHERE id = ?').run('inst-nope', teamLedByX.id);
    } finally {
      getDb().pragma('foreign_keys = ON');
    }
    expect(() =>
      assertAssignTargetsAvailable(AV.wsOff, { targetTeamId: teamLedByX.id }),
    ).not.toThrow();
  });

  it('按入参的工作空间判：同一个目标，插件启用的空间里可用、停用的空间里不可用', () => {
    // X 是 ws-off 的成员（插件在那儿停用）：在 ws-off 里不可用，在 ws-on（插件启用）里可用
    expect(
      errorOf(() => assertAssignTargetsAvailable(AV.wsOff, { assigneeAgentId: AV.instOff })),
    ).toBeInstanceOf(AgentUnavailableError);
    expect(() => assertAssignTargetsAvailable(AV.wsOn, { assigneeAgentId: AV.instOff })).not.toThrow();
    // 团队同理（甲队建在 ws-off、队长是 X）
    expect(
      errorOf(() => assertAssignTargetsAvailable(AV.wsOff, { targetTeamId: teamLedByX.id })),
    ).toBeInstanceOf(AgentUnavailableError);
    expect(() => assertAssignTargetsAvailable(AV.wsOn, { targetTeamId: teamLedByX.id })).not.toThrow();
  });

  it('两项目标都给（手工构造的入参——库里委派目标三列互斥）：先查指派成员；指派可用而队长不可用 → 团队那句', () => {
    const bothBlocked = errorOf(() =>
      assertAssignTargetsAvailable(AV.wsOff, { assigneeAgentId: AV.instOff, targetTeamId: teamLedByX.id }),
    );
    expect((bothBlocked as Error).message).toBe('指派的智能体「X」所属插件在本工作空间已停用');
    const teamOnly = errorOf(() =>
      assertAssignTargetsAvailable(AV.wsOff, { assigneeAgentId: AV.instCust, targetTeamId: teamLedByX.id }),
    );
    expect((teamOnly as Error).message).toBe('团队「甲队」的队长所属插件在本工作空间已停用');
  });

  it('每次现算：插件启用后同一个目标不再抛，再停用又抛；可用与拒绝都不写库', () => {
    const target = { assigneeAgentId: AV.instOff };
    expect(errorOf(() => assertAssignTargetsAvailable(AV.wsOff, target))).toBeInstanceOf(AgentUnavailableError);
    const before = rowCounts();

    setPluginEnabled(AV.pluginId, AV.wsOff, true);
    expect(() => assertAssignTargetsAvailable(AV.wsOff, target)).not.toThrow();
    expect(() =>
      assertAssignTargetsAvailable(AV.wsOff, { targetTeamId: teamLedByX.id }),
    ).not.toThrow();

    setPluginEnabled(AV.pluginId, AV.wsOff, false);
    expect(errorOf(() => assertAssignTargetsAvailable(AV.wsOff, target))).toBeInstanceOf(AgentUnavailableError);
    // setPluginEnabled 只覆写已有的那一行启停行——行数不变；断言本身（可用 / 拒绝）一行不写
    expect(rowCounts()).toEqual(before);
  });
});
