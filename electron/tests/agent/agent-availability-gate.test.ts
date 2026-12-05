// electron/tests/agent/agent-availability-gate.test.ts
//
// 插件智能体拉起总闸——回归锁（计划 2026-12-05-plugin-master-switch-agents Task 3；设计
// docs/specs/2026-12-05-plugin-master-switch-agents-design.md §3）。
//
// 锁两处闸口（「不可用的成员不可能有在册运行时」不变量的头两道）：
//   1) buildSpawnOpts 首行断言：所属插件在本工作空间已停用的插件智能体装配不出 AGENT_CONFIG
//      ——抛 AgentUnavailableError（文案逐字；失败气泡按这个类型换标题），且先于其余校验；
//      插件启用的工作空间照常出 opts
//   2) registerTaskDrivenRuntime 首行复核：opts 过了首行闸之后插件才停用（装配与注册之间
//      隔着 await），注册入口按实例再判一次——抛错、不建池、不写注册表
//   另有一条反向对照：总闸只管插件自带的智能体——停用工作空间里的自定义智能体照常出 opts、
//   照常注册，插件启用的成员照常注册（防「判定恒不可用」式的误伤）
//   3) 生产接线端到端：消息落到停用插件智能体的会话 → 接待路由经 ensureMemberRuntime
//      懒拉起 → 首行闸抛的总闸错误**原样**（不包装、类型不丢）到达失败气泡——标题与
//      details 都说对原因，运行时没被拉起。接线同 router-bootstrap（runners + ensureRunner）
//
// 世界由 availability-fixture 建（AP_USER_DATA_DIR 临时目录 + runMigrations + 种子）；
// buildSpawnOpts / createTaskDrivenRuntime / 判定函数 / RouterService / ensureMemberRuntime
// 都是生产实现。runtime-spawner 与 router-bootstrap 打桩：不 fork 子进程、不启动
// RouterService 单例（写法同 tests/agent/runtime-registry.test.ts）。logger 打桩只为不刷屏。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// mock runtime-spawner（避免真实 fork 子进程）
vi.mock('../../src/main/agent/runtime-spawner', () => ({
  spawnForAgent: vi.fn(),
}));

// mock router-bootstrap（避免真实启动 RouterService）
vi.mock('../../src/main/agent/router-bootstrap', () => ({
  ensureRouterService: vi.fn().mockResolvedValue(undefined),
  destroyRouterService: vi.fn(),
  __resetRouterServiceForTest: vi.fn(),
}));

import { getDb } from '../../src/main/storage/db';
import {
  setKeychainImpl,
  __resetKeychainImplForTest,
  type KeychainImpl,
} from '../../src/main/storage/keychain';
import { addSessionMember, insertSession } from '../../src/main/storage/sessions/repo';
import { getAgentDefinition } from '../../src/main/agent/agent-queries';
import { buildSpawnOpts } from '../../src/main/agent/spawn-helpers';
import { AgentUnavailableError } from '../../src/main/agent/definition-availability';
import { setPluginEnabled } from '../../src/main/plugin/registry';
import {
  agentRunners,
  agentWarmPools,
  createTaskDrivenRuntime,
  __clearRuntimeRegistryForTest,
} from '../../src/main/agent/runtime-registry';
import { baseScope, runtimeKey } from '../../src/main/agent/runtime-scope';
import { ensureMemberRuntime } from '../../src/main/agent/start-chain';
import { RouterService } from '../../src/main/agent/router-service';
import { spawnForAgent } from '../../src/main/agent/runtime-spawner';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';
import {
  AV,
  seedPluginAgentDef,
  setupAvailabilityWorld,
  teardownAvailabilityWorld,
} from './availability-fixture';

let tmpRoot = '';

beforeEach(() => {
  tmpRoot = setupAvailabilityWorld();
  __clearRuntimeRegistryForTest();
});

afterEach(() => {
  __clearRuntimeRegistryForTest();
  __resetKeychainImplForTest();
  teardownAvailabilityWorld(tmpRoot);
});

/** 给成员装配 opts——真实 buildSpawnOpts（llmApiKey 直给，不经钥匙串） */
function buildOptsFor(
  instanceId: string,
  agentUserId: string,
  workspaceId: string,
  defId: string,
): Promise<AgentRuntimeOpts> {
  return buildSpawnOpts({
    instanceId,
    agentUserId,
    workspaceId,
    workspaceDir: '/tmp',
    def: getAgentDefinition(defId)!,
    llmApiKey: 'k',
  });
}

/** 假钥匙串：成员都没有 override，resolveApiKey 回落到供应商 pid 的 key */
const fakeKeychain: KeychainImpl = {
  getSecret: async (key) => (key === 'provider.pid.api_key' ? 'k' : null),
  setSecret: async () => undefined,
  deleteSecret: async () => undefined,
};

/** 读 inst-off 在某会话里的消息行状态与 final 事件的 error（形状同
 *  tests/agent/router-service.test.ts 的 readAgentErrorRow；没有气泡时两值都是 undefined） */
function readOffBubble(sessionId: string): { status: string | undefined; error: string | undefined } {
  const row = getDb()
    .prepare('SELECT id, status FROM messages WHERE session_id = ? AND sender = ?')
    .get(sessionId, `agent-${AV.instOff}`) as { id: string; status: string } | undefined;
  if (!row) return { status: undefined, error: undefined };
  const ev = getDb()
    .prepare("SELECT payload_json FROM message_events WHERE message_id = ? AND event_type = 'final'")
    .get(row.id) as { payload_json: string } | undefined;
  return {
    status: row.status,
    error: ev ? (JSON.parse(ev.payload_json) as { error: string }).error : undefined,
  };
}

describe('buildSpawnOpts 首行总闸', () => {
  it('buildSpawnOpts：停用 ws 的插件智能体抛总闸错误（文案逐字）；启用 ws 照常出 opts', async () => {
    const def = getAgentDefinition(AV.pluginDef)!;
    const base = { workspaceDir: '/tmp', def, llmApiKey: 'k' };
    await expect(buildSpawnOpts({ ...base, instanceId: AV.instOff, agentUserId: '@x:off', workspaceId: AV.wsOff }))
      .rejects.toThrow('无法启动「X」：所属插件在本工作空间已停用');
    const opts = await buildSpawnOpts({ ...base, instanceId: AV.instOn, agentUserId: '@x:on', workspaceId: AV.wsOn });
    expect(opts.agentAssignmentId).toBe(AV.instOn);
  });

  it('抛出的是 AgentUnavailableError 本身、message 全等于文案——失败气泡按这个类型换标题', async () => {
    const gate = await buildOptsFor(AV.instOff, '@x:off', AV.wsOff, AV.pluginDef).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(gate).toBeInstanceOf(AgentUnavailableError);
    expect(gate).toBeInstanceOf(Error);
    // toThrow(字符串) 只做子串匹配——前后多出字也过，所以文案在这里做全等
    const unavailable = gate as AgentUnavailableError;
    expect(unavailable.message).toBe('无法启动「X」：所属插件在本工作空间已停用');
    expect(unavailable.reason).toBe('plugin_disabled');
  });

  it('闸在其余校验之前：插件智能体在停用 ws 里即使没配 provider，报的也是总闸错误', async () => {
    seedPluginAgentDef('plugin:pg:noprov', 'N');
    getDb()
      .prepare('UPDATE agent_definitions SET model_provider_id = NULL WHERE id = ?')
      .run('plugin:pg:noprov');
    expect(getAgentDefinition('plugin:pg:noprov')!.modelProviderId).toBeNull();
    await expect(buildOptsFor(AV.instOff, '@x:off', AV.wsOff, 'plugin:pg:noprov')).rejects.toThrow(
      '无法启动「N」：所属插件在本工作空间已停用',
    );
  });
});

describe('注册时复核（registerTaskDrivenRuntime 首行）', () => {
  it('注册时复核：过了首行闸之后插件才停用 → 注册被拒，注册表里没有它', async () => {
    const opts = await buildSpawnOpts({ instanceId: AV.instOn, agentUserId: '@x:on', workspaceId: AV.wsOn, workspaceDir: '/tmp',
      def: getAgentDefinition(AV.pluginDef)!, llmApiKey: 'k' });
    setPluginEnabled(AV.pluginId, AV.wsOn, false);            // 模拟 suspend 先完成
    const key = runtimeKey(baseScope(AV.instOn));
    expect(() => createTaskDrivenRuntime(opts)).toThrow('无法启动：所属插件在本工作空间已停用');
    expect(agentRunners.has(key)).toBe(false);
    expect(agentWarmPools.has(key)).toBe(false);
  });

  it('注册被拒抛的是 AgentUnavailableError（调用方按类型分流，不只看文案）', async () => {
    const opts = await buildOptsFor(AV.instOn, '@x:on', AV.wsOn, AV.pluginDef);
    setPluginEnabled(AV.pluginId, AV.wsOn, false);
    expect(() => createTaskDrivenRuntime(opts)).toThrow(AgentUnavailableError);
  });
});

describe('反向对照：总闸只管插件自带的智能体', () => {
  it('停用 ws 里的自定义智能体照常出 opts 并注册；插件启用的成员照常注册', async () => {
    createTaskDrivenRuntime(await buildOptsFor(AV.instCust, '@x:cust', AV.wsOff, AV.customDef));
    createTaskDrivenRuntime(await buildOptsFor(AV.instOn, '@x:on', AV.wsOn, AV.pluginDef));
    expect(agentRunners.has(AV.instCust)).toBe(true);
    expect(agentWarmPools.has(AV.instCust)).toBe(true);
    expect(agentRunners.has(AV.instOn)).toBe(true);
    expect(agentWarmPools.has(AV.instOn)).toBe(true);
  });
});

describe('生产接线：接待路由懒拉起被总闸拒绝 → 失败气泡说对原因', () => {
  it('消息落到停用插件智能体的会话 → 懒拉起抛的总闸错误原样到达气泡；运行时没被拉起', async () => {
    // 接线同 router-bootstrap（runners + ensureRunner = ensureMemberRuntime）。钥匙串装假实现：
    // buildMemberRuntimeOpts 先解析 API key 才到 buildSpawnOpts——key 在场，失败原因才轮得到总闸
    const sid = insertSession({ workspaceId: AV.wsOff, title: 't' }).id;
    addSessionMember(sid, AV.instOff, true);
    setKeychainImpl(fakeKeychain);
    const svc = new RouterService({ runners: agentRunners, ensureRunner: ensureMemberRuntime });

    await svc.routeUserChat({ sessionId: sid, assignmentId: AV.instOff, body: 'hi' });

    const bubble = readOffBubble(sid);
    expect(bubble.status).toBe('failed');
    // 标题说的是真实原因（所属插件已停用）；details 段是首行闸的原话（带着智能体名字）——
    // 类型在 ensureMemberRuntime → startAgentRuntime → routeUserChat 这一路上没丢
    expect(bubble.error).toBe(
      '智能体未能启动：所属插件在本工作空间已停用\n||details||\n无法启动「X」：所属插件在本工作空间已停用',
    );
    expect(agentRunners.has(AV.instOff)).toBe(false);
    expect(agentWarmPools.has(AV.instOff)).toBe(false);
    expect(spawnForAgent).not.toHaveBeenCalled();
  });
});
