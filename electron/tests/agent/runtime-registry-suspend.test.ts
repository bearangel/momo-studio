// electron/tests/agent/runtime-registry-suspend.test.ts
//
// 挂起（suspendAgentRuntime）回归锁（计划 2026-12-05-plugin-master-switch-agents Task 9；
// 设计 docs/specs/2026-12-05-plugin-master-switch-agents-design.md §3.3(f)「停用 / 启用时的
// 运行时处置」）。
//
// 停用插件的瞬间，该插件在这个工作空间里的智能体成员要被「挂起」——沿用成员级停止的
// 止损链（名下在跑看板任务转已暂停 → 销毁全部作用域运行时 → 停止联动），但不写在线意图：
//   R4  挂起不动 last_running——用户的在线意图保留；成员级停止（stopAgentRuntime）仍然写 0，
//       行为与日志逐字不变
//   R21 暂停范围同手动停止：该成员名下全部 in_progress 任务都转 paused，原因逐字
//       「agent 运行时已被系统停止（所属插件已停用）」；其余触发源的暂停原因逐字不变
//   （R16 止损回执的挂起文案在 dispatch-user-stop-receipt.test.ts 锁）
//
// 锁：
//   1. suspendAgentRuntime：销毁全部作用域运行时（基础 + 团队，子进程被 kill）、在跑任务
//      转 paused、last_running 不变
//   2. 暂停范围与边界：挂执行会话的 / 不挂的都暂停；别的 agent 的任务不动；非 in_progress 不动
//   3. 停止联动照常：notifyAgentStopped 收到原样触发源（成员级——不带团队过滤）
//   4. 原因分支：挂起原因只认「系统触发 + suspended」，其余组合逐字不变
//   5. 空输入：没有运行时 / 没有任务的成员、不存在的 instanceId——挂起是安全 no-op
//   6. stopAgentRuntime 成员级既有行为逐字不变（暂停原因 / last_running / 完成日志）
//
// 替身边界同 runtime-registry.test.ts：spawnForAgent → 假子进程、router-bootstrap → 不启动
// RouterService 单例；注册表 / WarmPool / AgentRunner / pauseForTask 全是生产实现。
// 世界由 availability-fixture 建；本文件直接给 llmApiKey，不解析 API key、不碰钥匙串。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// mock runtime-spawner（避免真实 fork 子进程）
vi.mock('../../src/main/agent/runtime-spawner', () => ({
  spawnForAgent: vi.fn(),
}));

// mock router-bootstrap（避免真实启动 RouterService）
vi.mock('../../src/main/agent/router-bootstrap', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureRouterService: vi.fn(async () => undefined),
}));

import { getDb } from '../../src/main/storage/db';
import { insertTask, transitionTaskStatus, getTask } from '../../src/main/storage/tasks/repo';
import { createCollabSession } from '../../src/main/im/session-ops';
import { setAgentStopHandler } from '../../src/main/agent/router-service';
import {
  agentRunners,
  agentWarmPools,
  createTaskDrivenRuntime,
  liveScopesOfMember,
  stopAgentRuntime,
  suspendAgentRuntime,
  __clearRuntimeRegistryForTest,
} from '../../src/main/agent/runtime-registry';
import type { AgentStopTrigger } from '../../src/main/agent/runtime-registry';
import { baseScope, runtimeKey, type RuntimeScope } from '../../src/main/agent/runtime-scope';
import { spawnForAgent } from '../../src/main/agent/runtime-spawner';
import { logger } from '../../src/main/logger';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';
import { AV, setupAvailabilityWorld, teardownAvailabilityWorld } from './availability-fixture';
import { armSpawnStub } from './availability-runtime-stubs';

// ─── 文案与触发源（逐字）────────────────────────────────────────────────────

/** 停用插件时挂起其智能体成员的触发源（plugin/reload.ts 阶段零的原样形状） */
const SUSPEND_TRIGGER: AgentStopTrigger = { by: 'system', cause: '所属插件已停用', suspended: true };
/** 挂起的暂停原因（Global Constraints 文案表，逐字） */
const SUSPEND_REASON = 'agent 运行时已被系统停止（所属插件已停用）';
/** 两条完成日志的标题（逐字——挂起不冒充成员级停止的那一行） */
const STOP_DONE_LOG = 'stopAgentRuntime 完成（成员级：销毁全部作用域 runtime + DB 同步）';
const SUSPEND_DONE_LOG = 'suspendAgentRuntime 完成（成员级挂起：销毁全部作用域 runtime，在线意图不动）';

// ─── 夹具 ───────────────────────────────────────────────────────────────────

let tmpRoot = '';
/** inst-on 的团队作用域（注册表键 = `inst-on@t1`；不建团队行——注册与销毁只认键） */
const TEAM_SCOPE: RuntimeScope = { instanceId: AV.instOn, teamId: 't1' };

/** 最小 AgentRuntimeOpts（createTaskDrivenRuntime 只消费身份字段；写法同 runtime-registry.test.ts） */
function mkOpts(instanceId: string): AgentRuntimeOpts {
  return {
    instanceId,
    agentAssignmentId: instanceId,
    agentUserId: `agent-${instanceId}`,
    workspaceId: AV.wsOn,
    workspaceDir: '/tmp',
    agentDefinitionId: AV.pluginDef,
    systemPrompt: '',
    llmApiKey: 'k',
  } as unknown as AgentRuntimeOpts;
}

/** 读成员 last_running 电平（挂起不动它、成员级停止写 0 的可观测面） */
function lastRunningOf(instanceId: string): number {
  const row = getDb()
    .prepare('SELECT last_running FROM workspace_agent_members WHERE instance_id = ?')
    .get(instanceId) as { last_running: number } | undefined;
  return Number(row?.last_running ?? -1);
}

/** 插一条任务并推到指定状态（夹具造数据；生产写路径不走这里） */
function seedTask(
  id: string,
  assignee: string,
  status: 'assigned' | 'in_progress',
  opts: { workspaceId?: string; executionSessionId?: string } = {},
): string {
  const t = insertTask({
    id,
    workspaceId: opts.workspaceId ?? AV.wsOn,
    title: id,
    creatorUserId: '@owner:suspend-test',
    assigneeAgentId: assignee,
    ...(opts.executionSessionId ? { executionSessionId: opts.executionSessionId } : {}),
  });
  transitionTaskStatus(t.id, 'assigned');
  if (status === 'in_progress') transitionTaskStatus(t.id, 'in_progress');
  return t.id;
}

/** 给 inst-on 建基础 + 团队两个作用域并各预热一条（子进程是假件——kill 可观测） */
async function startBothScopes(): Promise<{
  baseKey: string;
  teamKey: string;
  /** 两个作用域各一条预热子进程的 kill 替身 */
  kills: Array<{ mock: { calls: unknown[] } }>;
}> {
  createTaskDrivenRuntime(mkOpts(AV.instOn), baseScope(AV.instOn));
  createTaskDrivenRuntime(mkOpts(AV.instOn), TEAM_SCOPE);
  await agentWarmPools.get(runtimeKey(baseScope(AV.instOn)))!.warm(AV.instOn);
  await agentWarmPools.get(runtimeKey(TEAM_SCOPE))!.warm(AV.instOn);
  const spawned = await Promise.all(
    vi.mocked(spawnForAgent).mock.results.filter((r) => r.type === 'return').map((r) => r.value),
  );
  return {
    baseKey: runtimeKey(baseScope(AV.instOn)),
    teamKey: runtimeKey(TEAM_SCOPE),
    kills: spawned.map((s) => vi.mocked(s.child.kill) as unknown as { mock: { calls: unknown[] } }),
  };
}

beforeEach(() => {
  tmpRoot = setupAvailabilityWorld();
  __clearRuntimeRegistryForTest();
  armSpawnStub();
  vi.mocked(logger.info).mockClear();
  vi.mocked(logger.warn).mockClear();
});

afterEach(() => {
  setAgentStopHandler(null); // 模块级停止处理器跨用例共享——用例内绑定必须解绑
  __clearRuntimeRegistryForTest();
  teardownAvailabilityWorld(tmpRoot);
});

// ─── 用例 ───────────────────────────────────────────────────────────────────

describe('suspendAgentRuntime（成员级挂起：不写在线意图的成员级停止）', () => {
  it('suspendAgentRuntime：销毁全部作用域运行时、在跑任务转 paused（原因逐字）、last_running 不变', async () => {
    const { baseKey, teamKey, kills } = await startBothScopes();
    const taskId = seedTask('T-susp-main', AV.instOn, 'in_progress');
    expect(lastRunningOf(AV.instOn)).toBe(1);
    expect(agentRunners.size).toBe(2);

    await suspendAgentRuntime(AV.instOn, SUSPEND_TRIGGER);

    // 全部作用域销毁：基础键 + 团队键都出了两个 Map，活作用域清单为空，子进程被 kill
    expect(agentRunners.has(baseKey)).toBe(false);
    expect(agentWarmPools.has(baseKey)).toBe(false);
    expect(agentRunners.has(teamKey)).toBe(false);
    expect(agentWarmPools.has(teamKey)).toBe(false);
    expect(liveScopesOfMember(AV.instOn)).toEqual([]);
    expect(kills).toHaveLength(2);
    for (const kill of kills) expect(kill.mock.calls.length).toBeGreaterThan(0);

    // 在跑任务转 paused，原因逐字（R21：暂停范围同手动停止）
    expect(getTask(taskId)).toMatchObject({ status: 'paused', errorMessage: SUSPEND_REASON });

    // R4：在线意图不动
    expect(lastRunningOf(AV.instOn)).toBe(1);

    // 完成日志是挂起自己的那一行（带触发源）——不冒充成员级停止的完成日志
    expect(logger.info).toHaveBeenCalledWith(SUSPEND_DONE_LOG, {
      instanceId: AV.instOn,
      by: 'system',
      cause: '所属插件已停用',
    });
    expect(logger.info).not.toHaveBeenCalledWith(STOP_DONE_LOG, expect.anything());
  });

  it('暂停范围同手动停止（R21）：名下全部 in_progress 任务都暂停；其他 agent 的任务、非 in_progress 状态不动', async () => {
    createTaskDrivenRuntime(mkOpts(AV.instOn), baseScope(AV.instOn));
    const sess = createCollabSession(AV.wsOn, null, { type: 'agent', instanceId: AV.instOn });
    const tNoSession = seedTask('T-susp-nosess', AV.instOn, 'in_progress');
    const tWithSession = seedTask('T-susp-sess', AV.instOn, 'in_progress', { executionSessionId: sess.id });
    const tOtherAgent = seedTask('T-susp-other', AV.instCust, 'in_progress', { workspaceId: AV.wsOff });
    const tWaiting = seedTask('T-susp-waiting', AV.instOn, 'assigned');

    await suspendAgentRuntime(AV.instOn, SUSPEND_TRIGGER);

    for (const id of [tNoSession, tWithSession]) {
      expect(getTask(id)).toMatchObject({ status: 'paused', errorMessage: SUSPEND_REASON });
    }
    expect(getTask(tOtherAgent)!.status).toBe('in_progress');
    // 等待中的任务不被动（R5：已暂停的不自动续跑；原地等待的留给启用后放行）
    expect(getTask(tWaiting)!.status).toBe('assigned');
  });

  it('停止联动照常触发：notifyAgentStopped 收到原样触发源，成员级——不带团队过滤', async () => {
    createTaskDrivenRuntime(mkOpts(AV.instOn), baseScope(AV.instOn));
    const stopHandler = vi.fn();
    setAgentStopHandler(stopHandler);

    await suspendAgentRuntime(AV.instOn, SUSPEND_TRIGGER);

    expect(stopHandler).toHaveBeenCalledTimes(1);
    expect(stopHandler).toHaveBeenCalledWith(AV.instOn, SUSPEND_TRIGGER);
    // 不传第三参 = 成员级（全部在途链一起落定，不按团队过滤）
    expect(stopHandler.mock.calls[0]).toHaveLength(2);
  });

  it('空输入：没有运行时 / 没有任务的成员、不存在的 instanceId——挂起是安全 no-op，在线意图不动', async () => {
    // inst-off 是停用工作空间里的插件智能体成员，没有运行时也没有任务
    await expect(suspendAgentRuntime(AV.instOff, SUSPEND_TRIGGER)).resolves.toBeUndefined();
    await expect(suspendAgentRuntime('inst-does-not-exist', SUSPEND_TRIGGER)).resolves.toBeUndefined();

    expect(agentRunners.size).toBe(0);
    expect(agentWarmPools.size).toBe(0);
    expect(lastRunningOf(AV.instOff)).toBe(1);
    expect(vi.mocked(logger.warn)).not.toHaveBeenCalled();
  });

  // [用例名, 任务 id, 触发源, 期望的暂停原因（逐字）]
  const OTHER_TRIGGERS: ReadonlyArray<readonly [string, string, AgentStopTrigger, string]> = [
    ['系统触发未标 suspended', 'T-susp-sys', { by: 'system', cause: '插件重载' }, 'agent 运行时已被系统重启（插件重载）'],
    ['用户触发（即使带 suspended 标记）', 'T-susp-usr', { by: 'user', cause: '用户停止', suspended: true }, 'agent 运行已被用户停止'],
  ];

  it.each(OTHER_TRIGGERS)('挂起原因只认「系统触发 + suspended」：%s → 暂停原因逐字不变', async (_name, taskId, trigger, reason) => {
    seedTask(taskId, AV.instOn, 'in_progress');

    await suspendAgentRuntime(AV.instOn, trigger);

    expect(getTask(taskId)).toMatchObject({ status: 'paused', errorMessage: reason });
    // 不论哪种触发源，挂起都不写在线意图
    expect(lastRunningOf(AV.instOn)).toBe(1);
  });
});

describe('stopAgentRuntime 成员级既有行为逐字不变', () => {
  it('系统触发：暂停原因仍是「已被系统重启（…）」、全部作用域销毁、last_running 写 0、完成日志逐字不变', async () => {
    const { baseKey, teamKey, kills } = await startBothScopes();
    const taskId = seedTask('T-stop-sys', AV.instOn, 'in_progress');
    const trigger: AgentStopTrigger = { by: 'system', cause: '团队解散' };

    await stopAgentRuntime({ kind: 'member', instanceId: AV.instOn }, trigger);

    expect(getTask(taskId)).toMatchObject({
      status: 'paused',
      errorMessage: 'agent 运行时已被系统重启（团队解散）',
    });
    expect([baseKey, teamKey].every((k) => !agentRunners.has(k) && !agentWarmPools.has(k))).toBe(true);
    expect(liveScopesOfMember(AV.instOn)).toEqual([]);
    expect(kills).toHaveLength(2);
    for (const kill of kills) expect(kill.mock.calls.length).toBeGreaterThan(0);
    expect(lastRunningOf(AV.instOn)).toBe(0);
    expect(logger.info).toHaveBeenCalledWith(STOP_DONE_LOG, {
      instanceId: AV.instOn,
      by: 'system',
      cause: '团队解散',
    });
  });

  it('用户触发：暂停原因仍是「agent 运行已被用户停止」、last_running 写 0', async () => {
    createTaskDrivenRuntime(mkOpts(AV.instOn), baseScope(AV.instOn));
    const taskId = seedTask('T-stop-usr', AV.instOn, 'in_progress');

    await stopAgentRuntime({ kind: 'member', instanceId: AV.instOn }, { by: 'user', cause: '用户停止' });

    expect(getTask(taskId)).toMatchObject({ status: 'paused', errorMessage: 'agent 运行已被用户停止' });
    expect(agentRunners.has(runtimeKey(baseScope(AV.instOn)))).toBe(false);
    expect(lastRunningOf(AV.instOn)).toBe(0);
    expect(logger.info).toHaveBeenCalledWith(STOP_DONE_LOG, {
      instanceId: AV.instOn,
      by: 'user',
      cause: '用户停止',
    });
  });
});
