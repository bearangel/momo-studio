// electron/tests/agent/init-runtime-availability.test.ts
//
// 开机恢复的可用性过滤——回归锁（计划 2026-12-05-plugin-master-switch-agents Task 3；设计
// docs/specs/2026-12-05-plugin-master-switch-agents-design.md §3）。
//
// 锁：initTaskDrivenRuntime 遍历 last_running=1 的成员时，所属插件在本工作空间已停用的
// 插件智能体不恢复——注册表（runner / pool）里没有它、不拉起子进程，并以
// 「开机恢复跳过：所属插件在本工作空间已停用」留痕一次；同一轮里可用的成员照常恢复：
// 插件启用的工作空间里的插件智能体、停用工作空间里的自定义智能体（跳过的是「插件自带
// 的智能体」，不是这个工作空间）。跳过只是不恢复——在线意图（last_running）原样留着。
//
// 真实链路：init-runtime → crud.listMembers → spawn-helpers.buildSpawnOpts →
// runtime-registry → WarmPool.warm → spawnForAgent（打桩，假子进程）。
// 钥匙串经 setKeychainImpl 装假实现（resolveApiKey 是真调用）；logger 打桩以断言留痕。
// 世界由 availability-fixture 建（AP_USER_DATA_DIR 临时目录 + runMigrations + 种子）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChildProcess } from 'node:child_process';

vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// mock runtime-spawner（避免真实 fork 子进程）
vi.mock('../../src/main/agent/runtime-spawner', () => ({
  spawnForAgent: vi.fn(),
}));

// mock router-bootstrap（避免真实启动 RouterService）
vi.mock('../../src/main/agent/router-bootstrap', () => ({
  ensureRouterService: vi.fn().mockResolvedValue(undefined),
  destroyRouterService: vi.fn(),
  __resetRouterServiceForTest: vi.fn(),
}));

import { getDb } from '../../src/main/storage/db';
import {
  setKeychainImpl,
  __resetKeychainImplForTest,
  type KeychainImpl,
} from '../../src/main/storage/keychain';
import { spawnForAgent, type SpawnOpts } from '../../src/main/agent/runtime-spawner';
import { initTaskDrivenRuntime } from '../../src/main/agent/init-runtime';
import { logger } from '../../src/main/logger';
import {
  agentRunners,
  agentWarmPools,
  __clearRuntimeRegistryForTest,
} from '../../src/main/agent/runtime-registry';
import { AV, setupAvailabilityWorld, teardownAvailabilityWorld } from './availability-fixture';

/** 构造仿真存活语义的 mock child（运行中：connected=true / exitCode=null）——写法同
 *  tests/agent/runtime-registry.test.ts */
function mkSpawnChild(): ChildProcess {
  return {
    kill: vi.fn(),
    pid: 12345,
    on: vi.fn(),
    off: vi.fn(),
    send: vi.fn(),
    connected: true,
    exitCode: null,
  } as unknown as ChildProcess;
}

/** 假钥匙串：成员都没有 override，resolveApiKey 回落到供应商 pid 的 key */
const fakeKeychain: KeychainImpl = {
  getSecret: async (key) => (key === 'provider.pid.api_key' ? 'k' : null),
  setSecret: async () => undefined,
  deleteSecret: async () => undefined,
};

/** 读成员的 last_running（在线意图的可观测面；行缺失返回 -1） */
function lastRunningOf(instanceId: string): number {
  const row = getDb()
    .prepare('SELECT last_running FROM workspace_agent_members WHERE instance_id = ?')
    .get(instanceId) as { last_running: number } | undefined;
  return row?.last_running ?? -1;
}

/** logger.info 里消息含某段文字的调用（别的 info 留痕不算） */
function infoCallsContaining(text: string): unknown[][] {
  return vi
    .mocked(logger.info)
    .mock.calls.filter(([message]) => typeof message === 'string' && message.includes(text));
}

let tmpRoot = '';

beforeEach(() => {
  tmpRoot = setupAvailabilityWorld();
  __clearRuntimeRegistryForTest();
  setKeychainImpl(fakeKeychain);
  vi.mocked(spawnForAgent).mockReset();
  vi.mocked(spawnForAgent).mockImplementation(async (opts: SpawnOpts) => ({
    child: mkSpawnChild(),
    assignmentId: opts.assignmentId,
    spawnedAt: Date.now(),
  }));
  vi.mocked(logger.info).mockClear();
});

afterEach(() => {
  __clearRuntimeRegistryForTest();
  __resetKeychainImplForTest();
  teardownAvailabilityWorld(tmpRoot);
});

describe('initTaskDrivenRuntime 开机恢复的可用性过滤', () => {
  it('开机恢复跳过所属插件在本工作空间已停用的成员：不进注册表、不拉起子进程、留痕一次；可用的成员照常恢复', async () => {
    // inst-on / inst-off 的在线意图都是「在线」（显式写 1，不依赖夹具缺省）
    getDb()
      .prepare('UPDATE workspace_agent_members SET last_running = 1 WHERE instance_id IN (?, ?)')
      .run(AV.instOn, AV.instOff);

    await initTaskDrivenRuntime();

    expect(agentRunners.has(AV.instOn)).toBe(true);
    expect(agentRunners.has(AV.instOff)).toBe(false);
    expect(agentWarmPools.has(AV.instOff)).toBe(false);
    // 留痕恰好一次，且指名道姓是 inst-off
    expect(infoCallsContaining('所属插件在本工作空间已停用')).toEqual([
      ['开机恢复跳过：所属插件在本工作空间已停用', { instanceId: AV.instOff }],
    ]);
    // 停用的成员没被拉起子进程
    expect(spawnForAgent).not.toHaveBeenCalledWith(expect.objectContaining({ assignmentId: AV.instOff }));
    // 对照：同一次恢复里可用成员确实被预热了（上面的「没被拉起」不是因为整轮恢复没干活）
    expect(spawnForAgent).toHaveBeenCalledWith(expect.objectContaining({ assignmentId: AV.instOn }));
    // 跳过只是不恢复：在线意图原样留着
    expect(lastRunningOf(AV.instOff)).toBe(1);
    // 同一轮里可用的成员照常恢复——包括停用工作空间里的自定义智能体
    expect(agentRunners.has(AV.instCust)).toBe(true);
  });
});
