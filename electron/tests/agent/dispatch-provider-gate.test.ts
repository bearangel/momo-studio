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
// Task 6B（收口与自愈，spec §5.3/§5.7）追加：
//   7. stopAll / endCycle 之后微任务里的补位不启动任何东西（第 0 步复核兜住），
//      排队链与在跑链一起取消、账本行无 dispatchQueue 标记
//   8. 补位时 ensureRunner 失败：链以「子 agent 未能启动」落定，下一个照常启动
//   9. settleChainsOnAgentStop 遇到排队中的链：账本 failed（可续派）、回执写明
//      「尚未开始执行」；在跑链的止损形态一字不变
//   10. sweepOnce 的名额自愈（reconcile 归还漏归还名额）与排队标记反向核对
//       （孤儿标记清除 → 心跳判死恢复）
//   11. abort_dispatch 取消排队中的链：行 cancelled、闸门出队、位次前移
//
// Task 6 修复轮（合并评审）追加：
//   12. 自动拉起（await ensureRunner）挂起期间链被停止：续体二次复核不过——
//       不启动、账本行保持 cancelled（第 0 步复核守不住这个等待窗口）
//   13. executeTask 抛错的两条错误路径回归锁：未排队分支（名额先归还、失败
//       上传）与补位路径（名额归还、error 留痕带 taskId、不上抛）
//   14. settleChainsOnAgentStop 系统重启排队链的回执正文与账本 errorMessage 逐字
//   15. 入队瞬间不闪 active 相位（队列变化监听只推已打 queued 标记的链）
//   16. 「落定后队首启动」补账本启动投影断言（in_progress / run / startedAt / 无标记）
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
import { logger } from '../../src/main/logger';
import {
  dispatchRegistry,
  HEARTBEAT_INTERVAL_MS,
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

/**
 * 子 agent runner 假件：executeTask + stopAll 会无守卫调用的 abortTasksBySession
 * （进程边界 mock——momo-test-rules 收窄；缺 abortTasksBySession 时 stopAll 第③步
 * 逐 runner warn「中止 runner 流失败」，测试输出带 stderr 噪音且停止在降级形态下跑）
 */
function mkSubRunner(): { runner: AgentRunner; executeTask: Mock } {
  const executeTask = vi.fn(async (t: { streamSessionId: string }) => ({
    streamSessionId: t.streamSessionId,
  }));
  return {
    runner: { executeTask, abortTasksBySession: vi.fn(() => 0) } as unknown as AgentRunner,
    executeTask,
  };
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
  const pm = {
    executeTask: pmExecute,
    steer: pmSteer,
    abortTasksBySession: vi.fn(() => 0),
  } as unknown as AgentRunner;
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

/** 已发出的 lane-status 载荷序列（写法照 lane-status.test.ts） */
function laneStatusCalls(): Array<Record<string, unknown>> {
  return mockSend.mock.calls
    .filter((c) => c[0] === 'session:onLaneStatus')
    .map((c) => c[1] as Record<string, unknown>);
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
  vi.useRealTimers(); // 6B 的 sweepOnce 用例挂假时钟——先还原再清理，防泄漏进相邻用例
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
    // 账本启动投影锁（Task 6 修复轮补）：漏调 ledgerStartDispatch 时行会停在
    // assigned + dispatchQueue 标记并被 executor 永久排除，而上面的链态断言
    // 仍然全绿——所以行状态、run、startedAt、标记四项都要断言
    const t4row = getTask('t4');
    expect(t4row?.status).toBe('in_progress');
    expect(t4row?.startedAt).not.toBeNull();
    expect(t4row?.routingJson ?? '').not.toContain('dispatchQueue');
    expect(getActiveRun('t4')).not.toBeNull();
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

describe('闸门收口与自愈（Task 6B，spec §5.3/§5.7）', () => {
  /** 上限调到 1（6B 用例的「t1 在跑、其余排队」形态——beforeEach 种的是 3） */
  function capToOne(providerId = 'prov-a'): void {
    getDb().prepare('UPDATE model_providers SET max_concurrency = 1 WHERE id = ?').run(providerId);
  }

  it('stopAll 之后，微任务里的补位不启动任何东西', async () => {
    capToOne();
    const h = makeHarness();
    await route(h, dispatchContent('t1'));
    await route(h, dispatchContent('t2'));
    expect(executedTaskIds(h.exec('inst-sub'))).toEqual(['t1']);
    expect(dispatchRegistry.get('t2')?.queued).toBe(true);

    h.svc.stopAll(sessChatId);
    // 「复核未过 → 放弃本轮启动」是带排队链的 stopAll 的预期路径（info）——
    // 静音并顺带断言它确实走到（Task 6 修复轮：复核日志从 warn 降 info）
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      await flush();

      expect(executedTaskIds(h.exec('inst-sub'))).toEqual(['t1']);
      expect(dispatchGate.isQueued('t2')).toBe(false);
      expect(dispatchGate.isRunning('t1')).toBe(false);
      // stopAll 第②步走 cancelBySession——两条链都 cancelled
      expect(dispatchRegistry.get('t1')?.status).toBe('cancelled');
      expect(dispatchRegistry.get('t2')?.status).toBe('cancelled');
      expect(getTask('t2')?.status).toBe('cancelled');
      expect(getTask('t2')?.routingJson ?? '').not.toContain('dispatchQueue');
      expect(infoSpy.mock.calls.some((c) => String(c[0]).includes('补位启动复核失败'))).toBe(true);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('补位时 ensureRunner 失败：链以「子 agent 未能启动」落定，下一个照常启动', async () => {
    capToOne();
    const sub = mkSubRunner(); // t1 的 runner（随后从 Map 删掉）
    const replacement = mkSubRunner(); // ensureRunner 第 2 次调用放进 Map 的 runner
    const pmExecute = vi.fn(async (t: { streamSessionId: string }) => ({
      streamSessionId: t.streamSessionId,
    }));
    const runners = new Map<string, AgentRunner>([
      [
        'inst-pm',
        {
          executeTask: pmExecute,
          steer: vi.fn(() => true),
          abortTasksBySession: vi.fn(() => 0),
        } as unknown as AgentRunner,
      ],
      ['inst-sub', sub.runner],
    ]);
    let ensureCalls = 0;
    const svc = new RouterService({
      runners,
      ensureRunner: async (assignmentId: string): Promise<void> => {
        ensureCalls += 1;
        if (ensureCalls === 1) throw new Error('模拟拉起失败');
        runners.set(assignmentId, replacement.runner);
      },
    });
    svc.start();
    activeSvc = svc;
    const h: Harness = {
      svc,
      exec: (id) => (id === 'inst-sub' ? sub.executeTask : replacement.executeTask),
      pmSteer: (runners.get('inst-pm') as unknown as { steer: Mock }).steer,
      pmExecute,
    };

    await route(h, dispatchContent('t1'));
    await route(h, dispatchContent('t2'));
    await route(h, dispatchContent('t3'));
    expect(executedTaskIds(sub.executeTask)).toEqual(['t1']);
    // 删 runner：补位启动只能靠 ensureRunner 重新拉起（第 1 次失败、第 2 次成功）
    runners.delete('inst-sub');

    // 「拉起失败 → 链 failed 落定」是本用例的预期路径——静音 warn/error 并
    // 顺带断言两条日志都带 t2 上下文
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      await reply(h, 't1', 'completed', 't1 交付完成');
      await flush();

      // t2 补位 → ensureRunner 第 1 次抛错 → 链以「子 agent 未能启动」failed 落定
      expect(dispatchRegistry.get('t2')?.status).toBe('done');
      expect(dispatchRegistry.get('t2')?.outcome).toBe('failed');
      const rows = listMessagesBySession(sessChatId).filter(
        (r) => r.taskId === 't2' && r.body.includes('【dispatch 回执自动送达】'),
      );
      expect(rows).toHaveLength(1);
      expect(String(rows[0]?.body)).toContain('子 agent 未能启动');
      expect(getTask('t2')?.status).toBe('failed');
      // 下一个照常启动：executeTask 第 2 次调用（第 1 次是 t1）的 taskId 是 t3
      expect(executedTaskIds(replacement.executeTask)).toEqual(['t3']);
      // 失败路径的两条日志都落在 t2 上（拉起 warn + runner 不可用 error）
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('补位启动自动拉起失败') && JSON.stringify(c[1]).includes('t2'))).toBe(true);
      expect(errorSpy.mock.calls.some((c) => String(c[0]).includes('补位启动目标 runner 不可用') && JSON.stringify(c[1]).includes('t2'))).toBe(true);
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('settleChainsOnAgentStop 遇到排队中的链：行 failed（可续派）、回执写明尚未开始执行', async () => {
    capToOne();
    const h = makeHarness();
    await route(h, dispatchContent('t1'));
    await route(h, dispatchContent('t2')); // 同一子 agent 实例名下的第二条（排队）
    expect(dispatchRegistry.get('t2')?.queued).toBe(true);

    // 排队链落定后闸门出队触发的补位复核不过（链已 done）——预期路径，静音 info
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      h.svc.settleChainsOnAgentStop('inst-sub', { by: 'user', cause: '' });

      // 排队行的账本终态：failed + 可续派原因 + dispatchQueue 标记清除
      expect(getTask('t2')?.status).toBe('failed');
      expect(getTask('t2')?.errorMessage).toBe('子 agent 运行时已停止，任务未开始执行（可续派）');
      expect(getTask('t2')?.routingJson ?? '').not.toContain('dispatchQueue');
      const rows = listMessagesBySession(sessChatId).filter(
        (r) => r.taskId === 't2' && r.body.includes('【dispatch 回执自动送达】'),
      );
      expect(rows).toHaveLength(1);
      expect(String(rows[0]?.body)).toContain('任务尚未开始执行');
      expect(dispatchGate.queuePositionOf('t2')).toBeUndefined();
      expect(dispatchGate.isQueued('t2')).toBe(false);
      // 在跑链的止损形态一字不变（回归锁：dispatch-user-stop-receipt 同形状）
      expect(dispatchRegistry.get('t1')?.status).toBe('done');
      expect(dispatchRegistry.get('t1')?.userStopped).toBe(true);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('sweepOnce 的自愈：归还已不在途链的名额，排队者照常补位', async () => {
    // 独立供应商（上限 1）：闸门判定只看本供应商，与 prov-a 的默认 3 无关
    insertProviderRow('prov-gate', 1);
    // 生产次序：链先注册再准入（x2 不注册的话 reconcile 会把它当「已不在途」丢弃）
    dispatchRegistry.register({ taskId: 'x1', pmAssignmentId: 'inst-pm', subAssignmentId: 'inst-sub', sessionId: sessChatId, isFollowupRound: false });
    dispatchRegistry.register({ taskId: 'x2', pmAssignmentId: 'inst-pm', subAssignmentId: 'inst-sub', sessionId: sessChatId, isFollowupRound: false });
    const x2Start = vi.fn(async () => {});
    expect(
      dispatchGate.admitOrEnqueue({ taskId: 'x1', providerId: 'prov-gate', start: async () => {} }),
    ).toMatchObject({ queued: false, acquired: true });
    expect(
      dispatchGate.admitOrEnqueue({ taskId: 'x2', providerId: 'prov-gate', start: x2Start }),
    ).toMatchObject({ queued: true, acquired: false, position: 0 });
    // 出口监听尚未注册（svc.start() 在后）：cancel 归还不了名额——正是要模拟的「漏归还」
    dispatchRegistry.cancel('x1');
    expect(dispatchGate.isRunning('x1')).toBe(true);

    vi.useFakeTimers();
    const svc = new RouterService({ runners: new Map() });
    activeSvc = svc;
    svc.start();
    // 「闸门自愈：归还漏归还名额」是本用例的预期路径（闸门模块 warn）——静音
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      // advanceTimersByTimeAsync：推进到 sweepOnce 触发，并顺带放行补位启动的微任务
      await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);

      expect(dispatchGate.isRunning('x1')).toBe(false);
      expect(x2Start).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('闸门自愈'))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('sweepOnce 的反向核对：排队标记的孤儿被清除，正常排队链不受影响', async () => {
    vi.useFakeTimers();
    capToOne();
    const h = makeHarness();
    // 经真实 routeEvent 排队的链 q2（q0 先占满唯一的名额）
    await route(h, dispatchContent('q0'));
    await route(h, dispatchContent('q2'));
    expect(dispatchRegistry.get('q2')?.queued).toBe(true);
    // 孤儿：链带排队标记，却不在任何供应商队列里也不在在跑集合里
    dispatchRegistry.register({ taskId: 'q1', pmAssignmentId: 'inst-pm', subAssignmentId: 'inst-sub', sessionId: sessChatId, isFollowupRound: false });
    dispatchRegistry.markQueued('q1');

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);

      expect(dispatchRegistry.get('q1')?.queued).toBeFalsy();
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('不在任何供应商队列里'))).toBe(true);
      expect(dispatchRegistry.get('q2')?.queued).toBe(true);
    } finally {
      warnSpy.mockRestore(); // 静音只限本用例——不让日志噪音漏进测试输出
    }
  });

  it('abort_dispatch 取消排队中的链：行 cancelled、闸门出队、位次前移', async () => {
    const h = makeHarness();
    const ids = ['t1', 't2', 't3', 't4', 't5', 't6']; // 上限 3：t1–t3 在跑，队列 [t4, t5, t6]
    for (const id of ids) await route(h, dispatchContent(id));

    // 写法照 dispatch-cancelled-receipt / routeAbortDispatch 的生产入口
    await h.svc.routeEvent(
      {
        getType: () => 'io.momo-studio.abort_dispatch',
        getContent: () => ({ task_id: 't5', sub_stream_session_id: 'ss-sub-t5' }),
        getSender: () => 'agent-inst-pm',
        getRoomId: () => sessChatId,
      },
      'owner',
      null,
    );

    expect(dispatchRegistry.get('t5')?.status).toBe('cancelled');
    expect(getTask('t5')?.status).toBe('cancelled');
    expect(dispatchGate.isQueued('t5')).toBe(false);
    // FIFO 出队位次：[t4(0), t5(1), t6(2)] 移除 t5 后 t6 前移到 1，t4 不动
    expect(dispatchGate.queuePositionOf('t6')).toBe(1);
    expect(dispatchGate.queuePositionOf('t4')).toBe(0);
  });

  it('周期结束清空队列：排队链与在跑链一起取消，账本行无排队标记', async () => {
    capToOne();
    const h = makeHarness();
    await route(h, dispatchContent('t1'));
    await route(h, dispatchContent('t2'));
    expect(dispatchRegistry.get('t2')?.queued).toBe(true);

    h.svc.endCycle(sessChatId, 'user');
    // 复核不过的补位放弃是带排队链的 endCycle 的预期路径（info）——静音
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      await flush();

      expect(dispatchGate.isQueued('t2')).toBe(false);
      expect(dispatchGate.isRunning('t1')).toBe(false);
      expect(dispatchRegistry.get('t1')?.status).toBe('cancelled');
      expect(dispatchRegistry.get('t2')?.status).toBe('cancelled');
      expect(getTask('t1')?.status).toBe('cancelled');
      expect(getTask('t2')?.status).toBe('cancelled');
      expect(getTask('t1')?.routingJson ?? '').not.toContain('dispatchQueue');
      expect(getTask('t2')?.routingJson ?? '').not.toContain('dispatchQueue');
      expect(executedTaskIds(h.exec('inst-sub'))).toEqual(['t1']);
    } finally {
      infoSpy.mockRestore();
    }
  });
});

describe('Task 6 修复轮（合并评审 Important 与采纳项）', () => {
  /** 上限调到 1（「t1 在跑、t2 排队」形态——beforeEach 种的是 3） */
  function capToOne(providerId = 'prov-a'): void {
    getDb().prepare('UPDATE model_providers SET max_concurrency = 1 WHERE id = ?').run(providerId);
  }

  it('自动拉起挂起期间链被停止：续体二次复核不过——不启动、名额已归还、账本行保持 cancelled', async () => {
    // 造缺陷条件：补位启动卡在 await ensureRunner（真实进程拉起的等待窗口），
    // 此刻 stopAll 把链取消；续体若无第二次复核，会照常 ledgerStartDispatch →
    // executeTask——给已取消的行建 run、清 errorMessage、落 startedAt，并启动
    // 出一个没人管的回合（第 0 步复核只守住了微任务窗口，守不住这个等待）
    capToOne();
    const sub = mkSubRunner(); // t1 的 runner（随后从 Map 删掉）
    const resumed = mkSubRunner(); // ensureRunner resolve 后注册的 runner
    const runners = new Map<string, AgentRunner>([
      [
        'inst-pm',
        {
          executeTask: vi.fn(async (t: { streamSessionId: string }) => t),
          steer: vi.fn(() => true),
          abortTasksBySession: vi.fn(() => 0),
        } as unknown as AgentRunner,
      ],
      ['inst-sub', sub.runner],
    ]);
    let releaseEnsure: (() => void) | undefined;
    const svc = new RouterService({
      runners,
      ensureRunner: (): Promise<void> =>
        new Promise<void>((resolve) => {
          releaseEnsure = resolve; // 由测试控制拉起完成的时刻
        }),
    });
    svc.start();
    activeSvc = svc;
    const h: Harness = {
      svc,
      exec: (id) => (id === 'inst-sub' ? sub.executeTask : resumed.executeTask),
      pmSteer: (runners.get('inst-pm') as unknown as { steer: Mock }).steer,
      pmExecute: (runners.get('inst-pm') as unknown as { executeTask: Mock }).executeTask,
    };

    await route(h, dispatchContent('t1'));
    await route(h, dispatchContent('t2'));
    expect(executedTaskIds(sub.executeTask)).toEqual(['t1']);
    expect(dispatchRegistry.get('t2')?.queued).toBe(true);
    runners.delete('inst-sub'); // 补位启动只能走 ensureRunner

    await reply(h, 't1', 'completed', 't1 交付完成');
    await flush(); // 补位启动推进到 await ensureRunner 处挂起
    expect(releaseEnsure).toBeDefined();
    expect(resumed.executeTask).not.toHaveBeenCalled();

    h.svc.stopAll(sessChatId); // 等待期间停止会话：t2 被 cancelBySession 取消
    expect(dispatchRegistry.get('t2')?.status).toBe('cancelled');

    // 「复核未过 → 放弃」是预期路径（info）——静音并顺带断言续体确实复核了
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      releaseEnsure?.(); // 拉起完成
      runners.set('inst-sub', resumed.runner); // 并注册带 executeTask 的 runner
      await flush();

      expect(executedTaskIds(sub.executeTask)).toEqual(['t1']); // 仍只 1 次
      expect(resumed.executeTask).not.toHaveBeenCalled(); // 没人管的回合没有启动
      expect(dispatchRegistry.get('t2')?.status).toBe('cancelled');
      // 账本行未被续体改坏：仍是 cancelled、startedAt 空、没有新建 run
      expect(getTask('t2')?.status).toBe('cancelled');
      expect(getTask('t2')?.startedAt).toBeNull();
      expect(getActiveRun('t2')).toBeNull();
      expect(dispatchGate.isRunning('t2')).toBe(false);
      expect(infoSpy.mock.calls.some((c) => String(c[0]).includes('补位启动复核失败'))).toBe(true);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('未排队分支 executeTask 抛错：名额先归还、失败向上传播，下一条照常启动', async () => {
    capToOne();
    const h = makeHarness();
    h.exec('inst-sub').mockImplementationOnce(async () => {
      throw new Error('模拟启动失败');
    });

    // 实测说明：routeEvent 对路由全程自带 try/catch（既有错误边界），routeDispatch
    // 原样上抛的错误在此被记为 error「RouterService 路由失败」（error: String(err)
    // 含原消息）——任务书示例的 `routeEvent(...).rejects.toThrow(...)` 与该边界不符，
    // 经控制方知情后改按可观测等价面断言：error 日志带原消息 + 名额归还 + t2 立即启动
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      await route(h, dispatchContent('t1'));
      expect(
        errorSpy.mock.calls.some(
          (c) => String(c[0]).includes('RouterService 路由失败') && String(c[1]?.error).includes('模拟启动失败'),
        ),
      ).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }

    expect(dispatchGate.isRunning('t1')).toBe(false); // 名额已归还
    // 实测补充（与裁定的差异已报告）：t1 的账本行（in_progress + running run）
    // 在链落定前仍计入并集口径的库侧在跑数（spec §5.12 C12 的设计行为），名额
    // 单侧归还不即刻空出——生产里这一轮失败后运行时正是以 task_reply failed
    // 落定链（行转 failed、不再计数），此后 t2 立即启动；此断言同时区分
    // 「release 缺失」形态（t1 占着闸门在跑集合时 t2 无论何时都进队）
    await reply(h, 't1', 'failed', '模拟启动失败');
    await route(h, dispatchContent('t2'));
    expect(executedTaskIds(h.exec('inst-sub'))).toEqual(['t1', 't2']);
    expect(dispatchGate.isRunning('t2')).toBe(true);
  });

  it('补位启动 executeTask 抛错：名额归还、error 留痕带 taskId、异常不上抛', async () => {
    capToOne();
    const h = makeHarness();
    h.exec('inst-sub')
      .mockImplementationOnce(async (t: { streamSessionId: string }) => t) // t1 正常
      .mockImplementationOnce(async () => {
        throw new Error('补位回合失败');
      }); // t2 补位启动后抛
    await route(h, dispatchContent('t1'));
    await route(h, dispatchContent('t2'));
    expect(dispatchRegistry.get('t2')?.queued).toBe(true);

    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      await reply(h, 't1', 'completed', 't1 交付完成');
      await flush(); // 用例不抛——闸门 launchQueued 的 .catch 就地收口

      expect(executedTaskIds(h.exec('inst-sub'))).toEqual(['t1', 't2']);
      expect(dispatchGate.isRunning('t2')).toBe(false); // 抛错后名额已归还
      // error 留痕且上下文带 t2（momo-debug-rules：错误留痕带上下文）
      expect(
        errorSpy.mock.calls.some(
          (c) => String(c[0]).includes('补位启动的 executeTask 抛错') && JSON.stringify(c[1]).includes('t2'),
        ),
      ).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('settleChainsOnAgentStop 系统重启排队链：回执正文与账本 errorMessage 逐字', async () => {
    capToOne();
    const h = makeHarness();
    await route(h, dispatchContent('t1'));
    await route(h, dispatchContent('t2'));
    expect(dispatchRegistry.get('t2')?.queued).toBe(true);

    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      h.svc.settleChainsOnAgentStop('inst-sub', { by: 'system', cause: '插件重载' });

      // 逐字锁（正文全等——settleUserStop 注入的 body 原样进链句柄与回执行内层）
      expect(dispatchRegistry.get('t2')?.body).toBe(
        '子 agent 运行时已被系统重启（插件重载），任务尚未开始执行。可用 dispatch_followup(t2) 续作。',
      );
      const rows = listMessagesBySession(sessChatId).filter(
        (r) => r.taskId === 't2' && r.body.includes('【dispatch 回执自动送达】'),
      );
      expect(rows).toHaveLength(1);
      expect(String(rows[0]?.body)).toContain(
        '子 agent 运行时已被系统重启（插件重载），任务尚未开始执行。可用 dispatch_followup(t2) 续作。',
      );
      expect(getTask('t2')?.errorMessage).toBe('子 agent 运行时已被系统重启，任务未开始执行（可续派）');
      expect(getTask('t2')?.status).toBe('failed');
      expect(getTask('t2')?.routingJson ?? '').not.toContain('dispatchQueue');
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('入队瞬间不闪 active 相位：t4 的 lane-status 只有 queued 一帧', async () => {
    // 缺陷条件：闸门入队后同步回调队列变化监听，此刻账本行没落、queued 没打——
    // 无守卫的监听会推出 deriveLanePhase 兜底的 active，下一拍才是 queued（闪一帧）
    const h = makeHarness();
    for (const id of ['t1', 't2', 't3', 't4']) await route(h, dispatchContent(id));
    expect(dispatchRegistry.get('t4')?.queued).toBe(true);

    const t4Calls = laneStatusCalls().filter((c) => c.taskId === 't4');
    expect(t4Calls.length).toBe(1); // 入队瞬间的一帧被守卫跳过
    expect(t4Calls[0]?.phase).toBe('queued');
  });
});

// ─── 排队位次推送（Task 7，spec §5.9）─────────────────────────────────────────
//
// lane-status 带排队位次：排队中的链（queued 标记 + 闸门队列位次）推送 phase
// queued 且带 queuePosition（0 = 下一个开始）；位次变化即时推送——不受 5 秒
// 节流窗约束（排队中的链没有心跳，走节流窗位次会长期陈旧）；不在排队中的链
// 载荷里没有 queuePosition 这个键（in 断言——区分「键不存在」与「值 undefined」）。
describe('排队位次推送（Task 7，spec §5.9）', () => {
  /** 上限调到 1（位次用例的「t1 在跑、t2/t3 排队」形态——beforeEach 种的是 3） */
  function capToOne(providerId = 'prov-a'): void {
    getDb().prepare('UPDATE model_providers SET max_concurrency = 1 WHERE id = ?').run(providerId);
  }

  it('排队中的链推送 queued 相位并带位次；在跑链的载荷没有 queuePosition 键', async () => {
    capToOne();
    const h = makeHarness();
    await route(h, dispatchContent('t1'));
    await route(h, dispatchContent('t2'));
    await route(h, dispatchContent('t3'));

    // t1 在跑：active，载荷无 queuePosition 键
    const t1Calls = laneStatusCalls().filter((c) => c.taskId === 't1');
    expect(t1Calls).toHaveLength(1);
    expect(t1Calls[0]?.phase).toBe('active');
    expect('queuePosition' in t1Calls[0]!).toBe(false);
    // t2、t3 排队：queued 相位 + 各自位次（0 = 下一个开始）
    const t2Calls = laneStatusCalls().filter((c) => c.taskId === 't2');
    expect(t2Calls.some((c) => c.phase === 'queued' && c.queuePosition === 0)).toBe(true);
    const t3Calls = laneStatusCalls().filter((c) => c.taskId === 't3');
    expect(t3Calls.some((c) => c.phase === 'queued' && c.queuePosition === 1)).toBe(true);
  });

  it('位次在 5 秒节流窗内变化也立即推送（t1 落定 → t3 位次前移、t2 出队转 active）', async () => {
    capToOne();
    const h = makeHarness();
    await route(h, dispatchContent('t1'));
    await route(h, dispatchContent('t2'));
    await route(h, dispatchContent('t3'));

    // real timers 下距 t2/t3 的排队推送仅数毫秒（远小于 5s 节流窗）——位次
    // 变化若受节流窗约束会被吞，此处断言它即时发出；用例不等待
    await reply(h, 't1', 'completed', 't1 交付完成');
    await flush(); // t2 的补位启动是微任务（launchQueued → startDispatchRound）

    // t3 位次 1 → 0：节流窗内即时前移
    const t3Calls = laneStatusCalls().filter((c) => c.taskId === 't3');
    expect(t3Calls.some((c) => c.phase === 'queued' && c.queuePosition === 0)).toBe(true);
    // t2 出队：queued → active 翻转即时推送，载荷无 queuePosition 键
    const t2Calls = laneStatusCalls().filter((c) => c.taskId === 't2');
    expect(t2Calls.some((c) => c.phase === 'active' && !('queuePosition' in c))).toBe(true);
  });

  it('取消排队中的链，后面的位次立即前移', async () => {
    capToOne();
    const h = makeHarness();
    await route(h, dispatchContent('t1'));
    await route(h, dispatchContent('t2'));
    await route(h, dispatchContent('t3'));

    h.svc.cancelChain({ taskId: 't2' });

    // 队列 [t2, t3] 移除 t2 → t3 位次 1 → 0 即时推送（取消同步收口，无需 flush）
    const t3Calls = laneStatusCalls().filter((c) => c.taskId === 't3');
    expect(t3Calls.some((c) => c.phase === 'queued' && c.queuePosition === 0)).toBe(true);
  });
});
