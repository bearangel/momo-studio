// electron/tests/plugin/disable-suspends-plugin-agents.test.ts
//
// 停用 / 启用处置回归锁（计划 2026-12-05-plugin-master-switch-agents Task 9；设计
// docs/specs/2026-12-05-plugin-master-switch-agents-design.md §3.3(f)「停用 / 启用时的
// 运行时处置」）。
//
// 前序任务锁的是「不可用的智能体不会被启动 / 派发 / 指派」；这里锁「已经在跑的那些怎么办」：
//   停用——rebuildWorkspaceRuntimes(pluginId, ws, { pluginAgents: 'suspend' })
//     - 阶段零最前：该插件的智能体成员逐个挂起（基础 + 团队作用域全部销毁、名下在跑任务
//       转 paused），在线意图 last_running 不动（R4）；同工作空间的普通成员只做池内重配置
//       （runner 不动、新代际子进程）
//     - 阶段零在「失效 MCP 池」与「逐成员重配置」之前——先止损、再断共用连接；重配置循环
//       跳过不可用的成员，「旧代际继续服务，下一轮自愈」那条 warn 不落在它们身上
//       （对它们不成立：运行时已经销毁，没有「下一轮」）
//     - 单个成员挂起失败不阻断其余步骤（warn 留痕、继续）
//     - 末尾会话列表广播一次（成员全部不可用的会话变只读，界面要重读）
//   启用——{ pluginAgents: 'release' } 与安装 / 重装：notifyExecutor（放行原地等待的看板任务）
//     + 会话列表广播，各一次；正在跑的插件智能体成员**不被挂起**（阶段零只属停用方向）
//   方向互斥的两面都要咬住（整分支评审修复波）：停用方向的收尾不放行（notifyExecutor 只会被暂停联动调恰好一次）、启用方向不挂起——
//     两个方向都造出「对方才该动」的状态（在跑的插件智能体成员 / 等待放行的时机）
//   不传 pluginAgents（重载路径）：不挂起、不放行、不广播
//   三条路径共用的阶段二只重配置**可用**的在线成员（lastRunning && unavailableReason == null）——
//     重载别的插件时，工作空间里别的已停用插件的成员不进重配置循环
//
// 替身边界同 reload-reconfigure.test.ts：spawnForAgent → 假子进程、ensureRouterService →
// no-op、假钥匙串（后两者与假子进程取自 availability-runtime-stubs，不另复制）；runtime-registry /
// WarmPool / AgentRunner / reload 链 / 安装链 / session-service / taskExecutor 全是生产实现。
// 另有两处「透传包装」——只记录调用事实，行为全真，不是行为替身：
//   - host-manager.stopMcp：记下失效池那一刻插件智能体的运行时是否还在册
//   - spawn 替身外包一层：记下新代际子进程孵出那一刻的同一切片
//   （阶段零的次序不靠调用序号锁，靠这两个真实边界上的状态切片。）
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const { mockSend } = vi.hoisted(() => ({
  mockSend: vi.fn<(channel: string, payload?: unknown) => void>(),
}));

vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../src/main/agent/runtime-spawner', () => ({ spawnForAgent: vi.fn() }));

vi.mock('../../src/main/agent/router-bootstrap', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureRouterService: vi.fn(async () => undefined),
}));

// host-manager 局部替身：stopMcp 包 vi.fn(真实实现)——失效行为全真，只在调用那一刻记下
// 「插件智能体的运行时还在不在册」（config-trigger-sources.test.ts 的 evictMcpByName 同款手法）。
vi.mock('../../src/main/mcp/host-manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/mcp/host-manager')>();
  return { ...actual, stopMcp: vi.fn(actual.stopMcp) };
});

import { getDb } from '../../src/main/storage/db';
import {
  setKeychainImpl,
  __resetKeychainImplForTest,
} from '../../src/main/storage/keychain';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import { insertTask, transitionTaskStatus, getTask } from '../../src/main/storage/tasks/repo';
import { isPluginEnabled, setPluginEnabled, upsertPlugin } from '../../src/main/plugin/registry';
import { rebuildWorkspaceRuntimes, releasePluginAgents, reloadPlugin } from '../../src/main/plugin/reload';
import { installPluginDevDir } from '../../src/main/plugin/installer';
import type { PluginRecord } from '../../src/main/plugin/types';
import { stopMcp } from '../../src/main/mcp/host-manager';
import {
  agentRunners,
  agentWarmPools,
  createTaskDrivenRuntime,
  liveScopesOfMember,
  __clearRuntimeRegistryForTest,
} from '../../src/main/agent/runtime-registry';
import { baseScope, runtimeKey, type RuntimeScope } from '../../src/main/agent/runtime-scope';
import { buildSpawnOpts } from '../../src/main/agent/spawn-helpers';
import { getAgentDefinition } from '../../src/main/agent/agent-queries';
import { spawnForAgent, type SpawnOpts } from '../../src/main/agent/runtime-spawner';
import { taskExecutor } from '../../src/main/task/executor';
import { logger } from '../../src/main/logger';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';
import {
  AV,
  disablePluginIn,
  seedMember,
  seedWorkspaces,
  setupAvailabilityWorld,
  teardownAvailabilityWorld,
} from '../agent/availability-fixture';
import { fakeKeychain, armSpawnStub } from '../agent/availability-runtime-stubs';

// ─── 文案与常量 ─────────────────────────────────────────────────────────────

/** 被测工作空间（夹具的 ws-on：插件启用，inst-on 是插件自带的智能体 X） */
const WS = AV.wsOn;
/** ws-on 里另种的一个自定义智能体成员（普通成员，对照面） */
const INST_CUST = 'inst-cust-on';
/** 插件名下的一个 MCP 名（失效池用；没有真连接，stopMcp 是 no-op） */
const PLUGIN_MCP = 'pg-mcp';
/** 挂起的暂停原因（Global Constraints 文案表，逐字） */
const SUSPEND_REASON = 'agent 运行时已被系统停止（所属插件已停用）';
/** 挂起完成日志的标题（上下文带触发源——挂起文案本身不插值 cause，靠它钉住） */
const SUSPEND_DONE_LOG = 'suspendAgentRuntime 完成（成员级挂起：销毁全部作用域 runtime，在线意图不动）';
/** 阶段零的失败留痕（标题逐字） */
const SUSPEND_FAIL_LOG = '停用插件时挂起其智能体成员失败（继续其余成员）';

// ─── 快照切口与夹具 ─────────────────────────────────────────────────────────

let tmpRoot = '';
/** taskExecutor.notify 的透传 spy（每条用例重装、收尾还原） */
let notifySpy!: MockInstance<() => void>;

/** 被测插件智能体的注册表键（基础 + 团队）——两个快照切口都读这组键 */
let pluginKeys: string[] = [];
/** stopMcp 被调用那一刻：插件智能体的运行时是否还在册 */
const stopMcpSeen: boolean[] = [];
/** 新代际子进程孵出那一刻：同一切片（null = 不记） */
let spawnSeen: boolean[] | null = null;

/** 包在 stopMcp 替身上的真实实现——模块加载时取一次，beforeEach 重装包装时调它（不递归） */
const realStopMcp = vi.mocked(stopMcp).getMockImplementation()!;

function pluginRuntimeAlive(): boolean {
  return pluginKeys.some((k) => agentRunners.has(k) || agentWarmPools.has(k));
}

/** 假子进程的 kill 替身（窄形状——只读调用次数） */
interface KillSpy {
  mock: { calls: unknown[] };
}

/** startRuntime 的返回：注册表键 + 预热子进程的 kill 替身 */
interface RuntimeHandle {
  key: string;
  kill: KillSpy;
}

/** 给成员建一个作用域并预热一条子进程（真实 buildSpawnOpts → createTaskDrivenRuntime → warm） */
async function startRuntime(
  instanceId: string,
  defId: string,
  workspaceId: string,
  scope?: RuntimeScope,
): Promise<RuntimeHandle> {
  const target = scope ?? baseScope(instanceId);
  const opts: AgentRuntimeOpts = await buildSpawnOpts({
    instanceId,
    agentUserId: `agent-${instanceId}`,
    workspaceId,
    workspaceDir: path.join(tmpRoot, workspaceId),
    def: getAgentDefinition(defId)!,
    llmApiKey: 'k',
  });
  const key = runtimeKey(target);
  createTaskDrivenRuntime(opts, target);
  await agentWarmPools.get(key)!.warm(instanceId);
  const last = vi.mocked(spawnForAgent).mock.results.at(-1);
  if (!last || last.type !== 'return') throw new Error(`fixture：${instanceId} 的子进程没有孵出`);
  const spawned = await last.value;
  return { key, kill: vi.mocked(spawned.child.kill) as unknown as KillSpy };
}

/** 读成员 last_running 电平（挂起不动它的可观测面） */
function lastRunningOf(instanceId: string): number {
  const row = getDb()
    .prepare('SELECT last_running FROM workspace_agent_members WHERE instance_id = ?')
    .get(instanceId) as { last_running: number } | undefined;
  return Number(row?.last_running ?? -1);
}

/** 插一条任务并推到 in_progress（夹具造数据；生产写路径不走这里） */
function seedInProgressTask(id: string, assignee: string, workspaceId: string): string {
  const t = insertTask({
    id,
    workspaceId,
    title: id,
    creatorUserId: '@owner:disable-test',
    assigneeAgentId: assignee,
  });
  transitionTaskStatus(t.id, 'assigned');
  transitionTaskStatus(t.id, 'in_progress');
  return t.id;
}

/** 开始记录：此后孵出的子进程都带上「插件智能体运行时是否在册」的切片 */
function mark(): void {
  vi.mocked(spawnForAgent).mockClear(); // 只清调用记录，包装实现保留
  spawnSeen = [];
}

/** mark 之后孵出的子进程都是谁的（assignmentId 清单） */
function spawnedSince(): string[] {
  return vi.mocked(spawnForAgent).mock.calls.map((c) => c[0].assignmentId);
}

/** logger.warn 的调用里，上下文 instanceId 命中给定成员的那些 → [标题, 上下文] */
function warnsFor(instanceId: string): Array<[string, Record<string, unknown>]> {
  return vi.mocked(logger.warn).mock.calls
    .map(([msg, ctx]) => [String(msg), ctx] as [string, unknown])
    .filter(([, ctx]) => (ctx as { instanceId?: string } | undefined)?.instanceId === instanceId)
    .map(([msg, ctx]) => [msg, ctx as Record<string, unknown>]);
}

/** 经假窗口推给 renderer 的 session:listChanged 次数 */
function listChangedCount(): number {
  return mockSend.mock.calls.filter(([channel]) => channel === 'session:listChanged').length;
}

/** dev 插件目录：manifest（tools 组件）+ 一个工具文件（写法同 tests/plugin/reload.test.ts） */
function mkDevPlugin(id: string): string {
  const dir = path.join(tmpRoot, `${id}-plugin`);
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tools', 'explore.js'), 'module.exports.createTools = () => ({});');
  fs.writeFileSync(
    path.join(dir, 'momo-plugin.json'),
    JSON.stringify({
      id,
      name: id,
      version: '1.0.0',
      description: '',
      components: { tools: './tools' },
    }),
  );
  return dir;
}

beforeEach(() => {
  tmpRoot = setupAvailabilityWorld();
  __clearRuntimeRegistryForTest();
  setKeychainImpl(fakeKeychain);
  // spawn 替身：共享的假子进程桩，外包一层切片记录（透传）
  armSpawnStub();
  const stub = vi.mocked(spawnForAgent).getMockImplementation()!;
  vi.mocked(spawnForAgent).mockImplementation(async (opts: SpawnOpts) => {
    spawnSeen?.push(pluginRuntimeAlive());
    return stub(opts);
  });
  mockSend.mockClear();
  vi.mocked(logger.info).mockClear();
  vi.mocked(logger.warn).mockClear();
  pluginKeys = [];
  spawnSeen = null;
  stopMcpSeen.length = 0;
  vi.mocked(stopMcp).mockClear();
  vi.mocked(stopMcp).mockImplementation(async (workspaceId, mcpName) => {
    stopMcpSeen.push(pluginRuntimeAlive());
    await realStopMcp(workspaceId, mcpName);
  });
  notifySpy = vi.spyOn(taskExecutor, 'notify'); // 透传 spy：只数调用，notify 的真实行为不变
  __setElectronApisForTest({
    BrowserWindow: {
      getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
    },
  });
});

afterEach(() => {
  notifySpy.mockRestore();
  __setElectronApisForTest(null);
  __resetKeychainImplForTest();
  __clearRuntimeRegistryForTest();
  teardownAvailabilityWorld(tmpRoot);
});

// ─── 用例 ───────────────────────────────────────────────────────────────────

describe('停用方向：rebuildWorkspaceRuntimes({ pluginAgents: "suspend" })', () => {
  it('插件智能体成员的运行时（基础 + 团队作用域）被销毁、在线意图不动；同 ws 的普通成员只是重配置；阶段零在失效 MCP 池与重配置之前；warn 不落在它们身上', async () => {
    // 夹具世界已种自定义定义 cust-y（seedCustomDef 的缺省 id）；这里只在 ws-on 加一个它的成员
    seedMember(INST_CUST, WS, AV.customDef);
    const teamScope: RuntimeScope = { instanceId: AV.instOn, teamId: 't1' };
    const pgBase = await startRuntime(AV.instOn, AV.pluginDef, WS);
    const pgTeam = await startRuntime(AV.instOn, AV.pluginDef, WS, teamScope);
    const cust = await startRuntime(INST_CUST, AV.customDef, WS);
    pluginKeys = [pgBase.key, pgTeam.key];
    const taskId = seedInProgressTask('T-disable-pause', AV.instOn, WS);
    const custRunnerBefore = agentRunners.get(cust.key);
    const custPoolBefore = agentWarmPools.get(cust.key);
    expect(lastRunningOf(AV.instOn)).toBe(1);

    setPluginEnabled(AV.pluginId, WS, false);
    mark();
    await rebuildWorkspaceRuntimes(AV.pluginId, WS, { invalidateMcpNames: [PLUGIN_MCP], pluginAgents: 'suspend' });
    const seenAtSpawn = spawnSeen;
    spawnSeen = null;

    // ① 该插件的智能体成员：全部作用域销毁（子进程被 kill）、在线意图不动、在跑任务 paused（原因逐字）
    for (const key of pluginKeys) {
      expect(agentRunners.has(key)).toBe(false);
      expect(agentWarmPools.has(key)).toBe(false);
    }
    expect(liveScopesOfMember(AV.instOn)).toEqual([]);
    for (const { kill } of [pgBase, pgTeam]) expect(kill.mock.calls.length).toBeGreaterThan(0);
    expect(lastRunningOf(AV.instOn)).toBe(1);
    expect(getTask(taskId)).toMatchObject({ status: 'paused', errorMessage: SUSPEND_REASON });
    // 触发源的原样形状（cause 只在完成日志的上下文里出现）
    expect(logger.info).toHaveBeenCalledWith(SUSPEND_DONE_LOG, {
      instanceId: AV.instOn,
      by: 'system',
      cause: '所属插件已停用',
    });

    // ② 同工作空间的普通成员只是重配置：runner / pool 是原对象，新代际子进程已孵出；它没被挂起
    expect(agentRunners.get(cust.key)).toBe(custRunnerBefore);
    expect(agentWarmPools.get(cust.key)).toBe(custPoolBefore);
    expect(lastRunningOf(INST_CUST)).toBe(1);
    const after = spawnedSince();
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((id) => id === INST_CUST)).toBe(true);

    // ③ 阶段零最前：失效 MCP 池那一刻、普通成员新代际孵出那一刻，插件智能体的运行时都已不在册
    //   （先止损再断共用连接——反过来，在途回合可能先撞上被我们自己断掉的连接、以工具报错收场）
    expect(vi.mocked(stopMcp)).toHaveBeenCalledWith(WS, PLUGIN_MCP);
    expect(stopMcpSeen).toEqual([false]);
    expect(seenAtSpawn).not.toBeNull();
    expect(seenAtSpawn?.length).toBeGreaterThan(0);
    expect(seenAtSpawn?.every((alive) => !alive)).toBe(true);

    // ④ 重配置的 warn 不落在插件智能体成员身上，也不落在普通成员身上
    expect(warnsFor(AV.instOn)).toEqual([]);
    expect(warnsFor(INST_CUST)).toEqual([]);

    // ⑤ 末尾会话列表广播一次（成员全部不可用的会话变只读，界面要重读）
    expect(listChangedCount()).toBe(1);

    // ⑥ 不放行：notifyExecutor 恰好一次，且那一次来自「在跑任务转 paused」的既有联动
    //（pauseRunningTasksForAgent 真的暂停了任务才触发调度重评估，runtime-registry），不是放行——
    // 来源用调用次序钉住：它发生在「挂起完成」日志之前（挂起这一步的内部）；收尾若对两个方向都
    // 放行，会多出一次、且落在挂起完成之后
    expect(notifySpy).toHaveBeenCalledTimes(1);
    const doneLogIdx = vi.mocked(logger.info).mock.calls.findIndex(([msg]) => msg === SUSPEND_DONE_LOG);
    expect(doneLogIdx).toBeGreaterThanOrEqual(0);
    expect(notifySpy.mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(logger.info).mock.invocationCallOrder[doneLogIdx]!,
    );
  });

  // 整分支评审修复波（Task 9 评审的点名校验）：停用方向不放行。主用例里在跑任务转 paused 会经既有
  // 联动调一次 notifyExecutor，分不出「放行」——这里让插件智能体成员有在册运行时、名下没有在跑任务：
  // 挂起之后 notifyExecutor 零调用（把收尾改成两个方向都放行 → 红）
  it('停用方向不放行：插件智能体成员有在册运行时、名下没有在跑任务 → 挂起之后 notifyExecutor 零调用', async () => {
    const pg = await startRuntime(AV.instOn, AV.pluginDef, WS);
    pluginKeys = [pg.key];

    setPluginEnabled(AV.pluginId, WS, false);
    await rebuildWorkspaceRuntimes(AV.pluginId, WS, { pluginAgents: 'suspend' });

    expect(agentRunners.has(pg.key)).toBe(false); // 挂起确实发生了
    expect(lastRunningOf(AV.instOn)).toBe(1);
    expect(notifySpy).not.toHaveBeenCalled();
    expect(listChangedCount()).toBe(1);
  });

  it('挂起失败的成员（不可用却仍在册）不被重配置循环触达：留一条挂起失败的 warn，不叠「下一轮自愈」的重配置 warn；失效池、普通成员重配置与广播照常', async () => {
    seedMember(INST_CUST, WS, AV.customDef);
    const pg = await startRuntime(AV.instOn, AV.pluginDef, WS);
    const cust = await startRuntime(INST_CUST, AV.customDef, WS);
    pluginKeys = [pg.key];
    const custRunnerBefore = agentRunners.get(cust.key);
    // 进程边界故障注入：runner.destroy 抛错 → 该成员的挂起落不了地（运行时留在册上）
    vi.spyOn(agentRunners.get(pg.key)!, 'destroy').mockImplementation(() => {
      throw new Error('模拟：销毁失败');
    });

    setPluginEnabled(AV.pluginId, WS, false);
    mark();
    await rebuildWorkspaceRuntimes(AV.pluginId, WS, { invalidateMcpNames: [PLUGIN_MCP], pluginAgents: 'suspend' });
    spawnSeen = null;

    // 失败如实留痕（带 pluginId / instanceId / error），不静默吞
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      SUSPEND_FAIL_LOG,
      expect.objectContaining({ pluginId: AV.pluginId, instanceId: AV.instOn, error: '模拟：销毁失败' }),
    );
    // 重配置循环不触达不可用的成员——没有任何重配置 warn 落在它身上
    //（去掉过滤时它会被送进重配置、被拉起总闸拒绝，叠出一条「下一轮自愈」）
    expect(warnsFor(AV.instOn).filter(([msg]) => msg.includes('重配置'))).toEqual([]);

    // 失败不阻断其余步骤：失效池照常、普通成员照常重配置、广播一次
    expect(vi.mocked(stopMcp)).toHaveBeenCalledWith(WS, PLUGIN_MCP);
    expect(agentRunners.get(cust.key)).toBe(custRunnerBefore);
    expect(spawnedSince()).toContain(INST_CUST);
    expect(listChangedCount()).toBe(1);

    // 如实呈现：销毁失败的运行时仍在册（注入的故障所致，不是本函数的承诺面）；在线意图不动
    expect(agentRunners.has(pg.key)).toBe(true);
    expect(lastRunningOf(AV.instOn)).toBe(1);
  });

  it('工作空间里没有该插件的智能体成员：阶段零空转——普通成员照常重配置，会话列表广播一次', async () => {
    seedWorkspaces(['ws-plain']);
    seedMember('inst-plain', 'ws-plain', AV.customDef);
    const plain = await startRuntime('inst-plain', AV.customDef, 'ws-plain');
    const runnerBefore = agentRunners.get(plain.key);
    disablePluginIn('ws-plain');

    mark();
    await rebuildWorkspaceRuntimes(AV.pluginId, 'ws-plain', { pluginAgents: 'suspend' });
    spawnSeen = null;

    expect(agentRunners.get(plain.key)).toBe(runnerBefore);
    expect(lastRunningOf('inst-plain')).toBe(1);
    expect(spawnedSince()).toEqual(['inst-plain']);
    expect(vi.mocked(stopMcp)).not.toHaveBeenCalled(); // 没传失效名单就不失效
    expect(listChangedCount()).toBe(1);
  });
});

describe('启用方向：rebuildWorkspaceRuntimes({ pluginAgents: "release" }) 与 releasePluginAgents', () => {
  // 整分支评审修复波（Task 9 评审的点名校验）：这条原先在「插件智能体成员既无运行时也无在跑任务」的
  // 状态下断言——把阶段零改成 suspend / release 都执行，用例照样绿，方向互斥没有被咬住。启用方向
  // 也会落在「插件智能体成员带着在册运行时与在跑任务」的时刻（已启用的插件再走一次启用——启停 /
  // 镜像启停同步；安装链在成员运行期间放行），所以先让 inst-off 真跑起来、名下有一条在跑任务。
  it('release：notifyExecutor 与会话列表广播各一次（放行原地等待的看板任务）；在线成员照常重配置、不失效池；正在跑的插件智能体成员不被挂起', async () => {
    // ws-off：夹具里插件停用。先启用插件、让 inst-off（插件自带的智能体）注册得上并真跑起来
    setPluginEnabled(AV.pluginId, AV.wsOff, true);
    const pg = await startRuntime(AV.instOff, AV.pluginDef, AV.wsOff);
    const pgRunnerBefore = agentRunners.get(pg.key);
    const pgPoolBefore = agentWarmPools.get(pg.key);
    const taskId = seedInProgressTask('T-release-keeps-running', AV.instOff, AV.wsOff);
    const cust = await startRuntime(AV.instCust, AV.customDef, AV.wsOff);
    const runnerBefore = agentRunners.get(cust.key);
    vi.mocked(logger.info).mockClear(); // 只看启用这一步的日志

    mark();
    await rebuildWorkspaceRuntimes(AV.pluginId, AV.wsOff, { pluginAgents: 'release' });
    spawnSeen = null;

    // 没被挂起（阶段零只属停用方向）：运行时仍在册——runner / pool 是原对象、作用域还在；
    // 在跑任务仍是 in_progress（没转 paused）；在线意图不动；没有挂起完成的日志
    expect(agentRunners.get(pg.key)).toBe(pgRunnerBefore);
    expect(agentWarmPools.get(pg.key)).toBe(pgPoolBefore);
    expect(liveScopesOfMember(AV.instOff)).toEqual([baseScope(AV.instOff)]);
    expect(getTask(taskId)).toMatchObject({ status: 'in_progress' });
    expect(lastRunningOf(AV.instOff)).toBe(1);
    expect(vi.mocked(logger.info)).not.toHaveBeenCalledWith(SUSPEND_DONE_LOG, expect.anything());

    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(listChangedCount()).toBe(1);
    // 启用方向不失效池（无旧连接可断）
    expect(vi.mocked(stopMcp)).not.toHaveBeenCalled();
    // 在线成员照常重配置（立即拿到新插件工具 / MCP）：runner 是原对象，新代际已孵出——
    // 普通成员与（此刻可用的）插件智能体成员一样
    expect(agentRunners.get(cust.key)).toBe(runnerBefore);
    expect(spawnedSince()).toEqual(expect.arrayContaining([AV.instCust, AV.instOff]));
  });

  it('releasePluginAgents：notifyExecutor 与会话列表广播各一次——一次调用只广播一次', () => {
    releasePluginAgents(AV.pluginId, WS);

    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(listChangedCount()).toBe(1);
  });

  it('启用的第三个写入点：安装 / 重装同一个插件（installPluginDevDir → activateDeclarativeComponents）→ 插件启用后放行等待任务并广播，不等 30 秒兜底扫描', () => {
    // ws-off 里插件停用：等待中的任务停在 assigned（执行器原地等待，Task 7）
    expect(isPluginEnabled(AV.pluginId, AV.wsOff)).toBe(false);
    const dir = mkDevPlugin(AV.pluginId);

    installPluginDevDir(dir, '2.1.0', AV.wsOff);

    expect(isPluginEnabled(AV.pluginId, AV.wsOff)).toBe(true);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(listChangedCount()).toBe(1);

    // 重装：插件此前又被停用（成员行还在、等待中的任务要立即放行）→ 再启用一次，再放行 + 广播一次
    setPluginEnabled(AV.pluginId, AV.wsOff, false);
    installPluginDevDir(dir, '2.1.0', AV.wsOff);

    expect(isPluginEnabled(AV.pluginId, AV.wsOff)).toBe(true);
    expect(notifySpy).toHaveBeenCalledTimes(2);
    expect(listChangedCount()).toBe(2);
  });
});

describe('不传 pluginAgents（重载路径）：不挂起、不放行、不广播', () => {
  it('在线的可用成员——插件智能体成员与普通成员一样——只是池内重配置；失效池照旧', async () => {
    // 插件在该工作空间启用（重载路径只遍历启用了该插件的工作空间）
    const pg = await startRuntime(AV.instOn, AV.pluginDef, WS);
    seedMember(INST_CUST, WS, AV.customDef);
    const cust = await startRuntime(INST_CUST, AV.customDef, WS);
    pluginKeys = [pg.key];
    const pgRunnerBefore = agentRunners.get(pg.key);
    const custRunnerBefore = agentRunners.get(cust.key);

    mark();
    await rebuildWorkspaceRuntimes(AV.pluginId, WS, { invalidateMcpNames: [PLUGIN_MCP] });
    spawnSeen = null;

    // 不挂起：运行时原样在册（runner 是原对象、子进程没被销毁销掉）——插件智能体成员与普通成员一样
    expect(agentRunners.get(pg.key)).toBe(pgRunnerBefore);
    expect(agentWarmPools.has(pg.key)).toBe(true);
    expect(agentRunners.get(cust.key)).toBe(custRunnerBefore);
    expect(lastRunningOf(AV.instOn)).toBe(1);
    // 不放行、不广播
    expect(notifySpy).not.toHaveBeenCalled();
    expect(listChangedCount()).toBe(0);
    // 既有行为照旧：失效池 + 在线成员池内重配置（插件智能体成员与普通成员都换到新代际）
    expect(vi.mocked(stopMcp)).toHaveBeenCalledWith(WS, PLUGIN_MCP);
    expect(spawnedSince()).toEqual(expect.arrayContaining([AV.instOn, INST_CUST]));
    expect(warnsFor(AV.instOn)).toEqual([]);
    expect(warnsFor(INST_CUST)).toEqual([]);
  });
});

describe('重载别的插件：不可用的成员不进重配置循环', () => {
  /** 被重载的插件 pp（P）与被停用的插件 pg（Q）共处的工作空间 */
  const WS_PQ = 'ws-pq';
  /** Q（pg）自带的智能体成员，在线 */
  const INST_Q = 'inst-q';
  /** 同工作空间的普通成员，对照面 */
  const INST_PQ_CUST = 'inst-pq-cust';

  /** 世界：ws-pq 里 P（pp，dev 源）与 Q（pg）都启用；Q 的成员与普通成员各有一个在线运行时。
   *  返回 Q 成员的运行时句柄 */
  async function setupPqWorld(): Promise<RuntimeHandle> {
    seedWorkspaces([WS_PQ]);
    seedMember(INST_Q, WS_PQ, AV.pluginDef);
    seedMember(INST_PQ_CUST, WS_PQ, AV.customDef);
    setPluginEnabled(AV.pluginId, WS_PQ, true); // pg 先启用，inst-q 才注册得上
    const q = await startRuntime(INST_Q, AV.pluginDef, WS_PQ);
    await startRuntime(INST_PQ_CUST, AV.customDef, WS_PQ);
    const dir = mkDevPlugin('pp');
    const rec: PluginRecord = {
      id: 'pp',
      version: '1.0.0',
      manifestJson: fs.readFileSync(path.join(dir, 'momo-plugin.json'), 'utf-8'),
      state: 'active',
      source: 'dev',
      sourcePath: dir,
      installedAt: 'x',
    };
    upsertPlugin(rec);
    setPluginEnabled('pp', WS_PQ, true);
    return q;
  }

  it('对照：Q 的成员已被挂起（没有在册运行时）→ 重载 P 本来就不产生 warn（与过滤无关）；last_running 不变', async () => {
    await setupPqWorld();
    // Q 在这个工作空间停用——真实生效链：inst-q 被挂起（运行时销毁、在线意图不动）
    setPluginEnabled(AV.pluginId, WS_PQ, false);
    await rebuildWorkspaceRuntimes(AV.pluginId, WS_PQ, { pluginAgents: 'suspend' });
    expect(agentRunners.size).toBe(1); // 只剩普通成员
    vi.mocked(logger.warn).mockClear(); // 只看重载这一步
    mark();

    await reloadPlugin('pp');

    // 没有在册运行时的成员，重配置对它是空操作（到不了 buildMemberRuntimeOpts）——不产生任何
    // warn；这条对照说明过滤在稳态下没有可观测差别，它起作用的是下面那条的状态
    expect(warnsFor(INST_Q)).toEqual([]);
    expect(lastRunningOf(INST_Q)).toBe(1);
    expect(spawnedSince()).toContain(INST_PQ_CUST);
  });

  it('Q 的成员不可用却仍在册（挂起没落地）→ 重载 P 不把它送进重配置：不叠归因到本次重载的 warn；last_running 不变、运行时不动', async () => {
    const q = await setupPqWorld();
    // Q 停用时 inst-q 的挂起落不了地（进程边界故障注入：runner.destroy 抛错）——运行时留在册上
    vi.spyOn(agentRunners.get(q.key)!, 'destroy').mockImplementation(() => {
      throw new Error('模拟：销毁失败');
    });
    setPluginEnabled(AV.pluginId, WS_PQ, false);
    await rebuildWorkspaceRuntimes(AV.pluginId, WS_PQ, { pluginAgents: 'suspend' });
    expect(agentRunners.has(q.key)).toBe(true);
    expect(lastRunningOf(INST_Q)).toBe(1);
    vi.mocked(logger.warn).mockClear(); // 清掉停用那一步的留痕——只看重载这一步
    mark();

    await reloadPlugin('pp');

    // 不把 Q 的成员送进重配置：没有任何 warn 落在它身上
    //（过滤只在停用方向生效时：它会被送进去、被拉起总闸拒绝，叠一条「插件变更后的重配置…
    //  失败（旧代际继续服务，下一轮自愈）」——pluginId 记的是 pp，归因到这次重载）
    expect(warnsFor(INST_Q)).toEqual([]);
    // 在线意图不变；运行时没被这次重载动过（重载路径不挂起）
    expect(lastRunningOf(INST_Q)).toBe(1);
    expect(agentRunners.has(q.key)).toBe(true);
    expect(q.kill.mock.calls.length).toBe(0);
    // 同工作空间的普通成员照常重配置
    expect(spawnedSince()).toContain(INST_PQ_CUST);
  });
});

describe('边界：工作空间不存在', () => {
  it('两个方向都直接返回——不挂起、不失效、不重配置、不广播、不放行', async () => {
    const pg = await startRuntime(AV.instOn, AV.pluginDef, WS);
    pluginKeys = [pg.key];
    const runnerBefore = agentRunners.get(pg.key);

    mark();
    await rebuildWorkspaceRuntimes(AV.pluginId, 'ws-does-not-exist', {
      invalidateMcpNames: [PLUGIN_MCP],
      pluginAgents: 'suspend',
    });
    await rebuildWorkspaceRuntimes(AV.pluginId, 'ws-does-not-exist', { pluginAgents: 'release' });
    spawnSeen = null;

    expect(agentRunners.get(pg.key)).toBe(runnerBefore);
    expect(lastRunningOf(AV.instOn)).toBe(1);
    expect(vi.mocked(stopMcp)).not.toHaveBeenCalled();
    expect(spawnedSince()).toEqual([]);
    expect(listChangedCount()).toBe(0);
    expect(notifySpy).not.toHaveBeenCalled();
  });
});
