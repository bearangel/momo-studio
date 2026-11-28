// electron/tests/agent/dispatch-concurrency-gate.test.ts
//
// 派发并发闸门（migration 088 + 并发上限 spec §5.3/§5.12）：按供应商准入、排队、
// 补位、自愈。覆盖：四步准入判定 / 先进先出 / 供应商隔离 / 上限变更（只补位不抢占）/
// capFor 三态 / start 抛错韧性 / reconcile 自愈 / countActiveDispatchRounds 数据库口径 /
// effectiveRunning 并集口径（2026-11-28 裁定修订 C12 的取最大值）/ 监听器 / 补位循环精确补到上限；
// 整分支评审修复波追加：三个 catch 的降级方向（上限查询失败按 3 / 计数失败按 0 / 解析失败
// 按不让位）与「上限调小后队列等到在跑数降下来才补位」（设计 §7.1 的后半句）。
// 夹具：真实 SQLite + 真实 insertTask/startRun 建在跑轮次（不 mock DB）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertTask } from '../../src/main/storage/tasks/repo';
import { getActiveRun, updateRun } from '../../src/main/storage/tasks/runs-repo';
import { startRun, enterWaitingHuman } from '../../src/main/task/lifecycle-runs';
import { updateProvider } from '../../src/main/agent/provider-crud';
import { resolveDispatchProviderId } from '../../src/main/agent/spawn-helpers';
import { resolveAgentModelRef } from '../../src/main/agent/agent-model-ref';
import { logger } from '../../src/main/logger';
import {
  dispatchGate,
  DEFAULT_PROVIDER_MAX_CONCURRENCY,
  __resetDispatchGateForTest,
} from '../../src/main/agent/dispatch-concurrency-gate';
import type { DispatchChainHandle, ChainStatus } from '../../src/main/agent/dispatch-registry';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-gate-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

// ─── 夹具 ───────────────────────────────────────────────────────────────────

/** 直接 INSERT 供应商行（不走 createProvider——它写 keychain，本套件不需要密钥） */
function insertProviderRow(id: string, maxConcurrency: number | null): void {
  getDb()
    .prepare(
      `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default, platform, preset_key, last_verified_at, max_concurrency)
       VALUES (?, ?, 'https://example.invalid/v1', ?, NULL, 0, 'openai', NULL, NULL, ?)`,
    )
    .run(id, `供应商-${id}`, `ref-${id}`, maxConcurrency);
}

/** 种一个成员行：workspace 'ws' + agent 定义（指向 providerId，可为 null）+ 成员 */
function seedMember(instanceId: string, providerId: string | null): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
        default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
     VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', ?, 'm', 1)`,
  ).run(instanceId, instanceId, instanceId, providerId);
  db.prepare(
    `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
     VALUES (?, 'ws', ?, ?)`,
  ).run(instanceId, instanceId, `agent-${instanceId}`);
}

function seedWorkspace(): void {
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`)
    .run();
}

/**
 * 种一条「在跑的派发轮」：真实 insertTask（origin=dispatch、in_progress、
 * assignee 指向成员行）+ 真实 startRun（事务内建 running run + current_run_id 回写）。
 * 与生产 startTask 落出的库内形状一致（并发上限 spec §5.12 的计数依据）。
 */
function seedActiveDispatchRound(taskId: string, instanceId: string): void {
  insertTask({
    id: taskId,
    workspaceId: 'ws',
    title: `派发 ${taskId}`,
    creatorUserId: '@o',
    origin: 'dispatch',
    status: 'in_progress',
    assigneeAgentId: instanceId,
  });
  startRun(taskId);
}

/** 被中断的派发轮：run 已 failed、任务行停在 in_progress 等续派（心跳判死后的真实形状） */
function seedInterruptedDispatchRound(taskId: string, instanceId: string): void {
  seedActiveDispatchRound(taskId, instanceId);
  const run = getActiveRun(taskId);
  if (!run) throw new Error(`夹具错误：${taskId} 无活动 run`);
  updateRun(run.id, { status: 'failed', endedAt: Date.now() });
}

/** 等人轮：任务行 + run 都落 waiting_human（requestHuman 的投影形状） */
function seedWaitingHumanDispatchRound(taskId: string, instanceId: string): void {
  seedActiveDispatchRound(taskId, instanceId);
  enterWaitingHuman(taskId);
}

function chainHandle(taskId: string, status: ChainStatus): DispatchChainHandle {
  return {
    taskId,
    pmAssignmentId: 'pm',
    subAssignmentId: 'sub',
    sessionId: 'sess',
    isFollowupRound: false,
    status,
    startedAt: Date.now(),
    lastHeartbeatAt: Date.now(),
    delivered: false,
    round: 1,
  };
}

/** start 调用顺序记录器（并发上限 spec：闸门只在补位时调用 start） */
function startRecorder(order: string[], taskId: string): () => Promise<void> {
  return async () => {
    order.push(taskId);
  };
}

/** 补位启动经 Promise.resolve().then 投到微任务——setTimeout(0) 前全部微任务跑完 */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  seedWorkspace();
});

afterEach(() => {
  __resetDispatchGateForTest();
  vi.restoreAllMocks();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ─── 用例 ───────────────────────────────────────────────────────────────────

describe('dispatchGate 准入与排队（spec §5.3 四步判定）', () => {
  it('上限 3：前 3 个立即准入（acquired），第 4 个排队且 position 为 0', () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    const r1 = dispatchGate.admitOrEnqueue({ taskId: 't1', providerId: 'prov-a', start: startRecorder(order, 't1') });
    const r2 = dispatchGate.admitOrEnqueue({ taskId: 't2', providerId: 'prov-a', start: startRecorder(order, 't2') });
    const r3 = dispatchGate.admitOrEnqueue({ taskId: 't3', providerId: 'prov-a', start: startRecorder(order, 't3') });
    expect(r1).toMatchObject({ queued: false, acquired: true });
    expect(r2).toMatchObject({ queued: false, acquired: true });
    expect(r3).toMatchObject({ queued: false, acquired: true });
    const r4 = dispatchGate.admitOrEnqueue({ taskId: 't4', providerId: 'prov-a', start: startRecorder(order, 't4') });
    expect(r4).toMatchObject({ queued: true, acquired: false, position: 0, running: 3, cap: 3 });
    // 立即准入不由闸门调 start
    expect(order).toEqual([]);
    expect(dispatchGate.isRunning('t1')).toBe(true);
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t4']);
  });

  it('先进先出：归还一个后队首启动，其余位次各减 1', async () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    for (const id of ['t1', 't2', 't3']) {
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
    }
    dispatchGate.admitOrEnqueue({ taskId: 't4', providerId: 'prov-a', start: startRecorder(order, 't4') });
    dispatchGate.admitOrEnqueue({ taskId: 't5', providerId: 'prov-a', start: startRecorder(order, 't5') });
    dispatchGate.admitOrEnqueue({ taskId: 't6', providerId: 'prov-a', start: startRecorder(order, 't6') });
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t4', 't5', 't6']);

    dispatchGate.release('t1');
    await flush();
    // 队首 t4 被补位启动，t5/t6 位次各减 1
    expect(order).toEqual(['t4']);
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t5', 't6']);
    expect(dispatchGate.queuePositionOf('t5')).toBe(0);
    expect(dispatchGate.queuePositionOf('t6')).toBe(1);

    dispatchGate.release('t2');
    await flush();
    expect(order).toEqual(['t4', 't5']);
    expect(dispatchGate.queuePositionOf('t6')).toBe(0);
  });

  it('供应商隔离：A 满不影响 B 的派发立即准入', () => {
    insertProviderRow('prov-a', 1);
    insertProviderRow('prov-b', null);
    seedMember('inst-a', 'prov-a');
    seedMember('inst-b', 'prov-b');
    const order: string[] = [];
    const ra1 = dispatchGate.admitOrEnqueue({ taskId: 'a1', providerId: 'prov-a', start: startRecorder(order, 'a1') });
    const ra2 = dispatchGate.admitOrEnqueue({ taskId: 'a2', providerId: 'prov-a', start: startRecorder(order, 'a2') });
    expect(ra1).toMatchObject({ queued: false, acquired: true });
    expect(ra2).toMatchObject({ queued: true, acquired: false });
    const rb1 = dispatchGate.admitOrEnqueue({ taskId: 'b1', providerId: 'prov-b', start: startRecorder(order, 'b1') });
    expect(rb1).toMatchObject({ queued: false, acquired: true });
  });

  it('上限调大立即补位；调小不抢占在跑的', async () => {
    insertProviderRow('prov-a', 1);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    dispatchGate.admitOrEnqueue({ taskId: 'a1', providerId: 'prov-a', start: startRecorder(order, 'a1') });
    dispatchGate.admitOrEnqueue({ taskId: 'a2', providerId: 'prov-a', start: startRecorder(order, 'a2') });
    expect(order).toEqual([]);
    // 走真实 updateProvider：上限 1 → 2，providerCapChanged 在 CRUD 末尾被通知，排队者补位
    await updateProvider({ id: 'prov-a', maxConcurrency: 2 });
    await flush();
    expect(order).toEqual(['a2']);
    expect(dispatchGate.isRunning('a1')).toBe(true);
    expect(dispatchGate.isRunning('a2')).toBe(true);
    // 调小 2 → 1：不抢占在跑的
    await updateProvider({ id: 'prov-a', maxConcurrency: 1 });
    expect(dispatchGate.isRunning('a1')).toBe(true);
    expect(dispatchGate.isRunning('a2')).toBe(true);
  });

  it('capFor：列为 0 返回 0；NULL 返回 3；供应商行不存在返回 3', () => {
    insertProviderRow('prov-zero', 0);
    insertProviderRow('prov-null', null);
    expect(DEFAULT_PROVIDER_MAX_CONCURRENCY).toBe(3);
    expect(dispatchGate.capFor('prov-zero')).toBe(0);
    expect(dispatchGate.capFor('prov-null')).toBe(3);
    expect(dispatchGate.capFor('prov-missing')).toBe(3);
  });

  it('上限 0（不限）：admitOrEnqueue 不排队、不计数（判定 2 的「不限」分支）', () => {
    insertProviderRow('prov-unlimited', 0);
    seedMember('inst-u', 'prov-unlimited');
    const order: string[] = [];
    const r = dispatchGate.admitOrEnqueue({ taskId: 'u1', providerId: 'prov-unlimited', start: startRecorder(order, 'u1') });
    expect(r).toEqual({ queued: false, acquired: false });
    expect(dispatchGate.isRunning('u1')).toBe(false);
    expect(dispatchGate.queuedTaskIds('prov-unlimited')).toEqual([]);
  });

  it('providerId 为 null：不排队、不计数（acquired 为 false）', () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    const r = dispatchGate.admitOrEnqueue({ taskId: 't1', providerId: null, start: startRecorder(order, 't1') });
    expect(r).toEqual({ queued: false, acquired: false });
    expect(dispatchGate.isRunning('t1')).toBe(false);
    expect(dispatchGate.effectiveRunning('prov-a')).toBe(0);
  });

  it('release 对不在闸门里的 taskId 是空操作；重复 release 只补位一次', async () => {
    insertProviderRow('prov-a', 2);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    dispatchGate.admitOrEnqueue({ taskId: 't1', providerId: 'prov-a', start: startRecorder(order, 't1') });
    dispatchGate.admitOrEnqueue({ taskId: 't2', providerId: 'prov-a', start: startRecorder(order, 't2') });
    dispatchGate.admitOrEnqueue({ taskId: 't3', providerId: 'prov-a', start: startRecorder(order, 't3') });

    expect(() => dispatchGate.release('t-not-in-gate')).not.toThrow();
    expect(order).toEqual([]);
    expect(dispatchGate.queuePositionOf('t3')).toBe(0);

    dispatchGate.release('t1');
    await flush();
    expect(order).toEqual(['t3']);

    // 幂等：重复 release 同一 taskId 不再补位
    dispatchGate.release('t1');
    await flush();
    expect(order).toEqual(['t3']);
    expect(dispatchGate.isRunning('t2')).toBe(true);
    expect(dispatchGate.isRunning('t3')).toBe(true);
  });

  it('已在「在跑」里的 taskId 再次准入：acquired 为 false，不重复计数，start 不被调用', () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    const first = dispatchGate.admitOrEnqueue({ taskId: 't1', providerId: 'prov-a', start: startRecorder(order, 't1') });
    expect(first).toMatchObject({ queued: false, acquired: true });
    const again = dispatchGate.admitOrEnqueue({ taskId: 't1', providerId: 'prov-a', start: startRecorder(order, 't1') });
    expect(again).toEqual({ queued: false, acquired: false });
    expect(dispatchGate.effectiveRunning('prov-a')).toBe(1);
    expect(order).toEqual([]);
  });

  it('已在队列里的 taskId 再次准入：不重复入队，返回当前位次（不变量 I2 防御）', () => {
    insertProviderRow('prov-a', 2);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    for (const id of ['t1', 't2']) {
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
    }
    dispatchGate.admitOrEnqueue({ taskId: 't3', providerId: 'prov-a', start: startRecorder(order, 't3') });
    dispatchGate.admitOrEnqueue({ taskId: 't4', providerId: 'prov-a', start: startRecorder(order, 't4') });
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t3', 't4']);
    // t4 已在队列里（位次 1）：再准入返回原位次，不重复入队
    const again = dispatchGate.admitOrEnqueue({ taskId: 't4', providerId: 'prov-a', start: startRecorder(order, 't4') });
    expect(again).toEqual({ queued: true, acquired: false, position: 1 });
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t3', 't4']);
    expect(order).toEqual([]);
  });

  it('库计数下降后、pumpAll 之前，新派发排在既有队列之后（不插队）', () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    // 3 条真实在跑轮次 → 数据库口径满（上限 3）
    seedActiveDispatchRound('db-1', 'inst-a');
    seedActiveDispatchRound('db-2', 'inst-a');
    seedActiveDispatchRound('db-3', 'inst-a');
    const order: string[] = [];
    // 先来的派发排队（设计 §5.3：队列非空时在跑数必等于上限）
    const r1 = dispatchGate.admitOrEnqueue({ taskId: 't1', providerId: 'prov-a', start: startRecorder(order, 't1') });
    expect(r1).toMatchObject({ queued: true, acquired: false, position: 0 });
    // 一条配额续跑等待裁决（真实 API enterWaitingHuman：run → waiting_human）→
    // 库计数降到 2（§5.12：等待裁决的链不计入库口径；闸门收不到事件、未 pumpAll）
    enterWaitingHuman('db-3');
    expect(dispatchGate.countActiveDispatchRounds('prov-a')).toBe(2);
    // 此刻队列非空：新派发必须排在 t1 之后（位次 1），而不是经判定③插队准入
    const r2 = dispatchGate.admitOrEnqueue({ taskId: 't2', providerId: 'prov-a', start: startRecorder(order, 't2') });
    expect(r2).toEqual({ queued: true, acquired: false, position: 1, running: 2, cap: 3 });
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t1', 't2']);
    expect(order).toEqual([]);
  });

  it('在跑的链落定（库行仍 in_progress/running）时 release：下一个立即启动；并集口径下补位后恰满上限、容量监听不触发', async () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    // 两条配额续跑形态的在跑轮次（不经闸门，只有数据库口径数着）→ 库计数 2
    seedActiveDispatchRound('db-q1', 'inst-a');
    seedActiveDispatchRound('db-q2', 'inst-a');
    // t1 经闸门准入后 startRun（生产时序：ledgerInsert → 准入 → startRun）→ 库计数 3
    insertTask({
      id: 't1',
      workspaceId: 'ws',
      title: '派发 t1',
      creatorUserId: '@o',
      origin: 'dispatch',
      status: 'in_progress',
      assigneeAgentId: 'inst-a',
    });
    expect(dispatchGate.admitOrEnqueue({ taskId: 't1', providerId: 'prov-a', start: startRecorder(order, 't1') }))
      .toMatchObject({ queued: false, acquired: true });
    startRun('t1');
    expect(dispatchGate.countActiveDispatchRounds('prov-a')).toBe(3);
    // t2 满库排队
    expect(dispatchGate.admitOrEnqueue({ taskId: 't2', providerId: 'prov-a', start: startRecorder(order, 't2') }))
      .toMatchObject({ queued: true, acquired: false, position: 0 });
    const fired: number[] = [];
    dispatchGate.setCapacityFreedListener(() => {
      fired.push(1);
    });
    // 链落定的真实次序（router-service applyRegistryReply）：registry.settle（归还名额）在前，
    // ledgerSettleDispatch 在后——归还此刻 t1 的库行仍 in_progress、run 仍 running
    dispatchGate.release('t1');
    await flush();
    // 下一个立即启动（不等 pumpAll 的最长 30 秒）。并集口径下补位判定（排除闸门在跑 +
    // 刚归还的 t1）算出 2 + 已启动的 t2 恰好 = 3 = 上限，无空位 → 容量监听不触发
    // （取最大值口径少数闸门增量会误报有空位——正是本轮修掉的反向错）。
    // 公开口径（不带排除集合）此刻 t1 的账本行尚未落定、仍被库口径数着：1 + 3 = 4
    expect(order).toEqual(['t2']);
    expect(dispatchGate.isRunning('t1')).toBe(false);
    expect(dispatchGate.isRunning('t2')).toBe(true);
    expect(dispatchGate.effectiveRunning('prov-a')).toBe(4);
    expect(fired).toEqual([]);
  });

  it('start 抛错（同步抛与异步 reject）：不影响调用方，名额被归还，下一个照常启动', async () => {
    insertProviderRow('prov-a', 1);
    seedMember('inst-a', 'prov-a');
    // 设计要求「记 error 日志」——spy 断言（mockImplementation 静音，消掉测试输出噪音）
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const order: string[] = [];
    dispatchGate.admitOrEnqueue({ taskId: 't1', providerId: 'prov-a', start: startRecorder(order, 't1') });
    dispatchGate.admitOrEnqueue({
      taskId: 't2',
      providerId: 'prov-a',
      start: () => {
        throw new Error('同步炸');
      },
    });
    dispatchGate.admitOrEnqueue({ taskId: 't3', providerId: 'prov-a', start: startRecorder(order, 't3') });
    dispatchGate.admitOrEnqueue({
      taskId: 't4',
      providerId: 'prov-a',
      start: async () => {
        order.push('t4');
        throw new Error('异步炸');
      },
    });

    // 调用方（归还名额的栈）不受启动异常影响
    expect(() => dispatchGate.release('t1')).not.toThrow();
    await flush();
    // t2 同步抛 → 名额归还 → t3 照常启动
    expect(order).toEqual(['t3']);
    expect(dispatchGate.isRunning('t2')).toBe(false);
    expect(dispatchGate.isRunning('t3')).toBe(true);

    expect(() => dispatchGate.release('t3')).not.toThrow();
    await flush();
    // t4 异步 reject → 名额归还
    expect(order).toEqual(['t3', 't4']);
    expect(dispatchGate.isRunning('t4')).toBe(false);
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual([]);
    // 两次失败各记一条 error 日志（taskId 可定位）
    expect(errorSpy).toHaveBeenCalledTimes(2);
  });

  it('监听器抛错不影响补位、归还与 updateProvider 的结果', async () => {
    insertProviderRow('prov-a', 2);
    seedMember('inst-a', 'prov-a');
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const order: string[] = [];
    dispatchGate.admitOrEnqueue({ taskId: 't1', providerId: 'prov-a', start: startRecorder(order, 't1') });
    dispatchGate.admitOrEnqueue({ taskId: 't2', providerId: 'prov-a', start: startRecorder(order, 't2') });
    // 挂两个必抛的监听器
    dispatchGate.setQueueChangedListener(() => {
      throw new Error('队列监听炸');
    });
    dispatchGate.setCapacityFreedListener(() => {
      throw new Error('容量监听炸');
    });
    // 判定④入队触发队列变化通知——不外抛、条目已入队
    expect(() =>
      dispatchGate.admitOrEnqueue({ taskId: 't3', providerId: 'prov-a', start: startRecorder(order, 't3') }),
    ).not.toThrow();
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t3']);
    // 归还 → 补位：监听器抛错被隔离，排队条目照常启动、名额不泄漏
    expect(() => dispatchGate.release('t1')).not.toThrow();
    await flush();
    expect(order).toEqual(['t3']);
    expect(dispatchGate.isRunning('t1')).toBe(false);
    expect(dispatchGate.isRunning('t2')).toBe(true);
    expect(dispatchGate.isRunning('t3')).toBe(true);
    // updateProvider 内部 providerCapChanged 触发容量监听抛错——照常返回
    await expect(updateProvider({ id: 'prov-a', maxConcurrency: 5 })).resolves.toBeDefined();
    expect(dispatchGate.isRunning('t2')).toBe(true);
    expect(dispatchGate.isRunning('t3')).toBe(true);
    // 三次通知（入队 / 补位出队 / 上限调大空位）各记一条 error，绝不向外抛
    expect(errorSpy).toHaveBeenCalledTimes(3);
  });

  it('reconcile：链已不在途的在跑条目被归还；同样条件的排队条目被丢弃', () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    // 设计要求「打 warn 日志」——spy 断言（mockImplementation 静音，消掉测试输出噪音）
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const order: string[] = [];
    for (const id of ['t1', 't2', 't3']) {
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
    }
    dispatchGate.admitOrEnqueue({ taskId: 't4', providerId: 'prov-a', start: startRecorder(order, 't4') });

    const statusByTask: Record<string, ChainStatus> = {
      t1: 'in_flight',
      t2: 'done',
      t3: 'in_flight',
      t4: 'done',
    };
    const registry = {
      get: (taskId: string): DispatchChainHandle | undefined =>
        statusByTask[taskId] ? chainHandle(taskId, statusByTask[taskId]!) : undefined,
    };
    dispatchGate.reconcile(registry);

    // 排队条目直接丢弃（绝不被拉起启动）；在跑条目归还
    expect(order).toEqual([]);
    expect(dispatchGate.isRunning('t2')).toBe(false);
    expect(dispatchGate.isRunning('t1')).toBe(true);
    expect(dispatchGate.isRunning('t3')).toBe(true);
    expect(dispatchGate.queuePositionOf('t4')).toBeUndefined();
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual([]);
    // 两处各记一条 warn（丢弃排队条目 / 归还在跑条目）
    expect(warnSpy).toHaveBeenCalledTimes(2);
  });
});

describe('dispatchGate 数据库口径（spec §5.12）', () => {
  it('countActiveDispatchRounds：数 in_progress 且 run 为 running 的派发行', () => {
    insertProviderRow('prov-a', null);
    insertProviderRow('prov-b', null);
    seedMember('inst-a', 'prov-a');
    seedMember('inst-b', 'prov-b');
    seedActiveDispatchRound('db-a1', 'inst-a');
    seedActiveDispatchRound('db-a2', 'inst-a');
    seedActiveDispatchRound('db-b1', 'inst-b');
    expect(dispatchGate.countActiveDispatchRounds('prov-a')).toBe(2);
    expect(dispatchGate.countActiveDispatchRounds('prov-b')).toBe(1);
    expect(dispatchGate.countActiveDispatchRounds('prov-missing')).toBe(0);
  });

  it('countActiveDispatchRounds 不数：waiting_human 行、run 已 failed 的中断行、别的供应商', () => {
    insertProviderRow('prov-a', null);
    insertProviderRow('prov-b', null);
    seedMember('inst-a', 'prov-a');
    seedMember('inst-a2', 'prov-a');
    seedMember('inst-b', 'prov-b');
    seedWaitingHumanDispatchRound('db-wait', 'inst-a');
    seedInterruptedDispatchRound('db-int', 'inst-a2');
    seedActiveDispatchRound('db-b1', 'inst-b');
    expect(dispatchGate.countActiveDispatchRounds('prov-a')).toBe(0);
    expect(dispatchGate.countActiveDispatchRounds('prov-b')).toBe(1);
  });

  it('effectiveRunning 并集计数：闸门 1 + 仅库口径 3 → 4（2026-11-28 裁定修订 C12 的取最大值）', () => {
    insertProviderRow('prov-a', 5);
    seedMember('inst-a', 'prov-a');
    seedActiveDispatchRound('db-1', 'inst-a');
    seedActiveDispatchRound('db-2', 'inst-a');
    seedActiveDispatchRound('db-3', 'inst-a');
    const order: string[] = [];
    const r = dispatchGate.admitOrEnqueue({ taskId: 't-gate', providerId: 'prov-a', start: startRecorder(order, 't-gate') });
    expect(r).toMatchObject({ queued: false, acquired: true });
    // t-gate 尚未 startRun（无库行）→ 库口径 3 条全是仅库口径轮次
    expect(dispatchGate.countActiveDispatchRounds('prov-a')).toBe(3);
    // 并集 = 闸门在跑 1 + 库口径里不在闸门集合的 3 = 4（取最大值会得 3，少数闸门增量）
    expect(dispatchGate.effectiveRunning('prov-a')).toBe(4);
  });

  it('库已满、闸门低于上限时 admitOrEnqueue 排队', () => {
    insertProviderRow('prov-a', null); // NULL → 默认 3
    seedMember('inst-a', 'prov-a');
    seedActiveDispatchRound('db-1', 'inst-a');
    seedActiveDispatchRound('db-2', 'inst-a');
    seedActiveDispatchRound('db-3', 'inst-a');
    const order: string[] = [];
    const r = dispatchGate.admitOrEnqueue({ taskId: 't1', providerId: 'prov-a', start: startRecorder(order, 't1') });
    expect(r).toEqual({ queued: true, acquired: false, position: 0, running: 3, cap: 3 });
    expect(order).toEqual([]);
  });

  it('isBlockedForResume：解析供应商为 null 或上限 0 → false；有效在跑达上限 → true', () => {
    insertProviderRow('prov-a', 1);
    insertProviderRow('prov-zero', 0);
    seedMember('inst-a', 'prov-a');
    seedMember('inst-zero', 'prov-zero');
    seedMember('inst-nullp', null);
    seedActiveDispatchRound('db-1', 'inst-a');
    // prov-a：库内 1 条在跑 = 上限 1 → 让位
    expect(dispatchGate.isBlockedForResume('inst-a')).toBe(true);
    // 无法解析供应商 / 上限 0 → 不让位
    expect(dispatchGate.isBlockedForResume('inst-nullp')).toBe(false);
    expect(dispatchGate.isBlockedForResume('inst-zero')).toBe(false);
    expect(dispatchGate.isBlockedForResume('inst-missing')).toBe(false);
  });
});

describe('dispatchGate 补位循环与并集口径（2026-11-28 第二轮裁定）', () => {
  it('纯闸门 release：归还一个只补一个', async () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    for (const id of ['t1', 't2', 't3']) {
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
    }
    dispatchGate.admitOrEnqueue({ taskId: 't4', providerId: 'prov-a', start: startRecorder(order, 't4') });
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t4']);
    dispatchGate.release('t1');
    await flush();
    expect(order).toEqual(['t4']);
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual([]);
    expect(dispatchGate.isRunning('t1')).toBe(false);
    expect(dispatchGate.isRunning('t4')).toBe(true);
  });

  it('混合 release（复审探针场景）：仅库口径续跑并存时归还一个只补一个，不超发', async () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    // 1 条仅库口径的配额续跑（不经闸门，只有数据库口径数着）→ 库口径 1
    seedActiveDispatchRound('db-q1', 'inst-a');
    const order: string[] = [];
    // 闸门 t1、t2 在跑且带库行（照生产时序 insertTask → 准入 → startRun），
    // 库口径 3（db-q1 + t1 + t2）= 上限，队列 t3、t4
    for (const id of ['t1', 't2']) {
      insertTask({
        id,
        workspaceId: 'ws',
        title: `派发 ${id}`,
        creatorUserId: '@o',
        origin: 'dispatch',
        status: 'in_progress',
        assigneeAgentId: 'inst-a',
      });
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
      startRun(id);
    }
    for (const id of ['t3', 't4']) {
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
    }
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t3', 't4']);
    dispatchGate.release('t1');
    await flush();
    // 修前（取最大值 + 循环内重算）：补位判定 max(闸门, 库口径) 不随拉起增长
    // （库口径 2 > 闸门在跑 1），t3、t4 都被拉起，真实在跑 4 > 上限 3——本用例给 t1、t2
    // 补上库行正是为了让修前代码走到这一步、失败在 release 的超发断言（不补库行则修前
    // 在准入步就错：max 把真实负载 3 算成 2、t3 被提前准入，失败点不在补位循环）
    expect(order).toEqual(['t3']);
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t4']);
    expect(dispatchGate.isRunning('t3')).toBe(true);
    expect(dispatchGate.isRunning('t4')).toBe(false);
    // 公开口径不带排除集合：t1 的库行此刻仍是 in_progress/running（归还不动账本），
    // 并集 = 闸门 {t2,t3} 2 + 库口径里不在闸门集合的 {db-q1, t1} 2 = 4；补位判定内部的
    // 口径（排除闸门在跑与刚归还的 t1）才是 3 = 恰满上限、不超发
    expect(dispatchGate.effectiveRunning('prov-a')).toBe(4);
  });

  it('混合 pumpAll：库口径与闸门合计在跑 3（1 条仅库口径续跑），库口径下降后只补到上限', async () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    // 1 条仅库口径的配额续跑 → 库口径 1
    seedActiveDispatchRound('db-q1', 'inst-a');
    const order: string[] = [];
    // 闸门 t1、t2 准入后照生产时序 startRun（真实库行 running）→ 库口径 3、闸门 2、并集 3
    for (const id of ['t1', 't2']) {
      insertTask({
        id,
        workspaceId: 'ws',
        title: `派发 ${id}`,
        creatorUserId: '@o',
        origin: 'dispatch',
        status: 'in_progress',
        assigneeAgentId: 'inst-a',
      });
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
      startRun(id);
    }
    // 队列 3 条
    for (const id of ['t3', 't4', 't5']) {
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
    }
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t3', 't4', 't5']);
    expect(dispatchGate.countActiveDispatchRounds('prov-a')).toBe(3);
    // 那条续跑进入等待裁决（真实 API）→ 库口径 3 → 2；闸门收不到事件
    enterWaitingHuman('db-q1');
    expect(dispatchGate.countActiveDispatchRounds('prov-a')).toBe(2);
    dispatchGate.pumpAll();
    await flush();
    // 并集口径：有效在跑 = 闸门 2（t1/t2 的库行在闸门集合里被排除，不计入库口径）+ 库 0 = 2，
    // 只补 1 条到上限；其余留在队列
    expect(order).toEqual(['t3']);
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t4', 't5']);
    expect(dispatchGate.isRunning('t3')).toBe(true);
    expect(dispatchGate.effectiveRunning('prov-a')).toBe(3);
  });

  it('窗口场景：库计数先降、队列已有 4 条 → 只补到上限，其余留在队列', async () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    // 3 条真实在跑轮次 → 库口径满（上限 3）
    seedActiveDispatchRound('db-1', 'inst-a');
    seedActiveDispatchRound('db-2', 'inst-a');
    seedActiveDispatchRound('db-3', 'inst-a');
    const order: string[] = [];
    // 队列里先积到 4 条（3 条以上）
    for (const id of ['t1', 't2', 't3', 't4']) {
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
    }
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t1', 't2', 't3', 't4']);
    // 库计数先降（真实 API：一条续跑等待裁决）→ 2；闸门收不到事件
    enterWaitingHuman('db-1');
    expect(dispatchGate.countActiveDispatchRounds('prov-a')).toBe(2);
    dispatchGate.pumpAll();
    await flush();
    // 只补 1 条到上限（2 + 1 = 3）；其余留在队列（修前取最大值口径连拉 3 条 → 真实在跑 5 > 上限 3）
    expect(order).toEqual(['t1']);
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t2', 't3', 't4']);
    expect(dispatchGate.effectiveRunning('prov-a')).toBe(3);
  });

  it('同一 tick 内 release 补位后又调大上限：providerCapChanged 再补一个', async () => {
    insertProviderRow('prov-a', 2);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    for (const id of ['t1', 't2']) {
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
    }
    for (const id of ['t3', 't4']) {
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
    }
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t3', 't4']);
    // 同一 tick：release 补 1 个（在跑 2），随后立刻把上限调到 3 并通知闸门 → 再补 1 个
    dispatchGate.release('t1');
    getDb().prepare('UPDATE model_providers SET max_concurrency = 3 WHERE id = ?').run('prov-a');
    dispatchGate.providerCapChanged('prov-a');
    await flush();
    expect(order).toEqual(['t3', 't4']);
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual([]);
    expect(dispatchGate.isRunning('t2')).toBe(true);
    expect(dispatchGate.isRunning('t3')).toBe(true);
    expect(dispatchGate.isRunning('t4')).toBe(true);
    expect(dispatchGate.effectiveRunning('prov-a')).toBe(3);
  });

  it('并集计数：闸门里 2 条等裁决 + 库里 2 条仅库口径续跑 → effectiveRunning 4、新派发排队、续跑让位', () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    // 闸门 t1、t2 准入并 startRun（生产时序：ledgerInsert → 准入 → startRun）
    for (const id of ['t1', 't2']) {
      insertTask({
        id,
        workspaceId: 'ws',
        title: `派发 ${id}`,
        creatorUserId: '@o',
        origin: 'dispatch',
        status: 'in_progress',
        assigneeAgentId: 'inst-a',
      });
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
      startRun(id);
    }
    // 2 条仅库口径的配额续跑（不经闸门）→ 库口径 4
    seedActiveDispatchRound('db-q1', 'inst-a');
    seedActiveDispatchRound('db-q2', 'inst-a');
    expect(dispatchGate.countActiveDispatchRounds('prov-a')).toBe(4);
    // 闸门里两条链先后进入等待裁决（真实 API）：库行 waiting_human 不计入库口径，
    // 闸门名额继续持有（裁定：等裁决的链算闸门这边）
    enterWaitingHuman('t1');
    enterWaitingHuman('t2');
    expect(dispatchGate.countActiveDispatchRounds('prov-a')).toBe(2);
    // 并集 = 闸门 2（等裁决的链）+ 库 2（仅库口径续跑）= 4；取最大值口径是 max(2,2)=2，少数 2 条
    expect(dispatchGate.effectiveRunning('prov-a')).toBe(4);
    // 新派发：4 ≥ 上限 3 → 排队
    const r = dispatchGate.admitOrEnqueue({ taskId: 't3', providerId: 'prov-a', start: startRecorder(order, 't3') });
    expect(r).toMatchObject({ queued: true, acquired: false, running: 4, cap: 3 });
    // 配额续跑让位判定：有效在跑达上限 → true（取最大值口径下这里是 2 < 3 → false，漏让位）
    expect(dispatchGate.isBlockedForResume('inst-a')).toBe(true);
  });
});

describe('dispatchGate 一次补位多条与重入稳健（2026-11-28 第三轮裁定）', () => {
  it('pumpAll 一次补位启动两条：库口径降到 1 时只拉队列前 2 条，第 3 条留在队列（回归锁）', async () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    // 3 条仅库口径的续跑在跑（库行 in_progress、run running，不经闸门）→ 库口径满（上限 3）
    seedActiveDispatchRound('db-1', 'inst-a');
    seedActiveDispatchRound('db-2', 'inst-a');
    seedActiveDispatchRound('db-3', 'inst-a');
    const order: string[] = [];
    // 闸门队列 3 条（有效在跑 3 ≥ 上限，全部入队）
    for (const id of ['t1', 't2', 't3']) {
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
    }
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t1', 't2', 't3']);
    // 其中 2 条续跑进入等待裁决（真实 API）→ 库口径 3 → 1；闸门收不到事件
    enterWaitingHuman('db-1');
    enterWaitingHuman('db-2');
    expect(dispatchGate.countActiveDispatchRounds('prov-a')).toBe(1);
    dispatchGate.pumpAll();
    await flush();
    // 一次补位启动两条（空位 = 上限 3 − 库口径 1 = 2），第 3 条留在队列
    // （修前逐字换成 if 只拉 1 条即红——锁住「该启动第二条时启动」这一侧）
    expect(order).toEqual(['t1', 't2']);
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t3']);
    expect(dispatchGate.queuePositionOf('t3')).toBe(0);
    expect(dispatchGate.isRunning('t1')).toBe(true);
    expect(dispatchGate.isRunning('t2')).toBe(true);
    expect(dispatchGate.isRunning('t3')).toBe(false);
    // 补位后恰满上限：闸门 2 + 仅库口径 db-3 1 = 3
    expect(dispatchGate.effectiveRunning('prov-a')).toBe(3);
  });

  it('providerCapChanged 一次补位启动两条：上限 3→5 恰好两个空位只拉 2 条，第 3 条留在队列（设计附录 A-7 回归锁）', async () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    // 闸门 t1、t2 在跑且带库行（照生产时序 insertTask → 准入 → startRun）
    for (const id of ['t1', 't2']) {
      insertTask({
        id,
        workspaceId: 'ws',
        title: `派发 ${id}`,
        creatorUserId: '@o',
        origin: 'dispatch',
        status: 'in_progress',
        assigneeAgentId: 'inst-a',
      });
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
      startRun(id);
    }
    // 库里另有 1 条仅库口径的续跑 → 并集 = 闸门 2 + 仅库口径 1 = 3 = 上限
    seedActiveDispatchRound('db-q1', 'inst-a');
    // 队列 3 条
    for (const id of ['t3', 't4', 't5']) {
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
    }
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t3', 't4', 't5']);
    // 上限 3 → 5（直改列 + 显式通知，同既有「同一 tick」用例的口径）
    getDb().prepare('UPDATE model_providers SET max_concurrency = 5 WHERE id = ?').run('prov-a');
    dispatchGate.providerCapChanged('prov-a');
    await flush();
    // 并集 3 → 5 恰好两个空位：只启动 2 条，第 3 条留在队列
    expect(order).toEqual(['t3', 't4']);
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t5']);
    expect(dispatchGate.queuePositionOf('t5')).toBe(0);
    expect(dispatchGate.isRunning('t3')).toBe(true);
    expect(dispatchGate.isRunning('t4')).toBe(true);
    expect(dispatchGate.isRunning('t5')).toBe(false);
    // 补位后恰满新上限：闸门 4 + 仅库口径 db-q1 1 = 5
    expect(dispatchGate.effectiveRunning('prov-a')).toBe(5);
  });

  it('队列监听器里同步归还（重入）：循环按实时在跑数收敛到上限，不超发、不抛错', async () => {
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    // 复审探针构造：先按上限 2 准入 2 条、积满 8 条队列，再直改列把上限调到 4
    // （不经 updateProvider、不通知闸门）——在跑数低于上限而队列已有 8 条，正是探针的起点
    insertProviderRow('prov-a', 2);
    for (const id of ['t1', 't2']) {
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
    }
    for (const id of ['t3', 't4', 't5', 't6', 't7', 't8', 't9', 't10']) {
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
    }
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t3', 't4', 't5', 't6', 't7', 't8', 't9', 't10']);
    getDb().prepare('UPDATE model_providers SET max_concurrency = 4 WHERE id = ?').run('prov-a');
    // 监听器每次被调用同步归还一条在跑的链（把既有在跑链 t1、t2 逐条归还，归还完
    // 即停——修前超发正来自「归还有限次、循环却按过期计数继续拉」；若监听器把本轮补位
    // 拉起的链也无限归还，归还与补位一一抵消、新旧实现都自平衡，探针的超发不复现）
    const releasePool = ['t1', 't2'];
    dispatchGate.setQueueChangedListener(() => {
      const next = releasePool.find((id) => dispatchGate.isRunning(id));
      if (next !== undefined) dispatchGate.release(next);
    });
    expect(() => dispatchGate.pumpAll()).not.toThrow();
    await flush();
    // 修前（起点快照 + 已启动计数）：外层循环恢复时按过期预算继续拉 → 在跑数被拉到 6
    // （t3..t8，超上限 2）；修后每轮实时取在跑集合大小 → 恰收敛到上限 4，第 5 条起留队列
    expect(dispatchGate.effectiveRunning('prov-a')).toBeLessThanOrEqual(4);
    expect(order).toEqual(['t3', 't4', 't5', 't6']);
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t7', 't8', 't9', 't10']);
    for (const id of ['t3', 't4', 't5', 't6']) {
      expect(dispatchGate.isRunning(id)).toBe(true);
    }
  });
});

describe('dispatchGate 监听器与辅助查询', () => {
  it('归还后仍有空位时触发容量释放监听', async () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    for (const id of ['t1', 't2', 't3']) {
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
    }
    dispatchGate.admitOrEnqueue({ taskId: 't4', providerId: 'prov-a', start: startRecorder(order, 't4') });
    const fired: number[] = [];
    dispatchGate.setCapacityFreedListener(() => {
      fired.push(1);
    });
    // 满仓归还：补位后无空位 → 不触发
    dispatchGate.release('t1');
    await flush();
    expect(fired).toEqual([]);
    // 再归还：补不了位（队列已空）→ 有空位 → 触发
    dispatchGate.release('t2');
    await flush();
    expect(fired).toHaveLength(1);
    // null 注销后不再触发
    dispatchGate.setCapacityFreedListener(null);
    dispatchGate.release('t3');
    await flush();
    expect(fired).toHaveLength(1);
  });

  it('isRunning：在跑的 taskId 为 true；排队中或不在闸门里的为 false', () => {
    insertProviderRow('prov-a', 1);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    dispatchGate.admitOrEnqueue({ taskId: 't1', providerId: 'prov-a', start: startRecorder(order, 't1') });
    dispatchGate.admitOrEnqueue({ taskId: 't2', providerId: 'prov-a', start: startRecorder(order, 't2') });
    expect(dispatchGate.isRunning('t1')).toBe(true);
    expect(dispatchGate.isRunning('t2')).toBe(false);
    expect(dispatchGate.isRunning('t-unknown')).toBe(false);
  });

  it('isQueued（Task 6B，sweepOnce 反向核对消费）：排队中的 true；在跑的与未知的 false', () => {
    insertProviderRow('prov-a', 1);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    dispatchGate.admitOrEnqueue({ taskId: 't1', providerId: 'prov-a', start: startRecorder(order, 't1') });
    dispatchGate.admitOrEnqueue({ taskId: 't2', providerId: 'prov-a', start: startRecorder(order, 't2') });
    expect(dispatchGate.isQueued('t2')).toBe(true);
    expect(dispatchGate.isQueued('t1')).toBe(false);
    expect(dispatchGate.isQueued('t-unknown')).toBe(false);
  });

  it('queuedTaskIds 按先进先出返回；入队、出队、被移除后队列变化监听被调用，参数是该供应商', () => {
    insertProviderRow('prov-a', 1);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    dispatchGate.admitOrEnqueue({ taskId: 't1', providerId: 'prov-a', start: startRecorder(order, 't1') });
    dispatchGate.admitOrEnqueue({ taskId: 't2', providerId: 'prov-a', start: startRecorder(order, 't2') });
    dispatchGate.admitOrEnqueue({ taskId: 't3', providerId: 'prov-a', start: startRecorder(order, 't3') });
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t2', 't3']);
    expect(dispatchGate.queuedTaskIds('prov-empty')).toEqual([]);

    const events: string[] = [];
    dispatchGate.setQueueChangedListener((providerId) => {
      events.push(providerId);
    });
    // 入队（t2/t3 在监听器挂上前已入队——再入队一个触发）
    dispatchGate.admitOrEnqueue({ taskId: 't4', providerId: 'prov-a', start: startRecorder(order, 't4') });
    // 出队（release t1 → 补位 t2）
    dispatchGate.release('t1');
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t3', 't4']);
    // 被移除（排队中的 t3 直接 release）
    dispatchGate.release('t3');
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t4']);
    expect(events).toEqual(['prov-a', 'prov-a', 'prov-a']);
    // null 注销后不再触发
    dispatchGate.setQueueChangedListener(null);
    dispatchGate.release('t4');
    expect(events).toEqual(['prov-a', 'prov-a', 'prov-a']);
  });

  it('resolveDispatchProviderId：查得到返回 id，成员行缺失返回 null', () => {
    insertProviderRow('prov-a', null);
    seedMember('inst-a', 'prov-a');
    seedMember('inst-nullp', null);
    expect(resolveDispatchProviderId('inst-a')).toBe('prov-a');
    expect(resolveDispatchProviderId('inst-nullp')).toBeNull();
    expect(resolveDispatchProviderId('inst-missing')).toBeNull();
  });

  it('updateProvider 成功后调用 providerCapChanged', async () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    const spy = vi.spyOn(dispatchGate, 'providerCapChanged');
    await updateProvider({ id: 'prov-a', maxConcurrency: 5 });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('prov-a');
    expect(dispatchGate.capFor('prov-a')).toBe(5);
  });

  it('providerCapChanged：上限调大后触发容量释放监听（经真实 updateProvider）', async () => {
    insertProviderRow('prov-a', 1);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    dispatchGate.admitOrEnqueue({ taskId: 't1', providerId: 'prov-a', start: startRecorder(order, 't1') });
    dispatchGate.admitOrEnqueue({ taskId: 't2', providerId: 'prov-a', start: startRecorder(order, 't2') });
    const fired: number[] = [];
    dispatchGate.setCapacityFreedListener(() => {
      fired.push(1);
    });
    await updateProvider({ id: 'prov-a', maxConcurrency: 3 });
    await flush();
    // 排队者补位；补位后仍有空位（2 < 3）→ 监听被调用
    expect(order).toEqual(['t2']);
    expect(dispatchGate.isRunning('t2')).toBe(true);
    expect(fired).toHaveLength(1);
  });

  it('pumpAll：有排队条目的供应商补位，没有的不动', async () => {
    insertProviderRow('prov-a', 3);
    insertProviderRow('prov-b', 3);
    seedMember('inst-a', 'prov-a');
    seedMember('inst-b', 'prov-b');
    // prov-a：库口径 3 条在跑轮次 → t1 排队；随后一条等待裁决 → 库计数 2（闸门收不到事件）
    seedActiveDispatchRound('db-a1', 'inst-a');
    seedActiveDispatchRound('db-a2', 'inst-a');
    seedActiveDispatchRound('db-a3', 'inst-a');
    const order: string[] = [];
    dispatchGate.admitOrEnqueue({ taskId: 't1', providerId: 'prov-a', start: startRecorder(order, 't1') });
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['t1']);
    // prov-b：b1 立即准入、无排队
    dispatchGate.admitOrEnqueue({ taskId: 'b1', providerId: 'prov-b', start: startRecorder(order, 'b1') });
    enterWaitingHuman('db-a3');
    dispatchGate.pumpAll();
    await flush();
    // prov-a 的排队条目补位启动；prov-b 无排队、在跑集合不动
    expect(order).toEqual(['t1']);
    expect(dispatchGate.isRunning('t1')).toBe(true);
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual([]);
    expect(dispatchGate.isRunning('b1')).toBe(true);
    expect(dispatchGate.queuedTaskIds('prov-b')).toEqual([]);
  });
});

describe('agent-model-ref 叶子模块（instance → 模型引用解析单点）', () => {
  it('成员在：返回 providerId 与 modelName', () => {
    insertProviderRow('prov-a', null);
    seedMember('inst-a', 'prov-a');
    expect(resolveAgentModelRef('inst-a')).toEqual({ providerId: 'prov-a', modelName: 'm' });
  });

  it('定义未配供应商 → providerId 为 null；成员行缺失 → null', () => {
    seedMember('inst-nullp', null);
    expect(resolveAgentModelRef('inst-nullp')).toEqual({ providerId: null, modelName: 'm' });
    expect(resolveAgentModelRef('inst-missing')).toBeNull();
  });
});

// ─── 降级分支（整分支评审修复波：错误路径专项用例，AGENTS.md 红线）─────────────
//
// 闸门的三个 catch 此前没有专项用例。三个降级方向都是 fail-safe（查询失败时不妨碍
// 派发 / 续跑），本组只锁住方向与可观测结果，不改行为：
//   - capFor：上限查询抛错 → 按默认 3
//   - countActiveDispatchRounds：计数查询抛错 → 按 0
//   - isBlockedForResume：供应商解析抛错 → 不让位（false）
describe('dispatchGate 降级分支（三个 catch 的 fail-safe 方向）', () => {
  /**
   * 让当前连接上 db.prepare 的第 n 次调用抛错、其余照常——模拟单条查询的环境性失败
   *（库文件损坏 / 表缺失 / busy 之外的 I/O 错误），别的查询不受影响。
   * 返回还原函数（必须在 finally 里调：afterEach 的 closeDb 之前把实例方法还原）。
   */
  function failNthPrepare(n: number, message: string): () => void {
    const db = getDb();
    const realPrepare: typeof db.prepare = db.prepare.bind(db);
    let calls = 0;
    const spy = vi.spyOn(db, 'prepare');
    spy.mockImplementation(((sql: string) => {
      calls += 1;
      if (calls === n) throw new Error(message);
      return realPrepare(sql);
    }) as unknown as typeof db.prepare);
    return () => spy.mockRestore();
  }

  it('capFor：上限查询抛错 → warn 并按默认 3（供应商实际设的是 1）', () => {
    insertProviderRow('prov-a', 1);
    seedMember('inst-a', 'prov-a');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const restore = failNthPrepare(1, '模拟上限查询失败');
    try {
      expect(dispatchGate.capFor('prov-a')).toBe(DEFAULT_PROVIDER_MAX_CONCURRENCY);
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('供应商并发上限查询失败'))).toBe(true);
    } finally {
      restore();
      warnSpy.mockRestore();
    }
    // 查询恢复后照常读回真实上限
    expect(dispatchGate.capFor('prov-a')).toBe(1);
  });

  it('capFor 降级的准入后果：供应商已满（1/1）时上限查询抛错 → 新派发按默认 3 立即准入、不排队', () => {
    insertProviderRow('prov-a', 1);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    dispatchGate.admitOrEnqueue({ taskId: 'a1', providerId: 'prov-a', start: startRecorder(order, 'a1') });
    expect(
      dispatchGate.admitOrEnqueue({ taskId: 'a2', providerId: 'prov-a', start: startRecorder(order, 'a2') }),
    ).toMatchObject({ queued: true, acquired: false }); // 对照：查询正常时排队
    dispatchGate.release('a2'); // 把 a2 从队列移走，回到「a1 在跑、队列空」
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const restore = failNthPrepare(1, '模拟上限查询失败'); // 第 1 次 prepare = capFor
    try {
      expect(
        dispatchGate.admitOrEnqueue({ taskId: 'a3', providerId: 'prov-a', start: startRecorder(order, 'a3') }),
      ).toMatchObject({ queued: false, acquired: true });
      expect(dispatchGate.isRunning('a3')).toBe(true);
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('供应商并发上限查询失败'))).toBe(true);
    } finally {
      restore();
      warnSpy.mockRestore();
    }
  });

  it('countActiveDispatchRounds：计数查询抛错 → warn 并按 0；准入后果是「库里已满」的派发照常启动', () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    seedActiveDispatchRound('db-1', 'inst-a');
    seedActiveDispatchRound('db-2', 'inst-a');
    seedActiveDispatchRound('db-3', 'inst-a');
    expect(dispatchGate.countActiveDispatchRounds('prov-a')).toBe(3); // 对照：查询正常
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    let restore = failNthPrepare(1, '模拟计数查询失败');
    try {
      expect(dispatchGate.countActiveDispatchRounds('prov-a')).toBe(0);
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('在跑派发轮计数查询失败'))).toBe(true);
    } finally {
      restore();
    }
    // 准入路径：第 1 次 prepare = capFor（照常，上限 3），第 2 次 = 计数查询（抛错 → 按 0 → 有空位）
    const order: string[] = [];
    restore = failNthPrepare(2, '模拟计数查询失败');
    try {
      expect(
        dispatchGate.admitOrEnqueue({ taskId: 't1', providerId: 'prov-a', start: startRecorder(order, 't1') }),
      ).toMatchObject({ queued: false, acquired: true });
      expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes('在跑派发轮计数查询失败'))).toHaveLength(2);
    } finally {
      restore();
      warnSpy.mockRestore();
    }
    expect(dispatchGate.countActiveDispatchRounds('prov-a')).toBe(3); // 查询恢复后照常
  });

  it('isBlockedForResume：供应商解析抛错 → warn 并按不让位（false）——续跑不被查询失败卡住', () => {
    insertProviderRow('prov-a', 1);
    seedMember('inst-a', 'prov-a');
    seedActiveDispatchRound('db-1', 'inst-a'); // prov-a 已满（1/1）→ 查询正常时让位
    expect(dispatchGate.isBlockedForResume('inst-a')).toBe(true); // 对照
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const restore = failNthPrepare(1, '模拟供应商解析失败'); // 第 1 次 prepare = resolveAgentModelRef
    try {
      expect(dispatchGate.isBlockedForResume('inst-a')).toBe(false);
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('配额续跑供应商解析失败'))).toBe(true);
    } finally {
      restore();
      warnSpy.mockRestore();
    }
    expect(dispatchGate.isBlockedForResume('inst-a')).toBe(true); // 查询恢复后照常让位
  });
});

// ─── 上限调小（设计 §7.1 后半句；此前只有「不抢占在跑的」半句有用例）────────────
describe('dispatchGate 上限调小：在跑的不被抢占，队列等到在跑数降下来才补位', () => {
  it('上限 3 → 2：调小后队列不启动；落定 1 条仍在跑 2 = 新上限、仍不启动；落定 2 条后队首启动', async () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    for (const id of ['a1', 'a2', 'a3']) {
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
    }
    dispatchGate.admitOrEnqueue({ taskId: 'a4', providerId: 'prov-a', start: startRecorder(order, 'a4') });
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['a4']);

    await updateProvider({ id: 'prov-a', maxConcurrency: 2 }); // 真实 CRUD → providerCapChanged
    await flush();
    expect(order).toEqual([]); // 在跑 3 > 新上限 2：队列等着，不抢占也不补位
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['a4']);

    dispatchGate.release('a1');
    await flush();
    expect(order).toEqual([]); // 在跑 2 = 新上限：仍没有空位
    dispatchGate.release('a2');
    await flush();
    expect(order).toEqual(['a4']); // 在跑 1 < 2：队首这时才启动
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual([]);
    expect(dispatchGate.isRunning('a3')).toBe(true);
    expect(dispatchGate.isRunning('a4')).toBe(true);
  });

  it('上限 3 → 1：落定 2 条后仍有 1 条在跑（= 新上限）不启动；第 3 条落定才补位', async () => {
    insertProviderRow('prov-a', 3);
    seedMember('inst-a', 'prov-a');
    const order: string[] = [];
    for (const id of ['a1', 'a2', 'a3']) {
      dispatchGate.admitOrEnqueue({ taskId: id, providerId: 'prov-a', start: startRecorder(order, id) });
    }
    dispatchGate.admitOrEnqueue({ taskId: 'a4', providerId: 'prov-a', start: startRecorder(order, 'a4') });

    await updateProvider({ id: 'prov-a', maxConcurrency: 1 });
    await flush();
    dispatchGate.release('a1');
    dispatchGate.release('a2');
    await flush();
    expect(order).toEqual([]); // 在跑 1 = 新上限 1：有效在跑数还没有降到上限以下
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual(['a4']);
    dispatchGate.release('a3');
    await flush();
    expect(order).toEqual(['a4']);
  });
});
