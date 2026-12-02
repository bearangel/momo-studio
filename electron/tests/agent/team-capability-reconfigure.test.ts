// electron/tests/agent/team-capability-reconfigure.test.ts
//
// 团队能力生效路径回归锁（2026-12-02 池内换芯设计 §3.3；原 2026-12-01 归零边沿
// 换芯机制已整体删除——空闲立即换芯 / busy 登记 / 自己的边沿重建随之退役）：
//   1. reconfigureTeamRuntime：该团队活作用域池内重配置——runner 对象不变、
//      后台补预热收到新 runtimeConfig；别队与基础作用域零波及（D8：只认注册表
//      活作用域）
//   2. 回合在跑：重配置绝不 mid-turn 杀在跑回合的子进程；回合结束归还即销毁
//     （旧代际），下一回合拿到新配置
//   3. team:delete 先停该队活作用域再删行（D3）——作用域消失、挂团会话任务转
//      paused、在途链落定、sessions.team_id 置 NULL（FK SET NULL）、team_capabilities
//      行清空（FK CASCADE）、基础作用域不受影响
//   4. team:addCapability / removeCapability 写成功即返回、重配置后台完成
//     （runner 对象不变）；能力不合法（未安装技能）被拒时零动作
//   5. 重配置进行中作用域被销毁 → 晚到的子进程被终态池 kill、无幽灵
//     （原 M-1「幽灵作用域」场景随换芯机制删除，由 WarmPool 终态防线替代）
//
// IPC 测试方式（ipc-stop-start 同款约定）：mock electron.ipcMain.handle 捕获真实
// 注册的 handler，测试直接调用捕获的回调——测的是生产 handler 而非逻辑副本。
// 替身边界只有 spawn 层（spawnForAgent → 假 child，记录每次调用的 runtimeConfig）
// 与 RouterService lazy 启动（ensureRouterService → no-op）——注册表 / 重配置 /
// 校验逻辑全真；已安装技能清单（listInstalled）替身到最小集合，让能力合法性校验
// 可判真假两路。
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { ipcHandlers, mockSend, spawned, spawnEntered, spawnOverrides, makeFakeChild, startChainGate } =
  vi.hoisted(() => {
  type Cb = (arg?: unknown) => void;
  interface FakeChild {
    pid: number;
    connected: boolean;
    sent: unknown[];
    killCalls: number;
    on(event: string, cb: Cb): unknown;
    off(event: string, cb: Cb): unknown;
    once(event: string, cb: Cb): unknown;
    send(msg: unknown): boolean;
    kill(): boolean;
    emit(event: string, arg?: unknown): void;
    listeners(event: string): Array<Cb>;
  }
  const makeFakeChild = (): FakeChild => {
    const listeners = new Map<string, Cb[]>();
    const child: FakeChild = {
      pid: 4321,
      connected: true,
      sent: [],
      killCalls: 0,
      on(event, cb) {
        const arr = listeners.get(event) ?? [];
        arr.push(cb);
        listeners.set(event, arr);
        return child;
      },
      off(event, cb) {
        listeners.set(event, (listeners.get(event) ?? []).filter((f) => f !== cb));
        return child;
      },
      once(event, cb) {
        return child.on(event, cb);
      },
      send(msg) {
        child.sent.push(msg);
        return true;
      },
      kill() {
        child.killCalls += 1;
        return true;
      },
      emit(event, arg) {
        for (const cb of [...(listeners.get(event) ?? [])]) cb(arg);
      },
      listeners(event) {
        return [...(listeners.get(event) ?? [])];
      },
    };
    return child;
  };
  return {
    ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
    mockSend: vi.fn<(channel: string, payload?: unknown) => void>(),
    // 每次 spawnForAgent 调用的记录（runtimeConfig = scopeConfigs.get(key) 的实况）
    spawned: [] as Array<{ assignmentId: string; runtimeConfig: Record<string, unknown>; child: FakeChild }>,
    // 进入 spawn 的次数（挂起缝之前递增——「补预热已进 spawn 半程」的信号量）
    spawnEntered: { n: 0 },
    // spawn 挂起缝：置位时 spawnForAgent 挂起直到该 promise resolve（重配置半程销毁用例）
    spawnOverrides: { hang: null as null | Promise<void> },
    makeFakeChild,
    // buildMemberRuntimeOpts 闸门（同键重配置「后发起者赢」用例，评审 Important 1）：
    // gates 队列非空时，每次重算按序消费一个闸门、算完 opts 后挂起不落定——构造
    // 「R1 读到 O1 后挂起不落定、R2 经同键串行排队到 R1 落定之后才重算并读到 O2」
    // 的确定性重叠窗口（scopeConfigs 写入次序 = 发起次序，后发起者后写）；
    // entered / computed 记录每次重算的进入与快照。缺省（队列空）逐字透传。
    startChainGate: {
      gates: [] as Promise<void>[],
      entered: { n: 0 },
      computed: [] as Array<Record<string, unknown>>,
    },
  };
});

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

// 已安装技能替身：只装了 skill-a / skill-b（未安装名走拒绝分支）
vi.mock('../../src/main/skill/zip-uploader', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    listInstalled: vi.fn(() => [
      { slug: 'skill-a', name: 'A', description: '', source: 'custom', installedAt: null },
      { slug: 'skill-b', name: 'B', description: '', source: 'custom', installedAt: null },
    ]),
  };
});

// member-runtime-opts 替身（importOriginal 透传真实现）：只在 buildMemberRuntimeOpts
// 上加「算完即挂」闸门——同键重配置用例用它构造「R1 读到 O1 后不落定」的重叠窗口
//（评审 Important 1）。缺省（闸门队列空）逐字透传，其余用例零影响。
// （T6：重算链迁出 start-chain 后，闸门随链迁到叶子模块 member-runtime-opts——
// 注册表的 doReconfigureScope 静态 import 它，闸门照旧拦得到。）
vi.mock('../../src/main/agent/member-runtime-opts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/member-runtime-opts')>();
  return {
    ...actual,
    buildMemberRuntimeOpts: async (instanceId: string, teamId: string | null) => {
      const opts = await actual.buildMemberRuntimeOpts(instanceId, teamId);
      startChainGate.entered.n += 1;
      startChainGate.computed.push(opts as unknown as Record<string, unknown>);
      if (startChainGate.gates.length > 0) {
        const h = startChainGate.gates.shift()!;
        await h;
      }
      return opts;
    },
  };
});

// spawn 边界替身（重配置的后台补预热会走真实链 → 防真 spawn；记录 runtimeConfig
// 供新配置断言、child 供 kill 断言）
vi.mock('../../src/main/agent/runtime-spawner', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    spawnForAgent: vi.fn(async (req: { assignmentId: string; runtimeConfig: Record<string, unknown> }) => {
      spawnEntered.n += 1;
      if (spawnOverrides.hang) await spawnOverrides.hang;
      const child = makeFakeChild();
      spawned.push({ assignmentId: req.assignmentId, runtimeConfig: req.runtimeConfig, child });
      return { child, assignmentId: req.assignmentId, spawnedAt: Date.now() };
    }),
  };
});

// RouterService lazy 启动替身（避免首次注册挂真 RouterService 计时器）
vi.mock('../../src/main/agent/router-bootstrap', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, ensureRouterService: vi.fn(async () => undefined) };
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
  reconfigureTeamRuntime,
  destroyScopeRuntime,
  __clearRuntimeRegistryForTest,
  __scopeReconfigureChainTailForTest,
  agentRunners,
  agentWarmPools,
} from '../../src/main/agent/runtime-registry';
import { baseScope, runtimeKey, type RuntimeScope } from '../../src/main/agent/runtime-scope';
import { RouterService, setAgentStopHandler } from '../../src/main/agent/router-service';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { ledgerInsertDispatch } from '../../src/main/agent/dispatch-task-ledger';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';

// 注册一次即可；测试用例从 ipcHandlers Map 取回调
let registerAgentHandlers: () => void;

const tmpRoot = path.join(os.tmpdir(), `ap-team-cap-reconfigure-${Date.now()}-${process.pid}`);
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
  // 重配置链走真实 ensureMemberRuntime 链 → resolveApiKey：供应商 key 供值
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
  const teamAScope: RuntimeScope = { instanceId: INST, teamId: TEAM_A };
  const teamBScope: RuntimeScope = { instanceId: INST, teamId: TEAM_B };
  createTaskDrivenRuntime(optsFor(), baseScope(INST));
  createTaskDrivenRuntime(optsFor(), teamAScope);
  createTaskDrivenRuntime(optsFor(), teamBScope);
  return {
    baseKey: baseScope(INST).instanceId,
    teamAKey: runtimeKey(teamAScope),
    teamBKey: runtimeKey(teamBScope),
  };
}

function teamCapabilityCount(teamId: string): number {
  const row = getDb()
    .prepare('SELECT COUNT(*) AS n FROM team_capabilities WHERE team_id = ?')
    .get(teamId) as { n: number };
  return Number(row.n);
}

/** 回合 child 定位：acquire 后异步 replenish 会补 spawn 一条——真正承载回合
 *  （messageHandler 所在）的 child 是收到本回合 task-config 的那一条 */
function childOfRound(streamSessionId: string) {
  const hit = spawned
    .map((r) => r.child)
    .find((c) =>
      (c.sent as Array<{ type?: string; streamSessionId?: string }>).some(
        (m) => m.type === 'task-config' && m.streamSessionId === streamSessionId,
      ),
    );
  if (!hit) throw new Error(`未找到承载回合的 child：${streamSessionId}`);
  return hit;
}

let roundSeq = 0;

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
  spawnOverrides.hang = null;
  spawned.length = 0;
  spawnEntered.n = 0;
  startChainGate.gates.length = 0;
  startChainGate.entered.n = 0;
  startChainGate.computed.length = 0;
  __clearRuntimeRegistryForTest();
  __resetDispatchRegistryForTest();
  registerAgentHandlers();
});

afterEach(() => {
  spawnOverrides.hang = null;
  startChainGate.gates.length = 0;
  setAgentStopHandler(null); // 用例内绑定必须在收尾解绑（模块级单例跨用例共享）
  __clearRuntimeRegistryForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  memStore.clear();
  delete process.env.AP_USER_DATA_DIR;
});

describe('团队能力生效路径（2026-12-02 池内换芯）', () => {
  it('(a) 空闲活作用域：能力增删 → 池内重配置（runner 对象不变、补预热收到新配置）；别队与基础不动', async () => {
    const { baseKey, teamAKey, teamBKey } = seedThreeScopes();
    // 三池各预热一条（旧配置、旧代际）——重配置的「清旧孵新」才有观察面
    await agentWarmPools.get(baseKey)!.warm(INST);
    await agentWarmPools.get(teamAKey)!.warm(INST);
    await agentWarmPools.get(teamBKey)!.warm(INST);
    const baseRunnerBefore = agentRunners.get(baseKey);
    const teamBRunnerBefore = agentRunners.get(teamBKey);
    const teamARunnerBefore = agentRunners.get(teamAKey);
    addTeamCapability(TEAM_A, 'skill', 'skill-a');
    const mark = spawned.length;

    await reconfigureTeamRuntime(TEAM_A);

    // 池内换芯：甲队 runner 对象不变（零停机）、代际 +1；别队与基础零波及
    expect(agentRunners.get(teamAKey)).toBe(teamARunnerBefore);
    expect(agentWarmPools.get(teamAKey)!.currentGeneration).toBe(1);
    expect(agentRunners.get(teamBKey)).toBe(teamBRunnerBefore);
    expect(agentWarmPools.get(teamBKey)!.currentGeneration).toBe(0);
    expect(agentRunners.get(baseKey)).toBe(baseRunnerBefore);
    expect(agentWarmPools.get(baseKey)!.currentGeneration).toBe(0);
    // 后台补预热：甲队作用域的新子进程带上新能力（D8 只认活作用域——只有一条新 spawn）
    await vi.waitFor(() => expect(spawned.length).toBe(mark + 1), { timeout: 5000 });
    const cfg = spawned.at(-1)!.runtimeConfig as unknown as AgentRuntimeOpts;
    expect(cfg.skills?.map((s) => s.slug)).toContain('skill-a');
    expect(cfg.teamId).toBe(TEAM_A);
  });

  it('(b) 回合在跑：重配置绝不 mid-turn 杀在跑回合；归还即销毁（旧代际）；下一回合新配置', async () => {
    const { teamAKey } = seedThreeScopes();
    const teamARunnerBefore = agentRunners.get(teamAKey)!;
    // 占住甲队作用域的活跃表（真实 executeTask + 假 child——池冷启动 gen 0 子进程）
    const ss1 = `ss-cap-${roundSeq++}`;
    await agentRunners.get(teamAKey)!.executeTask({
      taskId: null,
      executionSessionId: 'sess-busy',
      body: '占位回合',
      streamSessionId: ss1,
    });
    expect(teamARunnerBefore.busy).toBe(true);
    const busyChild = childOfRound(ss1);
    const busyMark = spawned.length;

    addTeamCapability(TEAM_A, 'skill', 'skill-a');
    await reconfigureTeamRuntime(TEAM_A);

    // 绝不 mid-turn 杀回合：runner 对象不变、该回合的子进程未被 kill
    expect(agentRunners.get(teamAKey)).toBe(teamARunnerBefore);
    expect(busyChild.killCalls).toBe(0);

    // 回合收尾（假 child 发 end）→ 归还时旧代际即销毁
    busyChild.emit('message', { type: 'end', streamSessionId: ss1 });
    await vi.waitFor(() => expect(busyChild.killCalls).toBeGreaterThanOrEqual(1), { timeout: 5000 });

    // 下一回合：新子进程的 runtimeConfig 是新配置（含新加的团队技能）
    const ss2 = `ss-cap-${roundSeq++}`;
    await agentRunners.get(teamAKey)!.executeTask({
      taskId: null,
      executionSessionId: 'sess-busy-2',
      body: '第二轮',
      streamSessionId: ss2,
    });
    const round2 = spawned.slice(busyMark).find((r) => r.child === childOfRound(ss2));
    expect(round2).toBeDefined();
    expect(round2!.child).not.toBe(busyChild);
    const cfg = round2!.runtimeConfig as unknown as AgentRuntimeOpts;
    expect(cfg.skills?.map((s) => s.slug)).toContain('skill-a');
    expect(cfg.teamId).toBe(TEAM_A);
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

  it('team:addCapability / removeCapability：DB 写成功即返回、重配置后台完成（runner 不变）；不合法被拒时零动作', async () => {
    const { teamAKey } = seedThreeScopes();
    await agentWarmPools.get(teamAKey)!.warm(INST); // 旧配置预热一条
    const teamARunnerBefore = agentRunners.get(teamAKey);
    const addHandler = ipcHandlers.get('team:addCapability');
    const removeHandler = ipcHandlers.get('team:removeCapability');
    expect(addHandler).toBeDefined();
    expect(removeHandler).toBeDefined();

    // 不合法（未安装技能）→ 拒绝且零副作用（runner 不动、零新 spawn——重配置未启动）
    const rejectMark = spawned.length;
    await expect(addHandler!(null, TEAM_A, 'skill', 'skill-nope')).rejects.toThrow(/技能未安装/);
    expect(agentRunners.get(teamAKey)).toBe(teamARunnerBefore);
    expect(spawned.length).toBe(rejectMark);

    // 写成功：handler 立即返回（不阻塞在池内换芯上），重配置后台完成：
    // 补预热收到带新能力的配置、runner 对象不变
    const mark = spawned.length;
    const addRes = await addHandler!(null, TEAM_A, 'skill', 'skill-a');
    expect(addRes).toEqual({ ok: true });
    await vi.waitFor(() => expect(spawned.length).toBe(mark + 1), { timeout: 5000 });
    expect(agentRunners.get(teamAKey)).toBe(teamARunnerBefore);
    const cfgAdd = spawned.at(-1)!.runtimeConfig as unknown as AgentRuntimeOpts;
    expect(cfgAdd.skills?.map((s) => s.slug)).toContain('skill-a');

    // remove：同通道——新配置不再带该能力（生效与失效同一条重配置链）
    const mark2 = spawned.length;
    const removeRes = await removeHandler!(null, TEAM_A, 'skill', 'skill-a');
    expect(removeRes).toEqual({ ok: true });
    await vi.waitFor(() => expect(spawned.length).toBe(mark2 + 1), { timeout: 5000 });
    expect(agentRunners.get(teamAKey)).toBe(teamARunnerBefore);
    const cfgRemove = spawned.at(-1)!.runtimeConfig as unknown as AgentRuntimeOpts;
    expect(cfgRemove.skills?.map((s) => s.slug)).not.toContain('skill-a');
  });

  it('重配置进行中作用域被销毁：晚到的子进程被终态池 kill、无幽灵（原 M-1 场景的终态池防线）', async () => {
    const { teamAKey } = seedThreeScopes();
    await agentWarmPools.get(teamAKey)!.warm(INST); // 旧代际一条
    addTeamCapability(TEAM_A, 'skill', 'skill-a');

    // 挂起缝：重配置的后台补预热停在 spawn 半程
    let releaseSpawn!: () => void;
    const spawnGate = new Promise<void>((resolve) => {
      releaseSpawn = resolve;
    });
    spawnOverrides.hang = spawnGate;
    const enteredMark = spawnEntered.n;
    const mark = spawned.length;
    const reconfiguring = reconfigureTeamRuntime(TEAM_A);
    await vi.waitFor(() => expect(spawnEntered.n).toBe(enteredMark + 1), { timeout: 5000 });

    // 重配置半程销毁作用域（池终态化）
    destroyScopeRuntime({ instanceId: INST, teamId: TEAM_A });
    expect(agentRunners.has(teamAKey)).toBe(false);
    expect(agentWarmPools.has(teamAKey)).toBe(false);

    // 放开挂起：晚到的子进程被终态池立即 kill、不入池（无幽灵）
    releaseSpawn();
    await reconfiguring;
    await vi.waitFor(
      () => {
        expect(spawned.length).toBe(mark + 1);
        expect(spawned.at(-1)!.child.killCalls).toBeGreaterThanOrEqual(1);
      },
      { timeout: 5000 },
    );
    // 作用域不被重新拉起；成员在线态不被波及（无成员级停止）
    expect(agentRunners.has(teamAKey)).toBe(false);
    expect(agentWarmPools.has(teamAKey)).toBe(false);
  });

  it('同键重配置重叠：后发起者赢——R1 读到 O1 挂闸门不落定，期间改库并发发起 R2，终态落 O2（评审 Important 1）', async () => {
    const { teamAKey } = seedThreeScopes();
    await agentWarmPools.get(teamAKey)!.warm(INST);
    const runnerBefore = agentRunners.get(teamAKey);
    addTeamCapability(TEAM_A, 'skill', 'skill-a'); // O1 的能力面（R1 将读到它）

    // R1 先发起：算完 O1（读到的 DB 快照还没有 skill-b）后挂在闸门上、不落定
    let releaseR1!: () => void;
    const g1 = new Promise<void>((resolve) => {
      releaseR1 = resolve;
    });
    startChainGate.gates.push(g1);
    const mark = spawned.length;
    const r1 = reconfigureTeamRuntime(TEAM_A);
    await vi.waitFor(() => expect(startChainGate.entered.n).toBe(1), { timeout: 5000 });
    // R1 的链位已在册（串行链机制的直接观测）
    const r1Tail = __scopeReconfigureChainTailForTest(teamAKey);
    expect(r1Tail).toBeDefined();
    // R1 读到的确实是变更前的 O1（不含尚未加的 skill-b）——挂闸门挂对了位置
    const o1 = startChainGate.computed[0] as unknown as AgentRuntimeOpts;
    expect(o1.skills?.map((s) => s.slug)).toContain('skill-a');
    expect(o1.skills?.map((s) => s.slug)).not.toContain('skill-b');

    // R1 悬而未决期间改库 + 并发发起 R2（串行链下 R2 排队，尚未重算）
    addTeamCapability(TEAM_A, 'skill', 'skill-b');
    const r2 = reconfigureTeamRuntime(TEAM_A);
    // 同步观测点（T6 测试卫生，替代原 1.5s 超时探测——串行实现下该探测必超时
    // 空转白耗 1.5s）：R2 发起后同键串行链的链尾换成 R2 的 run（≠ R1 的链位）
    //——「R2 真正挂到了 R1 的链位之后」。变异敏感：去掉链机制 → 两处探针
    // undefined 红；不换链尾 → not.toBe 红；即便同步探针被绕过，后面 cfgR1/cfgR2
    // 的次序断言也会红（并发实现下 O2 先写，次序颠倒）
    const r2Tail = __scopeReconfigureChainTailForTest(teamAKey);
    expect(r2Tail).toBeDefined();
    expect(r2Tail).not.toBe(r1Tail);
    // R2 尚未重算——后发起者确实在排队而非并行重算
    expect(startChainGate.entered.n).toBe(1);

    // 放行 R1：串行实现下 R1 先落定（写 O1、抬第一代、补预热 O1），R2 随后重算
    // （读改库后的新快照、写 O2、抬第二代）——终态 spawn 为 O2；并发实现（变异）
    // 下 R2 已先写 O2，R1 把变更前的 O1 后写——终态 spawn 是旧配置，本用例红
    releaseR1();
    await Promise.all([r1, r2]);

    // runner 对象不变（池内换芯不重建运行时）、成员在线态不动（不再停机）
    expect(agentRunners.get(teamAKey)).toBe(runnerBefore);
    // 两次重配置各抬一次代际
    expect(agentWarmPools.get(teamAKey)!.currentGeneration).toBe(2);
    // 补预热恰两条（串行后是确定性的）：第一条 = 先落定者的配置（串行 = R1 的 O1，
    // 旧），第二条（终态）= 后发起者 R2 的 O2（新，含挂闸门期间新加的能力）
    expect(spawned.length).toBe(mark + 2);
    const cfgR1 = spawned.at(-2)!.runtimeConfig as unknown as AgentRuntimeOpts;
    const cfgR2 = spawned.at(-1)!.runtimeConfig as unknown as AgentRuntimeOpts;
    expect(cfgR1.skills?.map((s) => s.slug)).toContain('skill-a');
    expect(cfgR1.skills?.map((s) => s.slug)).not.toContain('skill-b');
    expect(cfgR2.skills?.map((s) => s.slug)).toContain('skill-a');
    expect(cfgR2.skills?.map((s) => s.slug)).toContain('skill-b');
    expect(cfgR2.teamId).toBe(TEAM_A);
    // 两次重算的读序：R1 旧快照、R2 新快照（后发起者赢的正面证据）
    const o2 = startChainGate.computed[1] as unknown as AgentRuntimeOpts;
    expect(o2.skills?.map((s) => s.slug)).toContain('skill-b');
  });
});
