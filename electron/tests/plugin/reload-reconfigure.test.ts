// electron/tests/plugin/reload-reconfigure.test.ts
//
// T4 集成锁：插件停用 / 重载改池内重配置后，**新代际** runtimeConfig 真实反映
// 插件 MCP 变化（单测 reload.test.ts 只锁调用形状，这里锁配置内容）：
//   ① 重载：mcp.json 新增 server + workspace 分配行 → reloadPlugin → 新代际
//      runtimeConfig.mcpNames 反映变化（旧配置不含 → 新配置含，真增量）；
//      runner / 注册表键不动（零停机的行为面证明）
//   ② 停用：setPluginEnabled(false) + rebuildWorkspaceRuntimes(invalidateMcpNames)
//      → 新代际 runtimeConfig.mcpNames 剔除该插件的 server（filterDisabledPluginMcps
//      在 spawn 装配层生效）；runner 不动，无 stop/重建
//
// 替身边界（momo-test-rules：只替身进程边界，镜像 config-trigger-sources.test.ts）：
// spawnForAgent → 假 child（记录每次 runtimeConfig）；ensureRouterService → no-op；
// buildMemberRuntimeOpts → start-chain 真实链；keychain 假后端；其余全真
// （真实 runtime-registry / WarmPool / reload 链 / 插件目录装配）。
// 任何用例都不真 spawn 子进程。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ─── hoisted 替身状态 ───────────────────────────────────────────────────────
const { fake, spawned } = vi.hoisted(() => {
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
  };
});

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

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  setKeytarBackendForTest,
  setSecret,
  type KeytarLike,
} from '../../src/main/storage/keychain';
import { saveAgentDefinition, addMember } from '../../src/main/agent/crud';
import { reloadPlugin, rebuildWorkspaceRuntimes } from '../../src/main/plugin/reload';
import { upsertPlugin, setPluginEnabled } from '../../src/main/plugin/registry';
import { createTaskDrivenRuntime, __clearRuntimeRegistryForTest, agentRunners, agentWarmPools } from '../../src/main/agent/runtime-registry';
import { baseScope } from '../../src/main/agent/runtime-scope';
import { buildSpawnOpts } from '../../src/main/agent/spawn-helpers';
import { addAllocation } from '../../src/main/workspace/allocation';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';
import type { AgentDefinition } from '../../src/main/agent/types';
import type { PluginRecord } from '../../src/main/plugin/types';

const tmpRoot = path.join(os.tmpdir(), `ap-plugin-reconf-${Date.now()}-${process.pid}`);

const WS = 'ws-pr';
const PROVIDER = 'prov-pr';
const PLUGIN_ID = 'pg';
const MCP_A = 'pgx'; // 插件自带（重载前已声明）
const MCP_B = 'pgy'; // 重载期 mcp.json 新增
let m1 = '';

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

function makeDef(): AgentDefinition {
  return {
    id: 'def-pr',
    name: 'a',
    slug: 'a',
    version: '1.0.0',
    runtime: 'declarative',
    systemPrompt: 'p',
    defaultTools: [],
    defaultMcps: [{ kind: 'mcp', ref: MCP_A }], // pgx 走定义默认层；pgy 只在用例内经 Layer 2 分配挂上（真增量对照面）
    defaultSkills: [],
    source: 'custom',
    description: 'd',
    iconEmoji: '🤖',
    workspaceId: null,
    modelProviderId: PROVIDER,
    modelName: 'm',
  };
}

/** dev 插件目录：manifest（tools + mcp 组件）+ mcp.json（servers 按入参生成）。
 *  mcp.json 独立落盘使「重载期新增 server」可用例内改写（syncPluginMcps 重读）。 */
function mkDevPlugin(): string {
  const dir = path.join(tmpRoot, `${PLUGIN_ID}-plugin`);
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tools', 'explore.js'), 'module.exports.createTools = () => ({});');
  writeMcpJson(dir, [MCP_A]);
  fs.writeFileSync(
    path.join(dir, 'momo-plugin.json'),
    JSON.stringify({
      id: PLUGIN_ID,
      name: PLUGIN_ID,
      version: '1.0.0',
      description: '',
      components: { tools: './tools', mcp: './mcp.json' },
    }),
  );
  return dir;
}

function writeMcpJson(dir: string, servers: string[]): void {
  const entries = Object.fromEntries(
    servers.map((name) => [name, { command: `npx mcp-server-${name}`, args: [] }]),
  );
  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ servers: entries }));
}

function upsertPluginRecord(sourcePath: string): void {
  const rec: PluginRecord = {
    id: PLUGIN_ID,
    version: '1.0.0',
    manifestJson: fs.readFileSync(path.join(sourcePath, 'momo-plugin.json'), 'utf-8'),
    state: 'active',
    source: 'dev',
    sourcePath,
    installedAt: 'x',
  };
  upsertPlugin(rec);
}

function seedDb(): void {
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, 'WS', ?, '@o')`,
    )
    .run(WS, path.join(tmpRoot, WS));
  getDb()
    .prepare(
      `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default)
       VALUES (?, 'P', 'https://api.test', ?, 'm', 0)`,
    )
    .run(PROVIDER, `provider.${PROVIDER}.api_key`);
  saveAgentDefinition(makeDef());
}

/** 注册在线成员 m1 的基础作用域并预热一条（旧配置对照面的 spawn 记录） */
async function registerOnlineBaseScope(): Promise<string> {
  const opts: AgentRuntimeOpts = await buildSpawnOpts({
    instanceId: m1,
    agentUserId: `agent-${m1}`,
    workspaceId: WS,
    workspaceDir: path.join(tmpRoot, WS),
    def: makeDef(),
    llmApiKey: 'old-key',
  });
  const baseKey = baseScope(m1).instanceId;
  createTaskDrivenRuntime(opts, baseScope(m1));
  await agentWarmPools.get(baseKey)!.warm(m1);
  return baseKey;
}

/** 把 spawned 记录的 runtimeConfig 还原成 AgentRuntimeOpts（断言用） */
function cfgOf(record: { runtimeConfig: Record<string, unknown> }): AgentRuntimeOpts {
  return record.runtimeConfig as unknown as AgentRuntimeOpts;
}

beforeEach(async () => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  setKeytarBackendForTest(fakeKeytar);
  seedDb();
  const pluginDir = mkDevPlugin();
  upsertPluginRecord(pluginDir);
  setPluginEnabled(PLUGIN_ID, WS, true);
  m1 = (await addMember(WS, 'def-pr', 'agent-pr-m1')).instanceId;
  await setSecret(`provider.${PROVIDER}.api_key`, 'old-key');
  spawned.length = 0;
  __clearRuntimeRegistryForTest();
});

afterEach(() => {
  setKeytarBackendForTest(null);
  __clearRuntimeRegistryForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  secretStore.clear();
  delete process.env.AP_USER_DATA_DIR;
});

describe('重载 → 新代际 runtimeConfig 反映插件 MCP 变化（池内重配置集成锁）', () => {
  it('reloadPlugin：mcp.json 新增 server + workspace 分配 → 新代际 mcpNames 含新 server（旧配置不含）；runner 不动', async () => {
    const baseKey = await registerOnlineBaseScope();
    const runnerBefore = agentRunners.get(baseKey);
    // 旧配置对照面：初始 spawn 只含 pgx（pgy 尚无任何能力层引用）
    expect(cfgOf(spawned[0]!).mcpNames).toContain(MCP_A);
    expect(cfgOf(spawned[0]!).mcpNames).not.toContain(MCP_B);

    // 重载期的两处输入变化：mcp.json 新增 pgy + workspace 级分配 pgy（Layer 2）
    writeMcpJson(path.join(tmpRoot, `${PLUGIN_ID}-plugin`), [MCP_A, MCP_B]);
    addAllocation(WS, 'mcp', MCP_B);

    const mark = spawned.length;
    await reloadPlugin(PLUGIN_ID);

    // 池内重配置已发起：新代际 spawn 记录反映变化（fire 链异步落定）
    await vi.waitFor(() => expect(spawned.length).toBe(mark + 1), { timeout: 5000 });
    const cfg = cfgOf(spawned[mark]!);
    expect(cfg.instanceId).toBe(m1);
    expect(cfg.mcpNames).toContain(MCP_A);
    expect(cfg.mcpNames).toContain(MCP_B);
    // 零停机：runner / 注册表键不动（stop→start 重建会换掉 runner 实例）
    expect(agentRunners.get(baseKey)).toBe(runnerBefore);
    // reload 的 syncPluginMcps 已把 pgy 定义注册进库（source='plugin'）
    const row = getDb()
      .prepare('SELECT source, plugin_id FROM mcp_definitions WHERE name = ?')
      .get(MCP_B) as { source: string; plugin_id: string };
    expect(row.source).toBe('plugin');
    expect(row.plugin_id).toBe(PLUGIN_ID);
  });
});

describe('停用 → 新代际 runtimeConfig 剔除该插件 MCP（守卫 + 装配过滤双防线）', () => {
  it('setPluginEnabled(false) + rebuildWorkspaceRuntimes(invalidateMcpNames)：新代际 mcpNames 不含该插件 server；runner 不动', async () => {
    const baseKey = await registerOnlineBaseScope();
    const runnerBefore = agentRunners.get(baseKey);
    // 旧配置对照面：初始 spawn 含 pgx / pgy（未注册名保留——悬空引用语义）
    expect(cfgOf(spawned[0]!).mcpNames).toContain(MCP_A);

    setPluginEnabled(PLUGIN_ID, WS, false);
    const mark = spawned.length;
    await rebuildWorkspaceRuntimes(PLUGIN_ID, WS, { invalidateMcpNames: [MCP_A] });

    await vi.waitFor(() => expect(spawned.length).toBe(mark + 1), { timeout: 5000 });
    const cfg = cfgOf(spawned[mark]!);
    expect(cfg.instanceId).toBe(m1);
    // 停用插件的 server 被 filterDisabledPluginMcps 从装配层剔除（新代际拿不到）
    expect(cfg.mcpNames).not.toContain(MCP_A);
    // 零停机：runner 不动
    expect(agentRunners.get(baseKey)).toBe(runnerBefore);
  });
});
