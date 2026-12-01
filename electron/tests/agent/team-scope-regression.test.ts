// electron/tests/agent/team-scope-regression.test.ts
//
// 团队作用域回归锁收口（2026-12-01 团队作用域设计 §12 十四条锁对照矩阵 + 缺口补齐；T9）。
// 纯测试任务：不改生产代码。矩阵逐条核过既有测试（T5–T8 / P1 已落用例），缺口
// A / B / C / E / F / G 落在本文件；缺口 D（§12-7）已有专项覆盖，仅矩阵登记。
//
// ═══ §12 对照矩阵（14 条 → 文件 / 用例）═══
//
// | §12 | 锁 | 归属（文件 + 用例名） |
// |---|---|---|
// | 1 | 快速/无团会话的工具面不含团队附加项 | tests/agent/spawn-helpers-team-scope.test.ts「不传 teamId：基础作用域零变化（无团队 MCP / 技能，teamId=null）」；数据层由 tests/im/session-team-link.test.ts 兜住——四个建会话路径中三条 team_id 为 NULL、一条为团队 |
// | 2 | 同一成员属两队、两会话交替派发：工具面互不混入 + 两个独立运行键 | 缺口 A（本文件「缺口 A」用例） |
// | 3 | 团队加/删能力 → 空闲换芯后工具面相应出现/消失 | 换芯行为：tests/agent/team-capability-respawn.test.ts (a)(b) +「team:addCapability / removeCapability：写成功即换芯…」；归零边沿重建：tests/agent/runtime-scope-stop.test.ts A-3；「重建后的 opts 真的带上/摘掉新能力」→ 缺口 B（本文件） |
// | 4 | 停止成员 → 全部作用域销毁 + last_running=0；止损回执触发源正确 | tests/agent/runtime-scope-stop.test.ts A-1b（全停 + 电平）；tests/agent/dispatch-user-stop-receipt.test.ts（止损回执真相）；tests/agent/resource-ops-restart.test.ts AL-R21 归因锁（触发源字面量） |
// | 5 | 停止单个作用域只暂停本作用域任务 | tests/agent/runtime-scope-stop.test.ts A-2 |
// | 6 | 团队解散后存量会话 team_id 为 NULL → 回落基础作用域 | DB 层：tests/storage/team-capabilities-migration.test.ts「删团队：能力级联清空、会话 team_id 置 NULL」+ tests/agent/team-capability-respawn.test.ts「team:delete：先停后删…」；路由回落基础作用域 → 缺口 C（本文件） |
// | 7 | 派发子 agent 落在同一团队作用域，不串基础作用域 | 缺口 D（矩阵登记）：tests/agent/router-scope.test.ts「routeDispatch 按会话作用域取 runner（§7.1）」用例 6——子任务与 PM 周期语境通知都落团队作用域 runner，基础作用域 runner 零触碰（用例 6 只断言基础 vs team-1 对照，不涉别队） |
// | 8 | buildDispatchSnapshot 按作用域过滤 | tests/agent/spawn-helpers-team-scope.test.ts「buildDispatchSnapshot 按作用域过滤（§5.2）」两用例 |
// | 9 | 任务恢复沿用原作用域 | runner 命中面：tests/task/task-scope.test.ts「resumeTask 按执行会话作用域取 runner（§7.3）」两用例；run 记账形态 + ensureMemberRuntime 调用形状（(m1, {m1, T1})）→ 缺口 E（本文件） |
// | 10 | 迁移 094 后旧库行为不变 | tests/storage/team-capabilities-migration.test.ts 全部（094 注册且末位、表结构、FK/CHECK、CASCADE/SET NULL） |
// | 11 | 停止单个作用域不落定别的作用域在途链 | tests/agent/runtime-scope-stop.test.ts 用例 B（真实入口两跳透传 + teamFilter） |
// | 12 | 成员配置变更/插件重载后，团队作用域重建读到新配置 | 缺口 F（本文件） |
// | 13 | 团队会话里建的看板任务，执行会话继承团队 | 缺口 G（本文件）；create_task 落 source_session_id 写入点由 tests/im/session-team-link.test.ts「挂团会话里建的任务继承 source_session_id；普通会话不继承」锁 |
// | 14 | 能力变更只登记活作用域；未建立的首次拉起即生效 | tests/agent/team-capability-respawn.test.ts (a)(b)（D8 只认注册表活作用域、别队/基础零波及、零登记残留）；首次拉起即生效：tests/agent/spawn-helpers-team-scope.test.ts「带 teamId：团队 MCP 与技能进入工具面，opts.teamId 定型」 |
//
// ═══ 缺口夹具纪律（任务书 §二 / momo-test-rules）═══
// 真实迁移链 + AP_USER_DATA_DIR 临时目录 + 真实团队/会话/任务行；buildSpawnOpts 恒真。
// 替身只打在两处：spawn 边界（runtime-spawner.spawnForAgent → 假 child，顺带记录
// runtimeConfig 供缺口 F 断言）与 start-chain 之下的拉起通道（runtime-registry.
// startAgentRuntime——经 vi.hoisted overrides 缝隙按用例切换，缺省全透传真实现）。
// start-chain 本身不替身（见下方 mock 处注释）。任何用例都不真的 spawn 子进程。
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';
import type { RuntimeScope } from '../../src/main/agent/runtime-scope';
import type { AgentRunner } from '../../src/main/agent/agent-runner';
import type { AgentDefinition } from '../../src/main/agent/types';

// ─── hoisted 替身状态（vi.mock 工厂与用例体共享） ───────────────────────────
const { mockSend, overrides, respawned, respawnPlaceholders, spawnedRuntimeConfigs } =
  vi.hoisted(() => ({
  // stream-relay 的 BrowserWindow 推送在测试环境静默降级（runtime-scope-stop 同款）
  mockSend: vi.fn<(channel: string, payload?: unknown) => void>(),
  // 拉起通道缝隙：置 null = 全真。缺口 B / E 置 startAgentRuntime（记 (opts, scope) +
  // 放 runner 占位）；缺口 F 恒 null（真实注册链 + spawn 边界替身）。
  overrides: {
    startAgentRuntime: null as null | ((opts: AgentRuntimeOpts, scope?: RuntimeScope) => Promise<void>),
  },
  // 缺口 B / E：startAgentRuntime 替身收到的 (opts, scope) 与其放进去的占位 runner 记录
  respawned: [] as Array<{ opts: AgentRuntimeOpts; scope: RuntimeScope | null }>,
  respawnPlaceholders: [] as AgentRunner[],
  // 缺口 F：spawn 边界收到的 runtimeConfig（= buildSpawnOpts 产物）记录
  spawnedRuntimeConfigs: [] as AgentRuntimeOpts[],
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

// ─── 假 child：spawnForAgent 替身的返回物（runtime-scope-stop 同款最小形状） ──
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

// spawn 边界替身：spawnForAgent 记录 runtimeConfig（buildSpawnOpts 的真产物）并返回假
// child——缺口 F 的「懒拉起读到新配置」断言面；其余用例只是防真 spawn 的保险。
// 注意：这里**不** importOriginal——裸工厂避免 actual 子图实例化与 runtime-registry 的
// mock 物化互相踩（实测 importOriginal 会让 start-chain 绑定到未 mock 的注册表实例）。
// runtime-registry 只消费本模块的 spawnForAgent 与 SpawnedRuntime（类型），裸工厂足够。
vi.mock('../../src/main/agent/runtime-spawner', () => ({
  spawnForAgent: vi.fn(async (req: { assignmentId: string; runtimeConfig: AgentRuntimeOpts }) => {
    spawnedRuntimeConfigs.push(req.runtimeConfig);
    return {
      child: fake.make(),
      assignmentId: req.assignmentId,
      spawnedAt: Date.now(),
    };
  }),
}));

// RouterService lazy 启动替身：真实 startAgentRuntime 的首次注册会触发
// ensureRouterService——替身掉避免真 RouterService 的清扫计时器挂在测试进程上
vi.mock('../../src/main/agent/router-bootstrap', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, ensureRouterService: vi.fn(async () => undefined) };
});

// 拉起通道缝隙（缺省全真——overrides.startAgentRuntime 为 null 时原样透传真实现）。
// 两条实测纪律（踩坑记录，动 mock 布局前先读）：
//   ① start-chain **不替身**：它的 startAgentRuntime 绑定落在哪一个注册表实例上，
//     取决于模块物化次序——只有当本文件对 start-chain / runtime-registry 的 import
//     先于其他会触达注册表的 import（见下方 import 顺序）时，绑定才落在本 mock 的
//     命名空间上，ensureMemberRuntime → startAgentRuntime 链才能被观测（曾实测：
//     import 顺序不对时替身零调用、真注册链静默旁路，缺口 B/E 全空转）。
//   ② runtime-spawner 用裸工厂（不 importOriginal）：actual 子图实例化与
//     runtime-registry 的 mock 物化互相踩时同样会绑定漂移；注册表只消费本模块的
//     spawnForAgent 与 SpawnedRuntime（类型），裸工厂足够。
vi.mock('../../src/main/agent/runtime-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/runtime-registry')>();
  return {
    ...actual,
    startAgentRuntime: vi.fn(async (opts: AgentRuntimeOpts, scope?: RuntimeScope): Promise<void> => {
      if (overrides.startAgentRuntime) return overrides.startAgentRuntime(opts, scope);
      return actual.startAgentRuntime(opts, scope);
    }),
  };
});

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
// 这两个 import 必须保持在最前（紧跟 storage/db）——start-chain 的注册表绑定依赖模块
// 物化次序，见上方 mock 处的踩坑记录 ①；动 import 顺序前先读那段注释。
import { ensureMemberRuntime } from '../../src/main/agent/start-chain';
import {
  createTaskDrivenRuntime,
  stopAgentRuntime,
  requestRespawnForTeamScopes,
  __clearRuntimeRegistryForTest,
  agentRunners,
} from '../../src/main/agent/runtime-registry';
import {
  setKeytarBackendForTest,
  setSecret,
  type KeytarLike,
} from '../../src/main/storage/keychain';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import { addMember, saveAgentDefinition } from '../../src/main/agent/crud';
import { createTeam, deleteTeam } from '../../src/main/agent/team';
import { addTeamCapability, removeTeamCapability } from '../../src/main/agent/team-capabilities';
import { setAssignmentDeltas } from '../../src/main/agent/assignment-capabilities';
import { buildSpawnOpts } from '../../src/main/agent/spawn-helpers';
import {
  baseScope,
  runtimeKey,
  scopeForSession,
} from '../../src/main/agent/runtime-scope';
import { RouterService } from '../../src/main/agent/router-service';
import { createCollabSession } from '../../src/main/im/session-ops';
import { getSession } from '../../src/main/storage/sessions/repo';
import { updateTask, getTask } from '../../src/main/storage/tasks/repo';
import { insertTaskWithRelations } from '../../src/main/task/relations';
import { startRun } from '../../src/main/task/lifecycle-runs';
import { resumeTask } from '../../src/main/task/resume';
import { startTask } from '../../src/main/task/starter';
import { createTask } from '../../src/main/agent/tools/task-tools';
import { __clearLaneForTest } from '../../src/main/agent/session-lane';

// ─── 夹具 ───────────────────────────────────────────────────────────────────

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-team-scope-regression-${Date.now()}-${process.pid}`,
);

const WS = 'ws1';
const PROVIDER = 'pid';

let m1 = '';
let peerId = '';
let T1 = '';
let T2 = '';

/** 定义对象（spawn-helpers-team-scope 同款形状；provider 指向夹具供应商行） */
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

/** fake keytar 后端（进程内 Map；缺口 B 的真实 ensureMemberRuntime 链 resolveApiKey 用） */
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

/** 结构子集假 runner（RouterService 各路径只消费 executeTask / steer / notifyCycleContext）。
 *  steer 恒 false：占道循环 a 步注入不成 → b 步收死条目 → d 步重新派发——同会话第二条
 *  消息仍走 executeTask 计数（真 runner 的 steer 成功会把后续消息变注入）。 */
function fakeRunner() {
  return {
    executeTask: vi.fn().mockResolvedValue({ streamSessionId: 'ss-x' }),
    steer: vi.fn((): boolean => false),
    notifyCycleContext: vi.fn(),
  };
}

/** runner 占位（缺口 B/E 的拉起替身放进 agentRunners 的对象）：换芯的下一轮 stop 会调
 *  destroy()、requestRespawnForTeamScopes 会探 busy——两处都要有真实形状。 */
function placeholderRunner(): AgentRunner {
  return {
    executeTask: vi.fn(async () => ({ streamSessionId: 'ss-placeholder' })),
    steer: vi.fn((): boolean => false),
    destroy: vi.fn(),
    get busy(): boolean {
      return false;
    },
  } as unknown as AgentRunner;
}

/** 真实 buildSpawnOpts 装配（不传 teamId = 基础作用域调用形态） */
async function buildOpts(input?: { teamId?: string }): Promise<AgentRuntimeOpts> {
  return buildSpawnOpts({
    instanceId: m1,
    agentUserId: 'agent-m1',
    workspaceId: WS,
    workspaceDir: '/tmp',
    def: makeDef('def1', 'a'),
    llmApiKey: 'k',
    ...(input && 'teamId' in input ? { teamId: input.teamId } : {}),
  });
}

function teamKeyOf(teamId: string): string {
  return runtimeKey({ instanceId: m1, teamId });
}

/** 读成员 last_running 电平（成员级停止翻 0、重建写回 1 的可观测面） */
function lastRunningOf(instanceId: string): number {
  const row = getDb()
    .prepare('SELECT last_running FROM workspace_agent_members WHERE instance_id = ?')
    .get(instanceId) as { last_running: number } | undefined;
  return Number(row?.last_running ?? -1);
}

beforeEach(async () => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();

  const db = getDb();
  db.prepare(
    `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default)
     VALUES (?, 'P', 'https://api.test.com', 'provider.pid.api_key', null, 0)`,
  ).run(PROVIDER);
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES ('ws1', 'WS一', '', '/tmp', 0, '@owner:s', '📁')`,
  ).run();
  saveAgentDefinition(makeDef('def1', 'a'));
  saveAgentDefinition(makeDef('def2', 'b'));
  m1 = (await addMember('ws1', 'def1', 'agent-m1')).instanceId;
  peerId = (await addMember('ws1', 'def2', 'agent-peer')).instanceId;
  // m1 同属两队（队长身份；createTeam 要求 ≥2 成员，peer 凑数）
  T1 = createTeam('ws1', '甲队', '⛰️', [m1, peerId], m1).id;
  T2 = createTeam('ws1', '乙队', '🌊', [m1, peerId], m1).id;
  // 能力合法性校验的读源：技能已安装（skill_definitions）、MCP 已注册（mcp_definitions）
  db.prepare(
    `INSERT INTO skill_definitions (id, name, slug, version, description, cache_path)
     VALUES ('sk1', 'Code Review', 'code-review', '1.0.0', '代码审查', '/tmp/skills/code-review')`,
  ).run();
  db.prepare(
    `INSERT INTO mcp_definitions (id, name, version, transport, command)
     VALUES ('mcp1', 'github', '1.0.0', 'stdio', 'npx')`,
  ).run();

  setKeytarBackendForTest(fakeKeytar);
  await setSecret(`provider.${PROVIDER}.api_key`, 'k');
  __clearRuntimeRegistryForTest();
  __clearLaneForTest();
  __setElectronApisForTest({
    BrowserWindow: {
      getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
    },
  });
});

afterEach(() => {
  overrides.startAgentRuntime = null;
  respawned.length = 0;
  respawnPlaceholders.length = 0;
  spawnedRuntimeConfigs.length = 0;
  setKeytarBackendForTest(null);
  __setElectronApisForTest(null);
  __clearRuntimeRegistryForTest();
  __clearLaneForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ─── 用例 ───────────────────────────────────────────────────────────────────

describe('团队作用域回归锁缺口补齐（§12）', () => {
  it('缺口 A（§12-2）：同一成员属两队——三作用域运行键并存、工具面互不混入；交替派发各落各队', async () => {
    // 1) 三个作用域各自经真实 buildSpawnOpts 装配（团队层能力各随其队）+ createTaskDrivenRuntime 在册
    addTeamCapability(T1, 'mcp', 'github');
    addTeamCapability(T2, 'skill', 'code-review');
    const baseOpts = await buildOpts();
    const t1Opts = await buildOpts({ teamId: T1 });
    const t2Opts = await buildOpts({ teamId: T2 });
    createTaskDrivenRuntime(baseOpts, baseScope(m1));
    createTaskDrivenRuntime(t1Opts, { instanceId: m1, teamId: T1 });
    createTaskDrivenRuntime(t2Opts, { instanceId: m1, teamId: T2 });

    const baseKey = runtimeKey(baseScope(m1));
    const t1Key = teamKeyOf(T1);
    const t2Key = teamKeyOf(T2);
    // 三个独立运行键同时存在（基础 = instanceId 本身，团队各带 @teamId）
    expect(agentRunners.has(baseKey)).toBe(true);
    expect(agentRunners.has(t1Key)).toBe(true);
    expect(agentRunners.has(t2Key)).toBe(true);

    // 工具面互不混入：T1 只带团队 MCP；T2 只带团队技能；基础两者皆无
    expect(t1Opts.mcpNames).toContain('github');
    expect(t1Opts.skills?.map((s) => s.slug)).not.toContain('code-review');
    expect(t2Opts.skills?.map((s) => s.slug)).toContain('code-review');
    expect(t2Opts.mcpNames).not.toContain('github');
    expect(baseOpts.mcpNames).not.toContain('github');
    expect(baseOpts.skills?.map((s) => s.slug)).not.toContain('code-review');

    // 2) 交替派发：T1 / T2 会话各两条——两个团队 runner 各 2 次，基础 runner 0 次
    const s1 = createCollabSession('ws1', '甲队会话', { type: 'team', teamId: T1 }).id;
    const s2 = createCollabSession('ws1', '乙队会话', { type: 'team', teamId: T2 }).id;
    const baseRunner = fakeRunner();
    const t1Runner = fakeRunner();
    const t2Runner = fakeRunner();
    const svc = new RouterService({
      runners: new Map<string, AgentRunner>([
        [baseKey, baseRunner as unknown as AgentRunner],
        [t1Key, t1Runner as unknown as AgentRunner],
        [t2Key, t2Runner as unknown as AgentRunner],
      ]),
    });
    await svc.routeUserChat({ sessionId: s1, assignmentId: m1, body: '甲队第一条' });
    await svc.routeUserChat({ sessionId: s2, assignmentId: m1, body: '乙队第一条' });
    await svc.routeUserChat({ sessionId: s1, assignmentId: m1, body: '甲队第二条' });
    await svc.routeUserChat({ sessionId: s2, assignmentId: m1, body: '乙队第二条' });

    expect(t1Runner.executeTask).toHaveBeenCalledTimes(2);
    expect(t2Runner.executeTask).toHaveBeenCalledTimes(2);
    expect(baseRunner.executeTask).not.toHaveBeenCalled();
    // 落点会话各归各队（第一条 call 的执行会话就是发起会话）
    const firstT1 = t1Runner.executeTask.mock.calls[0]![0] as { executionSessionId: string };
    const firstT2 = t2Runner.executeTask.mock.calls[0]![0] as { executionSessionId: string };
    expect(firstT1.executionSessionId).toBe(s1);
    expect(firstT2.executionSessionId).toBe(s2);
  });

  it('缺口 B（§12-3）：换芯后工具面真的变了——重建 runner 携带新能力，删能力后消失', async () => {
    // startAgentRuntime 替身：记下 (opts, scope) 并同步放 runner 占位——否则 drain 的
    // 后续步骤（下一轮 stop / busy 探测）无处落。buildSpawnOpts 与 ensureMemberRuntime 全真。
    overrides.startAgentRuntime = async (opts, scope) => {
      const placeholder = placeholderRunner();
      respawned.push({ opts, scope: scope ?? null });
      respawnPlaceholders.push(placeholder);
      agentRunners.set(runtimeKey(scope ?? baseScope(opts.instanceId)), placeholder);
    };

    // 换芯前装配：T1 作用域在册，opts 不含 github
    const before = await buildOpts({ teamId: T1 });
    expect(before.mcpNames).not.toContain('github');
    createTaskDrivenRuntime(before, { instanceId: m1, teamId: T1 });
    const t1Key = teamKeyOf(T1);
    const r0 = agentRunners.get(t1Key);
    expect(r0).toBeDefined();

    // 加能力 → 空闲活作用域立即换芯：runner 是新对象，新作用域的 opts 真的带上 github
    addTeamCapability(T1, 'mcp', 'github');
    await requestRespawnForTeamScopes(T1);

    const r1 = agentRunners.get(t1Key);
    expect(r1).toBeDefined();
    expect(r1).not.toBe(r0);
    expect(respawned).toHaveLength(1);
    expect(respawned[0]!.scope).toEqual({ instanceId: m1, teamId: T1 });
    expect(respawned[0]!.opts.mcpNames).toContain('github');
    expect(respawned[0]!.opts.teamId).toBe(T1);

    // 删能力 → 再换芯 → 新 opts 不含 github（出现与消失同一条重建链）
    removeTeamCapability(T1, 'mcp', 'github');
    const r1Before = agentRunners.get(t1Key);
    await requestRespawnForTeamScopes(T1);

    const r2 = agentRunners.get(t1Key);
    expect(r2).toBeDefined();
    expect(r2).not.toBe(r1Before);
    expect(respawned).toHaveLength(2);
    expect(respawned[1]!.opts.mcpNames).not.toContain('github');
    // 第一轮换芯放进来的占位 runner 确实被第二轮换芯的 stop 步骤销毁过
    expect((respawnPlaceholders[0] as unknown as { destroy: Mock }).destroy).toHaveBeenCalledTimes(1);
  });

  it('缺口 C（§12-6）：团队解散后存量会话 team_id 置 NULL，路由回落基础作用域', async () => {
    const s = createCollabSession('ws1', '挂团会话', { type: 'team', teamId: T1 }).id;
    expect(getSession(s)!.teamId).toBe(T1);

    // 基础 runner 在册可派发；团队键留一个旧 runner——解散前消息落团队 runner，
    // 解散后同会话的下一条消息必须改落基础 runner（回落本身可区分，防「恒基础」假绿）
    const baseKey = runtimeKey(baseScope(m1));
    const baseRunner = fakeRunner();
    const staleTeamRunner = fakeRunner();
    const svc = new RouterService({
      runners: new Map<string, AgentRunner>([
        [baseKey, baseRunner as unknown as AgentRunner],
        [teamKeyOf(T1), staleTeamRunner as unknown as AgentRunner],
      ]),
    });
    await svc.routeUserChat({ sessionId: s, assignmentId: m1, body: '解散前一条' });
    expect(staleTeamRunner.executeTask).toHaveBeenCalledTimes(1);
    expect(baseRunner.executeTask).not.toHaveBeenCalled();

    deleteTeam(T1);

    // 存量会话 team_id 置 NULL（FK SET NULL）→ 作用域解析回落基础
    expect(getSession(s)!.teamId).toBeNull();
    expect(scopeForSession(s, m1)).toEqual({ instanceId: m1, teamId: null });

    // 同一会话的下一条消息命中基础 runner；旧团队 runner 不再收到第二条
    await svc.routeUserChat({ sessionId: s, assignmentId: m1, body: '解散后第一条' });
    expect(baseRunner.executeTask).toHaveBeenCalledTimes(1);
    expect(staleTeamRunner.executeTask).toHaveBeenCalledTimes(1); // 只有解散前那一条
  });

  it('缺口 E（§12-9）：任务恢复沿用原作用域——ensureMemberRuntime 收到团队作用域，runner 取团队键', async () => {
    // 团队执行会话 + 任务行（insertTaskWithRelations + in_progress + 执行会话 +
    // 指派 m1）+ startRun 记账（run 在跑的恢复形态，照 resume.test.ts 夹具层次）
    const sess = createCollabSession('ws1', '团队执行会话', { type: 'team', teamId: T1 }).id;
    const task = insertTaskWithRelations(
      { workspaceId: WS, title: '团队任务', creatorUserId: '@o', assigneeAgentId: m1 },
      {},
    );
    updateTask(task.id, { status: 'in_progress', executionSessionId: sess });
    startRun(task.id, { trigger: 'initial', executionSessionId: sess });

    // 拉起通道替身：startAgentRuntime 收到的 scope 即 ensureMemberRuntime 原样透传的
    // 作用域（生产代码 1:1 透传 + 幂等预检在先，且团队键无预放 runner——本跳必然发生）
    // ——收到 (opts, {m1, T1}) ⟺ ensureMemberRuntime 被以 (m1, {m1, T1}) 调用；
    // 替身把 runner 占位放到**被请求的作用域键**上。基础键另放一个占位——若作用域解析
    // 回归成基础，resumeTask 会静默命中它，本条红
    const teamRunner = fakeRunner();
    const baseRunner = fakeRunner();
    overrides.startAgentRuntime = async (opts, scope) => {
      respawned.push({ opts, scope: scope ?? null });
      agentRunners.set(runtimeKey(scope ?? baseScope(opts.instanceId)), teamRunner as unknown as AgentRunner);
    };
    agentRunners.set(runtimeKey(baseScope(m1)), baseRunner as unknown as AgentRunner);

    const result = await resumeTask(task.id);
    expect(result.streamSessionId.length).toBeGreaterThan(0);

    // ensureMemberRuntime 恰被以 (m1, {m1, T1}) 调用一次（团队作用域，非缺省基础形态）
    expect(respawned).toHaveLength(1);
    expect(respawned[0]!.scope).toEqual({ instanceId: m1, teamId: T1 });
    expect(respawned[0]!.opts.instanceId).toBe(m1);

    // runner 取的是团队键：派发落团队占位 runner，基础占位零触碰
    expect(teamRunner.executeTask).toHaveBeenCalledTimes(1);
    const sent = teamRunner.executeTask.mock.calls[0]![0] as { executionSessionId: string };
    expect(sent.executionSessionId).toBe(sess);
    expect(baseRunner.executeTask).not.toHaveBeenCalled();
  });

  it('缺口 F（§12-12）：成员配置变更全停后，团队作用域懒拉起读到新配置', async () => {
    // 基础 + T1 作用域都在册
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    createTaskDrivenRuntime(await buildOpts({ teamId: T1 }), { instanceId: m1, teamId: T1 });

    // 成员级停止（照 resource-ops-restart 的真实入口 + DB 效应观察）
    await stopAgentRuntime({ kind: 'member', instanceId: m1 }, { by: 'system', cause: '插件重载' });
    expect(agentRunners.has(runtimeKey(baseScope(m1)))).toBe(false);
    expect(agentRunners.has(teamKeyOf(T1))).toBe(false);
    expect(lastRunningOf(m1)).toBe(0);

    // 变更成员配置：delta 新加 MCP（github 是已注册名——不用悬空引用语义，锁
    // 的是「懒拉起重读成员 delta」而不是悬空保留行为）。团队层的 github 先摘掉，
    // 让「重建后的工具面含 github」只能来自成员 delta（有区分度）
    removeTeamCapability(T1, 'mcp', 'github');
    setAssignmentDeltas(m1, {
      addedTools: [],
      removedTools: [],
      addedMcps: ['github'],
      removedMcps: [],
      addedSkills: [],
      removedSkills: [],
      addedPluginTools: [],
      removedPluginTools: [],
    });

    // 以团队作用域懒拉起：buildSpawnOpts 真、spawn 边界替身（spawnForAgent 记 runtimeConfig）
    await ensureMemberRuntime(m1, { instanceId: m1, teamId: T1 });

    // 重建走真实注册路径：团队键回到注册表、成员在线态写回 1
    expect(agentRunners.has(teamKeyOf(T1))).toBe(true);
    expect(lastRunningOf(m1)).toBe(1);
    // spawn 只发生一次（被请求的团队作用域；基础作用域不被顺带拉起——U4 懒拉起语义）
    expect(spawnedRuntimeConfigs).toHaveLength(1);
    // 新配置生效：重建的 spawn opts 带成员 delta 新加的 MCP（团队层已摘，只能来自
    // delta），且仍是团队作用域身份
    expect(spawnedRuntimeConfigs[0]!.mcpNames).toContain('github');
    expect(spawnedRuntimeConfigs[0]!.teamId).toBe(T1);
  });

  it('缺口 G（§12-13）：团队会话里建的看板任务，执行会话继承团队', async () => {
    const sT = createCollabSession('ws1', '挂团会话', { type: 'team', teamId: T1 }).id;
    // 队长在挂团会话里 create_task（sourceSessionId 继承的 P1 写入点已由
    // session-team-link.test.ts 锁）——带指派目标 → assigned
    const task = await createTask({
      workspaceId: WS,
      title: '团队里的活',
      creatorUserId: 'owner',
      sourceSessionId: sT,
      assigneeAgentId: m1,
    });
    expect(task.sourceSessionId).toBe(sT);
    expect(task.status).toBe('assigned');

    // 启动：source_session 分支复用来源会话，不新建执行会话
    const started = await startTask(task.id);
    expect(started.executionSessionId).toBe(sT);
    expect(started.createdNewRoom).toBe(false);
    // 执行会话 = 挂团会话 → 继承团队
    expect(getSession(sT)!.teamId).toBe(T1);
    expect(getTask(task.id)!.executionSessionId).toBe(sT);
    // 其成员在该执行会话里保有团队能力：作用域解析落团队作用域（buildSpawnOpts
    // 以此 teamId 并入团队层——工具面含团队能力由 spawn-helpers-team-scope 锁）
    expect(scopeForSession(started.executionSessionId, m1)).toEqual({
      instanceId: m1,
      teamId: T1,
    });
  });
});
