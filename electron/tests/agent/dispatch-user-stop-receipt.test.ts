// electron/tests/agent/dispatch-user-stop-receipt.test.ts
//
// 用户停止回执真相化（2026-11-04 生产事故 A 面）：
// 用户手动停止 agent runtime 后，dispatch 链曾保持 in_flight，233 秒后被
// sweepDead 误判成「子 agent 心跳超时……判定无响应」——PM leader 据假回执
// 得出「基础设施问题，一行代码都没写」的错误结论（子 agent 实际已产出
// 30+ 文件）。本文件锁定新语义：
//   1. stopAgentRuntime（真实入口）→ 该子 agent 名下在途链立即以
//      「用户已主动停止」落终态 + 落行真实产出回执（审计/账本实数）；Task 6
//      起止损回执经投递队列例外投递（本夹具直连注册无周期锚点 → 判定丢弃，
//      行是队长知晓的唯一载体），旧 notifyTaskReply 直推退役（AL-R15 后半）
//   2. 回执不出现「心跳超时」；标题行为「被用户停止」（非「失败」）；不重派
//      指示由落库尾注承载（AL-R19）
//   3. 用户停止后 sweepDead 不再翻案（事故回归锁）
//   4. 真超时判死语义保持（既有心跳超时文案不被本次改动吃掉）
//   5. 任务行维持 paused（K7-1 既有投影），不被停止回执覆盖成 failed
//   6. Task 13（13-D1a 及其修复环）：止损落定逐链隔离（B3——一条链投递抛错
//      → 其余链仍落定仍投递，warn 带 taskId/instanceId/trigger/cause/error
//      留痕；抛错链的回执行已落、只是没投递）
//   7. 挂起变体（Task 9，设计 2026-12-05-plugin-master-switch-agents §3.3(f) / R16）：
//      停用插件 → suspendAgentRuntime → 同一条停止联动，在跑链 / 排队链正文换成挂起
//      文案（逐字）；停止类别仍是 runtime-restarted、标题「被系统中止」；既有分支逐字不变
//
// fixture 保真度（momo-test-rules）：真实 SQLite + 真实 RouterService /
// dispatchRegistry / dispatch-task-ledger / 真实 stopAgentRuntime（含 DB 投影）；
// mock 仅 runner（进程边界）。
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级（同款模式）。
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
import { insertSession } from '../../src/main/storage/sessions/repo';
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import { getTask } from '../../src/main/storage/tasks/repo';
import { insertToolCall } from '../../src/main/audit/insert';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import {
  RouterService,
  setAgentStopHandler,
} from '../../src/main/agent/router-service';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { ledgerInsertDispatch, ledgerEnqueueDispatch } from '../../src/main/agent/dispatch-task-ledger';
import { stopAgentRuntime, suspendAgentRuntime } from '../../src/main/agent/runtime-registry';
import { insertCycleAnchor } from '../../src/main/agent/cycle-state';
import { registerLane, __clearLaneForTest } from '../../src/main/agent/session-lane';
import { logger } from '../../src/main/logger';
import type { AgentRunner } from '../../src/main/agent/agent-runner';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-dispatch-user-stop-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let sessChatId = '';

/** PM runner mock（dispatch-auto-delivery 同款） */
function mkRunner(): { runner: AgentRunner; spies: { executeTask: Mock; notifyTaskReply: Mock } } {
  const executeTask = vi.fn(async (t: { streamSessionId: string }) => ({
    streamSessionId: t.streamSessionId,
  }));
  const notifyTaskReply = vi.fn(async (): Promise<void> => undefined);
  const runner = {
    executeTask,
    steer: vi.fn((): boolean => true),
    notifyTaskReply,
    get busy(): boolean {
      return false;
    },
  } as unknown as AgentRunner;
  return { runner, spies: { executeTask, notifyTaskReply } };
}

/** 种子：该 task_id 的审计 tool_calls 行（生产写入链） */
function seedAuditRows(taskId: string, n: number): void {
  for (let i = 0; i < n; i++) {
    insertToolCall({
      workspaceId: 'ws',
      agentBotUserId: 'agent-inst-sub',
      toolName: 'write_file',
      inputSummary: '',
      outputSummary: '',
      success: true,
      durationMs: 1,
      taskId,
    });
  }
}

/** 种子：该 task_id 的账本 journal_entries 行（生产写入链列形状） */
function seedJournalRows(taskId: string, n: number): void {
  const db = getDb();
  const stmt = db.prepare(
    `INSERT INTO journal_entries (id, workspace_id, task_id, stream_session_id, tool_name, path, op, created_at)
     VALUES (?, 'ws', ?, 'ss-jx', 'write_file', ?, 'create', ?)`,
  );
  for (let i = 0; i < n; i++) {
    stmt.run(`je-${taskId}-${i}`, taskId, `src/f${i}.ts`, Date.now());
  }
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
  for (const [inst, uid] of [['inst-pm', 'agent-pm-01'], ['inst-sub', 'agent-inst-sub']] as const) {
    db.prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
          default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
       VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
    ).run(inst, inst, inst);
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, 'ws', ?, ?)`,
    ).run(inst, inst, uid);
  }
  const sess = insertSession({ workspaceId: 'ws', title: 'user-stop' });
  sessChatId = sess.id;
  __resetDispatchRegistryForTest();
  __clearLaneForTest();
});

afterEach(() => {
  setAgentStopHandler(null); // 用例内绑定必须在收尾解绑（模块级单例跨用例共享）
  __setElectronApisForTest(null);
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('用户停止回执（stop-truthful receipts）', () => {
  it('stopAgentRuntime → 链以「用户已主动停止」落终态，回报真实产出，绝口不提心跳超时', async () => {
    seedAuditRows('T-stop-1', 4);
    seedJournalRows('T-stop-1', 3);
    ledgerInsertDispatch({
      taskId: 'T-stop-1',
      body: '重构登录模块',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
    });
    dispatchRegistry.register({
      taskId: 'T-stop-1',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: true, // followup 恒投递——PM 显式在等答案（事故形态）
    });
    const { runner, spies } = mkRunner();
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });
    // 生产接线形态：bootstrap 把 RouterService 方法绑到模块级停止处理器
    setAgentStopHandler((instanceId, trigger) => svc.settleChainsOnAgentStop(instanceId, trigger));

    await stopAgentRuntime({ kind: 'member', instanceId: 'inst-sub' }, { by: 'user', cause: '用户停止' });

    // 落行发生：回执行入链历史（直连注册无周期锚点 → 周期未开只落行不投递，
    // 设计 §6.4 出队第 1 步）
    const rows = listMessagesBySession(sessChatId).filter(
      (r) => r.taskId === 'T-stop-1' && r.body.includes('【dispatch 回执自动送达】'),
    );
    expect(rows).toHaveLength(1);
    const receiptBody = String(rows[0]?.body);
    // 契约字面量（momo-boundary-rules：回执文案是协议，字面断言锁死）
    expect(receiptBody).toContain('用户已主动停止子 agent 运行');
    expect(receiptBody).toContain('文件变更 3 处');
    expect(receiptBody).toContain('工具调用 4 次');
    expect(receiptBody).toContain('dispatch_followup');
    // 事故反面：绝不出现超时误判文案
    expect(receiptBody).not.toContain('心跳超时');
    // 标题行：被用户停止是独立事实（非「已失败」）
    expect(receiptBody).toContain('被用户停止');
    // 回执行落库：sender=system + taskId=链 ID（与既有回执同路）
    expect(rows[0]?.sender).toBe('system');
    // 不唤醒：PM runner 零派发（直连注册无周期锚点——投递判定丢弃，行是唯一载体）
    expect(spies.executeTask).not.toHaveBeenCalled();

    // AL-R19：不重派指示由落库尾注承载（toPmReceipt 转发通道退役后的唯一载体）
    expect(receiptBody).toContain('不要重新派发这条链，等用户指示后再处理。');

    // AL-R15 后半（同一回执只走一条通道）：notifyTaskReply 直推退役——
    // 止损回执只经投递队列，禁止「转发 + 注入」双份呈现
    expect(spies.notifyTaskReply).not.toHaveBeenCalled();

    // 链终态：done + userStopped（persistChainReceipt 标题分支的依据）
    expect(dispatchRegistry.get('T-stop-1')?.status).toBe('done');
    expect(dispatchRegistry.get('T-stop-1')?.userStopped).toBe(true);

    // 任务行维持 K7-1 既有投影：paused + 用户停止 error——不被覆盖成 failed
    const task = getTask('T-stop-1');
    expect(task?.status).toBe('paused');
    expect(task?.errorMessage).toBe('agent 运行已被用户停止');
  });

  it('首轮链（isFollowupRound=false）被停止 → 同样落回执行（I-1：落行不随轮次分流）', async () => {
    seedAuditRows('T-stop-firstround', 2);
    seedJournalRows('T-stop-firstround', 1);
    ledgerInsertDispatch({
      taskId: 'T-stop-firstround',
      body: '首轮普通派发的任务',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
    });
    dispatchRegistry.register({
      taskId: 'T-stop-firstround',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: false, // 首轮——非阻塞模型下队长派发后收工即空闲，awaitWake 基线必真
    });
    const { runner } = mkRunner();
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });
    setAgentStopHandler((instanceId, trigger) => svc.settleChainsOnAgentStop(instanceId, trigger));

    await stopAgentRuntime({ kind: 'member', instanceId: 'inst-sub' }, { by: 'user', cause: '用户停止' });

    // 落行（D14 必达：不随轮次分流）；直连注册无周期锚点——无投递，
    // 行是队长知晓止损的唯一载体
    const rows = listMessagesBySession(sessChatId).filter(
      (r) => r.taskId === 'T-stop-firstround' && r.body.includes('【dispatch 回执自动送达】'),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body).toContain('被用户停止');
    // §8 结构化标记：cancelled（用户止损 → 状态词取法同一口径）
    const meta = JSON.parse(rows[0]!.contextJson ?? '{}') as Record<string, unknown>;
    expect(meta).toMatchObject({ kind: 'receipt', taskId: 'T-stop-firstround', status: 'cancelled' });
  });

  it('停止后 sweepDead 不再翻案：心跳静默 5 分钟也无超时回执（事故回归锁）', async () => {
    vi.useFakeTimers();
    try {
      seedAuditRows('T-stop-2', 2);
      ledgerInsertDispatch({
        taskId: 'T-stop-2',
        body: '任务二',
        pmAssignmentId: 'inst-pm',
        subAssignmentId: 'inst-sub',
        sessionId: sessChatId,
      });
      dispatchRegistry.register({
        taskId: 'T-stop-2',
        pmAssignmentId: 'inst-pm',
        subAssignmentId: 'inst-sub',
        sessionId: sessChatId,
        isFollowupRound: true,
      });
      const { runner, spies } = mkRunner();
      const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });
      setAgentStopHandler((instanceId, trigger) => svc.settleChainsOnAgentStop(instanceId, trigger));
      svc.start(); // 启动心跳死亡清扫计时器（60s 周期）

      // t=0 用户停止；随后心跳静默 5 分钟（远超 3×60s 死亡阈值）
      await stopAgentRuntime({ kind: 'member', instanceId: 'inst-sub' }, { by: 'user', cause: '用户停止' });
      await vi.advanceTimersByTimeAsync(5 * 60_000);

      // 仍然只有 1 条回执行，且全文无「心跳超时」
      const rows = listMessagesBySession(sessChatId).filter((r) => r.taskId === 'T-stop-2');
      const receipts = rows.filter((r) => r.body.includes('【dispatch 回执自动送达】'));
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.body).toContain('用户已主动停止');
      expect(receipts[0]?.body).not.toContain('心跳超时');
      // PM 零唤醒（回执只落行——无第二次「翻案」投递）
      expect(spies.executeTask).not.toHaveBeenCalled();
      // 任务行仍是 paused（sweepDead 的 failed 投影没有打上来）
      expect(getTask('T-stop-2')?.status).toBe('paused');

      svc.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('真超时判死语义保持：无人停止 + 心跳静默 → 回执仍是「心跳超时」', async () => {
    vi.useFakeTimers();
    try {
      seedAuditRows('T-timeout-1', 2);
      ledgerInsertDispatch({
        taskId: 'T-timeout-1',
        body: '任务三',
        pmAssignmentId: 'inst-pm',
        subAssignmentId: 'inst-sub',
        sessionId: sessChatId,
      });
      dispatchRegistry.register({
        taskId: 'T-timeout-1',
        pmAssignmentId: 'inst-pm',
        subAssignmentId: 'inst-sub',
        sessionId: sessChatId,
        isFollowupRound: true,
      });
      const { runner, spies } = mkRunner();
      const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });
      setAgentStopHandler((instanceId, trigger) => svc.settleChainsOnAgentStop(instanceId, trigger));
      svc.start();

      // 无人停止，心跳静默 4 分钟（> 3×60s 死亡阈值）
      await vi.advanceTimersByTimeAsync(4 * 60_000);

      // 真超时回执落行（不唤醒）
      const rows = listMessagesBySession(sessChatId).filter(
        (r) => r.taskId === 'T-timeout-1' && r.body.includes('【dispatch 回执自动送达】'),
      );
      expect(rows).toHaveLength(1);
      const body = String(rows[0]?.body);
      // 既有超时判死文案原样保留（真超时就是超时）
      expect(body).toContain('心跳超时');
      expect(body).toContain('判定无响应');
      expect(body).toContain('已失败');
      expect(body).not.toContain('用户已主动停止');
      expect(spies.executeTask).not.toHaveBeenCalled(); // 不唤醒
      // 账本投影：failed + 判死原因（D4 既有语义）
      const task = getTask('T-timeout-1');
      expect(task?.status).toBe('failed');
      expect(task?.errorMessage).toContain('心跳超时');
      // 链不是 userStopped（标题分支依据）
      expect(dispatchRegistry.get('T-timeout-1')?.userStopped).toBeFalsy();

      svc.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('幂等：停止联动重复触发 → 第二次 no-op（不重复投递）', async () => {
    seedAuditRows('T-stop-3', 1);
    dispatchRegistry.register({
      taskId: 'T-stop-3',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: true,
    });
    const { runner, spies } = mkRunner();
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });

    svc.settleChainsOnAgentStop('inst-sub', { by: 'user', cause: '用户停止' });
    svc.settleChainsOnAgentStop('inst-sub', { by: 'user', cause: '用户停止' }); // 重复（链已终态）

    // 恰一条回执行（幂等），零唤醒
    expect(spies.executeTask).not.toHaveBeenCalled();
    const receipts = listMessagesBySession(sessChatId).filter(
      (r) => r.taskId === 'T-stop-3' && r.body.includes('【dispatch 回执自动送达】'),
    );
    expect(receipts).toHaveLength(1);
  });

  it('B3 逐链隔离：一条链投递抛错 → 其余链仍落定、仍投递，warn 留痕（不静默吞）', () => {
    // 两条在途链同一 sub agent。链 A 的收口抛错——真实边界：mock runner 的
    // hasActiveForSession（isLeaderBusy 端口在投递队列的判定入参求值时调用，
    // 在 ReceiptDelivery 的端口防护之外、异常原样逃到 settleChainsOnAgentStop
    // 循环）。生产 hasActiveForSession 是纯内存遍历不会抛，此桩代表判定入参
    // 求值阶段的环境性失败。13-D1a 起抛点是 steer（mock 注入通道炸）——
    // 13-D1b 的 B13 之后 steer 抛错被投递队列按「未注入」处理回落（批次不丢），
    // 不再传播到逐链隔离层，抛点换到仍会传播的 isLeaderBusy 端口（B12 用例
    // 同款），用例意图与断言强度不变。修复前：异常中断循环——链 B 完全不落定
    //（registry 停在 in_flight、无回执行），之后被 sweepDead 判死误报超时
    //（W4 同族）；修复后：链 A 记 warn 继续，链 B 照常落定 + 投递
    seedAuditRows('T-iso-a', 1);
    seedJournalRows('T-iso-a', 1);
    seedAuditRows('T-iso-b', 1);
    seedJournalRows('T-iso-b', 1);
    for (const tid of ['T-iso-a', 'T-iso-b']) {
      ledgerInsertDispatch({
        taskId: tid,
        body: `${tid} 任务正文`,
        pmAssignmentId: 'inst-pm',
        subAssignmentId: 'inst-sub',
        sessionId: sessChatId,
      });
      dispatchRegistry.register({
        taskId: tid,
        pmAssignmentId: 'inst-pm',
        subAssignmentId: 'inst-sub',
        sessionId: sessChatId,
        isFollowupRound: true,
      });
    }
    // 投递条件：周期开放（isCycleOpen）+ 队长在忙（isLeaderBusy → inject 分支）
    insertCycleAnchor(sessChatId, ['T-iso-a', 'T-iso-b']);
    const executeTask = vi.fn(async (t: { streamSessionId: string }) => ({
      streamSessionId: t.streamSessionId,
    }));
    const steer = vi.fn<(ssi: string, body: string) => boolean>().mockReturnValue(true);
    const hasActiveForSession = vi.fn((): boolean => true)
      .mockImplementationOnce(() => {
        throw new Error('忙态探测炸了'); // 仅链 A 的判定抛错——链 B 照常判忙
      });
    const runner = {
      executeTask,
      steer,
      notifyTaskReply: vi.fn(async (): Promise<void> => undefined),
      hasActiveForSession, // 队长在忙 → 投递走忙时注入
      get busy(): boolean {
        return true;
      },
    } as unknown as AgentRunner;
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });
    setAgentStopHandler((instanceId, trigger) => svc.settleChainsOnAgentStop(instanceId, trigger));
    registerLane(sessChatId, { taskId: null, streamSessionId: 'ss-lane-b3', assignmentId: 'inst-pm' });
    const warnSpy = vi.spyOn(logger, 'warn');

    svc.settleChainsOnAgentStop('inst-sub', { by: 'user', cause: '用户停止' });

    // 链 A：落定完成、回执行已落（抛错发生在落库之后的投递判定环节——行已落、
    // 只是没投递，修复环 Minor 5 补行数断言钉住）；warn 带上下文（taskId /
    // instanceId / trigger / cause / 错误）留痕——不是静默吞
    expect(dispatchRegistry.get('T-iso-a')?.status).toBe('done');
    const rowsA = listMessagesBySession(sessChatId).filter(
      (r) => r.taskId === 'T-iso-a' && r.body.includes('【dispatch 回执自动送达】'),
    );
    expect(rowsA).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('逐链处理失败'),
      expect.objectContaining({
        taskId: 'T-iso-a',
        instanceId: 'inst-sub',
        trigger: 'user',
        cause: '用户停止', // 修复环 Minor 6：warn 与成功日志同带 cause
        error: '忙态探测炸了', // 修复环 Minor 5：error 字段非空（精确到注入的错）
      }),
    );
    // 链 B：仍被落定、仍投递（修复前循环在链 A 中断——链 B 停在 in_flight、
    // 无回执行、steer 从未被调用）
    expect(dispatchRegistry.get('T-iso-b')?.status).toBe('done');
    const rowsB = listMessagesBySession(sessChatId).filter(
      (r) => r.taskId === 'T-iso-b' && r.body.includes('【dispatch 回执自动送达】'),
    );
    expect(rowsB).toHaveLength(1);
    expect(steer).toHaveBeenCalledTimes(1); // 链 B 的注入真实发生（链 A 在判定处已抛，steer 未被触达）
    // L40③（13-D1c）：链 B 的注入钉到内容上——目标是链 A 注册的车道流（:420
    // 的 ss-lane-b3），六参形态与忙时注入一致（injectKind='receipt'），正文含
    // 链 B 自己的 taskId（防「注入了链 A 的正文」这类内容张冠李戴在次数断言
    // 下漏网）
    expect(steer).toHaveBeenCalledWith(
      'ss-lane-b3',
      expect.stringContaining('T-iso-b'),
      undefined,
      'receipt',
      undefined,
      expect.objectContaining({ receipt: expect.objectContaining({ taskId: 'T-iso-b' }) }),
    );
    expect(executeTask).not.toHaveBeenCalled(); // 注入成功不叫起
  });
});

// ════════════════════════════════════════════════════════════════════════
// 挂起的止损回执（Task 9；设计 §3.3(f) / R16）：停用插件 → suspendAgentRuntime →
// 与成员级停止同一条停止联动（notifyAgentStopped → settleChainsOnAgentStop），正文换成
// 挂起变体；停止类别不新增（仍是 runtime-restarted——界面标题「被系统中止」据此拼装）
// ════════════════════════════════════════════════════════════════════════

describe('挂起的止损回执（suspendAgentRuntime → settleChainsOnAgentStop，R16）', () => {
  /** 停用插件时挂起其智能体成员的触发源（plugin/reload.ts 阶段零的原样形状） */
  const SUSPEND_TRIGGER = { by: 'system', cause: '所属插件已停用', suspended: true } as const;
  /** 挂起的暂停原因（与止损回执同源；Global Constraints 文案表，逐字） */
  const SUSPEND_REASON = 'agent 运行时已被系统停止（所属插件已停用）';
  /** 两条止损回执（Global Constraints 文案表，逐字；计数与任务 id 的插值位置同既有模板） */
  const RUNNING_BODY =
    '子 agent 运行时已被系统停止（所属插件已停用）· 已产出文件变更 3 处 · 工具调用 4 次（截至停止）。产出已落盘，插件启用后可用 dispatch_followup(T-susp-run) 续作。';
  const QUEUED_BODY =
    '子 agent 运行时已被系统停止（所属插件已停用），任务尚未开始执行。插件启用后可用 dispatch_followup(T-susp-queued) 续作。';

  /** 登记一条 sub = inst-sub 的在跑链（本文件既有用例的写法：先落账本行再注册链） */
  function registerRunningChain(taskId: string): void {
    ledgerInsertDispatch({
      taskId,
      body: `${taskId} 任务正文`,
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
    });
    dispatchRegistry.register({
      taskId,
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: true,
    });
  }

  /** 登记一条闸门排队中的链：账本行 assigned + dispatchQueue 标记、不建 run；链句柄带 queued */
  function registerQueuedChain(taskId: string): void {
    ledgerEnqueueDispatch({
      taskId,
      body: `${taskId} 任务正文`,
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      queueProviderId: null,
    });
    dispatchRegistry.register({
      taskId,
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: true,
    });
    dispatchRegistry.markQueued(taskId);
  }

  /** 该链的止损回执行（system + 回执标题前缀） */
  function receiptRows(taskId: string): Array<{ body: string; contextJson: string | null }> {
    return listMessagesBySession(sessChatId)
      .filter((r) => r.taskId === taskId && r.body.includes('【dispatch 回执自动送达】'))
      .map((r) => ({ body: String(r.body), contextJson: r.contextJson }));
  }

  /** 读成员 last_running 电平（挂起不动它的可观测面） */
  function lastRunningOf(instanceId: string): number {
    const row = getDb()
      .prepare('SELECT last_running FROM workspace_agent_members WHERE instance_id = ?')
      .get(instanceId) as { last_running: number } | undefined;
    return Number(row?.last_running ?? -1);
  }

  /** 生产接线形态：bootstrap 把 RouterService 方法绑到模块级停止处理器 */
  function bindStopHandler(): { spies: { executeTask: Mock; notifyTaskReply: Mock } } {
    const { runner, spies } = mkRunner();
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });
    setAgentStopHandler((instanceId, trigger) => svc.settleChainsOnAgentStop(instanceId, trigger));
    return { spies };
  }

  it('在跑链：正文逐字（截至停止 · 插件启用后可续作）；标题「被系统中止」、停止类别仍是 runtime-restarted；任务行 paused + 暂停原因逐字；last_running 不动', async () => {
    seedAuditRows('T-susp-run', 4);
    seedJournalRows('T-susp-run', 3);
    registerRunningChain('T-susp-run');
    const { spies } = bindStopHandler();
    expect(lastRunningOf('inst-sub')).toBe(1);

    await suspendAgentRuntime('inst-sub', SUSPEND_TRIGGER);

    // 链句柄：正文逐字（settleUserStop 注入的 body 原样进句柄）；类别不新增
    const handle = dispatchRegistry.get('T-susp-run');
    expect(handle?.body).toBe(RUNNING_BODY);
    expect(handle?.status).toBe('done');
    expect(handle?.userStopped).toBe(true);
    expect(handle?.userStopKind).toBe('runtime-restarted');

    // 回执行：挂起文案 + 标题「被系统中止」；不出现重启 / 用户停止 / 叠字
    const rows = receiptRows('T-susp-run');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body).toContain('已被系统中止');
    expect(rows[0]?.body).toContain(RUNNING_BODY);
    expect(rows[0]?.body).not.toContain('已被系统重启');
    expect(rows[0]?.body).not.toContain('用户已主动停止');
    expect(rows[0]?.body).not.toContain('已已');
    // 结构化状态仍是 cancelled（与用户止损 / 系统重启同族——context_json 口径不变）
    expect(JSON.parse(rows[0]?.contextJson ?? '{}')).toMatchObject({
      kind: 'receipt',
      taskId: 'T-susp-run',
      status: 'cancelled',
    });

    // 与暂停原因同源：任务行 paused（K7-1 既有投影，不被回执覆盖成 failed）
    expect(getTask('T-susp-run')).toMatchObject({ status: 'paused', errorMessage: SUSPEND_REASON });
    // R4：挂起不写在线意图
    expect(lastRunningOf('inst-sub')).toBe(1);
    // 直连注册无周期锚点 → 判定丢弃不唤醒；直推通道照旧退役
    expect(spies.executeTask).not.toHaveBeenCalled();
    expect(spies.notifyTaskReply).not.toHaveBeenCalled();
  });

  it('排队链：正文逐字（尚未开始执行 · 插件启用后可续作）；标题「被系统中止」；账本行 failed + 排队标记清除', async () => {
    registerQueuedChain('T-susp-queued');
    expect(dispatchRegistry.get('T-susp-queued')?.queued).toBe(true);
    const { spies } = bindStopHandler();

    await suspendAgentRuntime('inst-sub', SUSPEND_TRIGGER);

    const handle = dispatchRegistry.get('T-susp-queued');
    expect(handle?.body).toBe(QUEUED_BODY);
    expect(handle?.userStopped).toBe(true);
    expect(handle?.userStopKind).toBe('runtime-restarted');

    const rows = receiptRows('T-susp-queued');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body).toContain('已被系统中止');
    expect(rows[0]?.body).toContain(QUEUED_BODY);
    // 从未执行过——不带产出统计、不写重启 / 用户停止
    expect(rows[0]?.body).not.toContain('已产出文件变更');
    expect(rows[0]?.body).not.toContain('已被系统重启');
    expect(rows[0]?.body).not.toContain('用户已主动停止');

    // 排队行的账本终态：failed（可续派原因）+ dispatchQueue 标记清除（既有出口，原样保留）
    const task = getTask('T-susp-queued');
    expect(task?.status).toBe('failed');
    expect(task?.routingJson ?? '').not.toContain('dispatchQueue');
    expect(lastRunningOf('inst-sub')).toBe(1);
    expect(spies.executeTask).not.toHaveBeenCalled();
  });

  it('对照（既有分支逐字不变）：系统触发未标 suspended → 仍是「已被系统重启（…）」', async () => {
    registerRunningChain('T-susp-contrast');
    bindStopHandler();

    await suspendAgentRuntime('inst-sub', { by: 'system', cause: '插件重载' });

    expect(dispatchRegistry.get('T-susp-contrast')?.body).toBe(
      '子 agent 运行时已被系统重启（插件重载）· 已产出文件变更 0 处 · 工具调用 0 次（截至重启）。产出已落盘，可用 dispatch_followup(T-susp-contrast) 续作。',
    );
    expect(dispatchRegistry.get('T-susp-contrast')?.userStopKind).toBe('runtime-restarted');
    expect(getTask('T-susp-contrast')).toMatchObject({
      status: 'paused',
      errorMessage: 'agent 运行时已被系统重启（插件重载）',
    });
  });

  it('对照（挂起变体只属于系统触发）：用户触发即使带 suspended 标记，正文与类别仍是用户停止', async () => {
    registerRunningChain('T-susp-userflag');
    bindStopHandler();

    await suspendAgentRuntime('inst-sub', { by: 'user', cause: '用户停止', suspended: true });

    expect(dispatchRegistry.get('T-susp-userflag')?.body).toBe(
      '用户已主动停止子 agent 运行 · 已产出文件变更 0 处 · 工具调用 0 次（截至停止）。产出已落盘，可用 dispatch_followup(T-susp-userflag) 续作。',
    );
    expect(dispatchRegistry.get('T-susp-userflag')?.userStopKind).toBe('runtime-stopped');
    expect(receiptRows('T-susp-userflag')[0]?.body).toContain('被用户停止');
    expect(getTask('T-susp-userflag')).toMatchObject({
      status: 'paused',
      errorMessage: 'agent 运行已被用户停止',
    });
  });
});
