// electron/tests/agent/dispatch-provider-gate.test.ts
//
// Task 6A（派发按供应商并发上限 spec 2026-11-28 §5.4/§5.5/§5.6/§5.8）：
// routeDispatch 接入供应商并发闸门——准入、排队、补位启动、告知队长。锁定语义：
//   1. 顺序/并发派发超供应商上限即排队（先进先出）；未排队分支
//      ledgerInsertDispatch → maybePushLaneStatus → executeTask 的相对顺序不变
//   2. 排队行以 assigned 落账（ledgerEnqueueDispatch 带 dispatchQueue 标记），
//      补位启动（startDispatchRound）转 in_progress（ledgerStartDispatch 建 run、
//      去标记）并复位链 queued
//   3. 一条链落定（settle → 出口监听 release → pump）后队首自动启动、其余位次前移
//   4. 排队时给队长 steer 一条系统提示（文案逐字——§5.8）；steer 返回 false
//      只记日志不抛错，任务保持排队
//   5. cancelChain 取消排队中的链：行 cancelled + 闸门出队 + 队长收到「被用户停止」
//      系统回执行，队列其余链位次前移
//   6. 目标 agent 无供应商 → 不排队直接启动；上限 0（不限）→ 全部立即启动且走
//      ledgerInsertDispatch 现有路径（回归锁——未排队分支行为与现状一致）
//
// fixture 保真度（momo-test-rules）：真实 SQLite（tmp + AP_USER_DATA_DIR +
// runMigrations）+ 真实 RouterService / dispatchRegistry / dispatchGate / 账本
// 投影；mock 只落在 runner（进程边界）与 electron 推送。上限均为 3（除另说）。
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const { mockSend } = vi.hoisted(() => ({
  mockSend: vi.fn<(channel: string, payload?: unknown) => void>(),
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import { getTask } from '../../src/main/storage/tasks/repo';
import { getActiveRun } from '../../src/main/storage/tasks/runs-repo';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import { RouterService } from '../../src/main/agent/router-service';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import {
  dispatchGate,
  __resetDispatchGateForTest,
} from '../../src/main/agent/dispatch-concurrency-gate';
import type { AgentRunner } from '../../src/main/agent/agent-runner';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-dispatch-provider-gate-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let sessChatId = '';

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

/** 子 agent runner 假件：只暴露 executeTask（进程边界 mock——momo-test-rules 收窄） */
function mkSubRunner(): { runner: AgentRunner; executeTask: Mock } {
  const executeTask = vi.fn(async (t: { streamSessionId: string }) => ({
    streamSessionId: t.streamSessionId,
  }));
  return { runner: { executeTask } as unknown as AgentRunner, executeTask };
}

interface Harness {
  svc: RouterService;
  /** 按实例 id 取该 runner 的 executeTask mock */
  exec: (instanceId: string) => Mock;
  pmSteer: Mock;
  pmExecute: Mock;
}

let activeSvc: RouterService | undefined;

/** 组装 RouterService：队长（inst-pm，steer 可配）+ 常驻子 agent（inst-sub）+ 可选额外 runner */
function makeHarness(opts?: {
  pmSteerImpl?: () => boolean;
  extraRunners?: Array<[string, AgentRunner]>;
}): Harness {
  const sub = mkSubRunner();
  const pmExecute = vi.fn(async (t: { streamSessionId: string }) => ({
    streamSessionId: t.streamSessionId,
  }));
  const pmSteer = vi.fn(opts?.pmSteerImpl ?? (() => true));
  const pm = { executeTask: pmExecute, steer: pmSteer } as unknown as AgentRunner;
  const execById = new Map<string, Mock>([['inst-sub', sub.executeTask]]);
  const runners = new Map<string, AgentRunner>([
    ['inst-pm', pm],
    ['inst-sub', sub.runner],
    ...(opts?.extraRunners ?? []),
  ]);
  for (const [id, runner] of opts?.extraRunners ?? []) {
    const et = (runner as unknown as { executeTask?: Mock }).executeTask;
    if (et) execById.set(id, et);
  }
  const svc = new RouterService({ runners });
  svc.start(); // 注册出口监听（settle/release）与队列变化监听（位次推送）
  activeSvc = svc;
  return {
    svc,
    exec: (instanceId: string) => {
      const m = execById.get(instanceId);
      if (!m) throw new Error(`夹具错误：runner ${instanceId} 无 executeTask mock`);
      return m;
    },
    pmSteer,
    pmExecute,
  };
}

/** dispatch 事件 content：taskId 与两个流 id 一一对应（互不重复——单点沿用） */
function dispatchContent(taskId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    body: `子任务 ${taskId} 的简报`,
    task_id: taskId,
    dispatch_from: 'inst-pm',
    dispatch_to: 'inst-sub',
    sub_stream_session_id: `ss-sub-${taskId}`,
    tool_stream_session_id: `ss-pm-${taskId}`,
    ...over,
  };
}

/** 经真实 routeEvent 路由一条 dispatch（直指目标 assignment） */
async function route(h: Harness, content: Record<string, unknown>, to = 'inst-sub'): Promise<void> {
  await h.svc.routeEvent(
    {
      getType: () => 'io.momo-studio.dispatch',
      getContent: () => content,
      getSender: () => 'agent-inst-pm',
      getRoomId: () => sessChatId,
    },
    'owner',
    null,
    to,
  );
}

/** 经真实 routeEvent 驱动一条 task_reply（链落定的生产入口） */
async function reply(
  h: Harness,
  taskId: string,
  status: 'completed' | 'failed',
  body: string,
): Promise<void> {
  await h.svc.routeEvent(
    {
      getType: () => 'io.momo-studio.task_reply',
      getContent: () => ({ task_id: taskId, status, body }),
      getSender: () => 'agent-inst-sub',
      getRoomId: () => sessChatId,
    },
    'owner',
    null,
  );
}

/** executeTask mock 收到的 taskId 序列 */
function executedTaskIds(m: Mock): string[] {
  return m.mock.calls.map((c) => (c[0] as { taskId?: string } | undefined)?.taskId ?? '');
}

/** 补位启动经闸门的 Promise.resolve().then 投微任务——setTimeout(0) 前全部跑完 */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  mockSend.mockClear();
  __setElectronApisForTest({
    BrowserWindow: {
      getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
    },
  });
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
  insertProviderRow('prov-a', 3);
  seedMember('inst-pm', 'prov-a');
  seedMember('inst-sub', 'prov-a');
  const sess = insertSession({ workspaceId: 'ws', title: 'provider-gate' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub', false);
  sessChatId = sess.id;
  __resetDispatchRegistryForTest();
  __resetDispatchGateForTest();
});

afterEach(() => {
  activeSvc?.stop();
  activeSvc = undefined;
  __resetDispatchGateForTest();
  __resetDispatchRegistryForTest();
  __setElectronApisForTest(null);
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ─── 用例 ───────────────────────────────────────────────────────────────────

describe('routeDispatch 接入供应商并发闸门（Task 6A）', () => {
  const ids = ['t1', 't2', 't3', 't4', 't5', 't6'];

  it('顺序路由 6 条：上限 3 → 前 3 条立即 executeTask，后 3 条排队且位次 0/1/2', async () => {
    const h = makeHarness();
    for (const id of ids) await route(h, dispatchContent(id));

    expect(executedTaskIds(h.exec('inst-sub'))).toEqual(['t1', 't2', 't3']);
    for (const id of ['t4', 't5', 't6']) {
      expect(dispatchRegistry.get(id)?.queued).toBe(true);
    }
    expect(dispatchGate.queuePositionOf('t4')).toBe(0);
    expect(dispatchGate.queuePositionOf('t5')).toBe(1);
    expect(dispatchGate.queuePositionOf('t6')).toBe(2);
  });

  it('同批 6 个事件并发路由：3 个立即启动 3 个排队——数量与集合守恒、互不重叠', async () => {
    const h = makeHarness();
    await Promise.all(ids.map((id) => route(h, dispatchContent(id))));

    const started = executedTaskIds(h.exec('inst-sub'));
    const queued = ids.filter((id) => dispatchRegistry.get(id)?.queued === true);
    expect(started).toHaveLength(3);
    expect(queued).toHaveLength(3);
    // 在跑 + 排队 = 全部 6 条，互不重叠（并发时谁先谁后不确定——只断言数量与集合）
    expect(new Set([...started, ...queued])).toEqual(new Set(ids));
    expect(started.filter((id) => queued.includes(id))).toHaveLength(0);
    expect(queued.map((id) => dispatchGate.queuePositionOf(id) ?? -1).sort((a, b) => a - b)).toEqual([
      0, 1, 2,
    ]);
  });

  it('排队时给队长 steer 一条系统提示：含 taskId / 供应商名 / 3/3 / 位次（逐字形状）', async () => {
    const h = makeHarness();
    await route(h, dispatchContent('t1'));
    await route(h, dispatchContent('t2'));
    await route(h, dispatchContent('t3'));
    await route(h, dispatchContent('t4'));
    await route(h, dispatchContent('t5'));
    await route(h, dispatchContent('t6', { title: '排队文档' }));

    expect(h.pmSteer).toHaveBeenCalledTimes(3);
    const texts = h.pmSteer.mock.calls.map((c) => String(c[1]));
    expect(texts.some((t) => t.includes('t4（') === false && t.includes('t4') && t.includes('下一个开始'))).toBe(true);
    expect(texts.some((t) => t.includes('t5') && t.includes('前面还有 1 个'))).toBe(true);
    expect(texts.some((t) => t.includes('t6（排队文档）') && t.includes('前面还有 2 个'))).toBe(true);
    for (const t of texts) {
      expect(t.startsWith('【系统提示】任务链')).toBe(true);
      expect(t).toContain('供应商-prov-a');
      expect(t).toContain('3/3');
    }
  });

  it('一条链落定后队首启动，其余位次前移', async () => {
    const h = makeHarness();
    for (const id of ids) await route(h, dispatchContent(id));

    await reply(h, 't1', 'completed', 't1 交付完成');
    await flush();

    const all = executedTaskIds(h.exec('inst-sub'));
    expect(all).toHaveLength(4);
    expect(all[3]).toBe('t4');
    const handle = dispatchRegistry.get('t4');
    expect(handle?.status).toBe('in_flight');
    expect(handle?.queued).toBeFalsy();
    expect(dispatchGate.queuePositionOf('t5')).toBe(0);
    expect(dispatchGate.queuePositionOf('t6')).toBe(1);
  });

  it('steer 返回 false（队长回合已结束）：不抛错，任务保持排队', async () => {
    const h = makeHarness({ pmSteerImpl: () => false });
    for (const id of ['t1', 't2', 't3', 't4']) await route(h, dispatchContent(id));

    expect(h.pmSteer).toHaveBeenCalledTimes(1);
    expect(dispatchRegistry.get('t4')?.queued).toBe(true);
    expect(dispatchGate.queuePositionOf('t4')).toBe(0);
    expect(executedTaskIds(h.exec('inst-sub'))).toEqual(['t1', 't2', 't3']);
  });

  it('目标 agent 没有供应商：不排队直接启动（有供应商的上限 1 也不波及它）', async () => {
    insertProviderRow('prov-p', 1);
    seedMember('inst-a', 'prov-p');
    seedMember('inst-b', null);
    const a = mkSubRunner();
    const b = mkSubRunner();
    const h = makeHarness({
      extraRunners: [
        ['inst-a', a.runner],
        ['inst-b', b.runner],
      ],
    });

    // A（上限 1 的供应商）先派一条在跑，再给 B（无供应商）派一条 → 立即启动
    await route(h, dispatchContent('qa', { dispatch_to: 'inst-a' }), 'inst-a');
    expect(dispatchRegistry.get('qa')?.status).toBe('in_flight');
    await route(h, dispatchContent('qb', { dispatch_to: 'inst-b' }), 'inst-b');

    expect(a.executeTask).toHaveBeenCalledTimes(1);
    expect(b.executeTask).toHaveBeenCalledTimes(1);
    expect(dispatchRegistry.get('qb')?.queued).toBeFalsy();
    expect(dispatchGate.queuePositionOf('qb')).toBeUndefined();
    expect(h.exec('inst-sub')).not.toHaveBeenCalled();
  });

  it('经 cancelChain 取消排队中的链：行 cancelled、闸门出队、队长收到「被用户停止」回执', async () => {
    const h = makeHarness();
    for (const id of ids) await route(h, dispatchContent(id));

    const res = h.svc.cancelChain({ taskId: 't5' });
    expect(res).toEqual({ status: 'cancelled' });
    expect(dispatchGate.queuePositionOf('t5')).toBeUndefined();
    // cancelChain 走 settleUserStop（既有回归锁 dispatch-cancelled-receipt「链
    // done+userStopped」——AL-R21「被用户停止」是独立事实语义），账本行 cancelled
    expect(dispatchRegistry.get('t5')?.status).toBe('done');
    expect(dispatchRegistry.get('t5')?.userStopped).toBe(true);
    expect(getTask('t5')?.status).toBe('cancelled');
    // FIFO 出队位次：取消前列队 [t4(0), t5(1), t6(2)]，移除 t5 后 t6 由 2 前移到 1
    //（任务书示例写 0，按先进先出拼接算术应为 1——位次前移的意图不变，t4 位次不动）
    expect(dispatchGate.queuePositionOf('t4')).toBe(0);
    expect(dispatchGate.queuePositionOf('t6')).toBe(1);
    const rows = listMessagesBySession(sessChatId).filter(
      (r) => r.taskId === 't5' && r.body.includes('【dispatch 回执自动送达】'),
    );
    expect(rows).toHaveLength(1);
    expect(String(rows[0]?.body)).toContain('被用户停止');
  });

  it('直启路径的回归锁：上限 0（不限制）时 3 条全部立即启动，账本行走 ledgerInsertDispatch 现有路径', async () => {
    insertProviderRow('prov-free', 0);
    seedMember('inst-free', 'prov-free');
    const free = mkSubRunner();
    const h = makeHarness({ extraRunners: [['inst-free', free.runner]] });

    for (const id of ['r1', 'r2', 'r3']) {
      await route(h, dispatchContent(id, { dispatch_to: 'inst-free' }), 'inst-free');
    }

    expect(free.executeTask).toHaveBeenCalledTimes(3);
    for (const id of ['r1', 'r2', 'r3']) {
      const t = getTask(id);
      expect(t?.status).toBe('in_progress');
      expect(t?.origin).toBe('dispatch');
      expect(getActiveRun(id)).not.toBeNull();
      expect(dispatchRegistry.get(id)?.status).toBe('in_flight');
    }
  });
});
