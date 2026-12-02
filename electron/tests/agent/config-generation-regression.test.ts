// electron/tests/agent/config-generation-regression.test.ts
//
// 配置代际回归锁收口（2026-12-02 池内换芯设计 §7 十二条锁对照矩阵 + 缺口补齐；T3）。
// 纯测试任务：不改生产代码。矩阵逐条核过既有测试（T1 池子代际 / T2 注册表重配置
// 已落的用例，文件 + 用例名以实际代码为准）；缺口 A / B / C / D / E / F 落在本文件。
// 测试卫生（T2 评审遗留）落在 team-capability-reconfigure.test.ts 与
// team-scope-regression.test.ts（见各自文件内改动处注释）。
//
// ═══ §7 对照矩阵（12 条 → 文件 / 用例）═══
//
// | §7 | 锁 | 已有覆盖（逐条核过实际用例名） |
// |---|---|---|
// | 1 | `reconfigure` 杀空闲旧代际（预热 + 未借出常驻）、代际同步 +1、后台补新代际 | tests/agent/warm-pool-generation.test.ts「锁 1：reconfigure 杀空闲旧代际（预热 + 未借出常驻），代际同步 +1，后台补新代际」 |
// | 2 | `acquire` 只发当前代际；旧代际在用只跳过不销毁 | 同上「锁 2：acquire 只发当前代际——旧代际预热条目被销毁而非发出（补预热未完成时现孵新代际）」+「锁 2b：旧代际且仍在借（borrowCount > 0）的常驻条目被跳过——不销毁、不外发，归还时才按代际销毁」+「锁 2d：两个回合共用一个常驻——A 归还不杀不重武装，B（最后借者）归还才按旧代际销毁」（借用计数，附录 A D16）；注册表级在跑窗口的同一语义 → 缺口 B（本文件） |
// | 3 | `releaseResident` 旧代际销毁、新代际入表 | 同上「锁 3：releaseResident 按代际——旧代际归还即销毁不入表；新代际入表且借用计数为 0」 |
// | 4 | 在途 warm 晚孵的旧代际被清 | 同上「锁 4：在途 warm 晚于代际自增孵出的 child 标旧代际——reconfigure 等在途 warming 后清掉」 |
// | 5 | `destroyAll` 终态 | 同上「锁 5：destroyAll 终态——在途 warm 晚到的 child 被 kill 不入池；acquire 抛「已销毁」」「锁 5b：冷启动 acquire 挂起时 destroyAll——…」「锁 5c：destroyAll 后 releaseResident 直接销毁、不入常驻表」 |
// | 6 | `reconfigureMemberRuntime` 各活作用域按自己的 teamId 重算、runner 不变 | tests/agent/runtime-reconfigure.test.ts「锁 6：成员三个活作用域各按自己的 teamId 重算——runner 对象不变，补预热的新配置各归各队」 |
// | 7 | 回合在跑时重配置：不杀、归还销毁、下回合新配置 | 同上「锁 7：回合在跑时重配置——子进程未被 kill；归还即销毁（旧代际）；下一回合新配置」+ tests/agent/team-capability-reconfigure.test.ts「(b) 回合在跑：重配置绝不 mid-turn 杀在跑回合；归还即销毁（旧代际）；下一回合新配置」；旧代际泄漏专项（含并发 acquire 拿新代际）→ 缺口 B（本文件）。注：锁 7 的「归还即销毁」走的是 `release` 路径（回合子进程非常驻条目），代际归因在缺口 B（常驻借出的归还路径）单列 |
// | 8 | 自改类 op 立即重配置、不再等归零边沿；'next-turn' 返回值不变 | tests/agent/runtime-reconfigure.test.ts「锁 8：updateCapabilities 自改路径——立即重配置、不再停机（effectiveFrom next-turn）」（resource-ops 成员分支自改处）；定义级分支：tests/agent/resource-ops-restart.test.ts「updateProfile 自改（caller 是该 def 的运行成员）：即时重配置 + next-turn（不再等归零边沿）」「updateCapabilities definition 分支自改：豁免批量重配置 + 即时重配置（effectiveFrom next-turn）」 |
// | 9 | 成员能力 / 模型变更、改定义三条路径不再 stopAgentRuntime | tests/agent/runtime-reconfigure.test.ts「锁 9a：updateCapabilities 他人在跑——重配置不停机（restarted: true、last_running 不变）」「锁 9b：agent:updateDefinition（crud 改定义路径）——不再停机，返回 stoppedInstanceIds: [] + reconfiguredInstanceIds」 |
// | 10 | 插件停用 / 重载仍停；默认 agent 切换不重启 | 插件停用：tests/plugin/setenabled-rebuild.test.ts「停用 → 重建该 ws 成员 + 该插件 MCP 池失效」「停用清池次序锁（终审 I-2 修复锁，spec §7.2）：stop 全部成员 → invalidate → start」；重载：tests/plugin/reload.test.ts「启用 workspace 存在 → 对该 workspace 的运行实例 stop→start（Review Focus #4）」；默认 agent：tests/agent/runtime-reconfigure.test.ts「锁 10b：切换默认 agent 的 IPC 不再重启任何运行时（D8）」 |
// | 11 | 成员移除 / 定义删除 / 团队解散 / 用户停止仍停 | 用户停止：tests/agent/ipc-stop-start.test.ts「停止 task-driven agent：销毁 runner + 写 last_running=0」；成员移除：tests/agent/remove-assignment.test.ts「非 leader 成功：行删除 + runtime 停止 + override keychain 清理」；定义删除：tests/agent/definition-impact.test.ts「AL-R21 归因锁（L17）：级联停止的触发源 = { by: "user", cause: "定义删除" }」；团队解散：tests/agent/team-capability-reconfigure.test.ts「team:delete：先停后删——挂团会话任务转 paused、…」 |
// | 12 | runner-lookup-lock 与空闲回收保持绿；删除的机制无残留引用 | tests/agent/runner-lookup-lock.test.ts（允许清单）+ tests/agent/team-scope-idle.test.ts (a)–(g)（其中 (f)「池内重配置不打断回收面」为换芯改动后的追加锁）；grep 锁 → 缺口 D（本文件） |
//
// ═══ 缺口（任务书 §二）═══
// A 工作空间能力分配增删（D11）→ reconfigureWorkspaceRuntime：两在线成员（其一含
//   团队作用域）+ 一离线成员——在线成员全部作用域重配置、团队作用域保留团队能力、
//   离线成员零动作
// B 旧代际泄漏专项：回合借出的子进程在 reconfigure 后不被杀 → 并发 acquire 拿新
//   代际 → 回合归还即销毁且不入任何表
// C dispose 撞上在途重配置：重算挂在闸门上时销毁作用域 → 放开后早退（不回写
//   scopeConfigs、不动已销毁的池）、晚到的子进程被终态池 kill
// D grep 锁：十一个被删符号（含 pendingRespawn）与 `__…[Rr]espawn…ForTest` 后门
// 形态在 electron/src 与 electron/tests 非注释行零引用
// E 同键并发两次重配置：终态 = 第二次的配置、代际 2、池里无代际 0/1 条目
//   （team-capability-reconfigure.test.ts 已锁串行次序与「后发起者赢」，本文件补
//   池内容物断言）
// F 重算失败只 warn、不断链：单作用域重算抛错 → 不上抛、warn 留痕一次、其余作用域
//   照常重配置、同键后继重配置正常执行
//
// 替身边界（momo-test-rules：只替身进程边界）：spawnForAgent → 假 child（记录每次
// 调用的 runtimeConfig 与 kill 次数；含挂起缝）；ensureRouterService → no-op；
// buildMemberRuntimeOpts 走真实链（闸门只加「算完即挂 / 定向抛错」缝）；DB 用真实
// 迁移链 + AP_USER_DATA_DIR 临时目录；IPC 用 ipcMain.handle 捕获（测生产 handler）。
// 任何用例都不真 spawn 子进程。
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ─── hoisted 替身状态（vi.mock 工厂与用例体共享） ───────────────────────────
const { fake, spawned, spawnEntered, spawnOverrides, ipcHandlers, mockSend, startChainGate, warnSpy } =
  vi.hoisted(() => {
  type Cb = (arg?: unknown) => void;
  interface FakeChild {
    pid: number;
    connected: boolean;
    exitCode: number | null;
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
      // 真实 fork 语义：运行中 exitCode 为 null（isChildAlive 健康检查的两个判据——
      // 缺了它 acquire 会把池条目 / 常驻条目当「已死亡」丢弃）
      exitCode: null,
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
    // 每次 spawnForAgent 调用的记录（runtimeConfig = spawn 闭包从 scopeConfigs 读到的实况）
    spawned: [] as Array<{ assignmentId: string; runtimeConfig: Record<string, unknown>; child: FakeChild }>,
    // 进入 spawn 的次数（挂起缝之前递增——「spawn 已进半程」的信号量）
    spawnEntered: { n: 0 },
    // spawn 挂起缝：置位时 spawnForAgent 挂起直到该 promise resolve（缺口 C 的在途 warm）
    spawnOverrides: { hang: null as null | Promise<void> },
    // electron.ipcMain.handle 捕获（缺口 A 的 allocation:add/remove 测生产 handler）
    ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
    mockSend: vi.fn<(channel: string, payload?: unknown) => void>(),
    // buildMemberRuntimeOpts 闸门（缺口 C / E / F / T2）：gates 队列非空时每次重算按序
    // 消费一个闸门、算完 opts 后挂起不落定（模拟 resolveApiKey / buildSpawnOpts 慢）；
    // failFor 定向抛错且**默认一次性**（抛一次后自动清空——缺口 F 的「r1 失败、排在其后
    // 的 r2 成功」需要后继重算读到恢复后的状态）；times 可放大到多次（T2 的「其它实例
    // 与 caller 都失败」需要两连击）；entered / computed 记录每次重算的进入与快照。
    // 缺省（队列空且 failFor 空）逐字透传真实现。
    startChainGate: {
      gates: [] as Promise<void>[],
      entered: { n: 0 },
      computed: [] as Array<Record<string, unknown>>,
      failFor: null as null | { teamId: string | null; message: string; times?: number },
    },
    // logger.warn 替身（缺口 F 的「留痕一次」断言面）
    warnSpy: vi.fn((..._args: unknown[]) => undefined),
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

// mock logger：warn 走共享替身（缺口 F 断言面），其余静默
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: warnSpy, error: vi.fn(), debug: vi.fn() },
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

// member-runtime-opts 替身（importOriginal 透传真实现）：只在 buildMemberRuntimeOpts
// 上加「算完即挂」闸门与「定向抛错」缝。缺省逐字透传，其余用例零影响。
// （T6：重算链迁出 start-chain 后，缝随链迁到叶子模块 member-runtime-opts——
// 注册表的 doReconfigureScope 静态 import 它，替身照旧拦得到。）
vi.mock('../../src/main/agent/member-runtime-opts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/member-runtime-opts')>();
  return {
    ...actual,
    buildMemberRuntimeOpts: async (instanceId: string, teamId: string | null) => {
      startChainGate.entered.n += 1;
      if (startChainGate.failFor && startChainGate.failFor.teamId === teamId) {
        // 默认一次性：清空后再抛——排队在同一链位上的后继重算读到恢复后的状态；
        // times > 1 时按剩余次数递减（T2 的两连击注入）
        const message = startChainGate.failFor.message;
        const remaining = startChainGate.failFor.times ?? 1;
        if (remaining <= 1) startChainGate.failFor = null;
        else startChainGate.failFor.times = remaining - 1;
        throw new Error(message);
      }
      const opts = await actual.buildMemberRuntimeOpts(instanceId, teamId);
      startChainGate.computed.push(opts as unknown as Record<string, unknown>);
      if (startChainGate.gates.length > 0) {
        const h = startChainGate.gates.shift()!;
        await h;
      }
      return opts;
    },
  };
});

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { updateTask } from '../../src/main/storage/tasks/repo';
import { ledgerInsertDispatch } from '../../src/main/agent/dispatch-task-ledger';
import {
  setKeytarBackendForTest,
  setSecret,
  type KeytarLike,
} from '../../src/main/storage/keychain';
import { saveAgentDefinition, addMember, reconfigureInstanceRuntimes } from '../../src/main/agent/crud';
import { createTeam } from '../../src/main/agent/team';
import { addTeamCapability } from '../../src/main/agent/team-capabilities';
import {
  createTaskDrivenRuntime,
  reconfigureScopeRuntime,
  reconfigureMemberRuntime,
  reconfigureTeamRuntime,
  reconfigureWorkspaceRuntime,
  destroyScopeRuntime,
  __clearRuntimeRegistryForTest,
  agentRunners,
  agentWarmPools,
} from '../../src/main/agent/runtime-registry';
import { baseScope, runtimeKey } from '../../src/main/agent/runtime-scope';
import { buildSpawnOpts } from '../../src/main/agent/spawn-helpers';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';
import type { UpdateCapabilitiesResult, UpdateProfileResult } from '../../src/main/agent/resource-ops';
import type { AgentDefinition } from '../../src/main/agent/types';

// 注册一次即可；用例从 ipcHandlers Map 取回调（缺口 A 只需 workspace 的 allocation 通道）
let registerAllocationHandlers: () => void;

const tmpRoot = path.join(os.tmpdir(), `ap-cfg-generation-${Date.now()}-${process.pid}`);

const WS = 'ws-cg';
const PROVIDER = 'prov-cg';
let m1 = '';
let m2 = '';
let m3 = '';
let T1 = '';
const def1 = 'def-cg-1';
const def2 = 'def-cg-2';
const def3 = 'def-cg-3';

/** fake keytar 后端（进程内 Map；真实 buildMemberRuntimeOpts → resolveApiKey 链解析用） */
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

/** 定义对象（runtime-reconfigure 同款形状；provider 指向夹具供应商行） */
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
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, 'WS', '/tmp/ws-cg', '@o')`,
  ).run(WS);
  db.prepare(
    `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default)
     VALUES (?, 'P', 'https://api.test', 'provider.prov-cg.api_key', 'm', 0)`,
  ).run(PROVIDER);
  saveAgentDefinition(makeDef(def1, 'a'));
  saveAgentDefinition(makeDef(def2, 'b'));
  saveAgentDefinition(makeDef(def3, 'c'));
  // 能力合法性校验的读源：MCP 已注册（mcp_definitions）、技能已安装（skill_definitions
  // ——listInstalled 的 marketplace 段从该表读）
  db.prepare(
    `INSERT INTO mcp_definitions (id, name, version, transport, command)
     VALUES ('mcp-cg', 'github', '1.0.0', 'stdio', 'npx')`,
  ).run();
  db.prepare(
    `INSERT INTO skill_definitions (id, name, slug, version, description, cache_path)
     VALUES ('sk-cg', 'Code Review', 'code-review', '1.0.0', '代码审查', '/tmp/skills/code-review')`,
  ).run();
}

async function seedMembersAndTeams(): Promise<void> {
  m1 = (await addMember(WS, def1, 'agent-m1')).instanceId;
  m2 = (await addMember(WS, def2, 'agent-m2')).instanceId;
  // workspace + def 唯一约束：m3 必须用第三个定义（成员行的唯一性按 (workspace, def) 判）
  m3 = (await addMember(WS, def3, 'agent-m3')).instanceId;
  T1 = createTeam(WS, '甲队', '⛰️', [m1, m2], m1).id;
  await setSecret(`provider.${PROVIDER}.api_key`, 'k');
}

/** 真实 buildSpawnOpts 装配（teamId 缺省 = 基础作用域调用形态） */
async function buildOpts(input?: { instanceId?: string; teamId?: string }): Promise<AgentRuntimeOpts> {
  const instanceId = input?.instanceId ?? m1;
  const defId = instanceId === m2 ? def2 : def1;
  return buildSpawnOpts({
    instanceId,
    agentUserId: `agent-${instanceId}`,
    workspaceId: WS,
    workspaceDir: '/tmp/ws-cg',
    def: makeDef(defId, instanceId === m2 ? 'b' : 'a'),
    llmApiKey: 'k',
    ...(input?.teamId ? { teamId: input.teamId } : {}),
  });
}

/** 读成员 last_running 电平（离线成员保持 0、重配置不动在线电平的可观测面） */
function lastRunningOf(instanceId: string): number {
  const row = getDb()
    .prepare('SELECT last_running FROM workspace_agent_members WHERE instance_id = ?')
    .get(instanceId) as { last_running: number } | undefined;
  return Number(row?.last_running ?? -1);
}

/** 把 spawned 记录的 runtimeConfig 还原成 AgentRuntimeOpts（断言用） */
function cfgOf(record: { runtimeConfig: Record<string, unknown> }): AgentRuntimeOpts {
  return record.runtimeConfig as unknown as AgentRuntimeOpts;
}

/** 按 (instanceId, teamId) 找 spawn 记录——取**最后**一条（同一作用域的初始预热
 *  记录在前、重配置补预热在后，断言面永远是「重算后的新配置」） */
function findCfg(instanceId: string, teamId: string | null): AgentRuntimeOpts | undefined {
  for (let i = spawned.length - 1; i >= 0; i -= 1) {
    const c = cfgOf(spawned[i]!);
    if (c.instanceId === instanceId && c.teamId === teamId) return c;
  }
  return undefined;
}

/** 回合 child 定位：acquire 后异步 replenish 会补 spawn——真正承载回合（收到
 *  task-config）的那一条（runtime-reconfigure 同款） */
function childOfRound(streamSessionId: string) {
  const hit = spawned.map((r) => r.child).find((c) =>
    (c.sent as Array<{ type?: string; streamSessionId?: string }>).some(
      (msg) => msg.type === 'task-config' && msg.streamSessionId === streamSessionId,
    ),
  );
  if (!hit) throw new Error(`未找到承载回合的 child：${streamSessionId}`);
  return hit;
}

/** 统计 logger.warn 中「运行时重配置失败」的留痕次数（按首参精确匹配——与其他
 *  warn 来源区分，缺口 F 的「留痕一次」断言面） */
function reconfigWarnCount(): number {
  return warnSpy.mock.calls.filter((c) => c[0] === '运行时重配置失败（旧代际继续服务）').length;
}

let roundSeq = 0;

beforeAll(async () => {
  // 动态 import：vi.mock 提升在静态 import 之前生效
  const wsMod = await import('../../src/main/workspace/ipc.handlers');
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
  startChainGate.gates.length = 0;
  startChainGate.entered.n = 0;
  startChainGate.computed.length = 0;
  startChainGate.failFor = null;
  warnSpy.mockClear();
  __clearRuntimeRegistryForTest();
  registerAllocationHandlers();
});

afterEach(() => {
  spawnOverrides.hang = null;
  startChainGate.gates.length = 0;
  startChainGate.failFor = null;
  setKeytarBackendForTest(null);
  __clearRuntimeRegistryForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  secretStore.clear();
  delete process.env.AP_USER_DATA_DIR;
});

// ─── 用例 ───────────────────────────────────────────────────────────────────

describe('缺口 A（D11）：工作空间能力分配增删触发重配置', () => {
  it('allocation:add / remove → 两个在线成员各自作用域重配置（团队作用域保留团队能力）；离线成员零动作', async () => {
    // 在线：m1（基础 + 甲队作用域在册）、m2（只有基础作用域在册）；离线：m3（未注册，
    // last_running 显式置 0——schema 默认 1，必须手动翻 0 才是「离线」口径）
    addTeamCapability(T1, 'skill', 'code-review');
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    createTaskDrivenRuntime(await buildOpts({ teamId: T1 }), { instanceId: m1, teamId: T1 });
    createTaskDrivenRuntime(await buildOpts({ instanceId: m2 }), baseScope(m2));
    getDb()
      .prepare('UPDATE workspace_agent_members SET last_running = 0 WHERE instance_id = ?')
      .run(m3);
    const baseKey1 = baseScope(m1).instanceId;
    const t1Key = runtimeKey({ instanceId: m1, teamId: T1 });
    const baseKey2 = baseScope(m2).instanceId;
    // 三池各预热一条（旧配置、旧代际）——reconfigure 的「清旧孵新」才有 spawn 观察面
    //（reconfigure 只对「有活动条目的 agentId」补预热，从未预热过的池不会有 spawn 记录）
    await agentWarmPools.get(baseKey1)!.warm(m1);
    await agentWarmPools.get(t1Key)!.warm(m1);
    await agentWarmPools.get(baseKey2)!.warm(m2);
    const runnersBefore = new Map([
      [baseKey1, agentRunners.get(baseKey1)],
      [t1Key, agentRunners.get(t1Key)],
      [baseKey2, agentRunners.get(baseKey2)],
    ]);
    const addHandler = ipcHandlers.get('allocation:add');
    const removeHandler = ipcHandlers.get('allocation:remove');
    expect(addHandler).toBeDefined();
    expect(removeHandler).toBeDefined();

    // add：写成功即返回（重配置后台进行）；三个在册作用域各补预热一条新配置
    const mark = spawned.length;
    expect(await addHandler!(null, WS, 'mcp', 'github')).toBeUndefined();
    await vi.waitFor(() => expect(spawned.length).toBe(mark + 3), { timeout: 5000 });

    // m1 基础作用域：带上工作空间分配的 MCP，不带团队的技能
    const cfgBase1 = findCfg(m1, null)!;
    expect(cfgBase1.mcpNames).toContain('github');
    expect(cfgBase1.skills?.map((s) => s.slug)).not.toContain('code-review');
    // m1 甲队作用域：工作空间分配 + 团队能力并集（团队作用域保留团队能力）
    const cfgT1 = findCfg(m1, T1)!;
    expect(cfgT1.mcpNames).toContain('github');
    expect(cfgT1.skills?.map((s) => s.slug)).toContain('code-review');
    expect(cfgT1.teamId).toBe(T1);
    // m2 基础作用域：同样吃到工作空间分配
    const cfgBase2 = findCfg(m2, null)!;
    expect(cfgBase2.mcpNames).toContain('github');
    // 离线成员零动作：没有任何 spawn 落在 m3；电平保持 0。
    // 合取锁说明（评审更正）：m3 没有任何在册作用域，单看本断言无区分度——任何
    // 枚举口径下它都是零动作；它的锁力来自与「两个在线成员各自作用域都拿到新配置
    // + runner 对象不变」的合取——合起来才排除「退回停机重建」「把离线成员也拉起」
    // 一类变异，不锁「枚举清单漏掉 last_running 过滤」本身
    expect(spawned.some((r) => cfgOf(r).instanceId === m3)).toBe(false);
    expect(lastRunningOf(m3)).toBe(0);
    // 池内重配置不重建运行时：三个 runner 对象不变
    expect(agentRunners.get(baseKey1)).toBe(runnersBefore.get(baseKey1));
    expect(agentRunners.get(t1Key)).toBe(runnersBefore.get(t1Key));
    expect(agentRunners.get(baseKey2)).toBe(runnersBefore.get(baseKey2));

    // remove：同通道——新配置不再带该能力；团队作用域仍保留团队能力
    const mark2 = spawned.length;
    await removeHandler!(null, WS, 'mcp', 'github');
    await vi.waitFor(() => expect(spawned.length).toBe(mark2 + 3), { timeout: 5000 });
    const fresh = spawned.slice(mark2).map(cfgOf);
    const base1After = fresh.find((c) => c.instanceId === m1 && c.teamId === null)!;
    const t1After = fresh.find((c) => c.instanceId === m1 && c.teamId === T1)!;
    const base2After = fresh.find((c) => c.instanceId === m2 && c.teamId === null)!;
    expect(base1After.mcpNames).not.toContain('github');
    expect(t1After.mcpNames).not.toContain('github');
    expect(t1After.skills?.map((s) => s.slug)).toContain('code-review'); // 团队能力保留
    expect(base2After.mcpNames).not.toContain('github');
    expect(spawned.slice(mark2).some((r) => cfgOf(r).instanceId === m3)).toBe(false);
  });
});

describe('缺口 B（旧代际泄漏专项）：借出的旧代际子进程全生命周期', () => {
  it('回合借出 → reconfigure 不杀 → 并发 acquire 拿新代际 → 归还即销毁且不入任何表', async () => {
    // 「回合收尾 → 常驻」的判定前提（agent-runner §4.1 任务期常驻）：该 agent 名下
    // 有等待中的 dispatch 工作（waiting_human）。夹具落一条 dispatch 簿记行并直写
    // waiting_human（仅造数据——生产写路径红线不变），否则 ephemeral 回合收尾走
    // release（销毁）分支，常驻借出场景根本不会发生。会话挂甲队（T6 作用域化）：
    // 等待链按 runner 作用域过滤——团队作用域 runner 只认领挂本队会话的链。
    const waitSess = insertSession({ workspaceId: WS, title: '缺口B等待会话', sessionType: 'collab', teamId: T1 }).id;
    ledgerInsertDispatch({
      taskId: 'T-cg-wait',
      body: '停在等待人类的链',
      pmAssignmentId: m2,
      subAssignmentId: m1,
      sessionId: waitSess,
    });
    updateTask('T-cg-wait', { status: 'waiting_human' });

    createTaskDrivenRuntime(await buildOpts({ teamId: T1 }), { instanceId: m1, teamId: T1 });
    const t1Key = runtimeKey({ instanceId: m1, teamId: T1 });
    const pool = agentWarmPools.get(t1Key)!;
    const runnerBefore = agentRunners.get(t1Key)!;

    // 回合 A（真实 executeTask + 假 child）：冷启动 gen 0 子进程 C0
    const ssA = `ss-cg-${roundSeq++}`;
    await runnerBefore.executeTask({
      taskId: null,
      executionSessionId: 'sess-cg-a',
      body: '占位回合 A',
      streamSessionId: ssA,
    });
    const c0 = childOfRound(ssA);
    // 等 acquire 触发的 replenish 入池（保持后续 spawn 计数确定）
    await vi.waitFor(() => expect(spawned.length).toBe(2), { timeout: 5000 });
    const warmGen0 = spawned[1]!.child; // 回合 A 的补预热条目（gen 0）
    // 回合 A 收尾 → C0 归还为常驻（gen 0 = 当前代际 → 入表）
    c0.emit('message', { type: 'end', streamSessionId: ssA });
    await vi.waitFor(() => expect(pool.residentCount()).toBe(1), { timeout: 5000 });

    // 回合 1：acquire 借出常驻的 C0（borrowCount = 1，设计 §3.1 规则 4 / D16）
    const ss1 = `ss-cg-${roundSeq++}`;
    await runnerBefore.executeTask({
      taskId: null,
      executionSessionId: 'sess-cg-b',
      body: '占位回合 1',
      streamSessionId: ss1,
    });
    expect(childOfRound(ss1)).toBe(c0); // 借的正是 C0
    expect(runnerBefore.busy).toBe(true);

    // 重配置：C0 在借 → 只跳过不杀（§7 锁 2 的注册表级语义）；池中 gen 0 预热条目被清
    addTeamCapability(T1, 'skill', 'code-review');
    await reconfigureTeamRuntime(T1);
    expect(c0.killCalls).toBe(0); // 绝不 mid-turn 杀在跑回合的子进程
    expect(warmGen0.killCalls).toBeGreaterThanOrEqual(1); // 空闲旧代际预热条目被清
    expect(agentRunners.get(t1Key)).toBe(runnerBefore);

    // 在跑窗口内的新回合 acquire：绝不拿到 C0——拿到新代际、配置为新（含新技能）
    const borrowed = await pool.acquire(m1);
    expect(borrowed.generation).toBe(1);
    expect(borrowed.child).not.toBe(c0);
    const borrowedRec = spawned.find((r) => (r.child as unknown) === borrowed.child);
    expect(borrowedRec).toBeDefined();
    expect(cfgOf(borrowedRec!).skills?.map((s) => s.slug)).toContain('code-review');
    expect(c0.killCalls).toBe(0); // 探针借出全程 C0 未被杀（防「acquire 直接销毁在用旧代际」的实现靠下面 ≥1 蒙混）
    pool.release(borrowed); // 探针借出即还（release = v1 销毁语义，不占常驻表）

    // 回合 1 收尾：C0 归还 → 旧代际即销毁，且不入任何表
    c0.emit('message', { type: 'end', streamSessionId: ss1 });
    await vi.waitFor(
      () => expect(c0.killCalls).toBeGreaterThanOrEqual(1),
      { timeout: 5000 },
    );
    await vi.waitFor(
      () => expect(pool.residentCount()).toBe(0),
      { timeout: 5000 },
    );
    // 池内最终无 gen 0 残留：唯一条目是新代际（acquire 拿到的 generation 即证）
    await vi.waitFor(() => expect(pool.size(m1)).toBe(1), { timeout: 5000 });
    const finalRt = await pool.acquire(m1);
    expect(finalRt.generation).toBe(1);
    expect(finalRt.child).not.toBe(c0);
  });
});

describe('缺口 C：dispose 撞上在途重配置', () => {
  it('重算挂在闸门上时销毁作用域 → 放开后早退：晚到子进程被终态池 kill、无幽灵、无配置回写', async () => {
    createTaskDrivenRuntime(await buildOpts({ teamId: T1 }), { instanceId: m1, teamId: T1 });
    const t1Key = runtimeKey({ instanceId: m1, teamId: T1 });
    const pool = agentWarmPools.get(t1Key)!;

    // 在途 warm 挂在 spawn 半程（晚到子进程的来源）
    let releaseSpawn!: () => void;
    const spawnGate = new Promise<void>((resolve) => {
      releaseSpawn = resolve;
    });
    spawnOverrides.hang = spawnGate;
    const warming = pool.warm(m1);
    await vi.waitFor(() => expect(spawnEntered.n).toBe(1), { timeout: 5000 });

    // 重配置挂在重算闸门上（opts 已算完、尚未写 scopeConfigs / 未抬代际）
    let releaseChain!: () => void;
    const chainGate = new Promise<void>((resolve) => {
      releaseChain = resolve;
    });
    startChainGate.gates.push(chainGate);
    const rec = reconfigureTeamRuntime(T1);
    await vi.waitFor(() => expect(startChainGate.entered.n).toBe(1), { timeout: 5000 });

    // 重配置半程销毁作用域（池终态化 + 两 Map 摘键 + scopeConfigs 摘键）
    destroyScopeRuntime({ instanceId: m1, teamId: T1 });
    expect(agentRunners.has(t1Key)).toBe(false);
    expect(agentWarmPools.has(t1Key)).toBe(false);

    // 放开重算闸门：rec 必须在 spawn 缝仍挂起时即落定——这是「await 之后复核池
    // 仍在册」的早退路径的行为学证明。若实现缺这道复核（变异），rec 会挂在已
    // dispose 池的 reconfigure（等在途 warming = 下面的 spawn 缝）上直到缝放开，
    // 本行永远等不到 → 超时红。早退同时蕴含 scopeConfigs.set 与 pool.reconfigure()
    // 都未执行——晚到的重算没有把旧配置回写给已销毁的作用域键。
    releaseChain();
    await rec;
    // 挂起的 warm 此刻仍未落定（记录在缝放开后才入 spawned），所以这里必须是 0：
    // 重算未走到补预热——除挂起的 warm 外零新 spawn
    expect(spawned.length).toBe(0);

    // 放开 spawn 缝：晚到的子进程被终态池立即 kill、不入池（无幽灵进程）
    releaseSpawn();
    await warming; // warm 静默落定
    expect(spawned.length).toBe(1); // 全程只有这一条（重算没有发起任何新 spawn）
    expect(spawned[0]!.child.killCalls).toBeGreaterThanOrEqual(1);
    expect(agentRunners.has(t1Key)).toBe(false);
    expect(agentWarmPools.has(t1Key)).toBe(false);
    // 作用域级销毁不波及成员在线态（无成员级停止）
    expect(lastRunningOf(m1)).toBe(1);
  });
});

describe('缺口 D（grep 锁）：被删的归零边沿换芯机制符号零引用', () => {
  it('十一个被删符号与测试后门形态在 electron/src 与 electron/tests 非注释行零引用（本文件除外）', () => {
    const ROOTS = [path.resolve(__dirname, '../../src'), path.resolve(__dirname, '..')];
    const SELF = path.resolve(__filename);
    /** 递归收集 .ts 文件（绝对路径） */
    const collect = (dir: string, out: string[] = []): string[] => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) collect(abs, out);
        else if (entry.isFile() && entry.name.endsWith('.ts') && abs !== SELF) out.push(abs);
      }
      return out;
    };
    // 被删符号（2026-12-02 设计 §3.4「删除的机制」+ D8 删除的默认 agent 重启函数）
    // + 测试后门形态（§3.4「及其测试后门」——`__xxxRespawnForTest` 类注入口一并零引用；
    //   正则形扫描与字面量清单分开跑，`pendingRespawn` 不是 `pendingScopeRespawn`
    //   的子串，需单列）
    const SYMBOLS = [
      'requestRespawnAfterIdle',
      'requestRespawnForTeamScopes',
      'drainRespawnQueue',
      'respawnScopeNow',
      'pendingScopeRespawn',
      'pendingRespawn',
      'respawnWindows',
      'lastMemberStops',
      'stopEpoch',
      'restartDefaultAgentInstance',
      'stopRunningInstancesByDefinition',
    ];
    const PATTERNS: RegExp[] = [/__\w*[Rr]espawn\w*ForTest/];
    const files = ROOTS.flatMap((r) => collect(r)).sort();
    // 扫描面健全性：两棵树确实被覆盖（防止目录走错让本锁空转成假绿）
    const srcFiles = files.filter((f) => f.startsWith(path.resolve(__dirname, '../../src')));
    expect(files.length).toBeGreaterThan(1000);
    expect(srcFiles.length).toBeGreaterThan(400);
    expect(files.some((f) => f.endsWith('agent/runtime-registry.ts'))).toBe(true);
    expect(files.some((f) => f.endsWith('agent/warm-pool.ts'))).toBe(true);

    const violations: string[] = [];
    for (const abs of files) {
      const src = fs.readFileSync(abs, 'utf8');
      const rel = path.relative(process.cwd(), abs);
      for (const [i, rawLine] of src.split('\n').entries()) {
        // 注释行剔除：以 // 或块注释（/*、*）开头的行不计——文档/历史注里的符号名不算引用
        const t = rawLine.trim();
        if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) continue;
        for (const sym of SYMBOLS) {
          if (rawLine.includes(sym)) {
            violations.push(`${rel}:${i + 1} 出现被删符号 ${sym} → ${t}`);
          }
        }
        for (const re of PATTERNS) {
          const hit = re.exec(rawLine);
          if (hit) {
            violations.push(`${rel}:${i + 1} 出现被删机制测试后门 ${hit[0]} → ${t}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

describe('缺口 E：同键并发两次重配置的终态', () => {
  it('两次 reconfigureScopeRuntime 重叠 → 终态 = 第二次的配置、代际 2、池里无代际 0/1 条目', async () => {
    createTaskDrivenRuntime(await buildOpts({ teamId: T1 }), { instanceId: m1, teamId: T1 });
    const t1Key = runtimeKey({ instanceId: m1, teamId: T1 });
    const pool = agentWarmPools.get(t1Key)!;
    const runnerBefore = agentRunners.get(t1Key)!;
    addTeamCapability(T1, 'skill', 'code-review'); // O1 的能力面（R1 将读到它）
    await pool.warm(m1); // gen 0 旧配置一条
    const gen0Child = spawned[0]!.child;
    const mark = spawned.length;

    // R1 先发起：算完 O1 后挂在闸门上、不落定
    let releaseR1!: () => void;
    const g1 = new Promise<void>((resolve) => {
      releaseR1 = resolve;
    });
    startChainGate.gates.push(g1);
    const r1 = reconfigureScopeRuntime({ instanceId: m1, teamId: T1 });
    await vi.waitFor(() => expect(startChainGate.entered.n).toBe(1), { timeout: 5000 });
    const o1 = startChainGate.computed[0] as unknown as AgentRuntimeOpts;
    expect(o1.skills?.map((s) => s.slug)).toContain('code-review');

    // R1 悬而未决期间改库 + 并发发起 R2（同键串行链下 R2 排队到 R1 落定之后）
    addTeamCapability(T1, 'mcp', 'github');
    const r2 = reconfigureScopeRuntime({ instanceId: m1, teamId: T1 });
    releaseR1();
    await Promise.all([r1, r2]);

    // 串行铁证：R2 的重算发生在 R1 落定之后（读到的 O2 含 R1 之后才加的能力）
    expect(startChainGate.entered.n).toBe(2);
    const o2 = startChainGate.computed[1] as unknown as AgentRuntimeOpts;
    expect(o2.skills?.map((s) => s.slug)).toContain('code-review');
    expect(o2.mcpNames).toContain('github');

    // 终态三件套：runner 不变、代际 2、补预热恰两条（先 O1 后 O2 = 发起次序）
    expect(agentRunners.get(t1Key)).toBe(runnerBefore);
    expect(pool.currentGeneration).toBe(2);
    await vi.waitFor(() => expect(spawned.length).toBe(mark + 2), { timeout: 5000 });
    const r1WarmChild = spawned[mark]!.child; // R1 的补预热条目（gen 1）
    const cfgR1 = cfgOf(spawned[mark]!);
    const cfgR2 = cfgOf(spawned[mark + 1]!);
    expect(cfgR1.mcpNames).not.toContain('github'); // R1 的旧快照
    expect(cfgR2.mcpNames).toContain('github'); // 终态 scopeConfigs = 第二次的配置
    expect(cfgR2.teamId).toBe(T1);
    // 池里无代际 0 / 1 的条目：gen 0 早已被 R1 清，R1 的 gen 1 补预热条目被 R2 清
    expect(gen0Child.killCalls).toBeGreaterThanOrEqual(1);
    expect(r1WarmChild.killCalls).toBeGreaterThanOrEqual(1);
    // 最终池内容：唯一条目是 gen 2（acquire 的 generation 即证；且绝不复用旧 child）
    await vi.waitFor(() => expect(pool.size(m1)).toBe(1), { timeout: 5000 });
    const finalRt = await pool.acquire(m1);
    expect(finalRt.generation).toBe(2);
    expect(finalRt.child).not.toBe(gen0Child);
    expect(finalRt.child).not.toBe(r1WarmChild);
  });
});

describe('缺口 F：重算失败只 warn、不断链', () => {
  it('单作用域重算抛错 → 不上抛、warn 留痕一次、其余作用域照常；排队在失败环之后的同键后继不被吞掉', async () => {
    // m1 三个活作用域：基础 + 甲队（将失败）+ 乙队（应照常重配置）
    const T2 = createTeam(WS, '乙队', '🌊', [m1, m2], m1).id;
    addTeamCapability(T2, 'skill', 'code-review');
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    createTaskDrivenRuntime(await buildOpts({ teamId: T1 }), { instanceId: m1, teamId: T1 });
    createTaskDrivenRuntime(await buildOpts({ teamId: T2 }), { instanceId: m1, teamId: T2 });
    const baseKey = baseScope(m1).instanceId;
    const t1Key = runtimeKey({ instanceId: m1, teamId: T1 });
    const t2Key = runtimeKey({ instanceId: m1, teamId: T2 });
    // 三池各预热一条（reconfigure 只对有活动条目的 agentId 补预热）
    await agentWarmPools.get(baseKey)!.warm(m1);
    await agentWarmPools.get(t1Key)!.warm(m1);
    await agentWarmPools.get(t2Key)!.warm(m1);
    const runnersBefore = new Map([
      [baseKey, agentRunners.get(baseKey)],
      [t1Key, agentRunners.get(t1Key)],
      [t2Key, agentRunners.get(t2Key)],
    ]);

    // 甲队作用域的重算定向抛错（模拟 def 的 provider 行被删；failFor 一次性——
    // 抛一次后自动清空，排在后面的同键重算读到恢复后的状态）
    startChainGate.failFor = { teamId: T1, message: '供应商行已被删除（测试注入）' };
    const mark = spawned.length;
    // 不上抛：成员级重配置把单作用域失败吞在 warn 里（D3），并如实回传失败的作用域键（D19）
    await expect(reconfigureMemberRuntime(m1)).resolves.toEqual([t1Key]);

    // warn 留痕恰好一次，且落在甲队键上
    expect(reconfigWarnCount()).toBe(1);
    expect(warnSpy.mock.calls.some((c) => {
      const ctx = c[1] as { key?: string } | undefined;
      return c[0] === '运行时重配置失败（旧代际继续服务）' && ctx?.key === t1Key;
    })).toBe(true);

    // 其余作用域照常重配置：基础 + 乙队各补预热一条新配置；甲队零 spawn
    await vi.waitFor(() => expect(spawned.length).toBe(mark + 2), { timeout: 5000 });
    const cfgBase = findCfg(m1, null)!;
    const cfgT2 = findCfg(m1, T2)!;
    expect(cfgBase.teamId).toBeNull();
    expect(cfgT2.skills?.map((s) => s.slug)).toContain('code-review');
    expect(cfgT2.teamId).toBe(T2);
    expect(spawned.slice(mark).some((r) => cfgOf(r).teamId === T1)).toBe(false);
    // 失败环不重建运行时：三个 runner 对象全不变
    expect(agentRunners.get(baseKey)).toBe(runnersBefore.get(baseKey));
    expect(agentRunners.get(t1Key)).toBe(runnersBefore.get(t1Key));
    expect(agentRunners.get(t2Key)).toBe(runnersBefore.get(t2Key));

    // 排队在失败环之后的同键后继（「失败环不断链」的正题——上面成员级循环里每个
    // 作用域的链位已随 finally 拆除，这里必须让 r2 真正排进 r1 的链位才算数）：
    // 再注入一次一次性 failFor，同键同步连发——r1 读到失败状态（抛错、自清），
    // r2 经 scopeReconfigureChains 串行排队到 r1 落定之后重算成功。若实现把 catch
    // 挪出 doReconfigureScope（run reject 沿链传播），r2 的 .then 跳根本不执行——
    // entered 不会 +2、spawn 不会 +1，Promise.all 直接 reject，本用例红
    startChainGate.failFor = { teamId: T1, message: '供应商行已被删除（测试注入）' };
    addTeamCapability(T1, 'mcp', 'github');
    const mark2 = spawned.length;
    const warnBeforePair = reconfigWarnCount();
    const enteredBeforePair = startChainGate.entered.n;
    const r1 = reconfigureScopeRuntime({ instanceId: m1, teamId: T1 });
    const r2 = reconfigureScopeRuntime({ instanceId: m1, teamId: T1 });
    await expect(Promise.all([r1, r2])).resolves.toBeDefined();
    // r1（失败）与 r2（成功）都真正进了重算——后者证明链没被失败环吞掉
    expect(startChainGate.entered.n).toBe(enteredBeforePair + 2);
    // r1 失败不孵（零补预热）、r2 成功补预热恰一条，配置为恢复后的新读（含 github）
    await vi.waitFor(() => expect(spawned.length).toBe(mark2 + 1), { timeout: 5000 });
    const cfgT1 = findCfg(m1, T1)!;
    expect(cfgT1.mcpNames).toContain('github');
    expect(cfgT1.teamId).toBe(T1);
    // 失败留痕：这一对连发里恰 r1 一次（r2 成功零追加）；全用例累计两次
    //（成员级一次 + 本段 r1 一次）
    expect(reconfigWarnCount()).toBe(warnBeforePair + 1);
    expect(reconfigWarnCount()).toBe(2);
  });
});

describe('缺口 G（D19）：重算失败时 LLM 可见结果如实附 notice', () => {
  it('updateCapabilities 自改路径：buildMemberRuntimeOpts 抛错 → notice 出现、不谎报「已重配置」', async () => {
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    await agentWarmPools.get(baseScope(m1).instanceId)!.warm(m1);
    // 甲队以外的基础作用域重算定向抛错（一次性）
    startChainGate.failFor = { teamId: null, message: '供应商行已被删除（测试注入）' };

    // 动态 import：与文件其余用例同一纪律——不在求值期牵动模块图
    const { executeResourceOp } = await import('../../src/main/agent/resource-ops');
    const r = (await executeResourceOp(
      'updateCapabilities',
      { agent: m1, add: { mcps: ['github'] } },
      WS,
      undefined,
      { background: false, callerInstanceId: m1 },
    )) as UpdateCapabilitiesResult;

    // 字段契约不变（D10）：'next-turn' 仍真；失败如实经 notice 透出（D19）
    expect(r.effectiveFrom).toBe('next-turn');
    expect(r.notice).toBe('部分作用域重配置失败（见主进程日志），下一回合可能仍是旧配置');
    // 失败确实走了 warn 留痕（notice 不是凭空贴的）
    expect(reconfigWarnCount()).toBe(1);
    // 零停机语义不受失败影响：runner 对象不变、成员仍在跑
    expect(lastRunningOf(m1)).toBe(1);
  });
});

describe('缺口 H（D19 定义级自改）：callerReconfigureNow 失败时同样附 notice', () => {
  it('updateCapabilities definition 分支自改：buildMemberRuntimeOpts 失败 → notice + next-turn + warn 一次', async () => {
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    await agentWarmPools.get(baseScope(m1).instanceId)!.warm(m1);
    // 定义分支先按 excludeInstanceId 豁免发起者（别的实例不失败），再走
    // callerReconfigureNow → 基础作用域重算失败
    startChainGate.failFor = { teamId: null, message: '供应商行已被删除（测试注入）' };

    const { executeResourceOp } = await import('../../src/main/agent/resource-ops');
    const r = (await executeResourceOp(
      'updateCapabilities',
      { agent: m1, scope: 'definition', add: { mcps: ['github'] } },
      WS,
      undefined,
      { background: false, callerInstanceId: m1 },
    )) as UpdateCapabilitiesResult;

    expect(r.appliedTo).toBe('definition');
    // 字段契约不变（D10）：'next-turn' 仍真；失败如实经 notice 透出（D19）
    expect(r.effectiveFrom).toBe('next-turn');
    expect(r.notice).toBe('部分作用域重配置失败（见主进程日志），下一回合可能仍是旧配置');
    expect(reconfigWarnCount()).toBe(1);
    expect(lastRunningOf(m1)).toBe(1);
  });

  it('updateProfile 自改：同样附 notice，stoppedInstances 为已尝试数（失败时同样是 0）', async () => {
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    await agentWarmPools.get(baseScope(m1).instanceId)!.warm(m1);
    startChainGate.failFor = { teamId: null, message: '供应商行已被删除（测试注入）' };

    const { executeResourceOp } = await import('../../src/main/agent/resource-ops');
    const r = (await executeResourceOp(
      'updateProfile',
      { agent: m1, name: '改名' },
      WS,
      undefined,
      { background: false, callerInstanceId: m1 },
    )) as UpdateProfileResult;

    expect(r.effectiveFrom).toBe('next-turn');
    expect(r.notice).toBe('部分作用域重配置失败（见主进程日志），下一回合可能仍是旧配置');
    expect(r.stoppedInstances).toBe(0); // 发起者被豁免批量重配置
    expect(reconfigWarnCount()).toBe(1);
    expect(lastRunningOf(m1)).toBe(1);
  });
});

// ─── T2：失败清单如实 ────────────────────────────────────────────────────────
// 聚合入口（团队 / 工作空间 / 实例清单 / 定义级）此前把 reconfigureMemberRuntime
// 的失败键清单丢掉，只 warn；T2 要求如实回传给调用方，定义分支并入 LLM 可见 notice。
const PARTIAL_FAILURE_NOTICE = '部分作用域重配置失败（见主进程日志），下一回合可能仍是旧配置';

describe('失败清单如实（T2）：聚合入口回传失败作用域键', () => {
  it('reconfigureTeamRuntime：两个活作用域、注入其一失败 → 返回恰一个失败键 + warn 留痕', async () => {
    // 行序依赖（T6 注明）：liveScopesOfTeam 按注册表 Map 的插入序枚举活作用域——
    // 本用例先创建 m1@T1 再创建 m2@T1，失败注入（failFor 按 teamId 命中首个
    // teamId=T1 的重算）落在 m1@T1 上，故 failed = [t1KeyM1]。若调整创建次序，
    // 断言要跟着对调。
    createTaskDrivenRuntime(await buildOpts({ teamId: T1 }), { instanceId: m1, teamId: T1 });
    createTaskDrivenRuntime(
      await buildOpts({ instanceId: m2, teamId: T1 }),
      { instanceId: m2, teamId: T1 },
    );
    const t1KeyM1 = runtimeKey({ instanceId: m1, teamId: T1 });
    const t1KeyM2 = runtimeKey({ instanceId: m2, teamId: T1 });
    // 甲队的第一个活作用域（m1@T1）重算定向抛错、一次性——第二个照常成功
    startChainGate.failFor = { teamId: T1, message: '供应商行已被删除（测试注入）' };

    const failed = await reconfigureTeamRuntime(T1);

    expect(failed).toEqual([t1KeyM1]);
    expect(failed).not.toContain(t1KeyM2);
    // 逐作用域失败仍在主进程日志留痕（回传不取代 warn）
    expect(reconfigWarnCount()).toBe(1);
  });

  it('reconfigureWorkspaceRuntime：两个在线成员、注入其一失败 → 返回失败键', async () => {
    // 行序依赖（T6 注明）：在线成员清单是单条 SQL（无 ORDER BY，自然行序 =
    // seedMembersAndTeams 的插入序 m1 → m2），reconfigureWorkspaceRuntime 按行序
    // 逐成员处理——failFor（按 teamId 命中首个 teamId=null 的重算）落在 m1 的
    // 基础作用域上，故 failed = [m1]。若改插入序或给查询加 ORDER BY，断言跟调。
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    createTaskDrivenRuntime(await buildOpts({ instanceId: m2 }), baseScope(m2));
    // 在线成员按成员顺序处理：m1 的基础作用域重算失败、m2 照常成功
    startChainGate.failFor = { teamId: null, message: '供应商行已被删除（测试注入）' };

    const failed = await reconfigureWorkspaceRuntime(WS);

    // 基础作用域键 = instanceId 本身
    expect(failed).toEqual([m1]);
    expect(reconfigWarnCount()).toBe(1);
  });

  it('reconfigureInstanceRuntimes：两个实例、一个失败 → attempted 两个、failedScopes 恰失败那条', async () => {
    // 插入序依赖（T6 注明）：attempted 按入参清单序（本例 [m1, m2] 显式给出，
    // 与 DB 行序无关）；failFor 按处理次序命中 m1 的首个 teamId=null 重算。
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    createTaskDrivenRuntime(await buildOpts({ instanceId: m2 }), baseScope(m2));
    startChainGate.failFor = { teamId: null, message: '供应商行已被删除（测试注入）' };

    const r = await reconfigureInstanceRuntimes([m1, m2]);

    // attempted = 已尝试清单（不论成败都计入）；failedScopes 只列失败的作用域键
    expect(r.attempted).toEqual([m1, m2]);
    expect(r.failedScopes).toEqual([m1]);
  });

  it('updateCapabilities definition 分支：其它实例失败（caller 成功）→ notice 含部分失败文案', async () => {
    // 同一定义在第二个工作空间的成员 = 重配置批量里的「其它实例」
    getDb()
      .prepare(
        `INSERT INTO workspaces (id, name, directory_path, owner_id)
         VALUES ('ws-cg-2', 'WS2', '/tmp/ws-cg-2', '@o')`,
      )
      .run();
    const other = (await addMember('ws-cg-2', def1, 'agent-other')).instanceId;
    createTaskDrivenRuntime(await buildOpts({ instanceId: other }), baseScope(other));
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    // 其它实例的基础作用域失败（一次性）；随后 caller 自身重配置成功
    startChainGate.failFor = { teamId: null, message: '供应商行已被删除（测试注入）' };

    const { executeResourceOp } = await import('../../src/main/agent/resource-ops');
    const r = (await executeResourceOp(
      'updateCapabilities',
      { agent: m1, scope: 'definition', add: { mcps: ['github'] } },
      WS,
      undefined,
      { background: false, callerInstanceId: m1 },
    )) as UpdateCapabilitiesResult;

    expect(r.appliedTo).toBe('definition');
    // 其它实例的失败不再被吞：LLM 可见结果如实附 notice
    expect(r.notice).toBe(PARTIAL_FAILURE_NOTICE);
    expect(r.stoppedInstances).toBe(1); // 已尝试的其它实例（发起者被豁免）
    expect(reconfigWarnCount()).toBe(1);
  });

  it('updateCapabilities definition 分支：caller 与其它都失败 → 同一文案只出现一次（与 restart 说明拼接）', async () => {
    getDb()
      .prepare(
        `INSERT INTO workspaces (id, name, directory_path, owner_id)
         VALUES ('ws-cg-2b', 'WS2', '/tmp/ws-cg-2b', '@o')`,
      )
      .run();
    const other = (await addMember('ws-cg-2b', def1, 'agent-other-2')).instanceId;
    createTaskDrivenRuntime(await buildOpts({ instanceId: other }), baseScope(other));
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    // 两连击：其它实例失败一次、caller 自身失败一次
    startChainGate.failFor = {
      teamId: null,
      message: '供应商行已被删除（测试注入）',
      times: 2,
    };

    const { executeResourceOp } = await import('../../src/main/agent/resource-ops');
    const r = (await executeResourceOp(
      'updateCapabilities',
      { agent: m1, scope: 'definition', add: { mcps: ['github'] }, restart: 'auto' },
      WS,
      undefined,
      { background: false, callerInstanceId: m1 },
    )) as UpdateCapabilitiesResult;

    expect(r.appliedTo).toBe('definition');
    expect(r.notice).toBeDefined();
    // 两处失败合并成同一句：不重复、不与 restart 说明互相覆盖
    expect(r.notice!.split(PARTIAL_FAILURE_NOTICE).length - 1).toBe(1);
    expect(r.notice).toContain('restart 参数已忽略');
    expect(reconfigWarnCount()).toBe(2);
  });
});

// ─── T6 测试卫生补例 ────────────────────────────────────────────────────────

describe('失败清单如实（T6 补例）：updateProfile definition 分支批量失败附 notice', () => {
  it('updateProfile definition 分支：其它实例失败（caller 成功）→ notice 含部分失败文案', async () => {
    // 与上方 updateCapabilities definition 分支同构：批量重配置里「其它实例」失败、
    // 发起者豁免批量后自身成功——updateProfile 的 LLM 可见结果同样要如实附 notice
    getDb()
      .prepare(
        `INSERT INTO workspaces (id, name, directory_path, owner_id)
         VALUES ('ws-cg-3', 'WS3', '/tmp/ws-cg-3', '@o')`,
      )
      .run();
    const other = (await addMember('ws-cg-3', def1, 'agent-other-3')).instanceId;
    createTaskDrivenRuntime(await buildOpts({ instanceId: other }), baseScope(other));
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    // 其它实例的基础作用域失败（一次性）；随后 caller 自身重配置成功
    startChainGate.failFor = { teamId: null, message: '供应商行已被删除（测试注入）' };

    const { executeResourceOp } = await import('../../src/main/agent/resource-ops');
    const r = (await executeResourceOp(
      'updateProfile',
      { agent: m1, name: '改名' },
      WS,
      undefined,
      { background: false, callerInstanceId: m1 },
    )) as UpdateProfileResult;

    expect(r.effectiveFrom).toBe('next-turn');
    // 其它实例的失败不再被吞：LLM 可见结果如实附 notice（与 updateCapabilities 同文案）
    expect(r.notice).toBe(PARTIAL_FAILURE_NOTICE);
    expect(r.stoppedInstances).toBe(1); // 已尝试的其它实例（发起者被豁免批量）
    expect(reconfigWarnCount()).toBe(1);
  });
});

describe('fire-and-forget 汇总 warn 带失败清单计数（T6 补例）', () => {
  it('allocation:add 后台重配置单作用域失败 → 汇总 warn 带 failedScopeCount=1', async () => {
    // m1 在线（唯一在线成员）；重算定向抛错 → reconfigureWorkspaceRuntime 回传
    // [t1 不存在 → 恰 m1 基础作用域键]——handler 的 .then 分支以 failedScopeCount 汇总
    createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
    await agentWarmPools.get(baseScope(m1).instanceId)!.warm(m1);
    startChainGate.failFor = { teamId: null, message: '供应商行已被删除（测试注入）' };

    const addHandler = ipcHandlers.get('allocation:add');
    expect(addHandler).toBeDefined();
    await addHandler!(null, WS, 'mcp', 'github'); // 写成功即返回，重配置后台进行

    // 后台链落定：汇总 warn 留痕，且带失败清单计数与键（截断展示前 3 条）
    await vi.waitFor(
      () =>
        expect(
          warnSpy.mock.calls.filter((c) =>
            String(c[0]).includes('工作空间能力分配变更后的重配置部分失败'),
          ).length,
        ).toBeGreaterThanOrEqual(1),
      { timeout: 5000 },
    );
    const hit = warnSpy.mock.calls.find((c) =>
      String(c[0]).includes('工作空间能力分配变更后的重配置部分失败'),
    );
    const ctx = hit?.[1] as { failedScopeCount?: number; failedScopes?: string[]; workspaceId?: string };
    expect(ctx.failedScopeCount).toBe(1);
    expect(ctx.failedScopes).toEqual([m1]);
    expect(ctx.workspaceId).toBe(WS);
    // 重算失败零补预热（失败环不孵）
    expect(spawned.length).toBe(1);
  });
});
