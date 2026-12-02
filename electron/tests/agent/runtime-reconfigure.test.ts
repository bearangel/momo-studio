// electron/tests/agent/runtime-reconfigure.test.ts
//
// 注册表重配置入口回归锁（2026-12-02 池内换芯设计 §3.2 / §3.3；§7 锁 6–10）：
//   锁 6  reconfigureMemberRuntime：成员的全部活作用域各按自己的 teamId 重算配置
//         （团队作用域 mcpNames 含团队能力、基础不含），runner / 注册表键不动
//   锁 7  回合在跑时重配置：该回合的子进程未被 kill，跑完归还后销毁（旧代际）；
//         下一回合拿到新代际且 runtimeConfig 为新配置
//   锁 8  updateCapabilities 自改路径：立即重配置、不再停机（'next-turn' 语义成立）
//   锁 9  updateCapabilities 他人在跑 + crud 改定义路径：不再 stopAgentRuntime，
//         last_running 不变；agent:updateDefinition 返回 stoppedInstanceIds: []
//   锁 10 allocation:add / remove 触发 reconfigureWorkspaceRuntime；切换默认 agent
//         的 IPC 不再重启任何运行时（D8）
//   补充  重配置进行中作用域被销毁 → 晚到的子进程被终态池 kill、无幽灵
//
// 替身边界（momo-test-rules：只替身进程边界）：spawnForAgent → 假 child（记录每次
// 调用的 runtimeConfig 与假 child 的 kill 次数）；ensureRouterService → no-op；
// resolveApiKey 走真实链（keytar 测试缝注入 fake 后端）。任何用例都不真 spawn 子进程。
// DB 用真实迁移链 + AP_USER_DATA_DIR 临时目录；IPC 用 ipcMain.handle 捕获（测生产
// handler 而非逻辑副本，team-capability-reconfigure 同款约定）。
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ─── 假 child + spawn 记录（spawnForAgent 替身的返回物与观察面） ─────────────
const { fake, spawned, spawnEntered, spawnOverrides, ipcHandlers, mockSend } = vi.hoisted(() => {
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
  const make = (): FakeChild => {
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
    fake: { make },
    // 每次 spawnForAgent 调用的记录（runtimeConfig = scopeConfigs.get(key) 的实况）
    spawned: [] as Array<{ assignmentId: string; runtimeConfig: Record<string, unknown>; child: FakeChild }>,
    // 进入 spawn 的次数（挂起缝之前递增——「补预热已进 spawn 半程」的信号量）
    spawnEntered: { n: 0 },
    // spawn 挂起缝：置位时 spawnForAgent 挂起直到该 promise resolve（重配置半程销毁用例）
    spawnOverrides: { hang: null as null | Promise<void> },
    ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
    mockSend: vi.fn<(channel: string, payload?: unknown) => void>(),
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

// spawn 边界替身：记录 runtimeConfig + 假 child（防真 spawn；含挂起缝）
vi.mock('../../src/main/agent/runtime-spawner', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    spawnForAgent: vi.fn(async (req: { assignmentId: string; runtimeConfig: Record<string, unknown> }) => {
      spawnEntered.n += 1;
      if (spawnOverrides.hang) await spawnOverrides.hang;
      const child = fake.make();
      spawned.push({ assignmentId: req.assignmentId, runtimeConfig: req.runtimeConfig, child });
      return { child, assignmentId: req.assignmentId, spawnedAt: Date.now() };
    }),
  };
});

// RouterService lazy 启动替身（避免真 RouterService 计时器挂在测试进程上）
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
import { saveAgentDefinition, addMember } from '../../src/main/agent/crud';
import { createTeam } from '../../src/main/agent/team';
import { addTeamCapability } from '../../src/main/agent/team-capabilities';
import {
  createTaskDrivenRuntime,
  reconfigureMemberRuntime,
  reconfigureTeamRuntime,
  destroyScopeRuntime,
  __clearRuntimeRegistryForTest,
  agentRunners,
  agentWarmPools,
} from '../../src/main/agent/runtime-registry';
import { baseScope, runtimeKey } from '../../src/main/agent/runtime-scope';
import { buildSpawnOpts } from '../../src/main/agent/spawn-helpers';
import { executeResourceOp } from '../../src/main/agent/resource-ops';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';
import type { AgentDefinition } from '../../src/main/agent/types';
import type { UpdateCapabilitiesResult } from '../../src/main/agent/resource-ops';

// 注册一次即可；测试用例从 ipcHandlers Map 取回调
let registerAgentHandlers: () => void;
let registerWorkspaceHandlers: () => void;
let registerAllocationHandlers: () => void;

const tmpRoot = path.join(os.tmpdir(), `ap-runtime-reconfigure-${Date.now()}-${process.pid}`);

const WS = 'ws-rc';
const PROVIDER = 'prov-rc';
let m1 = '';
let peerId = '';
let T1 = '';
let T2 = '';
let def1 = 'def-rc-1';

/** fake keytar 后端（进程内 Map；真实 resolveApiKey 链解析用） */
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

/** 定义对象（team-scope-regression 同款形状；provider 指向夹具供应商行） */
function makeDef(defId: string, slug: string): AgentDefinition {
  return {
    id: defId,
    name: slug,
    slug,
    version: '1.0.0',
    runtime: 'declarative',
    systemPrompt: 'p',
    defaultTools: [],
    defaultMcps: [],
    defaultSkills: [],
    source: 'custom',
    description: 'd',
    iconEmoji: '🤖',
    workspaceId: null,
    modelProviderId: PROVIDER,
    modelName: 'm',
  };
}

function seedDb(): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, 'WS', '/tmp/ws-rc', '@o')`,
  ).run(WS);
  db.prepare(
    `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default)
     VALUES (?, 'P', 'https://api.test', 'provider.prov-rc.api_key', 'm', 0)`,
  ).run(PROVIDER);
  saveAgentDefinition(makeDef('def-rc-1', 'a'));
  saveAgentDefinition(makeDef('def-rc-2', 'b'));
  def1 = 'def-rc-1';
  // 能力合法性校验的读源：MCP 已注册（mcp_definitions）、技能已安装（skill_definitions）
  db.prepare(
    `INSERT INTO mcp_definitions (id, name, version, transport, command)
     VALUES ('mcp-rc', 'github', '1.0.0', 'stdio', 'npx')`,
  ).run();
  db.prepare(
    `INSERT INTO skill_definitions (id, name, slug, version, description, cache_path)
     VALUES ('sk-rc', 'Code Review', 'code-review', '1.0.0', '代码审查', '/tmp/skills/code-review')`,
  ).run();
}

async function seedMembersAndTeams(): Promise<void> {
  m1 = (await addMember(WS, def1, 'agent-m1')).instanceId;
  peerId = (await addMember(WS, 'def-rc-2', 'agent-peer')).instanceId;
  T1 = createTeam(WS, '甲队', '⛰️', [m1, peerId], m1).id;
  T2 = createTeam(WS, '乙队', '🌊', [m1, peerId], m1).id;
  // 真实 buildSpawnOpts 链 → resolveApiKey：供应商 key 供值
  await setSecret(`provider.${PROVIDER}.api_key`, 'k');
}

/** 真实 buildSpawnOpts 装配（不传 teamId = 基础作用域调用形态） */
async function buildOpts(input?: { teamId?: string }): Promise<AgentRuntimeOpts> {
  return buildSpawnOpts({
    instanceId: m1,
    agentUserId: 'agent-m1',
    workspaceId: WS,
    workspaceDir: '/tmp/ws-rc',
    def: makeDef(def1, 'a'),
    llmApiKey: 'k',
    ...(input && 'teamId' in input ? { teamId: input.teamId } : {}),
  });
}

/** 读成员 last_running 电平（不再停机的可观测面——stopAgentRuntime 会翻 0） */
function lastRunningOf(instanceId: string): number {
  const row = getDb()
    .prepare('SELECT last_running FROM workspace_agent_members WHERE instance_id = ?')
    .get(instanceId) as { last_running: number } | undefined;
  return Number(row?.last_running ?? -1);
}

/** 回合 child 定位：acquire 后异步 replenish 会补 spawn——真正承载回合（收到
 *  task-config）的那一条（team-scope-idle 同款） */
function childOfRound(streamSessionId: string) {
  const hit = spawned.map((r) => r.child).find((c) =>
    (c.sent as Array<{ type?: string; streamSessionId?: string }>).some(
      (msg) => msg.type === 'task-config' && msg.streamSessionId === streamSessionId,
    ),
  );
  if (!hit) throw new Error(`未找到承载回合的 child：${streamSessionId}`);
  return hit;
}

let roundSeq = 0;

beforeAll(async () => {
  // 动态 import：vi.mock 提升在静态 import 之前生效
  const agentMod = await import('../../src/main/agent/ipc.handlers');
  const wsMod = await import('../../src/main/workspace/ipc.handlers');
  registerAgentHandlers = agentMod.registerAgentHandlers;
  registerWorkspaceHandlers = wsMod.registerWorkspaceHandlers;
  registerAllocationHandlers = wsMod.registerAllocationHandlers;
});

beforeEach(async () => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  setKeytarBackendForTest(fakeKeytar);
  seedDb();
  await seedMembersAndTeams();
  ipcHandlers.clear();
  spawnOverrides.hang = null;
  spawned.length = 0;
  spawnEntered.n = 0;
  __clearRuntimeRegistryForTest();
  registerAgentHandlers();
  registerWorkspaceHandlers();
  registerAllocationHandlers();
});

afterEach(() => {
  spawnOverrides.hang = null;
  setKeytarBackendForTest(null);
  __clearRuntimeRegistryForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  secretStore.clear();
  delete process.env.AP_USER_DATA_DIR;
});

// ─── 用例 ───────────────────────────────────────────────────────────────────

describe('reconfigureMemberRuntime / reconfigureTeamRuntime（2026-12-02 设计 §3.2）', () => {
  it('锁 6：成员三个活作用域各按自己的 teamId 重算——runner 对象不变，补预热的新配置各归各队', async () => {
    // T1 挂 MCP github、T2 挂技能 code-review（重算前的既有团队能力）
    addTeamCapability(T1, 'mcp', 'github');
    addTeamCapability(T2, 'skill', 'code-review');
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    createTaskDrivenRuntime(await buildOpts({ teamId: T1 }), { instanceId: m1, teamId: T1 });
    createTaskDrivenRuntime(await buildOpts({ teamId: T2 }), { instanceId: m1, teamId: T2 });
    const baseKey = baseScope(m1).instanceId;
    const t1Key = runtimeKey({ instanceId: m1, teamId: T1 });
    const t2Key = runtimeKey({ instanceId: m1, teamId: T2 });
    // 三个池各预热一条（旧配置、旧代际）——重配置的「清旧孵新」才有观察面
    await agentWarmPools.get(baseKey)!.warm(m1);
    await agentWarmPools.get(t1Key)!.warm(m1);
    await agentWarmPools.get(t2Key)!.warm(m1);
    const baseRunner = agentRunners.get(baseKey);
    const t1Runner = agentRunners.get(t1Key);
    const t2Runner = agentRunners.get(t2Key);
    expect(baseRunner).toBeDefined();
    const mark = spawned.length;

    await reconfigureMemberRuntime(m1);

    // 池内换芯：三个 runner 对象与之前全等（零停机——不重建运行时）；代际各自 +1
    expect(agentRunners.get(baseKey)).toBe(baseRunner);
    expect(agentRunners.get(t1Key)).toBe(t1Runner);
    expect(agentRunners.get(t2Key)).toBe(t2Runner);
    expect(agentWarmPools.get(baseKey)!.currentGeneration).toBe(1);
    expect(agentWarmPools.get(t1Key)!.currentGeneration).toBe(1);
    expect(agentWarmPools.get(t2Key)!.currentGeneration).toBe(1);
    // 后台补预热：每池恰好一条新子进程，各按自己的 teamId 重算
    await vi.waitFor(() => expect(spawned.length).toBe(mark + 3), { timeout: 5000 });
    const fresh = spawned.slice(mark).map((r) => r.runtimeConfig as unknown as AgentRuntimeOpts);
    const baseCfg = fresh.find((c) => c.teamId === null)!;
    const t1Cfg = fresh.find((c) => c.teamId === T1)!;
    const t2Cfg = fresh.find((c) => c.teamId === T2)!;
    expect(baseCfg).toBeDefined();
    expect(t1Cfg).toBeDefined();
    expect(t2Cfg).toBeDefined();
    // 基础作用域：两个团队能力都不沾
    expect(baseCfg.mcpNames).not.toContain('github');
    expect(baseCfg.skills?.map((s) => s.slug)).not.toContain('code-review');
    // 甲队：含团队 MCP、不含别队技能
    expect(t1Cfg.mcpNames).toContain('github');
    expect(t1Cfg.skills?.map((s) => s.slug)).not.toContain('code-review');
    // 乙队：反之
    expect(t2Cfg.skills?.map((s) => s.slug)).toContain('code-review');
    expect(t2Cfg.mcpNames).not.toContain('github');
  });

  it('锁 7：回合在跑时重配置——子进程未被 kill；归还即销毁（旧代际）；下一回合新配置', async () => {
    addTeamCapability(T1, 'mcp', 'github');
    createTaskDrivenRuntime(await buildOpts({ teamId: T1 }), { instanceId: m1, teamId: T1 });
    const t1Key = runtimeKey({ instanceId: m1, teamId: T1 });
    const runnerBefore = agentRunners.get(t1Key)!;
    // 占住甲队作用域的活跃表（真实 executeTask + 假 child——池冷启动 gen 0 子进程）
    const ss1 = `ss-rc-${roundSeq++}`;
    await agentRunners.get(t1Key)!.executeTask({
      taskId: null,
      executionSessionId: 'sess-rc-busy',
      body: '占位回合',
      streamSessionId: ss1,
    });
    expect(runnerBefore.busy).toBe(true);
    const busyChild = childOfRound(ss1);
    const busyMark = spawned.length;

    addTeamCapability(T1, 'skill', 'code-review');
    await reconfigureTeamRuntime(T1);

    // 绝不 mid-turn 杀在跑回合：该子进程 kill 未被调；runner 对象不变
    expect(agentRunners.get(t1Key)).toBe(runnerBefore);
    expect(busyChild.killCalls).toBe(0);

    // 回合收尾（假 child 发 end）→ 归还时旧代际即销毁
    busyChild.emit('message', { type: 'end', streamSessionId: ss1 });
    await vi.waitFor(() => expect(busyChild.killCalls).toBeGreaterThanOrEqual(1), { timeout: 5000 });

    // 下一回合：新子进程的 runtimeConfig 是新配置（含新加的团队技能）
    const ss2 = `ss-rc-${roundSeq++}`;
    await agentRunners.get(t1Key)!.executeTask({
      taskId: null,
      executionSessionId: 'sess-rc-busy-2',
      body: '第二轮',
      streamSessionId: ss2,
    });
    const round2 = spawned.slice(busyMark).find((r) => r.child === childOfRound(ss2));
    expect(round2).toBeDefined();
    expect(round2!.child).not.toBe(busyChild);
    const cfg = round2!.runtimeConfig as unknown as AgentRuntimeOpts;
    expect(cfg.skills?.map((s) => s.slug)).toContain('code-review');
    expect(cfg.mcpNames).toContain('github'); // 既有团队能力保留（按 teamId 重算）
    expect(cfg.teamId).toBe(T1);
  });

  it('重配置进行中作用域被销毁：晚到的子进程被终态池 kill、无幽灵', async () => {
    createTaskDrivenRuntime(await buildOpts({ teamId: T1 }), { instanceId: m1, teamId: T1 });
    const t1Key = runtimeKey({ instanceId: m1, teamId: T1 });
    await agentWarmPools.get(t1Key)!.warm(m1); // 旧代际一条
    addTeamCapability(T1, 'mcp', 'github');

    // 挂起缝：重配置的后台补预热停在 spawn 半程
    let releaseSpawn!: () => void;
    const spawnGate = new Promise<void>((resolve) => {
      releaseSpawn = resolve;
    });
    spawnOverrides.hang = spawnGate;
    const mark = spawned.length;
    const enteredMark = spawnEntered.n;
    const reconfiguring = reconfigureTeamRuntime(T1);
    await vi.waitFor(() => expect(spawnEntered.n).toBe(enteredMark + 1), { timeout: 5000 });

    // 重配置半程销毁作用域（池终态化）
    destroyScopeRuntime({ instanceId: m1, teamId: T1 });
    expect(agentRunners.has(t1Key)).toBe(false);
    expect(agentWarmPools.has(t1Key)).toBe(false);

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
    expect(agentRunners.has(t1Key)).toBe(false);
    expect(agentWarmPools.has(t1Key)).toBe(false);
    expect(lastRunningOf(m1)).toBe(1);
  });
});

describe('配置变更触发源改接（2026-12-02 设计 §3.3）', () => {
  it('锁 8：updateCapabilities 自改路径——立即重配置、不再停机（effectiveFrom next-turn）', async () => {
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    const baseKey = baseScope(m1).instanceId;
    await agentWarmPools.get(baseKey)!.warm(m1);
    const runnerBefore = agentRunners.get(baseKey)!;
    const mark = spawned.length;

    const r = (await executeResourceOp(
      'updateCapabilities',
      { agent: m1, add: { mcps: ['github'] } },
      WS,
      undefined,
      { background: false, callerInstanceId: m1 },
    )) as UpdateCapabilitiesResult;

    // 返回契约（D10）：'next-turn' 仍真；restarted 不出现
    expect(r.effectiveFrom).toBe('next-turn');
    expect(r.restarted).toBeUndefined();
    // 不再停机：runner 对象不变、last_running 保持 1（旧语义 stopAgentRuntime 会销毁 + 翻 0）
    expect(agentRunners.get(baseKey)).toBe(runnerBefore);
    expect(lastRunningOf(m1)).toBe(1);
    // 立即重配置（不等归零边沿）：补预热的新配置已带新能力
    await vi.waitFor(() => expect(spawned.length).toBeGreaterThan(mark), { timeout: 5000 });
    const cfg = spawned.at(-1)!.runtimeConfig as unknown as AgentRuntimeOpts;
    expect(cfg.mcpNames).toContain('github');
    expect(cfg.teamId).toBeNull();
  });

  it('锁 9a：updateCapabilities 他人在跑——重配置不停机（restarted: true、last_running 不变）', async () => {
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    const baseKey = baseScope(m1).instanceId;
    await agentWarmPools.get(baseKey)!.warm(m1);
    const runnerBefore = agentRunners.get(baseKey)!;
    const mark = spawned.length;

    const r = (await executeResourceOp(
      'updateCapabilities',
      { agent: m1, add: { mcps: ['github'] } },
      WS,
      undefined,
      { background: false, callerInstanceId: 'someone-else' },
    )) as UpdateCapabilitiesResult;

    expect(r.restarted).toBe(true);
    // 不再 stop + 拉起：runner 对象不变、last_running 保持 1、无「重启式」二次注册
    expect(agentRunners.get(baseKey)).toBe(runnerBefore);
    expect(lastRunningOf(m1)).toBe(1);
    // 池内重配置发生了：新配置带新能力
    await vi.waitFor(() => expect(spawned.length).toBeGreaterThan(mark), { timeout: 5000 });
    const cfg = spawned.at(-1)!.runtimeConfig as unknown as AgentRuntimeOpts;
    expect(cfg.mcpNames).toContain('github');
  });

  it('锁 9b：agent:updateDefinition（crud 改定义路径）——不再停机，返回 stoppedInstanceIds: [] + reconfiguredInstanceIds', async () => {
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    const baseKey = baseScope(m1).instanceId;
    await agentWarmPools.get(baseKey)!.warm(m1);
    const runnerBefore = agentRunners.get(baseKey)!;
    const mark = spawned.length;

    const handler = ipcHandlers.get('agent:updateDefinition');
    expect(handler).toBeDefined();
    const res = (await handler!(null, { id: def1, description: '改描述' })) as {
      definition: { id: string };
      stoppedInstanceIds: string[];
      reconfiguredInstanceIds?: string[];
    };

    // D10 / D18：字段名不变、值恒空数组；reconfiguredInstanceIds 是已发起重配置的候选清单
    expect(res.stoppedInstanceIds).toEqual([]);
    expect(res.reconfiguredInstanceIds).toEqual([m1]);
    // 不再停机：runner 对象不变、last_running 保持 1
    expect(agentRunners.get(baseKey)).toBe(runnerBefore);
    expect(lastRunningOf(m1)).toBe(1);
    // 池内重配置发生了
    await vi.waitFor(() => expect(spawned.length).toBeGreaterThan(mark), { timeout: 5000 });
  });

  it('锁 9c（T2 形状锁）：agent:updateDefinition 返回形状不变——无失败字段，reconfiguredInstanceIds 为候选清单', async () => {
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    await agentWarmPools.get(baseScope(m1).instanceId)!.warm(m1);
    const mark = spawned.length;

    const handler = ipcHandlers.get('agent:updateDefinition');
    expect(handler).toBeDefined();
    const res = (await handler!(null, { id: def1, description: '改描述' })) as Record<string, unknown>;

    // T2：fire-and-forget 语义不变——返回候选清单、不承诺重配置成功；失败只 warn，
    // 不新增任何失败字段（D18）
    expect(Object.keys(res).sort()).toEqual(['definition', 'reconfiguredInstanceIds', 'stoppedInstanceIds']);
    expect(res.stoppedInstanceIds).toEqual([]);
    expect(res.reconfiguredInstanceIds).toEqual([m1]);
    // 后台重配置照常发起（候选清单不是空转）
    await vi.waitFor(() => expect(spawned.length).toBeGreaterThan(mark), { timeout: 5000 });
  });

  it('锁 10a：allocation:add / remove 触发 reconfigureWorkspaceRuntime——工作空间共享能力下一轮生效', async () => {
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    const baseKey = baseScope(m1).instanceId;
    await agentWarmPools.get(baseKey)!.warm(m1);
    const runnerBefore = agentRunners.get(baseKey)!;
    const addHandler = ipcHandlers.get('allocation:add');
    const removeHandler = ipcHandlers.get('allocation:remove');
    expect(addHandler).toBeDefined();
    expect(removeHandler).toBeDefined();

    // add：写成功即返回（重配置后台进行）；补预热的新配置带上工作空间分配的 MCP
    const mark = spawned.length;
    const addRes = await addHandler!(null, WS, 'mcp', 'github');
    expect(addRes).toBeUndefined(); // handler 无返回值（与既有契约一致）
    await vi.waitFor(() => expect(spawned.length).toBeGreaterThan(mark), { timeout: 5000 });
    expect(agentRunners.get(baseKey)).toBe(runnerBefore);
    const cfgAfterAdd = spawned.at(-1)!.runtimeConfig as unknown as AgentRuntimeOpts;
    expect(cfgAfterAdd.mcpNames).toContain('github');

    // D17（add 侧）：幂等重复（INSERT OR IGNORE 写 0 行）不重配置——不抬代际、
    // 不孵新进程（否则无效变更也会抬代际、杀光在线成员的预热进程）
    const pool = agentWarmPools.get(baseKey)!;
    const genBeforeDupAdd = pool.currentGeneration;
    const markDupAdd = spawned.length;
    await addHandler!(null, WS, 'mcp', 'github'); // 重复添加
    // 给后台重配置（若被误触发）留出落定窗口：真实现会在几十毫秒内抬代际 / 补预热
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(pool.currentGeneration).toBe(genBeforeDupAdd);
    expect(spawned.length).toBe(markDupAdd);

    // remove：同通道——新配置不再带该能力
    const mark2 = spawned.length;
    await removeHandler!(null, WS, 'mcp', 'github');
    await vi.waitFor(() => expect(spawned.length).toBeGreaterThan(mark2), { timeout: 5000 });
    const cfgAfterRemove = spawned.at(-1)!.runtimeConfig as unknown as AgentRuntimeOpts;
    expect(cfgAfterRemove.mcpNames).not.toContain('github');

    // D17（remove 侧）：删 0 行（本就不存在）同样跳过重配置
    const genBeforeDupRemove = pool.currentGeneration;
    const markDupRemove = spawned.length;
    await removeHandler!(null, WS, 'mcp', 'github');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(pool.currentGeneration).toBe(genBeforeDupRemove);
    expect(spawned.length).toBe(markDupRemove);
  });

  it('锁 10b：切换默认 agent 的 IPC 不再重启任何运行时（D8）', async () => {
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    const baseKey = baseScope(m1).instanceId;
    await agentWarmPools.get(baseKey)!.warm(m1);
    const runnerBefore = agentRunners.get(baseKey)!;
    const poolBefore = agentWarmPools.get(baseKey);
    const mark = spawned.length;

    const handler = ipcHandlers.get('workspace:setDefaultAgent');
    expect(handler).toBeDefined();
    const res = (await handler!(null, WS, m1)) as { ok: boolean };
    expect(res).toEqual({ ok: true });

    // 不再 stop + start：runner / 池对象原样、last_running 保持 1、零新 spawn
    expect(agentRunners.get(baseKey)).toBe(runnerBefore);
    expect(agentWarmPools.get(baseKey)).toBe(poolBefore);
    expect(poolBefore!.isDisposed).toBe(false);
    expect(lastRunningOf(m1)).toBe(1);
    expect(spawned.length).toBe(mark);
  });
});
