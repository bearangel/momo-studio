// electron/tests/agent/runtime-scope-stop.test.ts
//
// 作用域级启停语义回归锁（2026-12-01 团队作用域设计 §4.3 / §4.5 / §4.6；T7）：
//   1. stopAgentRuntime({kind:'scope'}) 只销毁该作用域——团队键的 runner / pool 从
//      两个 Map 消失，基础键仍在，last_running 不动（成员在线态是成员级启停的结果）
//   2. stopAgentRuntime({kind:'member'}) 全停——基础 + 全部团队作用域销毁 + last_running=0
//   3. 任务暂停按作用域过滤（§4.5）：团队级只暂停执行会话挂该团队的任务；
//      成员级（undefined）暂停全部
//   4. 在途链止损按「链 → 会话 → sessions.team_id」过滤（D9）：解散一支队伍不落定
//      基础作用域会话在途的链；teamFilter 缺省（成员级）不过滤
//   5. 换芯队列两态（§4.6）：requestRespawnForTeamScopes 只登记该团队活作用域；
//      idle 边沿逐作用域 stop+拉起（旧 runner 对象 !== 新 runner 对象，基础作用域对象不变）
//
// 替身边界（momo-test-rules：只替身进程边界，注册表 / 路由逻辑全真）：
//   - runtime-spawner.spawnForAgent → 假 child（防真 spawn 子进程）
//   - router-bootstrap.ensureRouterService → no-op（作用域重建路径不需要真 RouterService 计时器）
// DB 用真实迁移链 + 裸 SQL / createTeam / createCollabSession 夹具；测试里
// updateTask 直写状态仅限夹具造数据（生产写路径红线不变）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ─── 假 child：spawnForAgent 替身的返回物（Minimal EventEmitter 语义） ───────
const fake = vi.hoisted(() => {
  type Cb = (arg?: unknown) => void;
  const make = () => {
    const listeners = new Map<string, Cb[]>();
    const child = {
      pid: 4321,
      connected: true,
      sent: [] as unknown[],
      killCalls: 0,
      on(event: string, cb: Cb) {
        const arr = listeners.get(event) ?? [];
        arr.push(cb);
        listeners.set(event, arr);
        return child;
      },
      off(event: string, cb: Cb) {
        listeners.set(event, (listeners.get(event) ?? []).filter((f) => f !== cb));
        return child;
      },
      once(event: string, cb: Cb) {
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
  return { make };
});

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
//（dispatch-user-stop-receipt 同款——回执落行不依赖真实窗口）
const { mockSend } = vi.hoisted(() => ({
  mockSend: vi.fn<(channel: string, payload?: unknown) => void>(),
}));
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

// spawn 边界替身：spawnForAgent 直接返回假 child（不做 runtime-ready 握手——本文件不跑子进程轮）。
// 只替身这一层：ensureMemberRuntime → buildSpawnOpts → startAgentRuntime → 注册表逻辑全真。
vi.mock('../../src/main/agent/runtime-spawner', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    spawnForAgent: vi.fn(async (opts: { assignmentId: string }) => ({
      child: fake.make(),
      assignmentId: opts.assignmentId,
      spawnedAt: Date.now(),
    })),
  };
});

// RouterService lazy 启动替身：重建路径（ensureTaskDrivenRuntime 首次建池）会触发
// ensureRouterService——替身掉避免真 RouterService 的清扫计时器挂在测试进程上
vi.mock('../../src/main/agent/router-bootstrap', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, ensureRouterService: vi.fn(async () => undefined) };
});

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  setKeytarBackendForTest,
  setSecret,
  type KeytarLike,
} from '../../src/main/storage/keychain';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import { insertTaskWithRelations } from '../../src/main/task/relations';
import { updateTask, getTask } from '../../src/main/storage/tasks/repo';
import { createCollabSession } from '../../src/main/im/session-ops';
import { createTeam } from '../../src/main/agent/team';
import {
  createTaskDrivenRuntime,
  stopAgentRuntime,
  requestRespawnForTeamScopes,
  __pendingScopeRespawnForTest,
  __drainRespawnQueueForTest,
  __clearRuntimeRegistryForTest,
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
import { __clearLaneForTest } from '../../src/main/agent/session-lane';
import type { AgentRunner } from '../../src/main/agent/agent-runner';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';

// ─── 夹具 ───────────────────────────────────────────────────────────────────

const tmpRoot = path.join(os.tmpdir(), `ap-scope-stop-${Date.now()}-${process.pid}`);

const WS = 'ws-ss';
const PROVIDER = 'prov-ss';
const INST = 'inst-ss'; // 被测成员（团队 leader）
const INST_PEER = 'inst-peer'; // 团队第二成员（createTeam 要求 ≥2）
const INST_PM = 'inst-pm'; // 派发链的 PM（队长）身份
let TEAM = '';

/** fake keytar 后端（进程内 Map；start-chain 真实 resolveApiKey 链解析用） */
const secretStore = new Map<string, string>();
const fakeKeytar: KeytarLike = {
  setPassword: async (_service, account, value) => {
    secretStore.set(account, value);
  },
  getPassword: async (_service, account) => secretStore.get(account) ?? null,
  deletePassword: async (_service, account) => {
    secretStore.delete(account);
    return true;
  },
  findCredentials: async () => [],
};

function seedDb(): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, 'WS', '/tmp/ws-ss', '@o')`,
  ).run(WS);
  db.prepare(
    `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default)
     VALUES (?, 'P', 'https://api.test', 'provider.prov-ss.api_key', 'm', 0)`,
  ).run(PROVIDER);
  for (const inst of [INST, INST_PEER, INST_PM]) {
    db.prepare(
      `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, model_provider_id)
       VALUES (?, ?, ?, '1', 'p', 'm', ?)`,
    ).run(inst, inst, inst, PROVIDER);
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, ?, ?, ?)`,
    ).run(inst, WS, inst, `agent-${inst}`);
  }
  TEAM = createTeam(WS, '山海小队', '⛰️', [INST, INST_PEER], INST).id;
}

/** 最小 AgentRuntimeOpts（createTaskDrivenRuntime 只消费身份字段；先例 runtime-boot-handshake） */
function optsFor(): AgentRuntimeOpts {
  return {
    instanceId: INST,
    workspaceId: WS,
    workspaceDir: '/tmp/ws-ss',
    agentAssignmentId: INST,
    agentUserId: 'agent-inst-ss',
    systemPrompt: '',
    modelName: 'm',
    llmApiKey: 'k',
  };
}

/** 读成员 last_running 电平（成员级停止翻 0、作用域级不动的可观测面） */
function lastRunningOf(instanceId: string): number {
  const row = getDb()
    .prepare('SELECT last_running FROM workspace_agent_members WHERE instance_id = ?')
    .get(instanceId) as { last_running: number } | undefined;
  return Number(row?.last_running ?? -1);
}

/** 为成员建基础 + 团队两个作用域（createTaskDrivenRuntime 同步、不 spawn 子进程） */
function seedBothScopes(): { baseKey: string; teamKey: string } {
  const teamScope: RuntimeScope = { instanceId: INST, teamId: TEAM };
  createTaskDrivenRuntime(optsFor(), baseScope(INST));
  createTaskDrivenRuntime(optsFor(), teamScope);
  return { baseKey: baseScope(INST).instanceId, teamKey: runtimeKey(teamScope) };
}

/** 插一条挂执行会话的 in_progress 任务（夹具造数据直写 updateTask——生产写路径不走这里） */
function seedInProgressTask(title: string, executionSessionId: string | null): string {
  const t = insertTaskWithRelations(
    { workspaceId: WS, title, creatorUserId: '@o', assigneeAgentId: INST },
    {},
  );
  updateTask(
    t.id,
    executionSessionId ? { status: 'in_progress', executionSessionId } : { status: 'in_progress' },
  );
  return t.id;
}

/** PM runner mock（dispatch-user-stop-receipt 同款——投递链路的最小替身） */
function mkRunner(): AgentRunner {
  return {
    executeTask: vi.fn(async (t: { streamSessionId: string }) => ({
      streamSessionId: t.streamSessionId,
    })),
    steer: vi.fn((): boolean => true),
    notifyTaskReply: vi.fn(async (): Promise<void> => undefined),
    get busy(): boolean {
      return false;
    },
  } as unknown as AgentRunner;
}

/** 登记一条 sub = INST 的在途链（dispatch-user-stop-receipt 同款：先落账本行再注册链） */
function registerChain(taskId: string, sessionId: string): void {
  ledgerInsertDispatch({
    taskId,
    body: `${taskId} 任务正文`,
    pmAssignmentId: INST_PM,
    subAssignmentId: INST,
    sessionId,
  });
  dispatchRegistry.register({
    taskId,
    pmAssignmentId: INST_PM,
    subAssignmentId: INST,
    sessionId,
    isFollowupRound: true,
  });
}

beforeEach(async () => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  setKeytarBackendForTest(fakeKeytar);
  await setSecret(`provider.${PROVIDER}.api_key`, 'k');
  seedDb();
  __clearRuntimeRegistryForTest();
  __resetDispatchRegistryForTest();
  __clearLaneForTest();
  __setElectronApisForTest({
    BrowserWindow: {
      getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
    },
  });
});

afterEach(() => {
  setAgentStopHandler(null);
  setKeytarBackendForTest(null);
  __setElectronApisForTest(null);
  __clearRuntimeRegistryForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ─── 用例 ───────────────────────────────────────────────────────────────────

describe('作用域级启停（stopAgentRuntime 判别联合）', () => {
  it('A-1a 停团队作用域：团队键 runner/pool 消失，基础键仍在，last_running 仍为 1', async () => {
    const { baseKey, teamKey } = seedBothScopes();
    expect(lastRunningOf(INST)).toBe(1);

    await stopAgentRuntime({ kind: 'scope', scope: { instanceId: INST, teamId: TEAM } }, { by: 'system', cause: '团队解散' });

    expect(agentRunners.has(teamKey)).toBe(false);
    expect(agentWarmPools.has(teamKey)).toBe(false);
    expect(agentRunners.has(baseKey)).toBe(true);
    expect(agentWarmPools.has(baseKey)).toBe(true);
    // 作用域级停止不动成员在线态（last_running 是成员级启停结果，设计 §4.3）
    expect(lastRunningOf(INST)).toBe(1);
  });

  it('A-1b 停成员：全部作用域销毁 + last_running=0', async () => {
    const { baseKey, teamKey } = seedBothScopes();

    await stopAgentRuntime({ kind: 'member', instanceId: INST }, { by: 'user', cause: '用户停止' });

    expect(agentRunners.has(baseKey)).toBe(false);
    expect(agentWarmPools.has(baseKey)).toBe(false);
    expect(agentRunners.has(teamKey)).toBe(false);
    expect(agentWarmPools.has(teamKey)).toBe(false);
    expect(lastRunningOf(INST)).toBe(0);
  });
});

describe('任务暂停按作用域过滤（pauseRunningTasksForAgent teamFilter）', () => {
  it('A-2 停团队作用域只暂停挂团会话的任务；再停成员才暂停其余两条', async () => {
    seedBothScopes();
    const sTeam = createCollabSession(WS, null, { type: 'team', teamId: TEAM });
    const sBase = createCollabSession(WS, null, { type: 'agent', instanceId: INST });
    const taskTeam = seedInProgressTask('T-team', sTeam.id);
    const taskBase = seedInProgressTask('T-base', sBase.id);
    const taskNone = seedInProgressTask('T-none', null);

    await stopAgentRuntime({ kind: 'scope', scope: { instanceId: INST, teamId: TEAM } }, { by: 'system', cause: '团队解散' });
    expect(getTask(taskTeam)!.status).toBe('paused');
    expect(getTask(taskBase)!.status).toBe('in_progress');
    expect(getTask(taskNone)!.status).toBe('in_progress');

    // 成员级停止（teamFilter=undefined）暂停该成员全部 in_progress 任务
    await stopAgentRuntime({ kind: 'member', instanceId: INST }, { by: 'user', cause: '用户停止' });
    expect(getTask(taskBase)!.status).toBe('paused');
    expect(getTask(taskNone)!.status).toBe('paused');
  });
});

describe('在途链止损按作用域过滤（settleChainsOnAgentStop teamFilter，D9）', () => {
  it('B 作用域级停止经真实入口两跳透传：只落定挂团会话的链；成员级（缺省）不过滤', async () => {
    seedBothScopes();
    const sTeam = createCollabSession(WS, null, { type: 'team', teamId: TEAM });
    const sBase = createCollabSession(WS, null, { type: 'agent', instanceId: INST });
    const chainTeam = 'T-chain-team';
    const chainBase = 'T-chain-base';
    registerChain(chainTeam, sTeam.id);
    registerChain(chainBase, sBase.id);

    const runner = mkRunner();
    const svc = new RouterService({ runners: new Map([[INST_PM, runner]]) });
    // 生产接线形状（评审 Important 4）：bootstrap 把 RouterService 方法按三参原样
    // 绑到模块级停止处理器——本用例经真实 stopAgentRuntime 入口驱动，两跳
    //（notifyAgentStopped 第三参 → 处理器第三参）任一漏传即退化成全量止损，本条红
    setAgentStopHandler((instanceId, trigger, teamFilter) =>
      svc.settleChainsOnAgentStop(instanceId, trigger, teamFilter),
    );

    // 停团队作用域：只有挂团会话的链落定，基础会话在途的链不动
    await stopAgentRuntime(
      { kind: 'scope', scope: { instanceId: INST, teamId: TEAM } },
      { by: 'system', cause: '团队解散' },
    );
    expect(dispatchRegistry.get(chainTeam)?.status).toBe('done');
    expect(dispatchRegistry.get(chainBase)?.status).toBe('in_flight');

    // 成员级停止（teamFilter 缺省 = undefined）：不过滤，余链照常落定
    await stopAgentRuntime({ kind: 'member', instanceId: INST }, { by: 'system', cause: '团队解散' });
    expect(dispatchRegistry.get(chainBase)?.status).toBe('done');
  });
});

describe('换芯队列两态（pendingScopeRespawn，§4.6 + T7 评审裁定 1/2）', () => {
  it('A-3 busy 作用域登记等自己的归零边沿：别的边沿不排干（Important 1 锁），自己的边沿重建（旧 runner !== 新 runner）', async () => {
    const { baseKey, teamKey } = seedBothScopes();
    const baseRunnerBefore = agentRunners.get(baseKey);
    const basePoolBefore = agentWarmPools.get(baseKey);
    const teamRunnerBefore = agentRunners.get(teamKey);
    expect(baseRunnerBefore).toBeDefined();
    expect(teamRunnerBefore).toBeDefined();

    // 占住团队作用域的活跃表（真实 executeTask + 假 child——回合在跑，busy=true）
    await agentRunners.get(teamKey)!.executeTask({
      taskId: null,
      executionSessionId: 'sess-busy',
      body: '占位回合',
      streamSessionId: 'ss-busy-scope-stop',
    });
    expect(agentRunners.get(teamKey)!.busy).toBe(true);

    // 登记换芯：busy 作用域走登记（裁定 2——绝不 mid-turn 杀回合）
    await requestRespawnForTeamScopes(TEAM);
    expect(__pendingScopeRespawnForTest()).toContain(teamKey);
    expect(__pendingScopeRespawnForTest()).not.toContain(baseKey);
    expect(agentRunners.get(teamKey)).toBe(teamRunnerBefore);
    expect(agentRunners.get(baseKey)).toBe(baseRunnerBefore);

    // 基础作用域的归零边沿（评审 Important 1 回归锁）：不排干团队作用域的条目——
    // 否则别的边沿会把回合在跑的团队作用域 mid-turn 杀掉
    await __drainRespawnQueueForTest(INST); // scope 缺省 = 基础作用域
    expect(__pendingScopeRespawnForTest()).toContain(teamKey);
    expect(agentRunners.get(teamKey)).toBe(teamRunnerBefore);

    // 团队作用域自己的归零边沿：重建（旧 runner 已销毁、新 runner 重建），
    // 基础作用域对象未变，队列清空
    await __drainRespawnQueueForTest(INST, { instanceId: INST, teamId: TEAM });
    const teamRunnerAfter = agentRunners.get(teamKey);
    expect(teamRunnerAfter).toBeDefined();
    expect(teamRunnerAfter).not.toBe(teamRunnerBefore);
    expect(agentRunners.get(baseKey)).toBe(baseRunnerBefore);
    expect(agentWarmPools.get(baseKey)).toBe(basePoolBefore);
    expect(__pendingScopeRespawnForTest()).toEqual([]);
    // 重建走真实注册路径：成员在线态被 startAgentRuntime 写回 1
    expect(lastRunningOf(INST)).toBe(1);
  });
});
