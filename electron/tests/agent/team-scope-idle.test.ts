// electron/tests/agent/team-scope-idle.test.ts
//
// 空闲团队作用域回收（评审 I-2；2026-12-01 团队作用域设计 §4.4 用户裁定 U4
// 「无活动的队伍不占进程」）：
//   (a) 团队作用域归零边沿武装计时器，到点 → 团队键 runner/pool 消失、基础键
//       仍在、last_running 仍为 1（作用域级回收不动成员在线态）
//   (b) 回合在跑（真实 executeTask 占活跃表）时到点 → 不销毁（busy 复核）
//   (c) pendingScopeRespawn 有该键时到点 → 不销毁（换芯待办守卫）
//   (d) 基础作用域归零 → 不武装、推进计时器不受任何影响（基础行为不变）
//   (e) 到点前 ensureTaskDrivenRuntime 幂等命中 → 旧计时器被清（清除 + 重武装：
//       旧 deadline 过点不触发，新 deadline 过点才回收）
//   (f) 换芯重建完成 → 重新武装（重建的空闲作用域同样被回收面覆盖）
//   (g) ensureTaskDrivenRuntime 建新分支也武装（评审残留 ③）：直接 startAgentRuntime
//       拉起从未跑过回合的团队作用域 → 满 10 分钟销毁；基础作用域对照不受影响
//
// 计时全部用假计时器（vi.useFakeTimers；经 __setTeamScopeIdleTimerForTest 的
// 注入缝在 (c) 用手控回调直驱一次，缝本身也被覆盖），没有任何用例真等 10 分钟。
// 替身边界（momo-test-rules）：spawnForAgent → 假 child（防真 spawn）；注册表 /
// 回收 / 换芯逻辑全真。DB 用真实迁移链。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ─── 假 child：spawnForAgent 替身的返回物（runtime-scope-stop 同款形状）──────
const { fake, spawnedChildren } = vi.hoisted(() => {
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
      off(event: string, cb: (arg?: unknown) => void) {
        listeners.set(
          event,
          (listeners.get(event) ?? []).filter((f) => f !== cb),
        );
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
  return { fake: { make }, spawnedChildren: [] as Array<{ assignmentId: string; child: ReturnType<typeof make> }> };
});

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

// spawn 边界替身：记录 child（占位回合的 end chunk 回放目标）并返回假 child
vi.mock('../../src/main/agent/runtime-spawner', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    spawnForAgent: vi.fn(async (opts: { assignmentId: string }) => {
      const child = fake.make();
      spawnedChildren.push({ assignmentId: opts.assignmentId, child });
      return { child, assignmentId: opts.assignmentId, spawnedAt: Date.now() };
    }),
  };
});

// RouterService lazy 启动替身（真实注册路径会触发——替身掉防真 RouterService 计时器）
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
import { createTeam } from '../../src/main/agent/team';
import {
  createTaskDrivenRuntime,
  startAgentRuntime,
  __addPendingScopeRespawnForTest,
  __setTeamScopeIdleTimerForTest,
  __clearRuntimeRegistryForTest,
  agentRunners,
  agentWarmPools,
} from '../../src/main/agent/runtime-registry';
import { baseScope, runtimeKey, type RuntimeScope } from '../../src/main/agent/runtime-scope';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';

const tmpRoot = path.join(os.tmpdir(), `ap-team-scope-idle-${Date.now()}-${process.pid}`);

const WS = 'ws-ti';
const PROVIDER = 'prov-ti';
const INST = 'inst-ti';
const INST_PEER = 'inst-peer-ti';
let TEAM = '';

const TEAM_SCOPE_IDLE_MS = 10 * 60_000;

/** fake keytar 后端（进程内 Map；(f) 的真实 ensureMemberRuntime 链 resolveApiKey 用） */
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
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, 'WS', '/tmp/ws-ti', '@o')`,
  ).run(WS);
  db.prepare(
    `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default)
     VALUES (?, 'P', 'https://api.test', 'provider.prov-ti.api_key', 'm', 0)`,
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
  TEAM = createTeam(WS, '山海小队', '⛰️', [INST, INST_PEER], INST).id;
}

function optsFor(): AgentRuntimeOpts {
  return {
    instanceId: INST,
    workspaceId: WS,
    workspaceDir: tmpRoot,
    agentAssignmentId: INST,
    agentUserId: 'agent-inst-ti',
    systemPrompt: '',
    modelName: 'm',
    llmApiKey: 'k',
  };
}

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

let roundSeq = 0;

/** 回合 child 定位：acquire 后异步 replenish 会补 spawn 一条——真正承载回合
 *  （messageHandler 所在）的 child 是收到本回合 task-config 的那一条 */
function childOfRound(streamSessionId: string): ReturnType<typeof fake.make> {
  const hit = spawnedChildren
    .map((c) => c.child)
    .find((c) =>
      (c.sent as Array<{ type?: string; streamSessionId?: string }>).some(
        (m) => m.type === 'task-config' && m.streamSessionId === streamSessionId,
      ),
    );
  if (!hit) throw new Error(`未找到承载回合的 child：${streamSessionId}`);
  return hit;
}

/** 占位回合：真实 executeTask 占活跃表（busy=true），随后回放 end chunk
 *  （taskId=null ephemeral 收尾 → activeTasks 归零 → onIdle 边沿 → 武装计时器） */
async function occupyAndRelease(key: string, streamSessionId: string): Promise<void> {
  await agentRunners.get(key)!.executeTask({
    taskId: null,
    executionSessionId: 'sess-idle',
    body: '占位回合',
    streamSessionId,
  });
  childOfRound(streamSessionId).emit('message', { type: 'end', streamSessionId });
}

/** 只占不收：回合在跑（busy=true），计时器武装前的 busy 窗口构造用 */
async function occupy(key: string, streamSessionId: string): Promise<void> {
  await agentRunners.get(key)!.executeTask({
    taskId: null,
    executionSessionId: 'sess-idle',
    body: '占位回合',
    streamSessionId,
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
  spawnedChildren.length = 0;
  roundSeq = 0;
  // 假计时器：回收计时器的默认实现（setTimeout/clearTimeout）在假时钟下工作，
  // advanceTimersByTimeAsync 过点触发——全部用例不真等 10 分钟
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  setKeytarBackendForTest(null);
  __clearRuntimeRegistryForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('空闲团队作用域回收（评审 I-2，设计 §4.4 / U4）', () => {
  it('(a) 团队作用域归零后过点：团队键 runner/pool 消失、基础键仍在、last_running 仍为 1', async () => {
    const { baseKey, teamKey } = seedBothScopes();
    expect(lastRunningOf(INST)).toBe(1);

    await occupyAndRelease(teamKey, `ss-idle-${roundSeq++}`);
    // 归零边沿武装了计时器：过点回收
    await vi.advanceTimersByTimeAsync(TEAM_SCOPE_IDLE_MS);

    expect(agentRunners.has(teamKey)).toBe(false);
    expect(agentWarmPools.has(teamKey)).toBe(false);
    // 基础作用域不受影响
    expect(agentRunners.has(baseKey)).toBe(true);
    expect(agentWarmPools.has(baseKey)).toBe(true);
    // 作用域级回收不动成员在线态（last_running 是成员级启停的结果）
    expect(lastRunningOf(INST)).toBe(1);
  });

  it('(b) 回合在跑（真实 executeTask 占活跃表）时到点 → 不销毁，回合正常收尾后才回收', async () => {
    const { teamKey } = seedBothScopes();
    // 第一轮：归零边沿武装计时器
    await occupyAndRelease(teamKey, `ss-idle-${roundSeq++}`);
    // 第二轮：占住活跃表（busy）——不回放 end
    await occupy(teamKey, `ss-idle-${roundSeq++}`);
    expect(agentRunners.get(teamKey)!.busy).toBe(true);

    await vi.advanceTimersByTimeAsync(TEAM_SCOPE_IDLE_MS);
    // busy 复核：什么都不做，作用域不销毁
    expect(agentRunners.has(teamKey)).toBe(true);
    expect(agentWarmPools.has(teamKey)).toBe(true);

    // 回合收尾（归零边沿重新武装）→ 下一个周期到点才回收
    childOfRound(`ss-idle-${roundSeq - 1}`).emit('message', {
      type: 'end',
      streamSessionId: `ss-idle-${roundSeq - 1}`,
    });
    await vi.advanceTimersByTimeAsync(TEAM_SCOPE_IDLE_MS);
    expect(agentRunners.has(teamKey)).toBe(false);
    expect(agentWarmPools.has(teamKey)).toBe(false);
  });

  it('(c) pendingScopeRespawn 有该键时到点 → 不销毁（换芯待办守卫；注入缝 + 手控回调）', async () => {
    const { teamKey } = seedBothScopes();
    // 注入缝：手控回调（不经真实 setTimeout）——缝本身被覆盖
    const manualCallbacks: Array<() => void> = [];
    __setTeamScopeIdleTimerForTest((cb) => {
      manualCallbacks.push(cb);
      // 恒不触发的占位句柄（unref 不阻塞退出；测试经 manualCallbacks 手控触发）
      const handle = setTimeout(() => undefined, TEAM_SCOPE_IDLE_MS * 10);
      handle.unref?.();
      return handle;
    });

    await occupyAndRelease(teamKey, `ss-idle-${roundSeq++}`);
    expect(manualCallbacks.length).toBe(1); // 计时器经注入缝武装
    __addPendingScopeRespawnForTest(teamKey);

    // 手控到点：pending 守卫 → 不销毁
    manualCallbacks[0]!();
    expect(agentRunners.has(teamKey)).toBe(true);
    expect(agentWarmPools.has(teamKey)).toBe(true);
  });

  it('(d) 基础作用域归零：不武装回收计时器，推进计时器不受任何影响', async () => {
    const baseKey = baseScope(INST).instanceId;
    createTaskDrivenRuntime(optsFor(), baseScope(INST));

    await occupyAndRelease(baseKey, `ss-idle-${roundSeq++}`);
    // 推进两个周期：基础作用域没有计时器可触发，恒在册（行为不变）
    await vi.advanceTimersByTimeAsync(TEAM_SCOPE_IDLE_MS * 2);
    expect(agentRunners.has(baseKey)).toBe(true);
    expect(agentWarmPools.has(baseKey)).toBe(true);
  });

  it('(e) 到点前 ensureTaskDrivenRuntime 幂等命中：旧计时器被清（旧 deadline 过点不触发），重武装的新 deadline 过点才回收', async () => {
    const teamScope: RuntimeScope = { instanceId: INST, teamId: TEAM };
    const teamKey = runtimeKey(teamScope);
    seedBothScopes();

    // T0：归零边沿武装旧计时器（deadline = T0 + 10min）
    await occupyAndRelease(teamKey, `ss-idle-${roundSeq++}`);
    // 快进 1 分钟后幂等 ensure（命中已有池）：旧计时器被清 + 重武装
    await vi.advanceTimersByTimeAsync(60_000);
    await startAgentRuntime(optsFor(), teamScope);

    // T0 + 10min（旧 deadline）：旧计时器已清 → 不触发、作用域仍在
    await vi.advanceTimersByTimeAsync(TEAM_SCOPE_IDLE_MS - 60_000);
    expect(agentRunners.has(teamKey)).toBe(true);
    expect(agentWarmPools.has(teamKey)).toBe(true);

    // T0 + 11min（重武装的新 deadline）：到点回收
    await vi.advanceTimersByTimeAsync(60_000);
    expect(agentRunners.has(teamKey)).toBe(false);
    expect(agentWarmPools.has(teamKey)).toBe(false);
  });

  it('(f) 换芯重建完成即重新武装：重建的空闲作用域同样被回收面覆盖', async () => {
    const { teamKey } = seedBothScopes();
    // 空闲换芯（立即换芯路径）：stop + 按作用域拉起 + 重新武装
    const { requestRespawnForTeamScopes } = await import('../../src/main/agent/runtime-registry');
    await requestRespawnForTeamScopes(TEAM);
    expect(agentRunners.has(teamKey)).toBe(true);

    // 重建时无回合在跑 → 计时器已武装 → 一个周期后回收
    await vi.advanceTimersByTimeAsync(TEAM_SCOPE_IDLE_MS);
    expect(agentRunners.has(teamKey)).toBe(false);
    expect(agentWarmPools.has(teamKey)).toBe(false);
  });

  it('(g) ensureTaskDrivenRuntime 建新分支也武装（评审残留 ③）：直接拉起从未跑过回合的团队作用域，满 10 分钟销毁；基础作用域对照不受影响', async () => {
    // 建新分支：startAgentRuntime 首建该团队作用域（此前从未建池、从未跑回合、
    // 无归零边沿）——拉起后未进任何回合就留在空闲态，正是 I-2 抱怨的
    // 「有预热 child、无计时器」形态，本用例红 = 建新分支漏武装
    const teamScope: RuntimeScope = { instanceId: INST, teamId: TEAM };
    const teamKey = runtimeKey(teamScope);
    await startAgentRuntime(optsFor(), teamScope);
    expect(agentRunners.has(teamKey)).toBe(true);

    // 对照：基础作用域同场景（首建 + 预热、无回合）——不武装，推进计时器不受影响
    const baseKey = baseScope(INST).instanceId;
    await startAgentRuntime(optsFor());

    await vi.advanceTimersByTimeAsync(TEAM_SCOPE_IDLE_MS);
    // 团队键回收（建新分支武装的计时器到点）；基础键仍在；成员在线态不动
    //（作用域级回收是成员级启停之外的面）
    expect(agentRunners.has(teamKey)).toBe(false);
    expect(agentWarmPools.has(teamKey)).toBe(false);
    expect(agentRunners.has(baseKey)).toBe(true);
    expect(agentWarmPools.has(baseKey)).toBe(true);
    expect(lastRunningOf(INST)).toBe(1);
  });
});
