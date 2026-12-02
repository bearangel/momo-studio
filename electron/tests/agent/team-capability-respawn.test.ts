// electron/tests/agent/team-capability-respawn.test.ts
//
// 团队能力生效路径回归锁（2026-12-01 团队作用域设计 §6.3 / §4.6；T7 + 评审修复轮）：
//   1. requestRespawnForTeamScopes 两态（裁定 2）：空闲活作用域立即换芯（零登记）；
//      有活跃回合的登记进队列、旧 runner 不变，且只挂该作用域**自己的**归零边沿
//     （裁定 1——别的边沿不排干）；别队与基础作用域零波及（D8：只认注册表活作用域）
//   2. team:delete 先停该队活作用域再删行（D3）——作用域消失、挂团会话任务转
//      paused、在途链落定、sessions.team_id 置 NULL（FK SET NULL）、team_capabilities
//      行清空（FK CASCADE）、基础作用域不受影响
//   3. team:addCapability / removeCapability 写成功即换芯（handler await 到完成）；
//      能力不合法（未安装技能）被拒时零动作
//
// IPC 测试方式（ipc-stop-start 同款约定）：mock electron.ipcMain.handle 捕获真实
// 注册的 handler，测试直接调用捕获的回调——测的是生产 handler 而非逻辑副本。
// 替身边界只有 spawn 层（spawnForAgent → 假 child）与 RouterService lazy 启动
//（ensureRouterService → no-op）——注册表 / drain / 校验逻辑全真；已安装技能
// 清单（listInstalled）替身到最小集合，让能力合法性校验可判真假两路。
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { ipcHandlers, mockSend } = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  mockSend: vi.fn<(channel: string, payload?: unknown) => void>(),
}));

// mock electron：捕获 ipcMain.handle 注册的 handler 供测试直接调用
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    },
  },
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
  },
}));

// mock logger（避免 side effects）
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// mock runtime-status（isAgentRunning 走 vi.fn，避免真实 DB 读）
vi.mock('../../src/main/agent/runtime-status', () => ({
  isAgentRunning: vi.fn(() => false),
}));

// 已安装技能替身：只装了 skill-a（未安装名走拒绝分支）
vi.mock('../../src/main/skill/zip-uploader', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    listInstalled: vi.fn(() => [
      { slug: 'skill-a', name: 'A', description: '', source: 'custom', installedAt: null },
    ]),
  };
});

// spawn 边界替身（case 1 的排干会经真实 ensureMemberRuntime 重建作用域——防真 spawn）
vi.mock('../../src/main/agent/runtime-spawner', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const makeFakeChild = (): {
    pid: number;
    connected: boolean;
    sent: unknown[];
    killCalls: number;
    on: (event: string, cb: (arg?: unknown) => void) => unknown;
    off: (event: string, cb: (arg?: unknown) => void) => unknown;
    once: (event: string, cb: (arg?: unknown) => void) => unknown;
    send: (msg: unknown) => boolean;
    kill: () => boolean;
    emit: (event: string, arg?: unknown) => void;
    listeners: (event: string) => Array<(arg?: unknown) => void>;
  } => {
    const listeners = new Map<string, Array<(arg?: unknown) => void>>();
    const child = {
      pid: 4321,
      connected: true,
      sent: [] as unknown[],
      killCalls: 0,
      on(event: string, cb: (arg?: unknown) => void) {
        const arr = listeners.get(event) ?? [];
        arr.push(cb);
        listeners.set(event, arr);
        return child;
      },
      off(event: string, cb: (arg?: unknown) => void) {
        listeners.set(
          event,
          (listeners.get(event) ?? []).filter((f) => f !== cb),
        );
        return child;
      },
      once(event: string, cb: (arg?: unknown) => void) {
        return child.on(event, cb);
      },
      send(msg: unknown) {
        child.sent.push(msg);
        return true;
      },
      kill() {
        child.killCalls += 1;
        return true;
      },
      emit(event: string, arg?: unknown) {
        for (const cb of [...(listeners.get(event) ?? [])]) cb(arg);
      },
      listeners(event: string) {
        return [...(listeners.get(event) ?? [])];
      },
    };
    return child;
  };
  return {
    ...actual,
    spawnForAgent: vi.fn(async (opts: { assignmentId: string }) => {
      if (spawnOverrides.hang) await spawnOverrides.hang;
      return {
        child: makeFakeChild(),
        assignmentId: opts.assignmentId,
        spawnedAt: Date.now(),
      };
    }),
  };
});

// RouterService lazy 启动替身（避免重建路径挂真 RouterService 计时器）
vi.mock('../../src/main/agent/router-bootstrap', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, ensureRouterService: vi.fn(async () => undefined) };
});

// start-chain 替身：缺省全透传真实现（换芯重建走真实链）；并发停止窗口用例
//（评审 I-4 / M-1）经 startChainOverrides.ensureMemberRuntime 把重建挂起在手控
// promise 上，构造「换芯循环进行中」的窗口。realEnsureMemberRuntime 由工厂注入
// 真实现引用——该用例闸门放开后透传真链（resolveApiKey 真 → buildSpawnOpts 真 →
// startAgentRuntime 真 → registerTaskDrivenRuntime 真登记），幽灵真的被建出来，
// 销毁分支的 last_running 回写才有区分度。本文件不 mock runtime-registry（单一
// 共享真实例），无 team-scope-regression 踩坑记录①的绑定漂移问题。
const { startChainOverrides, spawnOverrides } = vi.hoisted(() => ({
  startChainOverrides: {
    ensureMemberRuntime: null as null | ((instanceId: string, scope?: unknown) => Promise<void>),
    realEnsureMemberRuntime: null as null | (
      (instanceId: string, scope?: RuntimeScope) => Promise<void>
    ),
  },
  // spawn 挂起缝：置位时 spawnForAgent 挂起直到该 promise resolve——同键换芯重叠
  // 用例（修复轮 Important ①）把 R1 挂死在 warm（register 之后），R2 才看得见键
  spawnOverrides: {
    hang: null as null | Promise<void>,
  },
}));
vi.mock('../../src/main/agent/start-chain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/start-chain')>();
  startChainOverrides.realEnsureMemberRuntime = actual.ensureMemberRuntime;
  return {
    ...actual,
    ensureMemberRuntime: async (instanceId: string, scope?: unknown) => {
      if (startChainOverrides.ensureMemberRuntime) {
        return startChainOverrides.ensureMemberRuntime(instanceId, scope);
      }
      return actual.ensureMemberRuntime(instanceId, scope as never);
    },
  };
});

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { insertTaskWithRelations } from '../../src/main/task/relations';
import { updateTask, getTask } from '../../src/main/storage/tasks/repo';
import { createTeam } from '../../src/main/agent/team';
import { addTeamCapability } from '../../src/main/agent/team-capabilities';
import {
  createTaskDrivenRuntime,
  requestRespawnForTeamScopes,
  stopAgentRuntime,
  __pendingScopeRespawnForTest,
  __drainRespawnQueueForTest,
  __clearRuntimeRegistryForTest,
  agentRunners,
  agentWarmPools,
} from '../../src/main/agent/runtime-registry';
import { baseScope, runtimeKey, type RuntimeScope } from '../../src/main/agent/runtime-scope';
import { spawnForAgent } from '../../src/main/agent/runtime-spawner';
import { RouterService, setAgentStopHandler } from '../../src/main/agent/router-service';
import { logger } from '../../src/main/logger';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { ledgerInsertDispatch } from '../../src/main/agent/dispatch-task-ledger';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';

// 注册一次即可；测试用例从 ipcHandlers Map 取回调
let registerAgentHandlers: () => void;

const tmpRoot = path.join(os.tmpdir(), `ap-team-cap-respawn-${Date.now()}-${process.pid}`);
const memStore = new Map<string, string>();
const memKeychain: KeychainImpl = {
  async setSecret(k, v) {
    memStore.set(k, v);
  },
  async getSecret(k) {
    return memStore.get(k) ?? null;
  },
  async deleteSecret(k) {
    memStore.delete(k);
  },
};

const WS = 'ws-tc';
const PROVIDER = 'prov-tc';
const INST = 'inst-tc';
const INST_PEER = 'inst-peer-tc';
let TEAM_A = '';
let TEAM_B = '';

function seedDb(): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, 'WS', '/tmp/ws-tc', '@o')`,
  ).run(WS);
  db.prepare(
    `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default)
     VALUES (?, 'P', 'https://api.test', 'provider.prov-tc.api_key', 'm', 0)`,
  ).run(PROVIDER);
  for (const inst of [INST, INST_PEER]) {
    db.prepare(
      `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, model_provider_id)
       VALUES (?, ?, ?, '1', 'p', 'm', ?)`,
    ).run(inst, inst, inst, PROVIDER);
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, ?, ?, ?)`,
    ).run(inst, WS, inst, `agent-${inst}`);
  }
  TEAM_A = createTeam(WS, '甲队', '⛰️', [INST, INST_PEER], INST).id;
  TEAM_B = createTeam(WS, '乙队', '🌊', [INST, INST_PEER], INST).id;
  // case 1 的排干走真实 ensureMemberRuntime → resolveApiKey：供应商 key 供值
  void memStore.set(`provider.${PROVIDER}.api_key`, 'k');
}

function optsFor(): AgentRuntimeOpts {
  return {
    instanceId: INST,
    workspaceId: WS,
    workspaceDir: '/tmp/ws-tc',
    agentAssignmentId: INST,
    agentUserId: 'agent-inst-tc',
    systemPrompt: '',
    modelName: 'm',
    llmApiKey: 'k',
  };
}

/** 为 INST 建三个作用域：基础 + 甲队 + 乙队 */
function seedThreeScopes(): { baseKey: string; teamAKey: string; teamBKey: string } {
  createTaskDrivenRuntime(optsFor(), baseScope(INST));
  createTaskDrivenRuntime(optsFor(), { instanceId: INST, teamId: TEAM_A });
  createTaskDrivenRuntime(optsFor(), { instanceId: INST, teamId: TEAM_B });
  return {
    baseKey: baseScope(INST).instanceId,
    teamAKey: runtimeKey({ instanceId: INST, teamId: TEAM_A }),
    teamBKey: runtimeKey({ instanceId: INST, teamId: TEAM_B }),
  };
}

function teamCapabilityCount(teamId: string): number {
  const row = getDb()
    .prepare('SELECT COUNT(*) AS n FROM team_capabilities WHERE team_id = ?')
    .get(teamId) as { n: number };
  return Number(row.n);
}

/** 读成员 last_running 电平（并发停止窗口用例的可观测面——成员级停止翻 0） */
function lastRunningOf(instanceId: string): number {
  const row = getDb()
    .prepare('SELECT last_running FROM workspace_agent_members WHERE instance_id = ?')
    .get(instanceId) as { last_running: number } | undefined;
  return Number(row?.last_running ?? -1);
}

beforeAll(async () => {
  // 动态 import：vi.mock 提升在静态 import 之前生效
  const mod = await import('../../src/main/agent/ipc.handlers');
  registerAgentHandlers = mod.registerAgentHandlers;
});

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  seedDb();
  ipcHandlers.clear();
  startChainOverrides.ensureMemberRuntime = null;
  __clearRuntimeRegistryForTest();
  __resetDispatchRegistryForTest();
  registerAgentHandlers();
});

afterEach(() => {
  startChainOverrides.ensureMemberRuntime = null;
  spawnOverrides.hang = null;
  setAgentStopHandler(null); // 用例内绑定必须在收尾解绑（模块级单例跨用例共享）
  __clearRuntimeRegistryForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  memStore.clear();
  delete process.env.AP_USER_DATA_DIR;
});

describe('团队能力生效路径（T7 评审修复轮）', () => {
  it('(a) 空闲活作用域：requestRespawnForTeamScopes 立即换芯（旧 runner !== 新 runner）、零登记；别队与基础不动', async () => {
    const { baseKey, teamAKey, teamBKey } = seedThreeScopes();
    const baseRunnerBefore = agentRunners.get(baseKey);
    const teamBRunnerBefore = agentRunners.get(teamBKey);
    const teamARunnerBefore = agentRunners.get(teamAKey);

    await requestRespawnForTeamScopes(TEAM_A);

    const teamARunnerAfter = agentRunners.get(teamAKey);
    expect(teamARunnerAfter).toBeDefined();
    expect(teamARunnerAfter).not.toBe(teamARunnerBefore); // 空闲作用域立即重建（裁定 2）
    expect(agentRunners.get(teamBKey)).toBe(teamBRunnerBefore); // 别队作用域不动
    expect(agentRunners.get(baseKey)).toBe(baseRunnerBefore); // 基础作用域不动
    expect(__pendingScopeRespawnForTest()).toEqual([]); // 空闲换芯零登记
  });

  it('(b) 有活跃回合的作用域：登记进队列、旧 runner 不变；别的边沿不排干，自己的归零边沿才换芯', async () => {
    const { baseKey, teamAKey, teamBKey } = seedThreeScopes();
    const baseRunnerBefore = agentRunners.get(baseKey);
    const teamBRunnerBefore = agentRunners.get(teamBKey);
    const teamARunnerBefore = agentRunners.get(teamAKey);
    // 占住甲队作用域的活跃表（真实 executeTask + 假 child——回合在跑，busy=true）
    await agentRunners.get(teamAKey)!.executeTask({
      taskId: null,
      executionSessionId: 'sess-busy',
      body: '占位回合',
      streamSessionId: 'ss-busy-cap',
    });
    expect(agentRunners.get(teamAKey)!.busy).toBe(true);

    await requestRespawnForTeamScopes(TEAM_A);

    // 绝不 mid-turn 杀回合：旧 runner 对象不变，条目进队列；别队 / 基础零波及
    expect(agentRunners.get(teamAKey)).toBe(teamARunnerBefore);
    expect(__pendingScopeRespawnForTest()).toContain(teamAKey);
    expect(__pendingScopeRespawnForTest()).not.toContain(teamBKey);
    expect(__pendingScopeRespawnForTest()).not.toContain(baseKey);
    expect(agentRunners.get(teamBKey)).toBe(teamBRunnerBefore);
    expect(agentRunners.get(baseKey)).toBe(baseRunnerBefore);

    // 基础边沿不排干团队作用域条目（评审 Important 1）；自己的边沿才重建
    await __drainRespawnQueueForTest(INST); // scope 缺省 = 基础作用域
    expect(agentRunners.get(teamAKey)).toBe(teamARunnerBefore);
    expect(__pendingScopeRespawnForTest()).toContain(teamAKey);
    await __drainRespawnQueueForTest(INST, { instanceId: INST, teamId: TEAM_A });
    expect(agentRunners.get(teamAKey)).not.toBe(teamARunnerBefore);
    expect(__pendingScopeRespawnForTest()).toEqual([]);
  });

  it('team:delete：先停后删——挂团会话任务转 paused、在途链落定、作用域消失、team_id 置 NULL、能力行清空、基础作用域不受影响', async () => {
    const { baseKey, teamAKey } = seedThreeScopes();
    const sess = insertSession({ workspaceId: WS, title: '甲队会话', sessionType: 'collab', teamId: TEAM_A });
    addTeamCapability(TEAM_A, 'skill', 'skill-a');
    expect(teamCapabilityCount(TEAM_A)).toBe(1);

    // 「先停后删」次序回归锁（评审 Important 3）：挂团会话的 in_progress 任务 +
    // 该会话的在途链。若 handler 改成先删后停，FK 已把 team_id 置 NULL——任务
    // 暂停（teamFilter=teamId）零命中、链止损（teamIdForSession ≠ teamId）零命中，
    // 任务永远卡 in_progress、链 233 秒后被 sweepDead 误判心跳超时。本用例红 = 次序回归。
    const task = insertTaskWithRelations(
      { workspaceId: WS, title: 'T-del-order', creatorUserId: '@o', assigneeAgentId: INST },
      {},
    );
    updateTask(task.id, { status: 'in_progress', executionSessionId: sess.id });
    const chainId = 'T-del-chain';
    ledgerInsertDispatch({
      taskId: chainId,
      body: '解散前在途链',
      pmAssignmentId: INST_PEER,
      subAssignmentId: INST,
      sessionId: sess.id,
    });
    dispatchRegistry.register({
      taskId: chainId,
      pmAssignmentId: INST_PEER,
      subAssignmentId: INST,
      sessionId: sess.id,
      isFollowupRound: true,
    });

    // 链落定经 notifyAgentStopped → agentStopHandler：生产由 bootstrap 绑定
    // settleChainsOnAgentStop；本文件替身了 ensureRouterService，按生产形状绑定真实方法
    const svc = new RouterService({ runners: new Map() });
    setAgentStopHandler((instanceId, trigger, teamFilter) =>
      svc.settleChainsOnAgentStop(instanceId, trigger, teamFilter),
    );

    const handler = ipcHandlers.get('team:delete');
    expect(handler).toBeDefined();
    const res = await handler!(null, TEAM_A);
    expect(res).toEqual({ ok: true });

    // 先停（作用域级）的后半程全部发生：任务按 teamFilter 转 paused、链落定
    expect(getTask(task.id)!.status).toBe('paused');
    expect(dispatchRegistry.get(chainId)?.status).toBe('done');
    // 该队活作用域消失（先停后删——D3）
    expect(agentRunners.has(teamAKey)).toBe(false);
    expect(agentWarmPools.has(teamAKey)).toBe(false);
    // 基础作用域不受影响
    expect(agentRunners.has(baseKey)).toBe(true);
    expect(agentWarmPools.has(baseKey)).toBe(true);
    // 会话保留、回落基础作用域（FK ON DELETE SET NULL）
    const row = getDb().prepare('SELECT team_id FROM sessions WHERE id = ?').get(sess.id) as {
      team_id: string | null;
    };
    expect(row.team_id).toBeNull();
    // 能力清单随团队级联清空（FK ON DELETE CASCADE）
    expect(teamCapabilityCount(TEAM_A)).toBe(0);
    // 团队行已删
    expect(getDb().prepare('SELECT 1 FROM teams WHERE id = ?').get(TEAM_A)).toBeUndefined();
  });

  it('team:addCapability / removeCapability：DB 写成功即返回、换芯后台完成（I-3）；不合法被拒时零动作', async () => {
    const { teamAKey } = seedThreeScopes();
    const teamARunnerBefore = agentRunners.get(teamAKey);
    const addHandler = ipcHandlers.get('team:addCapability');
    const removeHandler = ipcHandlers.get('team:removeCapability');
    expect(addHandler).toBeDefined();
    expect(removeHandler).toBeDefined();

    // 不合法（未安装技能）→ 拒绝且零副作用（runner 不动、零登记——换芯未启动）
    await expect(addHandler!(null, TEAM_A, 'skill', 'skill-nope')).rejects.toThrow(/技能未安装/);
    expect(agentRunners.get(teamAKey)).toBe(teamARunnerBefore);
    expect(__pendingScopeRespawnForTest()).toEqual([]);

    // 写成功：handler 立即返回（不阻塞在真实重启上——I-3 / 台账 T8-(b)），
    // 换芯在后台完成：vi.waitFor 轮询等待重建
    const addRes = await addHandler!(null, TEAM_A, 'skill', 'skill-a');
    expect(addRes).toEqual({ ok: true });
    await vi.waitFor(
      () => {
        expect(agentRunners.get(teamAKey)).toBeDefined();
        expect(agentRunners.get(teamAKey)).not.toBe(teamARunnerBefore);
      },
      { timeout: 5000 },
    );
    expect(__pendingScopeRespawnForTest()).toEqual([]);
  });

  it('removeCapability 换芯有区分度（T7 minor）：add 残留排干后，忙作用域的 remove 登记进队列等自己的归零边沿', async () => {
    const { teamAKey } = seedThreeScopes();
    const addHandler = ipcHandlers.get('team:addCapability');
    const removeHandler = ipcHandlers.get('team:removeCapability');

    // add：后台换芯重建（等待完成——add 与 remove 之间先排干）
    await addHandler!(null, TEAM_A, 'skill', 'skill-a');
    await vi.waitFor(() => expect(agentRunners.get(teamAKey)).toBeDefined(), { timeout: 5000 });
    const runnerAfterAdd = agentRunners.get(teamAKey)!;
    expect(__pendingScopeRespawnForTest()).toEqual([]); // add 换芯已完成、零残留

    // remove 前：占住作用域活跃表（真实 executeTask + 假 child——回合在跑）
    await runnerAfterAdd.executeTask({
      taskId: null,
      executionSessionId: 'sess-busy-remove',
      body: '占位回合',
      streamSessionId: 'ss-busy-remove',
    });
    expect(runnerAfterAdd.busy).toBe(true);

    // remove：DB 写成功即返回；忙作用域的换芯登记进队列（不立即重建）
    const removeRes = await removeHandler!(null, TEAM_A, 'skill', 'skill-a');
    expect(removeRes).toEqual({ ok: true });
    await vi.waitFor(() => expect(__pendingScopeRespawnForTest()).toContain(teamAKey), {
      timeout: 5000,
    });
    // 绝不 mid-turn 杀回合
    expect(agentRunners.get(teamAKey)).toBe(runnerAfterAdd);

    // 自己的归零边沿排干 → 重建（生效与失效同通道的完整闭环）
    await __drainRespawnQueueForTest(INST, { instanceId: INST, teamId: TEAM_A });
    expect(agentRunners.get(teamAKey)).not.toBe(runnerAfterAdd);
    expect(__pendingScopeRespawnForTest()).toEqual([]);
  });

  it('并发停止窗口（评审 I-4 / M-1）：换芯重建挂起期间成员被停 → 恢复后幽灵建出即销毁、last_running 回写 0', async () => {
    const { teamAKey } = seedThreeScopes();
    let releaseRespawn!: () => void;
    const respawnGate = new Promise<void>((resolve) => {
      releaseRespawn = resolve;
    });
    let ensureCalls = 0;
    // 闸门挂在真链入口：挂起期间成员被停（成员级停止写 0 + 留停止记录）；放开后
    // 透传真链——resolveApiKey 真 → buildSpawnOpts 真 → startAgentRuntime 真 →
    // registerTaskDrivenRuntime 真登记（last_running 写 1）。幽灵真的被建出来，
    // 「销毁 + 回写」两个分支才有区分度（替身只到闸门为止的旧写法删掉生产代码
    // 的销毁/回写也绿——评审残留 ②）
    startChainOverrides.ensureMemberRuntime = async (instanceId, scope) => {
      ensureCalls += 1;
      await respawnGate;
      await startChainOverrides.realEnsureMemberRuntime!(
        instanceId,
        scope as RuntimeScope | undefined,
      );
    };

    // addCapability：DB 写成功即返回，后台换芯停在重建半程（挂起在手控 promise 上）
    await ipcHandlers.get('team:addCapability')!(null, TEAM_A, 'skill', 'skill-a');
    await vi.waitFor(() => expect(ensureCalls).toBe(1), { timeout: 5000 });

    // 挂起窗口内用户停止成员：停止代际前进 + last_running 写 0
    await stopAgentRuntime({ kind: 'member', instanceId: INST }, { by: 'user', cause: '用户停止' });
    expect(lastRunningOf(INST)).toBe(0);

    // 幽灵探针预备：清空 spawn 记录——放开后真链必经 warm → spawnForAgent（假 child）
    vi.mocked(spawnForAgent).mockClear();

    // 释放挂起：换芯恢复 → 真链重建幽灵（register 写 1）→ 返回后代际复核命中 →
    // 销毁刚拉起的作用域（warn 留痕）+ 换芯窗口内成员级停止的回写判定
    releaseRespawn();
    await vi.waitFor(
      () => {
        expect(logger.warn).toHaveBeenCalledWith(
          '换芯重新拉起期间发生停止，销毁刚拉起的作用域',
          expect.objectContaining({ instanceId: INST }),
        );
      },
      { timeout: 5000 },
    );

    // (a) 幽灵拉起防线：作用域不被重新拉起；换芯窗口内的成员级停止 → 回写后
    // 成员在线态保持停止（幽灵登记写的 1 被回写翻 0——回写缺失则字段停在 1）
    expect(agentRunners.has(teamAKey)).toBe(false);
    expect(agentWarmPools.has(teamAKey)).toBe(false);
    expect(lastRunningOf(INST)).toBe(0);

    // (b) 幽灵确实被建出来过：真链走到了 spawn 边界（registerTaskDrivenRuntime
    // 之后的 warm）——一次都没调说明没透传真链、用例空转
    expect(vi.mocked(spawnForAgent).mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('同键换芯重叠（修复轮 Important ①）：R1 挂在 warm、R2 进入重叠窗口，期间成员被停 → R1 出窗不得关闭 R2 的窗口，仍回写 last_running = 0', async () => {
    const { teamAKey } = seedThreeScopes();
    let releaseWarm!: () => void;
    const warmGate = new Promise<void>((resolve) => {
      releaseWarm = resolve;
    });
    let releaseEnsure!: () => void;
    const ensureGate = new Promise<void>((resolve) => {
      releaseEnsure = resolve;
    });
    let ensureCalls = 0;
    // 两次换芯共用 ensure 替身槽位，按调用次序分流：
    //   R1（第 1 次）→ 透传真链，挂死在 warm → spawnForAgent（register 已完成——
    //     键在册，R2 才看得见同键）；
    //   R2（第 2 次）→ 挂在 register 之前的 ensure 入口。
    startChainOverrides.ensureMemberRuntime = async (instanceId, scope) => {
      ensureCalls += 1;
      if (ensureCalls === 1) {
        await startChainOverrides.realEnsureMemberRuntime!(
          instanceId,
          scope as RuntimeScope | undefined,
        );
        return;
      }
      await ensureGate;
      await startChainOverrides.realEnsureMemberRuntime!(
        instanceId,
        scope as RuntimeScope | undefined,
      );
    };
    spawnOverrides.hang = warmGate;
    // 调用历史跨用例残留——本用例的 R1 到点判定先清零
    vi.mocked(spawnForAgent).mockClear();

    // R1 启动：等到真链走进 warm（spawnForAgent 已被调、键已登记）
    const p1 = requestRespawnForTeamScopes(TEAM_A);
    await vi.waitFor(() => expect(vi.mocked(spawnForAgent).mock.calls.length).toBeGreaterThanOrEqual(1), {
      timeout: 5000,
    });
    expect(agentRunners.has(teamAKey)).toBe(true); // R1 已登记（register 在 warm 之前）

    // R2 进入：看见已登记的键 → 立即换芯（自己的 scope stop 销毁 R1 刚登记的键；
    // 窗口重入 +1）
    const p2 = requestRespawnForTeamScopes(TEAM_A);
    await vi.waitFor(() => expect(ensureCalls).toBe(2), { timeout: 5000 });
    expect(agentRunners.has(teamAKey)).toBe(false); // R2 的 stop 已销毁、R2 尚未重建

    // R1 从 warm 醒来 → 代际复核命中（R2 的 stop 落在 R1 ensure await 期间）→
    // 幽灵路径 return → finally 出窗。布尔窗在这里被摘掉（变异即红），引用计数
    // 只减到 1——R2 仍在窗口内
    spawnOverrides.hang = null;
    releaseWarm();
    await vi.waitFor(
      () => {
        expect(logger.warn).toHaveBeenCalledWith(
          '换芯重新拉起期间发生停止，销毁刚拉起的作用域',
          expect.objectContaining({ instanceId: INST, teamId: TEAM_A }),
        );
      },
      { timeout: 5000 },
    );
    await p1;

    // R2 挂起窗口内成员被停：写 0 + 留记录（epoch = 本次停止的代际）
    await stopAgentRuntime({ kind: 'member', instanceId: INST }, { by: 'user', cause: '用户停止' });
    expect(lastRunningOf(INST)).toBe(0);

    // 释放 R2：真链重建幽灵（register 写 1——窗口仍在册，停止记录不被作废）→
    // 返回后代际复核命中 → 销毁 + 按记录回写 0
    vi.mocked(spawnForAgent).mockClear();
    releaseEnsure();
    await p2;

    // 幽灵防线：R2 的幽灵被销毁、成员在线态回写为停止（布尔窗下 R2 的幽灵登记
    // 会误作废记录 → 无依据回写 → 字段停在 1，本断言红）
    expect(agentRunners.has(teamAKey)).toBe(false);
    expect(agentWarmPools.has(teamAKey)).toBe(false);
    expect(lastRunningOf(INST)).toBe(0);
    // R2 的幽灵确实被建出来过（真链走到 spawn 边界）
    expect(vi.mocked(spawnForAgent).mock.calls.length).toBeGreaterThanOrEqual(1);
  });
});
