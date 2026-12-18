// electron/tests/agent/pinned-model-reconfigure.test.ts
//
// 靠会话临时模型拉起的池收得到池内重配置——回归锁（评审 Minor 8 / 控制者裁定 46；设计附录 C
// R-P14 ⑥；spec docs/specs/2026-12-15-member-session-model-override-design.md §15）。
//
// 背景：这类池的成员配置与定义都没有模型，池内重配置（runtime-registry.doReconfigureScope，不带
// 会话）的常规重算必抛「未配置 modelProviderId」——此前之后**所有**池内重配置都到不了它：技能、
// MCP、钩子、成员能力，不只是模型；要等池回收后下一次按需拉起才读到新配置。
//
// 改法：重算链抛 ModelNotConfiguredError、且该作用域已有配置（池是靠会话临时模型拉起来的）时，以
// 现有底座的模型为「钉住的模型」再算一次（buildMemberRuntimeOpts(..., { keepModel })），其余配置按
// 当前状态重算；两次都不成才走现有的 warn「运行时重配置失败（旧代际继续服务）」并返回 false。
//
// 锁什么：
//   ① 与模型无关的重配置（定义改了系统提示词 → 全量重配置入口）：新配置到位、模型仍是底座的
//      临时模型；返回成功、无 warn
//   ② 成员之后配上模型 → 重配置把底座换成成员配置的模型（不再钉住）
//   ③ 钉住的模型密钥解析失败 / 供应商已不存在 → 走现有 warn 分支、返回失败作用域；池保持旧代际
//   ④ 钉住只对「成员配置与定义都没有模型」的池：有模型的池第一次重算就成功，重算链不带 keepModel
//   ⑤ 「沿用现有底座的模型」的留痕与确实生效同点（定点复审 Minor ③）：第二次重算期间作用域被停掉
//      → 不留这条痕、配置不写入、不算失败
//
// 保真度（momo-test-rules）：真库 + 真注册表 + 真重算链 + 真 WarmPool（走到真实的 doReconfigureScope
// 与 pool.reconfigure）；只替身进程边界（runtime-spawner 的假子进程）与 RouterService 懒启动。
// spy 一律透传原实现（spyOn 缺省），只在跨模块的调用面上观测。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../src/main/agent/runtime-spawner', () => ({ spawnForAgent: vi.fn() }));
vi.mock('../../src/main/agent/router-bootstrap', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureRouterService: vi.fn(async () => undefined),
}));

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  setKeychainImpl,
  __resetKeychainImplForTest,
  type KeychainImpl,
} from '../../src/main/storage/keychain';
import { addSessionMember } from '../../src/main/storage/sessions/repo';
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import * as memberRuntimeOptsMod from '../../src/main/agent/member-runtime-opts';
import { updateAgentDefinition } from '../../src/main/agent/crud';
import { deleteProvider } from '../../src/main/agent/provider-crud';
import { writeMemberModelOverride } from '../../src/main/agent/member-model-store';
import {
  agentRunners,
  agentWarmPools,
  reconfigureAllRunningMembers,
  reconfigureMemberRuntime,
  destroyScopeRuntime,
  __clearRuntimeRegistryForTest,
} from '../../src/main/agent/runtime-registry';
import { ensureMemberRuntime } from '../../src/main/agent/start-chain';
import { baseScope } from '../../src/main/agent/runtime-scope';
import { RouterService } from '../../src/main/agent/router-service';
import { spawnForAgent } from '../../src/main/agent/runtime-spawner';
import { __clearLaneForTest } from '../../src/main/agent/session-lane';
import { logger } from '../../src/main/logger';
import { mkSpawnChild } from './availability-runtime-stubs';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';

// ─── 固定身份 ────────────────────────────────────────────────────────────────

const WS1 = 'ws1';
/** 靠会话临时模型拉起的未配置成员 */
const INST = 'm-nm';
/** 没有模型的定义 */
const DEF = 'def-nomodel';
/** 定义有模型的对照成员 */
const INST_CFG = 'm-cfg';
const DEF_CFG = 'def-cfg';
/** INST 带临时模型的会话（回合能跑起来；子进程自己的底座配置与回合载荷里的 model 是两回事） */
const SESS_TEMP = 's-temp';
const TEMP_MODEL = 'm-temp';
const OLD_PROMPT = 'p';
const NEW_PROMPT = 'NEW-PROMPT';
const RECONFIGURE_FAILED_WARN = '运行时重配置失败（旧代际继续服务）';
const PINNED_LOG = '成员未配置模型，池内重配置沿用现有底座的模型';

const tmpRoot = path.join(os.tmpdir(), `ap-pinned-reconfigure-${Date.now()}-${process.pid}`);
let ws1Dir = '';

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

/** 假子进程 → 它被 spawn 时拿到的 AGENT_CONFIG 与所属成员（断言「底座是哪份配置」用） */
const childConfig = new Map<unknown, { assignmentId: string; runtimeConfig: AgentRuntimeOpts }>();

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  seedBase();
  __clearRuntimeRegistryForTest();
  __clearLaneForTest();
  childConfig.clear();
  vi.mocked(logger.info).mockClear();
  vi.mocked(logger.warn).mockClear();
  vi.mocked(logger.error).mockClear();
  vi.mocked(spawnForAgent).mockReset();
  vi.mocked(spawnForAgent).mockImplementation(async (opts: { assignmentId: string; runtimeConfig: AgentRuntimeOpts }) => {
    const child = mkSpawnChild();
    childConfig.set(child, { assignmentId: opts.assignmentId, runtimeConfig: opts.runtimeConfig });
    return { child, assignmentId: opts.assignmentId, spawnedAt: Date.now() };
  });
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

function seedBase(): void {
  const db = getDb();
  ws1Dir = path.join(tmpRoot, 'ws1');
  fs.mkdirSync(ws1Dir, { recursive: true });
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES (?, 'WS', '', ?, 0, '@owner:s', '📁')`,
  ).run(WS1, ws1Dir);
  const seedProvider = db.prepare(
    `INSERT INTO model_providers
       (id, name, base_url, api_key_ref, default_model, is_default, platform, preset_key, stream_idle_timeout_sec)
     VALUES (?, ?, ?, ?, NULL, 0, ?, NULL, NULL)`,
  );
  seedProvider.run('prov-a', 'prov-a', 'https://prov-a.test/v1', 'provider.prov-a.api_key', 'openai');
  seedProvider.run('prov-b', 'prov-b', 'https://prov-b.test/v1', 'provider.prov-b.api_key', 'anthropic');
  secrets.set('provider.prov-a.api_key', 'key-a');
  secrets.set('provider.prov-b.api_key', 'key-b');
  const seedDefinition = db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps, default_skills,
        source, description, icon_emoji, model_provider_id, model_name, task_driven)
     VALUES (?, ?, ?, '1', 'declarative', ?, '[]', '[]', '[]', 'custom', 'd', '🤖', ?, ?, 1)`,
  );
  seedDefinition.run(DEF, '无模型助手', DEF, OLD_PROMPT, null, 'm-x');
  seedDefinition.run(DEF_CFG, '有模型助手', DEF_CFG, OLD_PROMPT, 'prov-a', 'm-cfg');
  const seedMember = db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES (?, ?, ?, ?, 1)`,
  );
  seedMember.run(INST, WS1, DEF, `agent-${INST}`);
  seedMember.run(INST_CFG, WS1, DEF_CFG, `agent-${INST_CFG}`);
  db.prepare(
    `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at, session_type)
     VALUES (?, ?, '会话', 0, 'chat', 1, 1, 'quick')`,
  ).run(SESS_TEMP, WS1);
  addSessionMember(SESS_TEMP, INST, true);
  db.prepare(
    `INSERT INTO session_model_overrides (session_id, instance_id, model_provider_id, model_name, thinking_json)
     VALUES (?, ?, 'prov-b', ?, NULL)`,
  ).run(SESS_TEMP, INST, TEMP_MODEL);
}

function warnCallsWith(message: string): unknown[][] {
  return vi.mocked(logger.warn).mock.calls.filter(([msg]) => msg === message);
}

function infoCallsWith(message: string): unknown[][] {
  return vi.mocked(logger.info).mock.calls.filter(([msg]) => msg === message);
}

/**
 * 造出「靠会话临时模型拉起的池」：INST 在 SESS_TEMP 有临时模型 → 按需拉起。
 * 返回拉起时子进程拿到的 AGENT_CONFIG（钉住前提：底座 = 临时模型、旧提示词）。
 */
async function pullUpBySessionTemp(): Promise<AgentRuntimeOpts> {
  await ensureMemberRuntime(INST, baseScope(INST), { sessionId: SESS_TEMP });
  const configs = [...childConfig.values()]
    .filter((entry) => entry.assignmentId === INST)
    .map((entry) => entry.runtimeConfig);
  expect(configs.length).toBeGreaterThan(0);
  for (const c of configs) {
    expect(c.modelName).toBe(TEMP_MODEL);
    expect(c.systemPrompt).toBe(OLD_PROMPT);
  }
  return configs[0]!;
}

/** 在带临时模型的会话上跑一轮；返回收到该轮 task-config 的子进程与它当初拿到的 AGENT_CONFIG */
async function turnOnTempSession(streamSessionId: string): Promise<{ child: unknown; config: AgentRuntimeOpts }> {
  const svc = new RouterService({ runners: agentRunners });
  await svc.routeUserChat({ sessionId: SESS_TEMP, assignmentId: INST, body: '你好', streamSessionId });
  for (const [child, entry] of childConfig) {
    const sent = (child as unknown as { send: ReturnType<typeof vi.fn> }).send.mock.calls.map(
      (c) => c[0] as Record<string, unknown>,
    );
    const payload = sent.find(
      (m) => m !== null && typeof m === 'object' && m.type === 'task-config' && m.streamSessionId === streamSessionId,
    );
    if (payload) return { child, config: entry.runtimeConfig };
  }
  throw new Error(`没有子进程收到 ${streamSessionId} 的 task-config`);
}

const spawnCount = (): number => vi.mocked(spawnForAgent).mock.calls.length;

// ══════════════════════════════════════════════════════════════════════════════

describe('靠会话临时模型拉起的池收得到池内重配置（真实 doReconfigureScope）', () => {
  it('① 与模型无关的重配置（定义改了系统提示词 → 全量重配置入口）：新配置到位、模型仍是底座的临时模型；返回成功、无 warn', async () => {
    await pullUpBySessionTemp();
    // 定义编辑路径的写入（不动模型），然后走技能安装 / 供应商更新共用的全量重配置入口
    updateAgentDefinition({ id: DEF, systemPrompt: NEW_PROMPT });

    const failed = await reconfigureAllRunningMembers();

    // 成功：没有「部分失败」的返回，也没有 warn；留痕说的是「沿用现有底座的模型」
    expect(failed).toEqual([]);
    expect(warnCallsWith(RECONFIGURE_FAILED_WARN)).toEqual([]);
    expect(infoCallsWith(PINNED_LOG)).toEqual([[PINNED_LOG, { key: INST }]]);
    // 新代际的子进程：提示词是新的，模型仍是钉住的临时模型（底座只是兜底，不换成别的）
    const { config } = await turnOnTempSession('ss-after-reconfigure');
    expect(config.systemPrompt).toBe(NEW_PROMPT);
    expect(config.modelName).toBe(TEMP_MODEL);
    expect(config.modelBaseUrl).toBe('https://prov-b.test/v1');
    expect(config.modelPlatform).toBe('anthropic');
    expect(config.llmApiKey).toBe('key-b');
    expect(config.modelProviderId).toBe('prov-b');
    expect(listMessagesBySession(SESS_TEMP)).toEqual([]);
  });

  it('② 成员之后配上模型 → 重配置把底座换成成员配置的模型（不再钉住，也不留「沿用底座」的痕）', async () => {
    await pullUpBySessionTemp();
    writeMemberModelOverride(INST, { providerId: 'prov-a', modelName: 'm-member', thinkingJson: null });

    const failed = await reconfigureMemberRuntime(INST);

    expect(failed).toEqual([]);
    expect(warnCallsWith(RECONFIGURE_FAILED_WARN)).toEqual([]);
    expect(infoCallsWith(PINNED_LOG)).toEqual([]);
    const { config } = await turnOnTempSession('ss-after-member-model');
    expect(config.modelName).toBe('m-member');
    expect(config.modelBaseUrl).toBe('https://prov-a.test/v1');
    expect(config.llmApiKey).toBe('key-a');
    expect(config.modelProviderId).toBe('prov-a');
  });

  it('③a 钉住的模型密钥解析失败 → 走现有 warn 分支、返回失败作用域；池保持旧代际（不换芯、不补预热），下一轮仍是原来的子进程', async () => {
    await pullUpBySessionTemp();
    updateAgentDefinition({ id: DEF, systemPrompt: NEW_PROMPT });
    const spawnsBefore = spawnCount();
    secrets.delete('provider.prov-b.api_key');

    const failed = await reconfigureMemberRuntime(INST);

    expect(failed).toEqual([INST]);
    expect(warnCallsWith(RECONFIGURE_FAILED_WARN)).toEqual([
      [RECONFIGURE_FAILED_WARN, { key: INST, error: expect.stringContaining('providerId=prov-b') }],
    ]);
    // 旧代际继续服务：没有新子进程（换芯会清旧代际并补预热）。把密钥放回去再跑一轮（回合起点的
    // 按轮载荷也要解析这把密钥）——拿到的还是原来的子进程与旧配置
    expect(spawnCount()).toBe(spawnsBefore);
    secrets.set('provider.prov-b.api_key', 'key-b');
    const { child, config } = await turnOnTempSession('ss-after-failed');
    expect(config.systemPrompt).toBe(OLD_PROMPT);
    expect(config.modelName).toBe(TEMP_MODEL);
    expect(childConfig.has(child)).toBe(true);
    expect(agentWarmPools.has(INST)).toBe(true);
  });

  it('③b 钉住的模型供应商已不存在（删供应商顺带清掉会话临时行）→ 同样 warn + 失败作用域；池不动', async () => {
    await pullUpBySessionTemp();
    const spawnsBefore = spawnCount();
    const poolBefore = agentWarmPools.get(INST);
    await deleteProvider('prov-b');

    const failed = await reconfigureMemberRuntime(INST);

    expect(failed).toEqual([INST]);
    expect(warnCallsWith(RECONFIGURE_FAILED_WARN)).toHaveLength(1);
    expect(infoCallsWith(PINNED_LOG)).toEqual([]);
    expect(spawnCount()).toBe(spawnsBefore);
    expect(agentWarmPools.get(INST)).toBe(poolBefore);
  });

  it('④ 钉住只对「成员配置与定义都没有模型」的池：有模型的池第一次重算就成功，重算链不带 keepModel；未配置的池第二次才带', async () => {
    const spy = vi.spyOn(memberRuntimeOptsMod, 'buildMemberRuntimeOpts'); // 缺省透传
    // 对照：定义有模型的普通成员（先拉起来才有池可重配置）
    await ensureMemberRuntime(INST_CFG, baseScope(INST_CFG));
    spy.mockClear();

    await reconfigureMemberRuntime(INST_CFG);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]).toEqual([INST_CFG, null]);

    spy.mockClear();
    await pullUpBySessionTemp();
    spy.mockClear();
    await reconfigureMemberRuntime(INST);
    // 第一次不带第三参（常规重算），失败后才以底座的模型为钉住的模型再算一次
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[0]).toEqual([INST, null]);
    expect(spy.mock.calls[1]).toEqual([INST, null, { keepModel: { providerId: 'prov-b', modelName: TEMP_MODEL } }]);
  });

  it('⑤ 第二次重算期间作用域被停掉 → 不留「沿用现有底座的模型」的痕（留痕与确实生效同点）；配置不写入、不算失败', async () => {
    await pullUpBySessionTemp();
    const real = memberRuntimeOptsMod.buildMemberRuntimeOpts;
    vi.spyOn(memberRuntimeOptsMod, 'buildMemberRuntimeOpts').mockImplementation(async (instanceId, teamId, opts) => {
      // 钉住的那一次重算（带 keepModel）在途时，这个作用域被停掉——走真实停止的同一条出口
      //（destroyScopeRuntime：摘配置、销毁 runner 与池）
      if (opts?.keepModel !== undefined) destroyScopeRuntime(baseScope(INST));
      return real(instanceId, teamId, opts);
    });

    const failed = await reconfigureMemberRuntime(INST);

    // 放弃而非失败：不在失败清单里、没有 warn；「沿用」那条留痕不打——它并没有生效
    expect(failed).toEqual([]);
    expect(warnCallsWith(RECONFIGURE_FAILED_WARN)).toEqual([]);
    expect(infoCallsWith(PINNED_LOG)).toEqual([]);
    expect(agentWarmPools.has(INST)).toBe(false);
    expect(agentRunners.has(INST)).toBe(false);
  });
});
