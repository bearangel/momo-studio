// electron/tests/agent/config-trigger-sources.test.ts
//
// 触发源补全（T3，2026-12-02 池内换芯设计附录 A「已知限制」收口）：四条「改了
// 配置但此前不触发重配置」的写路径接上池内重配置——
//   1. 技能更新（resource op update_skill → reconfigureAllRunningMembers）
//   2. MCP 更新（resource op update_mcp：正常出口 + OAuth 401 已写入出口）
//   3. 供应商更新（provider:update IPC——apiKey / baseUrl 编辑）
//   4. 成员 API key override（agent:setMemberApiKeyOverride IPC → 单成员重配置）
// 共同语义：写操作照常成功返回（返回体形状不变），重配置 fire-and-forget 后台
// 进行；在线成员经池内换芯拿到新 AGENT_CONFIG——spawnForAgent 替身收到的
// runtimeConfig 即新配置（旧→新的真增量：技能 / MCP 引用经成员 delta add 在
// 注册后才挂上，初始配置确实不含）；重配置失败只 warn 留痕、写操作不回滚。
//
// 替身边界（momo-test-rules：只替身进程边界）：spawnForAgent → 假 child（记录
// 每次调用的 runtimeConfig）；ensureRouterService → no-op；buildMemberRuntimeOpts
// 走真实链（只加「定向抛错」缝测失败留痕）；keychain 假后端；IPC 用
// ipcMain.handle 捕获（测生产 handler）。任何用例都不真 spawn 子进程。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ─── hoisted 替身状态（vi.mock 工厂与用例体共享） ───────────────────────────
const { fake, spawned, startChainGate, ipcHandlers, warnSpy, rejectRegistry } = vi.hoisted(() => {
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
      exitCode: null, // 真实 fork 语义：运行中 exitCode 为 null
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
    // buildMemberRuntimeOpts 定向抛错缝（失败只 warn 面的注入点）；缺省逐字透传真实现
    startChainGate: {
      failFor: null as null | { teamId: string | null; message: string; times?: number },
    },
    // 重配置入口整链拒绝缝（T6 .catch 兜底面）：置位时注册表的两个重配置入口
    // 直接 reject（模拟「reconfigureAllRunningMembers / reconfigureMemberRuntime
    // 本身失败」——区别于 startChainGate 的「单作用域重算失败进 failed 清单」）。
    // 缺省关闭：透传真实实现，其余用例零影响。
    rejectRegistry: { on: false, message: '重配置入口整链拒绝（测试注入）' },
    // electron.ipcMain.handle 捕获（provider:update / agent:setMemberApiKeyOverride 测生产 handler）
    ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
    // logger.warn 替身（失败留痕断言面）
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
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
}));

// mock logger：warn 走共享替身（失败留痕断言面），其余静默
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: warnSpy, error: vi.fn(), debug: vi.fn() },
}));

// 注册表替身（importOriginal 透传真实现）：只在两个重配置入口上挂「整链拒绝」缝
//（rejectRegistry.on 置位时 reject，供 fire-and-forget 的 .catch 兜底 warn 用例）。
// 缺省关闭逐字透传，其余用例零影响。
vi.mock('../../src/main/agent/runtime-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/runtime-registry')>();
  const gated =
    <A extends unknown[]>(real: (...args: A) => Promise<string[]>) =>
    (...args: A): Promise<string[]> =>
      rejectRegistry.on
        ? Promise.reject(new Error(rejectRegistry.message))
        : real(...args);
  return {
    ...actual,
    reconfigureAllRunningMembers: gated(actual.reconfigureAllRunningMembers),
    reconfigureMemberRuntime: gated(actual.reconfigureMemberRuntime),
  };
});

// spawn 边界替身：记录 runtimeConfig + 假 child（防真 spawn）
vi.mock('../../src/main/agent/runtime-spawner', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    spawnForAgent: vi.fn(async (req: { assignmentId: string; runtimeConfig: Record<string, unknown> }) => {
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
// 上加「定向抛错」缝。缺省逐字透传，其余用例零影响。
// （T6：重算链迁出 start-chain 后，缝随链迁到叶子模块 member-runtime-opts。）
vi.mock('../../src/main/agent/member-runtime-opts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/member-runtime-opts')>();
  return {
    ...actual,
    buildMemberRuntimeOpts: async (instanceId: string, teamId: string | null) => {
      if (startChainGate.failFor && startChainGate.failFor.teamId === teamId) {
        // 默认一次性：抛一次后自动清空
        const message = startChainGate.failFor.message;
        const remaining = startChainGate.failFor.times ?? 1;
        if (remaining <= 1) startChainGate.failFor = null;
        else startChainGate.failFor.times = remaining - 1;
        throw new Error(message);
      }
      return actual.buildMemberRuntimeOpts(instanceId, teamId);
    },
  };
});

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { registerMcpDefinition } from '../../src/main/mcp/host-manager';
import {
  setKeytarBackendForTest,
  setSecret,
  type KeytarLike,
} from '../../src/main/storage/keychain';
import { saveAgentDefinition, addMember } from '../../src/main/agent/crud';
import { setAssignmentDeltas } from '../../src/main/agent/assignment-capabilities';
import { getSkillsDir } from '../../src/main/skill/zip-uploader';
import { McpHttpError } from '../../src/main/mcp/http-client';
import type { McpToolInfo } from '../../src/main/mcp/types';
import { executeResourceOp } from '../../src/main/agent/resource-ops';
import type { UpdateSkillResult } from '../../src/main/agent/resource-ops';
import { registerProviderHandlers } from '../../src/main/agent/provider-ipc';
import { registerAgentHandlers } from '../../src/main/agent/ipc.handlers';
import { registerResourceHandlers } from '../../src/main/resource/ipc.handlers';
import {
  createTaskDrivenRuntime,
  __clearRuntimeRegistryForTest,
  agentRunners,
  agentWarmPools,
} from '../../src/main/agent/runtime-registry';
import { baseScope } from '../../src/main/agent/runtime-scope';
import { buildSpawnOpts } from '../../src/main/agent/spawn-helpers';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';
import type { AgentDefinition } from '../../src/main/agent/types';

const tmpRoot = path.join(os.tmpdir(), `ap-cfg-triggers-${Date.now()}-${process.pid}`);

const WS = 'ws-ct';
const PROVIDER = 'prov-ct';
const SKILL = 'code-review';
const MCP = 'github';
let m1 = ''; // 在线成员（各用例注册基础作用域）
let m2 = ''; // 离线成员（last_running 显式置 0——schema 默认 1）
const def1 = 'def-ct-1';
const def2 = 'def-ct-2';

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

/** 定义对象（config-generation-regression 同款形状；provider 指向夹具供应商行；
 *  能力引用缺省为空——技能 / MCP 用例经成员 delta add 在注册后挂上，制造
 *  「旧配置不含 → 新配置含」的真增量对照面） */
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

/** 全空 delta（AssignmentDeltas 全字段显式——全量替换语义） */
const EMPTY_DELTAS = {
  addedTools: [],
  removedTools: [],
  addedMcps: [],
  removedMcps: [],
  addedSkills: [],
  removedSkills: [],
  addedPluginTools: [],
  removedPluginTools: [],
};

function seedDb(): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, 'WS', '/tmp/ws-ct', '@o')`,
  ).run(WS);
  db.prepare(
    `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default)
     VALUES (?, 'P', 'https://api.test', ?, 'm', 0)`,
  ).run(PROVIDER, `provider.${PROVIDER}.api_key`);
  saveAgentDefinition(makeDef(def1, 'a'));
  saveAgentDefinition(makeDef(def2, 'b'));
}

/** 落一个 custom 技能（SKILL.md + .sha256 标记——updateSkill 的存在性与 custom 源前提；
 *  resource-ops.test.ts seedCustom 同款） */
function seedCustomSkill(slug: string, body: string): void {
  const dir = path.join(getSkillsDir(), slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: 旧名\ndescription: 旧\n---\n${body}`);
  fs.writeFileSync(path.join(dir, '.sha256'), 'deadbeef');
}

/** 预插一条 stdio MCP 条目（updateMcpEntry 的前提行——listRegistered 读 mcp_definitions） */
function seedMcpRow(name: string, command: string): void {
  getDb()
    .prepare(
      `INSERT INTO mcp_definitions (id, name, version, transport, command)
       VALUES (?, ?, '1.0.0', 'stdio', ?)`,
    )
    .run(`mcp-ct-${name}`, name, command);
}

/** 注册在线成员 m1 的基础作用域并预热一条（旧配置对照面的 spawn 记录） */
async function registerOnlineBaseScope(): Promise<string> {
  createTaskDrivenRuntime(await buildOpts(), baseScope(m1));
  const baseKey = baseScope(m1).instanceId;
  await agentWarmPools.get(baseKey)!.warm(m1);
  return baseKey;
}

/** MCP 更新用例共用的 stdio 新 transport 与可连通假客户端（正常出口） */
const newTransport = { kind: 'stdio' as const, command: '/new/tool', args: ['serve'] };
const okClient = {
  connect: async (): Promise<void> => undefined,
  listTools: async (): Promise<McpToolInfo[]> => [
    { name: 't1', description: '工具一', inputSchema: { type: 'object', properties: {} } },
  ],
  disconnect: async (): Promise<void> => undefined,
};

/** 真实 buildSpawnOpts 装配（基础作用域调用形态；llmApiKey 与 keychain 种子同值） */
async function buildOpts(): Promise<AgentRuntimeOpts> {
  return buildSpawnOpts({
    instanceId: m1,
    agentUserId: `agent-${m1}`,
    workspaceId: WS,
    workspaceDir: '/tmp/ws-ct',
    def: makeDef(def1, 'a'),
    llmApiKey: 'old-key',
  });
}

/** 把 spawned 记录的 runtimeConfig 还原成 AgentRuntimeOpts（断言用） */
function cfgOf(record: { runtimeConfig: Record<string, unknown> }): AgentRuntimeOpts {
  return record.runtimeConfig as unknown as AgentRuntimeOpts;
}

/** 统计 logger.warn 中含某片段的留痕次数 */
function warnOf(fragment: string): number {
  return warnSpy.mock.calls.filter((c) => String(c[0]).includes(fragment)).length;
}

/** 等待一条「重配置部分失败」的汇总留痕出现（fire-and-forget 链异步落定） */
async function waitForWarn(fragment: string): Promise<void> {
  await vi.waitFor(() => expect(warnOf(fragment)).toBeGreaterThanOrEqual(1), { timeout: 5000 });
}

beforeEach(async () => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  setKeytarBackendForTest(fakeKeytar);
  seedDb();
  m1 = (await addMember(WS, def1, 'agent-ct-m1')).instanceId;
  m2 = (await addMember(WS, def2, 'agent-ct-m2')).instanceId;
  await setSecret(`provider.${PROVIDER}.api_key`, 'old-key');
  // m2 = 离线口径（schema 默认 1，必须手动翻 0）
  getDb()
    .prepare('UPDATE workspace_agent_members SET last_running = 0 WHERE instance_id = ?')
    .run(m2);
  spawned.length = 0;
  startChainGate.failFor = null;
  rejectRegistry.on = false;
  warnSpy.mockClear();
  __clearRuntimeRegistryForTest();
  ipcHandlers.clear();
  registerProviderHandlers();
  registerAgentHandlers();
  registerResourceHandlers();
});

afterEach(() => {
  startChainGate.failFor = null;
  rejectRegistry.on = false;
  // spy 兜底（T6 评审 Minor 5）：用例内 entrySpy.mockRestore 之外再全量还原一次，
  // 防 spy 跨用例存活级联（vi.fn 桩不受影响——restore 只作用于 vi.spyOn 产物）
  vi.restoreAllMocks();
  setKeytarBackendForTest(null);
  __clearRuntimeRegistryForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  secretStore.clear();
  delete process.env.AP_USER_DATA_DIR;
});

// ─── 触发源 1：技能更新 ──────────────────────────────────────────────────────

describe('触发源 1：技能更新（update_skill → 全部在线成员池内重配置）', () => {
  it('updateSkill 写盘成功 → 在线成员基础作用域重配置（新 runtimeConfig.skills 含该技能）；离线成员零动作；runner 不变', async () => {
    seedCustomSkill(SKILL, '旧正文');
    const baseKey = await registerOnlineBaseScope();
    const runnerBefore = agentRunners.get(baseKey);
    // 技能引用经成员 delta add 在注册后才挂上——初始配置确实不含（真增量对照面）
    setAssignmentDeltas(m1, { ...EMPTY_DELTAS, addedSkills: [SKILL] });

    const mark = spawned.length;
    const r = (await executeResourceOp(
      'updateSkill',
      { slug: SKILL, skillMd: '---\nname: 新名\ndescription: 新\n---\n新正文' },
      WS,
    )) as UpdateSkillResult;

    // 写操作照常成功：返回字段契约不变（agentsUsingIt 计入 delta add 行）
    expect(r.slug).toBe(SKILL);
    expect(r.agentsUsingIt).toBe(1);
    expect(r.needsRestart).toBe(true);
    expect(fs.readFileSync(path.join(getSkillsDir(), SKILL, 'SKILL.md'), 'utf-8')).toContain('新正文');

    // 重配置 fire-and-forget 后台进行：基础作用域补预热恰一条新配置（含该技能）
    await vi.waitFor(() => expect(spawned.length).toBe(mark + 1), { timeout: 5000 });
    const cfg = cfgOf(spawned[mark]!);
    expect(cfg.instanceId).toBe(m1);
    expect(cfg.teamId).toBeNull();
    expect(cfg.skills?.map((s) => s.slug)).toContain(SKILL);
    // 旧→新的真增量：初始配置不含该技能
    expect(cfgOf(spawned[0]!).skills ?? []).toHaveLength(0);
    // 池内重配置不重建运行时
    expect(agentRunners.get(baseKey)).toBe(runnerBefore);
    // 离线成员零动作：没有任何 spawn 落在 m2
    expect(spawned.some((rec) => cfgOf(rec).instanceId === m2)).toBe(false);
  });
});

// ─── 触发源 2：MCP 更新（两个成功出口） ─────────────────────────────────────

describe('触发源 2：MCP 更新（update_mcp 两个成功出口 → 池内重配置）', () => {
  it('正常出口：连通通过 + 落库 → 在线成员新 runtimeConfig.mcpNames 含该 MCP；runner 不变', async () => {
    seedMcpRow(MCP, 'npx');
    const baseKey = await registerOnlineBaseScope();
    const runnerBefore = agentRunners.get(baseKey);
    setAssignmentDeltas(m1, { ...EMPTY_DELTAS, addedMcps: [MCP] });

    const mark = spawned.length;
    const r = (await executeResourceOp(
      'updateMcp',
      { name: MCP, transport: newTransport },
      WS,
      { makeClient: () => okClient },
    )) as { name: string; toolCount: number };

    // 写操作照常成功：返回 + 落库 command 换新
    expect(r.name).toBe(MCP);
    expect(r.toolCount).toBe(1);
    const row = getDb().prepare('SELECT command FROM mcp_definitions WHERE name = ?').get(MCP) as {
      command: string;
    };
    expect(row.command).toBe('/new/tool');

    // 重配置已发起：新 spawn 记录的 mcpNames 含该 MCP（初始配置不含——真增量）
    await vi.waitFor(() => expect(spawned.length).toBe(mark + 1), { timeout: 5000 });
    expect(cfgOf(spawned[mark]!).mcpNames).toContain(MCP);
    expect(cfgOf(spawned[0]!).mcpNames ?? []).toHaveLength(0);
    expect(agentRunners.get(baseKey)).toBe(runnerBefore);
  });

  it('OAuth 401 出口：连接被挑战仍写库 → 同样接重配置（needsAuthorization 引导不变）', async () => {
    seedMcpRow(MCP, 'npx');
    await registerOnlineBaseScope();
    setAssignmentDeltas(m1, { ...EMPTY_DELTAS, addedMcps: [MCP] });

    const mark = spawned.length;
    const r = (await executeResourceOp(
      'updateMcp',
      { name: MCP, transport: newTransport },
      WS,
      {
        makeClient: () => ({
          connect: async (): Promise<void> => {
            throw new McpHttpError('initialize', 401, null);
          },
          listTools: async (): Promise<McpToolInfo[]> => [],
          disconnect: async (): Promise<void> => undefined,
        }),
      },
    )) as { name: string; needsAuthorization: boolean };

    // 第二个成功出口：已写入 + 返回授权引导（不报错）
    expect(r.needsAuthorization).toBe(true);
    const row = getDb().prepare('SELECT command FROM mcp_definitions WHERE name = ?').get(MCP) as {
      command: string;
    };
    expect(row.command).toBe('/new/tool');

    // OAuth 出口同样接重配置：新 spawn 记录的 mcpNames 含该 MCP
    await vi.waitFor(() => expect(spawned.length).toBe(mark + 1), { timeout: 5000 });
    expect(cfgOf(spawned[mark]!).mcpNames).toContain(MCP);
  });

  it('无改动保存（连接字段同值重提交）→ 不触发重配置（T4 评审：与 IPC 侧 connectionChanged 门控对称）', async () => {
    seedMcpRow(MCP, 'npx');
    await registerOnlineBaseScope();
    setAssignmentDeltas(m1, { ...EMPTY_DELTAS, addedMcps: [MCP] });

    const mark = spawned.length;
    const r = (await executeResourceOp(
      'updateMcp',
      // 与既有行同值（command 仍是 npx）→ updateMcpEntry 返回 connectionChanged=false
      { name: MCP, transport: { kind: 'stdio' as const, command: 'npx', args: [] } },
      WS,
      { makeClient: () => okClient },
    )) as { name: string; toolCount: number };

    // 写操作照常成功（落库幂等），但零新 spawn——无效变更不抬代际、不付整池重预热
    expect(r.toolCount).toBe(1);
    await new Promise((res) => setTimeout(res, 50));
    expect(spawned.length).toBe(mark);
  });
});

// ─── 触发源 3：供应商更新 ────────────────────────────────────────────────────

describe('触发源 3：供应商更新（provider:update → 全部在线成员池内重配置）', () => {
  it('改 apiKey + baseUrl：写库 + keychain 后，在线成员 runtimeConfig.llmApiKey 拿到新 key；runner 不变', async () => {
    const baseKey = await registerOnlineBaseScope();
    const runnerBefore = agentRunners.get(baseKey);
    // 旧配置对照面：初始 spawn 记录的 llmApiKey 是旧 key
    expect(cfgOf(spawned[0]!).llmApiKey).toBe('old-key');

    const mark = spawned.length;
    const handler = ipcHandlers.get('provider:update');
    expect(handler).toBeDefined();
    const updated = (await handler!(null, {
      id: PROVIDER,
      apiKey: 'new-key',
      baseUrl: 'https://new.example/v1',
    })) as { baseUrl: string };

    // 写操作照常成功：返回体不变 + 落库
    expect(updated.baseUrl).toBe('https://new.example/v1');
    const row = getDb().prepare('SELECT base_url FROM model_providers WHERE id = ?').get(PROVIDER) as {
      base_url: string;
    };
    expect(row.base_url).toBe('https://new.example/v1');

    // 重配置 fire-and-forget：新 runtimeConfig.llmApiKey = 新 key（resolveApiKey 读 keychain）
    await vi.waitFor(() => expect(spawned.length).toBe(mark + 1), { timeout: 5000 });
    expect(cfgOf(spawned[mark]!).llmApiKey).toBe('new-key');
    // baseUrl 同走 AGENT_CONFIG（T6 补准）：新 runtimeConfig.modelBaseUrl = 新地址
    expect(cfgOf(spawned[mark]!).modelBaseUrl).toBe('https://new.example/v1');
    expect(agentRunners.get(baseKey)).toBe(runnerBefore);
  });
});

// ─── 触发源 4：成员 API key override ────────────────────────────────────────

describe('触发源 4：成员 API key override（agent:setMemberApiKeyOverride → 单成员重配置）', () => {
  it('写 override 成功 → 该成员被重配置，runtimeConfig.llmApiKey = override 新 key', async () => {
    await registerOnlineBaseScope();
    // 旧配置对照面：初始 spawn 记录走供应商 key
    expect(cfgOf(spawned[0]!).llmApiKey).toBe('old-key');

    const mark = spawned.length;
    const handler = ipcHandlers.get('agent:setMemberApiKeyOverride');
    expect(handler).toBeDefined();
    expect(await handler!(null, m1, 'override-key')).toEqual({ ok: true });

    // key 已落 keychain override（resolveApiKey 的优先读源）
    expect(secretStore.get(`agent.${m1}.api_key_override`)).toBe('override-key');

    // 该成员被重配置：新 runtimeConfig.llmApiKey = override 新 key
    await vi.waitFor(() => expect(spawned.length).toBe(mark + 1), { timeout: 5000 });
    expect(cfgOf(spawned[mark]!).llmApiKey).toBe('override-key');
    expect(cfgOf(spawned[mark]!).instanceId).toBe(m1);
  });

  it('单成员口径（而非全部）：m2 也在线且有活池 → 只有 m1 被重配置，m2 零 spawn、配置不动（T6）', async () => {
    await registerOnlineBaseScope();
    // m2 置在线（注册即写 last_running=1）并预热一条——「错误实现 = 全量重配置」
    // 才会在 m2 上产生可观测 spawn；不预热时全量实现对 m2 也是零动作，断言无区分度
    createTaskDrivenRuntime(
      await buildSpawnOpts({
        instanceId: m2,
        agentUserId: `agent-${m2}`,
        workspaceId: WS,
        workspaceDir: '/tmp/ws-ct',
        def: makeDef(def2, 'b'),
        llmApiKey: 'old-key',
      }),
      baseScope(m2),
    );
    await agentWarmPools.get(baseScope(m2).instanceId)!.warm(m2);

    const mark = spawned.length;
    const handler = ipcHandlers.get('agent:setMemberApiKeyOverride');
    expect(await handler!(null, m1, 'override-key-2')).toEqual({ ok: true });

    // 恰一条新 spawn、落在 m1；m2 的池保持旧配置
    await vi.waitFor(() => expect(spawned.length).toBe(mark + 1), { timeout: 5000 });
    expect(cfgOf(spawned[mark]!).instanceId).toBe(m1);
    expect(spawned.slice(mark).some((rec) => cfgOf(rec).instanceId === m2)).toBe(false);
    // flush 后台微任务后仍无 m2 的补预热（单成员重配置不碰它）
    await new Promise((r) => setTimeout(r, 50));
    expect(spawned.length).toBe(mark + 1);
    const m2Recs = spawned.filter((rec) => cfgOf(rec).instanceId === m2);
    expect(m2Recs.every((rec) => cfgOf(rec).llmApiKey === 'old-key')).toBe(true);
  });
});

// ─── 触发源 5：设置界面编辑 MCP（resource:updateMcpEntry，T4 §二点五）───────
// 写路径：resource:updateMcpEntry IPC → mcp-config.updateMcpEntry → host-manager
// updateMcpEntryDefinition（专用 UPDATE）→ 连接字段变化时池驱逐 + 全部在线成员
// 池内重配置。与触发源 2（agent 会话内 update_mcp 资源操作，自带重配置出口）
// 互补——设置界面编辑此前只靠冷启动生效。

describe('触发源 5：设置界面编辑 MCP（resource:updateMcpEntry → 全部在线成员池内重配置）', () => {
  it('编辑写库成功 → 在线成员新 runtimeConfig.mcpNames 含该 MCP；runner 不变', async () => {
    seedMcpRow(MCP, 'npx');
    const baseKey = await registerOnlineBaseScope();
    const runnerBefore = agentRunners.get(baseKey);
    setAssignmentDeltas(m1, { ...EMPTY_DELTAS, addedMcps: [MCP] });

    const mark = spawned.length;
    const handler = ipcHandlers.get('resource:updateMcpEntry');
    expect(handler).toBeDefined();
    await handler!(null, MCP, { transport: 'stdio', command: '/new/tool', args: ['serve'], env: {} });

    // 编辑照常落库（设置界面返回 void，库行 command 换新）
    const row = getDb().prepare('SELECT command FROM mcp_definitions WHERE name = ?').get(MCP) as {
      command: string;
    };
    expect(row.command).toBe('/new/tool');

    // 编辑已接重配置：新 spawn 记录的 mcpNames 含该 MCP（旧代际照旧、下一轮生效）
    await vi.waitFor(() => expect(spawned.length).toBe(mark + 1), { timeout: 5000 });
    expect(cfgOf(spawned[mark]!).mcpNames).toContain(MCP);
    expect(agentRunners.get(baseKey)).toBe(runnerBefore);
  });
});

describe('触发源 6：资源库编辑远程 MCP（resource:updateMcpConfig → 全部在线成员池内重配置）', () => {
  /** 预插一条远程（streamable_http）MCP 条目——updateRemoteMcpConfig 的前提行 */
  function seedRemoteMcpRow(name: string, url: string): void {
    registerMcpDefinition({
      id: `mcp-ct-${name}`,
      name,
      version: '1.0.0',
      transport: 'streamable_http',
      command: '',
      args: [],
      url,
      headers: {},
      source: 'custom',
    });
  }

  it('改 url：写库成功 + 在线成员被池内重配置（新 spawn 记录产生、runner 不动）', async () => {
    seedRemoteMcpRow(MCP, 'https://old.example/mcp');
    const baseKey = await registerOnlineBaseScope();
    const runnerBefore = agentRunners.get(baseKey);
    setAssignmentDeltas(m1, { ...EMPTY_DELTAS, addedMcps: [MCP] });

    const mark = spawned.length;
    const handler = ipcHandlers.get('resource:updateMcpConfig');
    expect(handler).toBeDefined();
    await handler!(null, MCP, {
      url: 'https://new.example/mcp',
      config: {},
      headers: { Authorization: 'Bearer tk2' },
    });

    // 编辑照常落库（设置界面返回 void，库行 url 换新）
    const row = getDb().prepare('SELECT url FROM mcp_definitions WHERE name = ?').get(MCP) as {
      url: string;
    };
    expect(row.url).toBe('https://new.example/mcp');

    // 远程编辑（T4 评审补充的第三条设置界面写路径）接重配置：新 spawn 记录产生
    // （池内换芯补预热——runtimeConfig 只带 MCP 名单，url 由子进程连接期按库行取，
    // 故断言面是「重配置确曾发生」而非字段值变化）；runner 不动
    await vi.waitFor(() => expect(spawned.length).toBe(mark + 1), { timeout: 5000 });
    expect(cfgOf(spawned[mark]!).mcpNames).toContain(MCP);
    expect(agentRunners.get(baseKey)).toBe(runnerBefore);
  });

  it('无改动保存（url/headers 原值重提交）→ 不触发重配置（零新 spawn）', async () => {
    seedRemoteMcpRow(MCP, 'https://old.example/mcp');
    await registerOnlineBaseScope();
    setAssignmentDeltas(m1, { ...EMPTY_DELTAS, addedMcps: [MCP] });

    const mark = spawned.length;
    const handler = ipcHandlers.get('resource:updateMcpConfig');
    await handler!(null, MCP, { url: 'https://old.example/mcp', config: {}, headers: {} });

    // flush 后台微任务后仍零新 spawn——与「原值重提交不驱逐池连接」同性能口径，
    // 无改动保存不付整池重预热
    await new Promise((r) => setTimeout(r, 50));
    expect(spawned.length).toBe(mark);
  });
});

// ─── 失败面：重配置失败只 warn、写操作已成功 ────────────────────────────────

describe('触发源失败面：重配置失败只 warn、写操作照常成功', () => {
  it('updateSkill：重算抛错 → op 照常返回成功结果、技能已写盘、部分失败 warn 留痕', async () => {
    seedCustomSkill(SKILL, '旧正文');
    await registerOnlineBaseScope();
    setAssignmentDeltas(m1, { ...EMPTY_DELTAS, addedSkills: [SKILL] });
    startChainGate.failFor = { teamId: null, message: '重算失败（测试注入）' };

    const r = (await executeResourceOp(
      'updateSkill',
      { slug: SKILL, skillMd: '---\nname: 新名\ndescription: 新\n---\n新正文' },
      WS,
    )) as UpdateSkillResult;

    // 写操作已成功（不回滚、不报错）
    expect(r.slug).toBe(SKILL);
    expect(r.needsRestart).toBe(true);
    expect(fs.readFileSync(path.join(getSkillsDir(), SKILL, 'SKILL.md'), 'utf-8')).toContain('新正文');
    // 失败留痕：带 slug 的部分失败汇总 warn（逐作用域失败另在 runtime-registry 留痕）
    await waitForWarn('技能更新后的重配置部分失败');
    const hit = warnSpy.mock.calls.find((c) => String(c[0]).includes('技能更新后的重配置部分失败'));
    expect((hit?.[1] as { slug?: string }).slug).toBe(SKILL);
    // 重算失败零补预热：无新 spawn（旧代际继续服务）
    expect(spawned.length).toBe(1);
  });

  it('updateMcp：重算抛错 → op 照常返回成功结果、配置已落库、部分失败 warn 留痕（带 name）', async () => {
    seedMcpRow(MCP, 'npx');
    await registerOnlineBaseScope();
    setAssignmentDeltas(m1, { ...EMPTY_DELTAS, addedMcps: [MCP] });
    startChainGate.failFor = { teamId: null, message: '重算失败（测试注入）' };

    const r = (await executeResourceOp(
      'updateMcp',
      { name: MCP, transport: newTransport },
      WS,
      { makeClient: () => okClient },
    )) as { name: string; toolCount: number };

    expect(r.toolCount).toBe(1);
    const row = getDb().prepare('SELECT command FROM mcp_definitions WHERE name = ?').get(MCP) as {
      command: string;
    };
    expect(row.command).toBe('/new/tool');
    await waitForWarn('MCP 更新后的重配置部分失败');
    const hit = warnSpy.mock.calls.find((c) => String(c[0]).includes('MCP 更新后的重配置部分失败'));
    expect((hit?.[1] as { name?: string }).name).toBe(MCP);
    expect(spawned.length).toBe(1);
  });

  it('provider:update：重算抛错 → handler 照常返回更新结果、供应商已写入、部分失败 warn 留痕', async () => {
    await registerOnlineBaseScope();
    startChainGate.failFor = { teamId: null, message: '重算失败（测试注入）' };

    const handler = ipcHandlers.get('provider:update');
    const updated = (await handler!(null, {
      id: PROVIDER,
      apiKey: 'new-key',
      baseUrl: 'https://new.example/v1',
    })) as { baseUrl: string };

    expect(updated.baseUrl).toBe('https://new.example/v1');
    const row = getDb().prepare('SELECT base_url FROM model_providers WHERE id = ?').get(PROVIDER) as {
      base_url: string;
    };
    expect(row.base_url).toBe('https://new.example/v1');
    await waitForWarn('供应商更新后的重配置部分失败');
    const hit = warnSpy.mock.calls.find((c) => String(c[0]).includes('供应商更新后的重配置部分失败'));
    expect((hit?.[1] as { id?: string }).id).toBe(PROVIDER);
    expect(spawned.length).toBe(1);
  });

  it('agent:setMemberApiKeyOverride：重算抛错 → handler 照常返回 { ok: true }、key 已写入、部分失败 warn 留痕', async () => {
    await registerOnlineBaseScope();
    startChainGate.failFor = { teamId: null, message: '重算失败（测试注入）' };

    const handler = ipcHandlers.get('agent:setMemberApiKeyOverride');
    expect(await handler!(null, m1, 'override-key')).toEqual({ ok: true });

    expect(secretStore.get(`agent.${m1}.api_key_override`)).toBe('override-key');
    const row = getDb()
      .prepare('SELECT api_key_override FROM workspace_agent_members WHERE instance_id = ?')
      .get(m1) as { api_key_override: number };
    expect(row.api_key_override).toBe(1);
    await waitForWarn('成员 API key 更新后的重配置部分失败');
    const hit = warnSpy.mock.calls.find((c) =>
      String(c[0]).includes('成员 API key 更新后的重配置部分失败'),
    );
    expect((hit?.[1] as { instanceId?: string }).instanceId).toBe(m1);
    expect(spawned.length).toBe(1);
  });
});

// ─── .catch 兜底（T6）：重配置入口本身 reject → 写操作照常成功 + 兜底 warn 留痕 ──
// 与上一组的差别：上一组注入的是「单作用域重算失败」（进 failed 清单、走 .then
// 的部分失败 warn）；这里让 reconfigureAllRunningMembers / reconfigureMemberRuntime
// 本身 reject（rejectRegistry 缝）——走 fire-and-forget 的 .catch 兜底 warn，写
// 一样不回滚、不让 IPC / op 报错、零补预热。
describe('触发源 .catch 兜底：重配置入口本身 reject（T6）', () => {
  it('updateSkill：入口 reject → op 照常成功、技能已写盘、兜底 warn 留痕', async () => {
    seedCustomSkill(SKILL, '旧正文');
    await registerOnlineBaseScope();
    setAssignmentDeltas(m1, { ...EMPTY_DELTAS, addedSkills: [SKILL] });
    // resource-ops 的调用期动态 import 落在真实命名空间上（注册表 mock 工厂的
    // importOriginal 在 raw 图上物化了它）——缝打在 actual 命名空间的出口函数上
    const actualRegistry = await vi.importActual<typeof import('../../src/main/agent/runtime-registry')>(
      '../../src/main/agent/runtime-registry',
    );
    const entrySpy = vi
      .spyOn(actualRegistry, 'reconfigureAllRunningMembers')
      .mockRejectedValue(new Error('重配置入口整链拒绝（测试注入）'));

    const r = (await executeResourceOp(
      'updateSkill',
      { slug: SKILL, skillMd: '---\nname: 新名\ndescription: 新\n---\n新正文' },
      WS,
    )) as UpdateSkillResult;

    // 写操作已成功（不回滚、不报错）
    expect(r.slug).toBe(SKILL);
    expect(r.needsRestart).toBe(true);
    expect(fs.readFileSync(path.join(getSkillsDir(), SKILL, 'SKILL.md'), 'utf-8')).toContain('新正文');
    // 兜底 warn（非「部分失败」口径——整链 reject 没有失败清单可带）
    await waitForWarn('技能更新后的重配置失败（已写入）');
    const hit = warnSpy.mock.calls.find((c) => String(c[0]).includes('技能更新后的重配置失败'));
    expect((hit?.[1] as { slug?: string }).slug).toBe(SKILL);
    expect(String(hit?.[1] && (hit![1] as { error?: string }).error)).toContain('整链拒绝');
    expect(entrySpy).toHaveBeenCalledTimes(1);
    entrySpy.mockRestore();
    // 零补预热
    expect(spawned.length).toBe(1);
  });

  it('updateMcp：入口 reject → op 照常成功、配置已落库、兜底 warn 留痕（带 name）', async () => {
    seedMcpRow(MCP, 'npx');
    await registerOnlineBaseScope();
    setAssignmentDeltas(m1, { ...EMPTY_DELTAS, addedMcps: [MCP] });
    const actualRegistry = await vi.importActual<typeof import('../../src/main/agent/runtime-registry')>(
      '../../src/main/agent/runtime-registry',
    );
    const entrySpy = vi
      .spyOn(actualRegistry, 'reconfigureAllRunningMembers')
      .mockRejectedValue(new Error('重配置入口整链拒绝（测试注入）'));

    const r = (await executeResourceOp(
      'updateMcp',
      { name: MCP, transport: newTransport },
      WS,
      { makeClient: () => okClient },
    )) as { name: string; toolCount: number };

    expect(r.toolCount).toBe(1);
    const row = getDb().prepare('SELECT command FROM mcp_definitions WHERE name = ?').get(MCP) as {
      command: string;
    };
    expect(row.command).toBe('/new/tool');
    await waitForWarn('MCP 更新后的重配置失败（已写入）');
    const hit = warnSpy.mock.calls.find((c) => String(c[0]).includes('MCP 更新后的重配置失败'));
    expect((hit?.[1] as { name?: string }).name).toBe(MCP);
    expect(entrySpy).toHaveBeenCalledTimes(1);
    entrySpy.mockRestore();
    expect(spawned.length).toBe(1);
  });

  it('provider:update：入口 reject → handler 照常返回、供应商已写入、兜底 warn 留痕', async () => {
    await registerOnlineBaseScope();
    rejectRegistry.on = true;

    const handler = ipcHandlers.get('provider:update');
    const updated = (await handler!(null, {
      id: PROVIDER,
      apiKey: 'new-key',
      baseUrl: 'https://new.example/v1',
    })) as { baseUrl: string };

    expect(updated.baseUrl).toBe('https://new.example/v1');
    const row = getDb().prepare('SELECT base_url FROM model_providers WHERE id = ?').get(PROVIDER) as {
      base_url: string;
    };
    expect(row.base_url).toBe('https://new.example/v1');
    await waitForWarn('供应商更新后的重配置失败（供应商已写入）');
    const hit = warnSpy.mock.calls.find((c) => String(c[0]).includes('供应商更新后的重配置失败'));
    expect((hit?.[1] as { id?: string }).id).toBe(PROVIDER);
    expect(spawned.length).toBe(1);
  });

  it('agent:setMemberApiKeyOverride：入口 reject → handler 照常 { ok: true }、key 已写入、兜底 warn 留痕', async () => {
    await registerOnlineBaseScope();
    rejectRegistry.on = true;

    const handler = ipcHandlers.get('agent:setMemberApiKeyOverride');
    expect(await handler!(null, m1, 'override-key')).toEqual({ ok: true });

    expect(secretStore.get(`agent.${m1}.api_key_override`)).toBe('override-key');
    await waitForWarn('成员 API key 更新后的重配置失败（key 已写入）');
    const hit = warnSpy.mock.calls.find((c) =>
      String(c[0]).includes('成员 API key 更新后的重配置失败'),
    );
    expect((hit?.[1] as { instanceId?: string }).instanceId).toBe(m1);
    expect(spawned.length).toBe(1);
  });
});
