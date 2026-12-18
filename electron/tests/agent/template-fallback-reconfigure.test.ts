// electron/tests/agent/template-fallback-reconfigure.test.ts
//
// 模板兜底回写之后重配置该定义的在线实例——回归锁（验收缺陷修复波第 1 轮，控制者裁定 2；
// spec docs/specs/2026-12-15-member-session-model-override-design.md 附录 C R-P14）。
//
// 背景：agent:addMember / agent:start 在定义没有模型时把全局默认模型回写进定义（模板兜底，既有
// 语义）。此前它不重配置该定义的其它在线成员——没配模型的定义不可能有在线运行时，所以无伤大雅。
// 验收缺陷修复波引入「未配置成员靠会话临时模型拉起」之后，这成了真实的口子：这样的池底座是临时
// 模型；兜底回写让定义有了模型，池却没换底座——该会话的临时模型一清，回合解析到的是定义上刚补的
// 模型（source === 'definition'，不按轮下发），子进程实际用的还是底座上的临时模型。
//
// 锁什么：
//   A. 调用形状：兜底回写之后 reconfigureRunningInstancesByDefinition(def.id) 恰好一次、不带第二参
//      （不排除任何实例）；调用发生在定义已回写之后、新成员行插入之前；定义本来就有模型时不发
//   B. 真实换芯：靠临时模型拉起的池（底座 = 临时模型）在兜底回写 + 重配置之后底座变成定义的新模型
//      ——走到真实的 doReconfigureScope，再跑一轮不带 model 的回合，子进程拿到的 AGENT_CONFIG 是新模型
//   C. agent:start 对「已有池的成员自己」也落在重配置里（它不在候选里的话，startAgentRuntime 对已有池
//      是 no-op、底座不会换）
//   D. 失败不伤 handler：重配置 reject / 返回失败作用域 → handler 照常成功、定义与新成员照常，只留 warn
//   E. 兜底回写之后的界面刷新（评审 Minor 1 / 控制者裁定 47）：两处兜底分支回写之后各广播一次
//      session:listChanged（agent:start 的被启动成员自己就是从「未配置」变成默认模型的那一个，它就在
//      当前工作空间、可能是激活会话的成员——不广播的话芯片与成员面板第二行仍是「未配置」）；定义本来
//      就有模型、或成员自己有配置的分支零广播
//   F. 「被启动成员落在候选清单里」的前提不靠夹具预置（评审 Minor 4）：INST 种成 last_running = 0，
//      拉起之后由注册表写 1（runtime-registry.registerTaskDrivenRuntime）——pullUpBySessionTemp 里断言
//
// 保真度（momo-test-rules）：真库 + 真 handler + 真重配置链（crud → runtime-registry.doReconfigureScope →
// WarmPool.reconfigure）；只替身进程边界（runtime-spawner 的假子进程）、RouterService 懒启动。
// spy 一律透传原实现（spyOn 缺省），只在跨模块的调用面上观测。
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../src/main/agent/runtime-spawner', () => ({ spawnForAgent: vi.fn() }));
vi.mock('../../src/main/agent/router-bootstrap', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureRouterService: vi.fn(async () => undefined),
}));

import { ipcMain } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Database as DB } from 'better-sqlite3';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  setKeychainImpl,
  __resetKeychainImplForTest,
  type KeychainImpl,
} from '../../src/main/storage/keychain';
import { addSessionMember } from '../../src/main/storage/sessions/repo';
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import * as crudMod from '../../src/main/agent/crud';
import { getAgentDefinition, getMemberByInstanceId } from '../../src/main/agent/agent-queries';
import { agentRunners, __clearRuntimeRegistryForTest } from '../../src/main/agent/runtime-registry';
import * as runtimeRegistryMod from '../../src/main/agent/runtime-registry';
import { ensureMemberRuntime } from '../../src/main/agent/start-chain';
import { baseScope } from '../../src/main/agent/runtime-scope';
import { registerAgentHandlers } from '../../src/main/agent/ipc.handlers';
import { RouterService } from '../../src/main/agent/router-service';
import { spawnForAgent } from '../../src/main/agent/runtime-spawner';
import { __clearLaneForTest } from '../../src/main/agent/session-lane';
import { updateGlobalSettings } from '../../src/main/settings/crud';
import * as sessionServiceMod from '../../src/main/im/session-service';
import { writeMemberModelOverride } from '../../src/main/agent/member-model-store';
import { logger } from '../../src/main/logger';
import { mkSpawnChild } from './availability-runtime-stubs';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';

// ─── 固定身份（失败信息里读得出是哪一个）──────────────────────────────────────

const WS1 = 'ws1';
const WS2 = 'ws2';
/** 靠会话临时模型拉起的未配置成员（工作空间 ws1） */
const INST = 'm-nm';
/** 没有模型的定义——模板兜底回写的对象 */
const DEF = 'def-nomodel';
/** 本来就有模型的定义（对照：不走兜底、不发重配置、不广播） */
const DEF_CFG = 'def-cfg';
/** 该定义的对照成员（工作空间 ws1） */
const INST_CFG = 'm-cfg';
/** INST 的会话：带临时模型的那个，与不带临时模型的那个（后者用来验证「底座」） */
const SESS_TEMP = 's-temp';
const SESS_PLAIN = 's-plain';
/** 会话临时模型（anthropic——与兜底回写的 openai 默认模型看得出差别） */
const TEMP_MODEL = 'm-temp';
/** 全局默认聊天模型——模板兜底回写进定义的值 */
const DEFAULT_MODEL = 'm-default';
const PARTIAL_FAILURE_WARN = '模板兜底回写后的重配置部分失败（定义已写入，受影响的在线成员下一回合可能仍用旧底座）';
const REJECT_WARN = '模板兜底回写后的重配置失败（定义已写入）';

const tmpRoot = path.join(os.tmpdir(), `ap-template-fallback-${Date.now()}-${process.pid}`);
let ws1Dir = '';
let ws2Dir = '';

const secrets = new Map<string, string>();
const memKeychain: KeychainImpl = {
  async setSecret(k, v) {
    secrets.set(k, v);
  },
  async getSecret(k) {
    return secrets.get(k) ?? null;
  },
  async deleteSecret(k) {
    secrets.delete(k);
  },
};

/** 假子进程 → 它被 spawn 时拿到的 AGENT_CONFIG（断言「底座是哪个模型」用） */
const childConfig = new Map<unknown, AgentRuntimeOpts>();

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  seedBase();
  updateGlobalSettings({ defaultChatModel: { providerId: 'prov-a', modelId: DEFAULT_MODEL } });
  __clearRuntimeRegistryForTest();
  __clearLaneForTest();
  childConfig.clear();
  vi.mocked(logger.info).mockClear();
  vi.mocked(logger.warn).mockClear();
  vi.mocked(logger.error).mockClear();
  vi.mocked(spawnForAgent).mockReset();
  vi.mocked(spawnForAgent).mockImplementation(async (opts: { assignmentId: string; runtimeConfig: AgentRuntimeOpts }) => {
    const child = mkSpawnChild();
    childConfig.set(child, opts.runtimeConfig);
    return { child, assignmentId: opts.assignmentId, spawnedAt: Date.now() };
  });
  (ipcMain.handle as ReturnType<typeof vi.fn>).mockClear();
  registerAgentHandlers();
});

afterEach(() => {
  vi.restoreAllMocks();
  __clearRuntimeRegistryForTest();
  __clearLaneForTest();
  __resetKeychainImplForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  secrets.clear();
});

// ─── 种子与夹具 ──────────────────────────────────────────────────────────────

function seedWorkspace(db: DB, wsId: string, dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES (?, ?, '', ?, 0, '@owner:s', '📁')`,
  ).run(wsId, wsId, dir);
}

function seedProvider(db: DB, id: string, platform: 'openai' | 'anthropic'): void {
  db.prepare(
    `INSERT INTO model_providers
       (id, name, base_url, api_key_ref, default_model, is_default, platform, preset_key, stream_idle_timeout_sec)
     VALUES (?, ?, ?, ?, NULL, 0, ?, NULL, NULL)`,
  ).run(id, id, `https://${id}.test/v1`, `provider.${id}.api_key`, platform);
}

function seedDefinition(db: DB, defId: string, name: string, providerId: string | null, modelName: string): void {
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps, default_skills,
        source, description, icon_emoji, model_provider_id, model_name, task_driven)
     VALUES (?, ?, ?, '1', 'declarative', 'p', '[]', '[]', '[]', 'custom', 'd', '🤖', ?, ?, 1)`,
  ).run(defId, name, defId, providerId, modelName);
}

/** 成员行：last_running 显式给（INST 种 0——「被启动成员落在候选清单里」的前提要由注册表写 1，不靠夹具预置） */
function seedMember(db: DB, instanceId: string, wsId: string, defId: string, lastRunning: 0 | 1): void {
  db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(instanceId, wsId, defId, `agent-${instanceId}`, lastRunning);
}

/** 成员行的 last_running（拉起之后由注册表写 1） */
function lastRunningOf(instanceId: string): number {
  return (
    getDb().prepare('SELECT last_running FROM workspace_agent_members WHERE instance_id = ?').get(instanceId) as {
      last_running: number;
    }
  ).last_running;
}

/** 单成员会话（基础作用域）；withTemp = 给该会话落一行临时模型 */
function seedSession(db: DB, sessionId: string, instanceId: string, withTemp: boolean): void {
  db.prepare(
    `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at, session_type)
     VALUES (?, ?, ?, 0, 'chat', 1, 1, 'quick')`,
  ).run(sessionId, WS1, `会话 ${sessionId}`);
  addSessionMember(sessionId, instanceId, true);
  if (withTemp) {
    db.prepare(
      `INSERT INTO session_model_overrides (session_id, instance_id, model_provider_id, model_name, thinking_json)
       VALUES (?, ?, 'prov-b', ?, NULL)`,
    ).run(sessionId, instanceId, TEMP_MODEL);
  }
}

function seedBase(): void {
  const db = getDb();
  ws1Dir = path.join(tmpRoot, 'ws1');
  ws2Dir = path.join(tmpRoot, 'ws2');
  seedWorkspace(db, WS1, ws1Dir);
  seedWorkspace(db, WS2, ws2Dir);
  seedProvider(db, 'prov-a', 'openai');
  seedProvider(db, 'prov-b', 'anthropic');
  secrets.set('provider.prov-a.api_key', 'key-a');
  secrets.set('provider.prov-b.api_key', 'key-b');
  seedDefinition(db, DEF, '无模型助手', null, 'm-x');
  seedDefinition(db, DEF_CFG, '有模型助手', 'prov-a', 'm-cfg');
  seedMember(db, INST, WS1, DEF, 0);
  seedMember(db, INST_CFG, WS1, DEF_CFG, 1);
  seedSession(db, SESS_TEMP, INST, true);
  seedSession(db, SESS_PLAIN, INST, false);
}

function handlerOf(channel: string): (...args: unknown[]) => unknown {
  const call = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls.find(
    (c: unknown[]) => c[0] === channel,
  );
  if (!call) throw new Error(`通道未注册: ${channel}`);
  return call[1] as (...args: unknown[]) => unknown;
}

type AddMemberResult = Promise<{ instanceId: string }>;
const addMemberOf = (defId: string): AddMemberResult =>
  Promise.resolve(handlerOf('agent:addMember')(null, { workspaceId: WS2, agentDefinitionId: defId })) as AddMemberResult;
const startMember = (): Promise<unknown> =>
  Promise.resolve(handlerOf('agent:start')(null, { member: getMemberByInstanceId(INST), workspaceId: WS1 }));

/** ws2 里的成员行数（断言「重配置发起时新成员的行还没插」用） */
function ws2MemberCount(): number {
  return (
    getDb().prepare(`SELECT COUNT(*) AS n FROM workspace_agent_members WHERE workspace_id = ?`).get(WS2) as {
      n: number;
    }
  ).n;
}

function warnCallsWith(message: string): unknown[][] {
  return vi.mocked(logger.warn).mock.calls.filter(([msg]) => msg === message);
}

/**
 * 造出「靠会话临时模型拉起的池」：INST 在 SESS_TEMP 有临时模型 → 按需拉起 → 底座 = 临时模型。
 * 返回拉起时子进程拿到的 AGENT_CONFIG（钉住前提：底座确实是临时模型）。
 */
async function pullUpBySessionTemp(): Promise<AgentRuntimeOpts> {
  // 前提：这个成员种的时候是离线的（last_running = 0）——不在重配置候选清单里
  expect(lastRunningOf(INST)).toBe(0);
  await ensureMemberRuntime(INST, baseScope(INST), { sessionId: SESS_TEMP });
  // 注册即在线：registerTaskDrivenRuntime 写 last_running = 1——「在线成员」正是重配置候选清单的判据
  expect(lastRunningOf(INST)).toBe(1);
  const configs = [...childConfig.values()];
  expect(configs.length).toBeGreaterThan(0);
  for (const c of configs) expect(c.modelName).toBe(TEMP_MODEL);
  return configs[0]!;
}

/** 在不带临时模型的会话上跑一轮；返回收到该轮 task-config 的子进程当初拿到的 AGENT_CONFIG */
async function baseUsedByPlainTurn(streamSessionId: string): Promise<{ config: AgentRuntimeOpts; payload: Record<string, unknown> }> {
  const svc = new RouterService({ runners: agentRunners });
  await svc.routeUserChat({ sessionId: SESS_PLAIN, assignmentId: INST, body: '你好', streamSessionId });
  for (const [child, config] of childConfig) {
    const sent = (child as unknown as { send: ReturnType<typeof vi.fn> }).send.mock.calls.map(
      (c) => c[0] as Record<string, unknown>,
    );
    const payload = sent.find((m) => m !== null && typeof m === 'object' && m.type === 'task-config' && m.streamSessionId === streamSessionId);
    if (payload) return { config, payload };
  }
  throw new Error(`没有子进程收到 ${streamSessionId} 的 task-config`);
}

/** 给 reconfigureRunningInstancesByDefinition 装透传 spy，并把每次调用时的事实记下来 */
function spyReconfigureByDefinition(): MockInstance<typeof crudMod.reconfigureRunningInstancesByDefinition> & {
  seen: Array<{ args: unknown[]; defProviderAtCall: string | null; ws2MembersAtCall: number }>;
} {
  const actual = crudMod.reconfigureRunningInstancesByDefinition;
  const seen: Array<{ args: unknown[]; defProviderAtCall: string | null; ws2MembersAtCall: number }> = [];
  const spy = vi
    .spyOn(crudMod, 'reconfigureRunningInstancesByDefinition')
    .mockImplementation((definitionId: string, opts?: { excludeInstanceId?: string }) => {
      seen.push({
        args: opts === undefined ? [definitionId] : [definitionId, opts],
        defProviderAtCall: getAgentDefinition(definitionId)?.modelProviderId ?? null,
        ws2MembersAtCall: ws2MemberCount(),
      });
      return actual(definitionId, opts);
    });
  return Object.assign(spy, { seen });
}

// ══════════════════════════════════════════════════════════════════════════════
// A. 调用形状
// ══════════════════════════════════════════════════════════════════════════════

describe('模板兜底回写后重配置该定义的在线实例：调用形状', () => {
  it('agent:addMember 兜底回写之后 → reconfigureRunningInstancesByDefinition(def.id) 恰好一次、不带第二参；调用时定义已回写、新成员的行还没插入', async () => {
    const spy = spyReconfigureByDefinition();

    const member = await addMemberOf(DEF);

    expect(member.instanceId).toBeTruthy();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]).toEqual([DEF]);
    // 次序：候选清单在调用那一刻同步取定——此刻定义已带上回写值，新成员还不存在（不会跟自己随后的拉起抢同一个作用域键）
    expect(spy.seen).toEqual([
      { args: [DEF], defProviderAtCall: 'prov-a', ws2MembersAtCall: 0 },
    ]);
    // 新成员照常加入并用自己的有效定义拉起（底座 = 回写的默认模型）
    expect(getAgentDefinition(DEF)!.modelName).toBe(DEFAULT_MODEL);
    expect(agentRunners.has(member.instanceId)).toBe(true);
    expect(childConfig.size).toBeGreaterThan(0);
  });

  it('定义本来就有模型（不走兜底）→ 不重配置；成员照常加入并启动', async () => {
    const spy = spyReconfigureByDefinition();

    const member = await addMemberOf(DEF_CFG);

    expect(spy).not.toHaveBeenCalled();
    expect(member.instanceId).toBeTruthy();
    expect(getAgentDefinition(DEF_CFG)!.modelName).toBe('m-cfg');
    expect(agentRunners.has(member.instanceId)).toBe(true);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// B / C. 真实换芯
// ══════════════════════════════════════════════════════════════════════════════

describe('靠临时模型拉起的池在兜底回写之后换底座（真实 doReconfigureScope）', () => {
  it('agent:addMember：底座 = 临时模型的池，重配置之后不带 model 的那一轮用的是定义的新模型（不是残留的临时模型）', async () => {
    await pullUpBySessionTemp();
    // 等一次真实的 reconfigureMemberRuntime（crud → runtime-registry.doReconfigureScope）跑完
    const memberSpy = vi.spyOn(runtimeRegistryMod, 'reconfigureMemberRuntime');

    await addMemberOf(DEF);
    // 等真实的 reconfigureMemberRuntime（fire-and-forget）跑完——修复前它根本不会被调，这里等的是空集合
    await Promise.all(memberSpy.mock.results.map((r) => r.value));

    const { config, payload } = await baseUsedByPlainTurn('ss-after-add');
    // 这一轮解析到的是定义上刚补的模型（source === 'definition'）——不按轮下发
    expect(Object.hasOwn(payload, 'model')).toBe(false);
    // 底座换成了定义的新模型：子进程拿到的 AGENT_CONFIG 就是它（修复前这里仍是临时模型）
    expect(config.modelName).toBe(DEFAULT_MODEL);
    expect(config.modelBaseUrl).toBe('https://prov-a.test/v1');
    expect(config.llmApiKey).toBe('key-a');
    // 会话里没有失败气泡
    expect(listMessagesBySession(SESS_PLAIN)).toEqual([]);
    // 换芯确实发生在这个成员上、且只一次
    expect(memberSpy).toHaveBeenCalledTimes(1);
    expect(memberSpy.mock.calls[0]).toEqual([INST]);
  });

  it('agent:start：已有池的成员自己落在重配置清单里（恰好一次），底座换成定义的新模型；handler 照常返回', async () => {
    await pullUpBySessionTemp();
    const memberSpy = vi.spyOn(runtimeRegistryMod, 'reconfigureMemberRuntime');

    await expect(startMember()).resolves.toEqual({ instanceId: INST });
    await Promise.all(memberSpy.mock.results.map((r) => r.value));

    // startAgentRuntime 对已有池是 no-op、不会换底座——被启动的成员自己必须落在这次重配置里
    const { config, payload } = await baseUsedByPlainTurn('ss-after-start');
    expect(Object.hasOwn(payload, 'model')).toBe(false);
    expect(config.modelName).toBe(DEFAULT_MODEL);
    expect(memberSpy).toHaveBeenCalledTimes(1);
    expect(memberSpy.mock.calls[0]).toEqual([INST]);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// D. 失败不伤 handler
// ══════════════════════════════════════════════════════════════════════════════

describe('重配置失败不让 handler 报错、不回滚——只留 warn', () => {
  /** 等一个宏任务：fire-and-forget 的 .then / .catch 续体落地；顺带收未处理的拒绝 */
  async function settle(): Promise<unknown[]> {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    await new Promise((r) => setTimeout(r, 20));
    process.off('unhandledRejection', onUnhandled);
    return unhandled;
  }

  it('agent:addMember：重配置入口 reject → handler 照常成功、定义已回写、新成员已启动；留一条 warn；没有未处理的拒绝', async () => {
    vi.spyOn(crudMod, 'reconfigureRunningInstancesByDefinition').mockRejectedValueOnce(new Error('模拟重配置失败'));

    const member = await addMemberOf(DEF);
    const unhandled = await settle();

    expect(member.instanceId).toBeTruthy();
    expect(getAgentDefinition(DEF)!.modelName).toBe(DEFAULT_MODEL);
    expect(agentRunners.has(member.instanceId)).toBe(true);
    expect(warnCallsWith(REJECT_WARN)).toHaveLength(1);
    expect(warnCallsWith(REJECT_WARN)![0]![1]).toMatchObject({ defId: DEF, error: '模拟重配置失败' });
    expect(unhandled).toEqual([]);
  });

  it('agent:addMember：重配置返回失败作用域 → handler 照常成功；留「部分失败」warn（带失败数与键）', async () => {
    vi.spyOn(crudMod, 'reconfigureRunningInstancesByDefinition').mockResolvedValueOnce({
      attempted: ['m-nm'],
      failedScopes: ['m-nm'],
    });

    const member = await addMemberOf(DEF);
    const unhandled = await settle();

    expect(member.instanceId).toBeTruthy();
    expect(warnCallsWith(PARTIAL_FAILURE_WARN)).toHaveLength(1);
    expect(warnCallsWith(PARTIAL_FAILURE_WARN)![0]![1]).toMatchObject({ defId: DEF, failedScopeCount: 1, failedScopes: ['m-nm'] });
    expect(unhandled).toEqual([]);
  });

  it('agent:start：重配置入口 reject → handler 照常返回 { instanceId }、定义已回写；留一条 warn；没有未处理的拒绝', async () => {
    await pullUpBySessionTemp();
    vi.spyOn(crudMod, 'reconfigureRunningInstancesByDefinition').mockRejectedValueOnce(new Error('模拟重配置失败'));

    await expect(startMember()).resolves.toEqual({ instanceId: INST });
    const unhandled = await settle();

    expect(getAgentDefinition(DEF)!.modelName).toBe(DEFAULT_MODEL);
    expect(warnCallsWith(REJECT_WARN)).toHaveLength(1);
    expect(warnCallsWith(REJECT_WARN)![0]![1]).toMatchObject({ defId: DEF, error: '模拟重配置失败' });
    expect(unhandled).toEqual([]);
  });

  it('对照：重配置成功且无失败作用域 → 不留任何 warn', async () => {
    await addMemberOf(DEF);
    await settle();

    expect(warnCallsWith(REJECT_WARN)).toEqual([]);
    expect(warnCallsWith(PARTIAL_FAILURE_WARN)).toEqual([]);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// E. 兜底回写之后的界面刷新（评审 Minor 1 / 控制者裁定 47）
// ══════════════════════════════════════════════════════════════════════════════

describe('模板兜底回写之后广播 session:listChanged（被改的成员可能就在激活会话里）', () => {
  /** 给 broadcastSessionListChanged 装透传 spy，并记下每次广播那一刻定义的供应商（锁「写后才广播」） */
  function spyBroadcast(): MockInstance<typeof sessionServiceMod.broadcastSessionListChanged> & {
    seen: string[];
  } {
    const seen: string[] = [];
    const spy = vi.spyOn(sessionServiceMod, 'broadcastSessionListChanged').mockImplementation(() => {
      seen.push(getAgentDefinition(DEF)!.modelProviderId ?? '（未回写）');
    });
    return Object.assign(spy, { seen });
  }

  it('agent:addMember 兜底回写之后 → 恰好广播一次，广播时定义已回写；定义本来就有模型 → 零广播', async () => {
    const spy = spyBroadcast();

    await addMemberOf(DEF);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.seen).toEqual(['prov-a']);

    spy.mockClear();
    spy.seen.length = 0;
    await addMemberOf(DEF_CFG);
    expect(spy).not.toHaveBeenCalled();
  });

  it('agent:start 兜底回写之后 → 恰好一次（被启动的成员自己从「未配置」变成默认模型）', async () => {
    const spy = spyBroadcast();

    await startMember();

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.seen).toEqual(['prov-a']);
  });

  it('不走兜底的分支零广播：agent:start 时成员自己有配置 / 定义本来就有模型', async () => {
    const spy = spyBroadcast();
    writeMemberModelOverride(INST, { providerId: 'prov-a', modelName: 'm-member', thinkingJson: null });

    await startMember();
    expect(spy).not.toHaveBeenCalled();

    await Promise.resolve(
      handlerOf('agent:start')(null, { member: getMemberByInstanceId(INST_CFG), workspaceId: WS1 }),
    );
    expect(spy).not.toHaveBeenCalled();
    expect(getAgentDefinition(DEF_CFG)!.modelName).toBe('m-cfg');
  });
});
