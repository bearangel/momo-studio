// electron/tests/agent/definition-availability.test.ts
//
// 插件智能体可用性判定——回归锁（计划 2026-12-05-plugin-master-switch-agents Task 1；
// 设计 docs/specs/2026-12-05-plugin-master-switch-agents-design.md §3.2 契约 / §3.4 判定）。
//
// 锁五件事：
//   1) 判定函数：插件智能体在插件启用的工作空间可用、停用的工作空间不可用；非插件定义恒可用；
//      插件不存在同样算不可用
//   2) assertAgentDefAvailable：不可用抛 AgentUnavailableError（文案逐字），可用不抛
//   3) 非插件定义不触库——关库后判定仍是 null；把库换成没跑迁移的空库（读一次就炸
//      no such table）判定也仍是 null
//   4) 载荷带原因：成员清单（listMembers / getMemberByInstanceId / 团队展开）与会话成员信息
//      恒带 unavailableReason（可用为 null）；定义清单只在传工作空间时带
//   5) memberUnavailableReason 的错误边界：成员行不存在 / 成员表不存在 → null；其余读库错误照常抛
//   6) listAvailableMembers（整分支评审修复波）：可用成员清单——滤掉不可用的，次序与 listMembers
//      相同；全部可用 / 没有成员 / 不存在的 ws 的边界
//
// 隔离：世界由 availability-fixture 的 setupAvailabilityWorld 建（AP_USER_DATA_DIR 临时目录 +
// runMigrations + 种子），库是真实 SQLite，判定与三处映射都是生产实现。
// logger 打桩只为不刷屏（runMigrations 每个用例打近百行迁移日志；先例
// tests/im/session-service.test.ts）——本文件没有断言依赖日志。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { closeDb, getDb } from '../../src/main/storage/db';
import { addSessionMember, insertSession } from '../../src/main/storage/sessions/repo';
import {
  getMemberByInstanceId,
  listAgentDefinitions,
  listAvailableMembers,
  listMembers,
} from '../../src/main/agent/agent-queries';
import {
  AgentUnavailableError,
  agentUnavailableReason,
  assertAgentDefAvailable,
  memberUnavailableReason,
  pluginIdOfAgentDef,
} from '../../src/main/agent/definition-availability';
import { createTeam, listTeams } from '../../src/main/agent/team';
import { getSessionMembersInfo } from '../../src/main/im/session-ops';
import {
  AV,
  seedWorkspaces,
  setupAvailabilityWorld,
  teardownAvailabilityWorld,
} from './availability-fixture';

let tmpRoot = '';

beforeEach(() => {
  tmpRoot = setupAvailabilityWorld();
});

afterEach(() => {
  teardownAvailabilityWorld(tmpRoot);
});

/** 跑一段应当抛错的代码，返回抛出的值（没抛返回 undefined）——供逐字段断言错误对象 */
function thrownBy(fn: () => void): unknown {
  try {
    fn();
    return undefined;
  } catch (err) {
    return err;
  }
}

/**
 * 把库从世界目录切到一个全新的空目录（没跑迁移的裸库），返回该目录。
 * 调用方必须在 finally 里 restoreWorld：世界库只是被关掉，原样留在 tmpRoot。
 */
function switchToBareDb(label: string): string {
  closeDb();
  const bareRoot = fs.mkdtempSync(path.join(os.tmpdir(), `ap-availability-${label}-`));
  process.env.AP_USER_DATA_DIR = bareRoot;
  return bareRoot;
}

/**
 * 让库本身打不开：把用户数据目录指到世界库文件 state.db（普通文件）下面——resolveUserDataDir
 * 的 mkdirSync 必抛 ENOTDIR，getDb 对所有调用方都抛同一个错（不依赖权限，root 下同样成立；
 * 没有任何文件被创建）。调用方在 finally 里 pointDbBackToWorld。
 * 不用 vi.spyOn(getDb)：桩只拦得住导出，拦不住 storage/db 内部的调用（tableExists 调的是
 * 模块自己的 getDb）——那样「库打不开」只对一部分调用方成立。
 */
function switchToUnopenableDb(): void {
  closeDb();
  process.env.AP_USER_DATA_DIR = path.join(tmpRoot, 'state.db', 'unopenable');
}

/** 把 env 指回世界目录——之后的 getDb 重开的是世界库，不是已删掉的裸库目录 */
function pointDbBackToWorld(): void {
  process.env.AP_USER_DATA_DIR = tmpRoot;
}

function restoreWorld(bareRoot: string): void {
  closeDb();
  fs.rmSync(bareRoot, { recursive: true, force: true });
  pointDbBackToWorld();
}

/** 带原因字段的成员形状（WorkspaceAgentMember 与 SessionMemberInfo 的公共子集） */
interface WithReason {
  instanceId: string;
  unavailableReason?: string | null;
}

/** instanceId → unavailableReason（不做 `?? null` 归一：缺键与 null 在这里必须分得开） */
function reasonsByInstance(list: readonly WithReason[]): Record<string, string | null | undefined> {
  return Object.fromEntries(list.map((m) => [m.instanceId, m.unavailableReason]));
}

describe('判定函数（agentUnavailableReason / pluginIdOfAgentDef）', () => {
  it('插件智能体：启用的 ws 可用、停用的 ws 不可用；非插件定义恒可用；插件不存在同样算不可用', () => {
    expect(agentUnavailableReason(AV.pluginDef, AV.wsOn)).toBeNull();
    expect(agentUnavailableReason(AV.pluginDef, AV.wsOff)).toBe('plugin_disabled');
    expect(agentUnavailableReason(AV.customDef, AV.wsOff)).toBeNull();
    expect(agentUnavailableReason('plugin:gone:y', AV.wsOff)).toBe('plugin_disabled');
    expect(pluginIdOfAgentDef(AV.pluginDef)).toBe('pg');
    expect(pluginIdOfAgentDef(AV.customDef)).toBeNull();
  });

  it('边界：插件不存在时在哪个工作空间都不可用；空 id 不是插件定义；plugin: 后面解析不出插件 id 同样算不可用', () => {
    expect(agentUnavailableReason('plugin:gone:y', AV.wsOn)).toBe('plugin_disabled');
    expect(pluginIdOfAgentDef('')).toBeNull();
    expect(agentUnavailableReason('', AV.wsOff)).toBeNull();
    // 以 plugin: 开头就是插件定义——解析不出插件 id 不得回落成「非插件、可用」
    expect(pluginIdOfAgentDef('plugin:')).not.toBeNull();
    expect(agentUnavailableReason('plugin:', AV.wsOn)).toBe('plugin_disabled');
  });
});

describe('assertAgentDefAvailable', () => {
  it('assertAgentDefAvailable：不可用抛 AgentUnavailableError（文案逐字）；可用不抛', () => {
    expect(() => assertAgentDefAvailable(AV.pluginDef, AV.wsOff, 'X')).toThrow(AgentUnavailableError);
    expect(() => assertAgentDefAvailable(AV.pluginDef, AV.wsOff, 'X')).toThrow('无法启动「X」：所属插件在本工作空间已停用');
    expect(() => assertAgentDefAvailable(AV.pluginDef, AV.wsOn, 'X')).not.toThrow();
    expect(() => assertAgentDefAvailable(AV.customDef, AV.wsOff, 'Y')).not.toThrow();
  });

  it('抛出的错误：message 全等于文案（不多字不少字）、reason 为 plugin_disabled、是 Error 的实例；不传展示名用「该智能体」', () => {
    // toThrow(字符串) 只做子串匹配——前后多出字也过，所以文案另做全等
    const err = thrownBy(() => assertAgentDefAvailable(AV.pluginDef, AV.wsOff, 'X'));
    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect(err).toBeInstanceOf(Error);
    const unavailable = err as AgentUnavailableError;
    expect(unavailable.message).toBe('无法启动「X」：所属插件在本工作空间已停用');
    expect(unavailable.reason).toBe('plugin_disabled');
    expect(unavailable.name).toBe('AgentUnavailableError');

    const unnamed = thrownBy(() => assertAgentDefAvailable(AV.pluginDef, AV.wsOff));
    expect(unnamed).toBeInstanceOf(AgentUnavailableError);
    expect((unnamed as AgentUnavailableError).message).toBe('无法启动「该智能体」：所属插件在本工作空间已停用');
  });
});

describe('非插件定义不触库', () => {
  it('非插件定义不触库：关库后判定仍返回 null', () => {
    closeDb();
    expect(agentUnavailableReason(AV.customDef, AV.wsOff)).toBeNull();
  });

  it('库是没跑迁移的空库（读一次就炸 no such table）时判定仍是 null——确实一次库都没读', () => {
    // 关库后 getDb 会懒重开同一个库，「关库后」那条用例分不出「读了库但结果没变」；
    // 这里把库换成什么表都没有的裸库：只要判定碰过库就会抛
    const bareRoot = switchToBareDb('poison');
    try {
      expect(agentUnavailableReason(AV.customDef, AV.wsOn)).toBeNull();
      expect(agentUnavailableReason('builtin-general-assistant', AV.wsOff)).toBeNull();
      expect(() => assertAgentDefAvailable(AV.customDef, AV.wsOff, 'Y')).not.toThrow();
      // 对照：毒化确实生效——同一库里插件定义的判定要读启停表，于是抛
      expect(() => agentUnavailableReason(AV.pluginDef, AV.wsOff)).toThrow('no such table: plugin_enablements');
    } finally {
      restoreWorld(bareRoot);
    }
  });
});

describe('载荷：成员清单 / 会话成员 / 定义清单带原因', () => {
  it('成员三处清单都带原因；定义清单只在传工作空间时带', () => {
    expect(Object.fromEntries(listMembers(AV.wsOff).map((m) => [m.instanceId, m.unavailableReason ?? null])))
      .toEqual({ 'inst-cust': null, 'inst-off': 'plugin_disabled' });
    expect(getMemberByInstanceId('inst-off')!.unavailableReason).toBe('plugin_disabled');
    expect(memberUnavailableReason('inst-on')).toBeNull();
    expect(memberUnavailableReason('no-such-inst')).toBeNull();
    expect(listAgentDefinitions(AV.wsOff).find((d) => d.id === AV.pluginDef)!.unavailableReason).toBe('plugin_disabled');
    expect(listAgentDefinitions().find((d) => d.id === AV.pluginDef)!.unavailableReason).toBeUndefined();
  });

  it('可用成员带的是 null（键在），不是缺键；启用的 ws 里插件智能体同样可用', () => {
    expect(reasonsByInstance(listMembers(AV.wsOn))).toEqual({ 'inst-on': null });
    expect(reasonsByInstance(listMembers(AV.wsOff))).toEqual({
      'inst-cust': null,
      'inst-off': 'plugin_disabled',
    });
    expect(getMemberByInstanceId('inst-cust')!.unavailableReason).toBeNull();
    expect(memberUnavailableReason('inst-off')).toBe('plugin_disabled');
    expect(memberUnavailableReason('inst-cust')).toBeNull();
  });

  it('团队展开的成员同带原因（team:list 的 members 走同一个行映射）', () => {
    createTeam(AV.wsOff, '小队', '👥', [AV.instCust, AV.instOff], AV.instCust);
    const team = listTeams(AV.wsOff)[0]!;
    expect(reasonsByInstance(team.members)).toEqual({
      'inst-cust': null,
      'inst-off': 'plugin_disabled',
    });
  });

  it('定义清单：传工作空间时可用为 null（键在）；不传或传空串时不判、不附这个键', () => {
    const offById = new Map(listAgentDefinitions(AV.wsOff).map((d) => [d.id, d]));
    expect(offById.get(AV.pluginDef)!.unavailableReason).toBe('plugin_disabled');
    expect(offById.get(AV.customDef)!.unavailableReason).toBeNull();

    const onById = new Map(listAgentDefinitions(AV.wsOn).map((d) => [d.id, d]));
    expect(onById.get(AV.pluginDef)!.unavailableReason).toBeNull();

    for (const defs of [listAgentDefinitions(), listAgentDefinitions('')]) {
      const pluginDef = defs.find((d) => d.id === AV.pluginDef)!;
      expect(pluginDef.unavailableReason).toBeUndefined();
      expect(Object.hasOwn(pluginDef, 'unavailableReason')).toBe(false);
    }
  });

  it('会话成员信息带原因', () => {
    const sid = insertSession({ workspaceId: AV.wsOff, title: 't', kind: 'chat', titleAuto: false }).id;
    addSessionMember(sid, AV.instOff, true);
    expect(getSessionMembersInfo(sid)[0]!.unavailableReason).toBe('plugin_disabled');
  });

  it('会话成员信息：可用成员带的是 null（键在），与成员清单同一形状', () => {
    const sid = insertSession({ workspaceId: AV.wsOff, title: 't', kind: 'chat', titleAuto: false }).id;
    addSessionMember(sid, AV.instCust, true);
    addSessionMember(sid, AV.instOff, false);
    expect(reasonsByInstance(getSessionMembersInfo(sid))).toEqual({
      'inst-cust': null,
      'inst-off': 'plugin_disabled',
    });
  });

  // 整分支评审修复波：可用成员的过滤表达式收口为 listAvailableMembers（名单排除点共用）
  it('listAvailableMembers：滤掉不可用的成员，次序与 listMembers 相同；留下的每一条原因都是 null（键在）', () => {
    const all = listMembers(AV.wsOff);
    expect([...all.map((m) => m.instanceId)].sort()).toEqual(['inst-cust', 'inst-off']);
    // 恰好是全量里原因为 null 的那些，顺序不变（同一查询、同一序）
    const off = listAvailableMembers(AV.wsOff);
    expect(off).toEqual(all.filter((m) => m.unavailableReason === null));
    expect(off.map((m) => m.instanceId)).toEqual(['inst-cust']);
    expect(reasonsByInstance(off)).toEqual({ 'inst-cust': null });
  });

  it('listAvailableMembers 边界：全部可用的 ws 与 listMembers 同序原样回；没有成员的 ws / 不存在的 ws → 空数组', () => {
    expect(listAvailableMembers(AV.wsOn).map((m) => m.instanceId))
      .toEqual(listMembers(AV.wsOn).map((m) => m.instanceId));
    expect(listAvailableMembers(AV.wsOn).map((m) => m.instanceId)).toEqual(['inst-on']);
    seedWorkspaces(['ws-empty']);
    expect(listAvailableMembers('ws-empty')).toEqual([]);
    expect(listAvailableMembers('ws-nope')).toEqual([]);
  });
});

describe('memberUnavailableReason 的错误边界', () => {
  it('成员表不存在（没跑迁移的库）→ null，不炸 no such table', () => {
    const bareRoot = switchToBareDb('noschema');
    try {
      expect(memberUnavailableReason(AV.instOn)).toBeNull();
    } finally {
      restoreWorld(bareRoot);
    }
  });

  it('表在但读不出要的列（真实读库故障）→ 照常抛，不并入「表不存在」的静默', () => {
    const bareRoot = switchToBareDb('fault');
    try {
      getDb().prepare('CREATE TABLE workspace_agent_members (id TEXT PRIMARY KEY)').run();
      expect(() => memberUnavailableReason('inst-on')).toThrow('no such column');
    } finally {
      restoreWorld(bareRoot);
    }
  });

  it('成员行在、判定要读的启停表却不在 → 照常抛（静默只认成员表不存在这一种）', () => {
    const bareRoot = switchToBareDb('noenablements');
    try {
      getDb().exec(
        `CREATE TABLE workspace_agent_members (
           instance_id TEXT PRIMARY KEY,
           workspace_id TEXT NOT NULL,
           agent_definition_id TEXT NOT NULL)`,
      );
      getDb()
        .prepare('INSERT INTO workspace_agent_members VALUES (?, ?, ?)')
        .run('inst-bare', 'ws-bare', AV.pluginDef);
      expect(() => memberUnavailableReason('inst-bare')).toThrow(
        'no such table: plugin_enablements',
      );
    } finally {
      restoreWorld(bareRoot);
    }
  });

  it('库本身打不开（getDb 抛错）→ 照常抛——「表不存在」的静默无从判断', () => {
    switchToUnopenableDb();
    try {
      // 先拿到「打不开」本身长什么样，再要求判定原样抛出同一个错——不是静默的 null
      const openErr = thrownBy(() => getDb());
      expect(openErr).toBeInstanceOf(Error);
      const err = thrownBy(() => memberUnavailableReason('inst-on'));
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe((openErr as Error).message);
    } finally {
      pointDbBackToWorld();
    }
  });
});
