// electron/tests/agent/availability-gates.test.ts
//
// 成员类入口的可用性闸（agent/availability-gates.ts）——唯一实现的贴源单测（整分支评审修复波，
// 评审 I-1；设计 docs/specs/2026-12-05-plugin-master-switch-agents-design.md §3.3(b)）。
//
// 锁三件事：
//   1) assertDefJoinable：定义在该工作空间可用 → 不抛；不可用 → 抛 AgentUnavailableError，
//      文案逐字「所属插件在本工作空间已停用，无法加入：「X」」
//   2) assertTeamEntrantsAvailable：成员与队长全可用（含空清单、成员行不存在）→ 不抛；任一不可用
//      → 抛 AgentUnavailableError，文案逐字「「X」所属插件在本工作空间已停用，不能加入团队或设为
//      队长」；不可用的成员排在可用成员之后同样抛
//   3) 团队闸的显示名取不到（成员行在、定义行却不在——外键下不会发生）→ 回落「该智能体」
// 另有一道源码读取型锁：两个调用方（agent/ipc.handlers.ts、agent/resource-ops.ts）都从本模块导入，
// 源码里不再各写一份文案——这正是本模块存在的理由，而调用结果分不出「唯一实现」与「两份拷贝」。
//
// 隔离：世界由 availability-fixture 的 setupAvailabilityWorld 建（AP_USER_DATA_DIR 临时目录 +
// runMigrations + 种子），库是真实 SQLite，判定与成员行映射都是生产实现（momo-test-rules：只替身
// 进程 / OS 边界——本文件连运行时都不起）。唯一一处局部替身见下方 agent-queries 的 mock 说明。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// getMemberByInstanceId 的局部替身：默认就是真实实现（vi.fn 包一层，行为全真），只有「显示名取不到」
// 那条用例临时让它返回 null——真实库里造不出「成员行在、定义行却不在」（外键下不会发生），
// 而那条回落是本模块承诺的文案形状，得有牙
vi.mock('../../src/main/agent/agent-queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/agent-queries')>();
  return { ...actual, getMemberByInstanceId: vi.fn(actual.getMemberByInstanceId) };
});

import { getAgentDefinition, getMemberByInstanceId } from '../../src/main/agent/agent-queries';
import { AgentUnavailableError } from '../../src/main/agent/definition-availability';
import { assertDefJoinable, assertTeamEntrantsAvailable } from '../../src/main/agent/availability-gates';
import type { AgentDefinition } from '../../src/main/agent/types';
import { AV, teardownAvailabilityWorld, setupAvailabilityWorld } from './availability-fixture';

let tmpRoot = '';

beforeEach(() => {
  tmpRoot = setupAvailabilityWorld();
  vi.mocked(getMemberByInstanceId).mockClear(); // 只清调用记录与一次性的返回值，透传实现保留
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

/** 库里的定义行（真实行映射）；行不在直接抛——用例的前提是它存在 */
function defOf(defId: string): AgentDefinition {
  const def = getAgentDefinition(defId);
  if (def === null) throw new Error(`夹具缺定义行: ${defId}`);
  return def;
}

const JOIN_MSG = '所属插件在本工作空间已停用，无法加入：「X」';
const TEAM_MSG = '「X」所属插件在本工作空间已停用，不能加入团队或设为队长';

describe('assertDefJoinable（加入工作空间入口）', () => {
  it('不可用 → 抛 AgentUnavailableError，文案逐字（插件自带的智能体 X 在插件停用的工作空间）', () => {
    const err = thrownBy(() => assertDefJoinable(defOf(AV.pluginDef), AV.wsOff));
    expect(err).toBeInstanceOf(AgentUnavailableError);
    // toThrow(字符串) 只做子串匹配——前后多出字也过，所以文案另做全等
    expect((err as Error).message).toBe(JOIN_MSG);
    expect((err as AgentUnavailableError).reason).toBe('plugin_disabled');
    expect((err as Error).name).toBe('AgentUnavailableError');
  });

  it('可用 → 不抛：同一个定义在插件启用的工作空间；自定义（非插件）定义在哪个工作空间都可加入', () => {
    expect(defOf(AV.customDef).name).toBe('Y'); // 前提：下面判的不是插件定义
    expect(() => assertDefJoinable(defOf(AV.pluginDef), AV.wsOn)).not.toThrow();
    expect(() => assertDefJoinable(defOf(AV.customDef), AV.wsOff)).not.toThrow();
  });
});

describe('assertTeamEntrantsAvailable（团队入口）', () => {
  it('成员与队长全可用 → 不抛；空清单也不抛', () => {
    expect(() => assertTeamEntrantsAvailable([])).not.toThrow();
    expect(() => assertTeamEntrantsAvailable([AV.instCust])).not.toThrow();
    expect(() => assertTeamEntrantsAvailable([AV.instCust, AV.instCust])).not.toThrow();
  });

  it('任一成员不可用 → 抛 AgentUnavailableError，文案逐字，显示名取成员行的定义名（X）', () => {
    const err = thrownBy(() => assertTeamEntrantsAvailable([AV.instOff]));
    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe(TEAM_MSG);
    expect((err as AgentUnavailableError).reason).toBe('plugin_disabled');
    // 前提自检：名字确实来自成员行（成员行 JOIN 定义行），不是写死的
    expect(getMemberByInstanceId(AV.instOff)?.agentName).toBe('X');
  });

  it('不可用的成员排在可用成员之后、或它就是队长那一个 → 同样抛（逐个判，不是只看第一个）', () => {
    const cases: ReadonlyArray<readonly string[]> = [
      [AV.instCust, AV.instOff],
      [AV.instOff, AV.instCust],
      [AV.instCust, AV.instCust, AV.instOff],
    ];
    for (const ids of cases) {
      const err = thrownBy(() => assertTeamEntrantsAvailable(ids));
      expect(err, ids.join(',')).toBeInstanceOf(AgentUnavailableError);
      expect((err as Error).message, ids.join(',')).toBe(TEAM_MSG);
    }
  });

  it('成员行不存在 → 不抛（成员行不存在返回 null，交给原语既有的外键报错，不归这道闸管）', () => {
    expect(getMemberByInstanceId('no-such-inst')).toBeNull(); // 前提：确实没有这一行
    expect(() => assertTeamEntrantsAvailable(['no-such-inst'])).not.toThrow();
  });

  it('显示名取不到（成员行在、定义行却不在）→ 回落「该智能体」', () => {
    vi.mocked(getMemberByInstanceId).mockReturnValueOnce(null);
    const err = thrownBy(() => assertTeamEntrantsAvailable([AV.instOff]));
    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe('「该智能体」所属插件在本工作空间已停用，不能加入团队或设为队长');
  });
});

// 源码读取型锁：调用结果分不出「唯一实现」与「两份逐字拷贝」——只能读源码
describe('唯一实现（两个调用方从同一处导入，源码里不再各写一份文案）', () => {
  const AGENT_DIR = path.resolve(__dirname, '../../src/main/agent');
  const srcOf = (rel: string): string => fs.readFileSync(path.join(AGENT_DIR, rel), 'utf-8');

  it('availability-gates.ts 里两句确认过的文案各恰好出现一次', () => {
    const gates = srcOf('availability-gates.ts');
    expect(gates.split('，无法加入：「').length - 1).toBe(1);
    expect(gates.split('，不能加入团队或设为队长').length - 1).toBe(1);
  });

  it.each(['ipc.handlers.ts', 'resource-ops.ts'])(
    '%s 从 ./availability-gates 导入两个闸，源码里不再声明它们、不写这两句文案',
    (rel) => {
      const src = srcOf(rel);
      expect(src).toMatch(
        /import \{[^}]*\bassertDefJoinable\b[^}]*\bassertTeamEntrantsAvailable\b[^}]*\} from '\.\/availability-gates';/,
      );
      for (const fn of ['assertDefJoinable', 'assertTeamEntrantsAvailable']) {
        expect(src, `${rel} 不应再声明 ${fn}`).not.toMatch(new RegExp(`function\\s+${fn}\\s*\\(`));
      }
      expect(src).not.toContain('，无法加入：「');
      expect(src).not.toContain('，不能加入团队或设为队长');
    },
  );
});
