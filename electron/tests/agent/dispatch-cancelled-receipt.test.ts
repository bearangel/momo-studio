// electron/tests/agent/dispatch-cancelled-receipt.test.ts
//
// 用户停掉的链以 cancelled 回执回到队长（Task 11）：
// 链因用户动作（停止 agent runtime / 任务级取消 / 任务级暂停 / abort 取消）落
// 终态后，队长内联等待（dispatch-wait waitForTaskReply）曾收到子 agent 中止后
// 自发的 failed (中断) 回执——队长会把用户止损误读成子 agent 失败而立刻重派。
// 本文件锁定新语义（三处 notifyTaskReply 转发统一经 toPmReceipt）：
//   1. 三种用户动作 kind（runtime-stopped / task-cancelled / task-paused）→
//      队长收到 status='cancelled' + 明确「不要重新派发」正文（verb 随 kind 细分）
//   2. userStopKind 缺省（链经 abort 取消，status='cancelled'）→ verb 落「停止」；
//      子 agent 迟到的 failed (中断) 回执同样被改写
//   3. 用户停止后子 agent 迟到的 (中断) 回执：与停止联动回执一致为 cancelled
//      （两条通知路径汇到同一语义，不重派指示一致）
//   4. 竞态：回执先于取消到达（子 agent 回 completed、链已 cancelled）→
//      以注册表为准仍发 cancelled
//   5. 正常终结的链（无用户动作）→ 原样转发子 agent 回执
//
// fixture 保真度（momo-test-rules）：真实 SQLite + 真实 RouterService /
// dispatchRegistry / dispatch-task-ledger / 真实 stopAgentRuntime / cancelTask /
// transitionTaskStatus + abortTaskExecution / 真实 routeEvent 事件路由；mock 仅
// runner（进程边界）。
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
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import {
  RouterService,
  setAgentStopHandler,
  setTaskUserActionHandler,
  type InternalEvent,
} from '../../src/main/agent/router-service';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { ledgerInsertDispatch } from '../../src/main/agent/dispatch-task-ledger';
import { TASK_REPLY_EVENT_TYPE } from '../../src/main/agent/dispatch';
import { stopAgentRuntime } from '../../src/main/agent/runtime-registry';
import { cancelTask, abortTaskExecution } from '../../src/main/task/lifecycle';
import { transitionTaskStatus } from '../../src/main/storage/tasks/repo';
import type { AgentRunner } from '../../src/main/agent/agent-runner';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-dispatch-cancelled-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let sessChatId = '';

/** PM runner mock（dispatch-user-stop-receipt 同款） */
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

/** 内部事件构造（wait-chains 同款：真实 routeEvent 入口的 event 形状） */
function mkEvent(type: string, content: Record<string, unknown>, sender: string): InternalEvent {
  return {
    getType: () => type,
    getContent: () => content,
    getSender: () => sender,
    getRoomId: () => sessChatId,
  };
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
  const sess = insertSession({ workspaceId: 'ws', title: 'cancelled-receipt' });
  sessChatId = sess.id;
  __resetDispatchRegistryForTest();
});

afterEach(() => {
  setAgentStopHandler(null); // 用例内绑定必须在收尾解绑（模块级单例跨用例共享）
  setTaskUserActionHandler(null);
  __setElectronApisForTest(null);
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('用户停掉的链以 cancelled 回执回到队长（toPmReceipt）', () => {
  it.each([
    ['runtime-stopped', '停止'],
    ['task-cancelled', '取消'],
    ['task-paused', '暂停'],
  ])('用户动作 kind=%s：队长收到 cancelled 与不重派指示', async (kind, verb) => {
    const taskId = `T-cn-${kind}`;
    ledgerInsertDispatch({
      taskId,
      body: '重构登录模块',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
    });
    dispatchRegistry.register({
      taskId,
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: true, // 内联等待形态——PM 显式在等答案
    });
    const { runner, spies } = mkRunner();
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });
    // 生产接线形态：bootstrap 把 RouterService 方法绑到模块级停止/任务动作处理器
    setAgentStopHandler((instanceId) => svc.settleChainsOnAgentStop(instanceId));
    setTaskUserActionHandler((tid, action) => svc.settleChainForTaskUserAction(tid, action));

    // 各 kind 的真实用户动作入口
    if (kind === 'runtime-stopped') {
      await stopAgentRuntime('inst-sub');
    } else if (kind === 'task-cancelled') {
      await cancelTask(taskId);
    } else {
      transitionTaskStatus(taskId, 'paused');
      abortTaskExecution(taskId);
    }

    // 链句柄确实带该 kind（verb 细分的真实依据）
    expect(dispatchRegistry.get(taskId)?.userStopKind).toBe(kind);
    // 契约字面量（momo-boundary-rules：回执文案是协议，字面断言锁死）
    expect(spies.notifyTaskReply).toHaveBeenCalledWith({
      taskId,
      status: 'cancelled',
      body: `【系统回执】该子 agent 已被用户${verb}。不要重新派发这条链，等用户指示后再处理。`,
      toolCallsUsed: 0,
    });
  });

  it('链已 abort 取消（userStopKind 缺省）：迟到的 failed (中断) 回执改写为 cancelled + 「停止」', async () => {
    const taskId = 'T-cn-abort';
    ledgerInsertDispatch({
      taskId,
      body: '中断改写用例',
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
    const { runner, spies } = mkRunner();
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });

    // abort_dispatch 的注册表侧动作（routeAbortDispatch 消费同入口）：status='cancelled'，
    // 不带 userStopped / userStopKind——toPmReceipt 的缺省 verb 分支
    dispatchRegistry.cancel(taskId);

    // 子 agent 被中止后自发的 failed (中断) 迟到回执（runtime-entry 中止路径产物）
    await svc.routeEvent(
      mkEvent(
        TASK_REPLY_EVENT_TYPE,
        { task_id: taskId, status: 'failed', body: '(中断)', reply_to: 'inst-pm' },
        'agent-inst-sub',
      ),
      'owner',
      null,
      'inst-pm',
    );

    // 转发通道退役（AL-R15）：迟到的回执经 settle 幂等忽略（链已 cancelled），
    // 队长的取消知晓由止损回执承担——cancelChain / settleUserStop 的补落与
    // 投递统一归 Task 6（届时经 deliverReceipt 落行 + 例外投递，toPmReceipt
    // 改写语义随迁）；中间态断言零转发 + registry 终态不变
    expect(spies.notifyTaskReply).not.toHaveBeenCalled();
    expect(dispatchRegistry.get(taskId)?.status).toBe('cancelled');
  });

  it('用户停止后子 agent 迟到的 failed (中断) 回执：停止联动直推保留（Task 6 前），迟到回执不再经转发通道', async () => {
    const taskId = 'T-cn-late';
    ledgerInsertDispatch({
      taskId,
      body: '迟到回执用例',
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
    const { runner, spies } = mkRunner();
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });
    setAgentStopHandler((instanceId) => svc.settleChainsOnAgentStop(instanceId));

    // 第一路：停止联动即时回执
    await stopAgentRuntime('inst-sub');
    // 第二路：子 agent 自发的 failed (中断) 迟到回执（经 routeTaskReply 转发）
    await svc.routeEvent(
      mkEvent(
        TASK_REPLY_EVENT_TYPE,
        { task_id: taskId, status: 'failed', body: '(中断)', reply_to: 'inst-pm' },
        'agent-inst-sub',
      ),
      'owner',
      null,
      'inst-pm',
    );

    // 第一路（停止联动 settleChainsOnAgentStop 直推——止损路径本任务不动，
    // Task 6 统一经投递队列）仍达队长且为 cancelled 改写；第二路（迟到回执经
    // routeTaskReply 转发）随转发通道退役——链已终态，settle 幂等忽略
    expect(spies.notifyTaskReply).toHaveBeenCalledTimes(1);
    expect(spies.notifyTaskReply.mock.calls[0]![0]).toEqual({
      taskId,
      status: 'cancelled',
      body: '【系统回执】该子 agent 已被用户停止。不要重新派发这条链，等用户指示后再处理。',
      toolCallsUsed: 0,
    });
  });

  it('回执先于取消到达：以注册表为准，仍发 cancelled', async () => {
    const taskId = 'T-cn-race';
    ledgerInsertDispatch({
      taskId,
      body: '竞态用例',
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
    const { runner, spies } = mkRunner();
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });

    // 子 agent 回 completed，而链已 cancelled（回执先于取消到达的竞态镜像）
    dispatchRegistry.cancel(taskId);
    await svc.routeEvent(
      mkEvent(
        TASK_REPLY_EVENT_TYPE,
        { task_id: taskId, status: 'completed', body: '结果正文', reply_to: 'inst-pm' },
        'agent-inst-sub',
      ),
      'owner',
      null,
      'inst-pm',
    );

    // 转发通道退役（AL-R15）：竞态回执被 settle 幂等忽略——链终态以注册表为
    // 准（cancelled）；「队长知晓取消」的回执载体归 Task 6 止损路径统一投递
    expect(spies.notifyTaskReply).not.toHaveBeenCalled();
    expect(dispatchRegistry.get(taskId)?.status).toBe('cancelled');
  });

  it('正常终结的链：原样转发', async () => {
    const taskId = 'T-cn-ok';
    ledgerInsertDispatch({
      taskId,
      body: '正常终结用例',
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
    const { runner, spies } = mkRunner();
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });

    // 无用户动作：子 agent 正常 completed 回执（含遥测字段透传）
    await svc.routeEvent(
      mkEvent(
        TASK_REPLY_EVENT_TYPE,
        { task_id: taskId, status: 'completed', body: '结果正文', tool_calls_used: 3, reply_to: 'inst-pm' },
        'agent-inst-sub',
      ),
      'owner',
      null,
      'inst-pm',
    );

    // 转发通道退役（AL-R15）：正常终结的回执经投递队列（该用例直接 registry
    // register、无周期锚点 → 投递判定丢弃，只落行）；无用户动作 → 无改写，
    // 回执行正文含原文与 toolCallsUsed 透传（遥测不丢）
    expect(spies.notifyTaskReply).not.toHaveBeenCalled();
    // 链正常终结：done，无用户停止标记
    expect(dispatchRegistry.get(taskId)?.status).toBe('done');
    expect(dispatchRegistry.get(taskId)?.userStopped).toBeFalsy();
    const rows = listMessagesBySession(sessChatId).filter((r) => r.taskId === taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body).toContain('结果正文');
    expect(rows[0]!.body).toContain('工具调用 3 次');
  });
});
