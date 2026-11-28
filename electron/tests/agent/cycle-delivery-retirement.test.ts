// electron/tests/agent/cycle-delivery-retirement.test.ts
//
// 回执落行与投递（2026-11-26 投递队列接线后语义收口，设计 §6.3/§6.4）：
// 链落定即落回执行（D11），并经每会话投递队列投递（忙则注入、闲则叫起——
// D2 推翻「回执不唤醒」）。
//   ① 周期链兜底留痕：open 周期且链在锚点集（周期链）→ settle 后即时落一条
//      system 回执行 + 投递队列叫起（不再依赖 forcedExit 补投——补投机器
//      markPmIdle / takeNextDeliverable 已随投递队列退役）
//   ② followup 轮：open 周期内 settle → 首轮 + 追问轮各落一行（D18 按
//      「会话+taskId+轮次」去重）+ 各自投递（追问轮恒例外，D10）
//   ③ acceptance 通道整体退役：origin=dispatch 提交 → 恒零
//      【待验收】系统行、零唤醒（验收状态经任务行/泳道呈现）；无周期语境的
//      路径同样为零（acceptance-routing.test.ts ① 覆盖）。P4 清场：通道的
//      sink 装配与方法（deliverAcceptanceToPm）已删——本文件不再自养装配，
//      生产形状 = 主进程无 sink
//
// 夹具保真度（momo-test-rules）：真实 SQLite + 真实 RouterService /
// dispatchRegistry / lifecycle-runs 全链；mock 只落在 runner 进程边界
// （executeTask 结构子集）与 electron BrowserWindow（stream-relay 推送降级）
// ——acceptance-routing.test.ts 同款模式。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import { getTask } from '../../src/main/storage/tasks/repo';
import { submitRun } from '../../src/main/task/lifecycle-runs';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import {
  DISPATCH_EVENT_TYPE,
  TASK_REPLY_EVENT_TYPE,
  TASK_REPLY_ACK_EVENT_TYPE,
} from '../../src/main/agent/dispatch';
import { RouterService, type InternalEvent } from '../../src/main/agent/router-service';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-cycle-delivery-retirement-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let sessChatId = '';

function seedAgentInstance(instanceId: string): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
        default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
     VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
  ).run(instanceId, instanceId, instanceId);
  db.prepare(
    `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
     VALUES (?, 'ws', ?, ?)`,
  ).run(instanceId, instanceId, `agent-${instanceId}`);
}

/** 结构子集 mock runner：捕获 PM 唤醒派发 */
function mkMockRunner(): { runner: AgentRunner; executeTask: ReturnType<typeof vi.fn> } {
  const executeTask = vi.fn(async (t: TaskConfig): Promise<{ streamSessionId: string }> => ({
    streamSessionId: t.streamSessionId,
  }));
  const runner = { executeTask } as unknown as AgentRunner;
  return { runner, executeTask };
}

function mkEvent(type: string, content: Record<string, unknown>, sender: string): InternalEvent {
  return {
    getType: () => type,
    getContent: () => content,
    getSender: () => sender,
    getRoomId: () => sessChatId,
  };
}

/** 组装 PM + 子 agent 双 mock runner 的真实 RouterService。
 *  P4 清场：主进程 acceptance sink 装配已退役（生产形状 = 无装配）——
 *  事件链已无消费端，回执面全走落库 + 任务行呈现。 */
function mkRouter(): {
  svc: RouterService;
  pm: ReturnType<typeof mkMockRunner>;
} {
  const pm = mkMockRunner();
  const sub = mkMockRunner();
  const svc = new RouterService({
    runners: new Map([
      ['inst-pm', pm.runner],
      ['inst-sub', sub.runner],
    ]),
  });
  return { svc, pm };
}

/** 经 routeEvent 走真实 routeDispatch（register + 锚点维护 + 账本投影 + run 记账） */
async function seedDispatch(
  svc: RouterService,
  taskId: string,
  opts?: { followupRound?: boolean },
): Promise<void> {
  await svc.routeEvent(
    mkEvent(
      DISPATCH_EVENT_TYPE,
      {
        body: `任务 ${taskId}`,
        task_id: taskId,
        dispatch_from: 'inst-pm',
        dispatch_to: 'inst-sub',
        sub_stream_session_id: `ss-${taskId}`,
        ...(opts?.followupRound === true ? { followup_round: true } : {}),
      },
      'agent-inst-pm',
    ),
    'owner',
    null,
    'inst-sub',
  );
}

/** 子 agent 终态回执经真 routeTaskReply settle（registry + 账本 + submitRun 全链） */
async function settleCompleted(svc: RouterService, taskId: string, body: string): Promise<void> {
  await svc.routeEvent(
    mkEvent(
      TASK_REPLY_EVENT_TYPE,
      { task_id: taskId, status: 'completed', body, tool_calls_used: 1, reply_to: 'inst-pm' },
      'agent-inst-sub',
    ),
    'owner',
    null,
    'inst-pm',
  );
}

/** 会话锚点行 payload（唯一锚点——本文件每用例至多一条） */
function anchorBody(): { cycleNo: number; taskIds: string[]; status: string } {
  const row = getDb()
    .prepare(
      `SELECT body FROM messages
       WHERE session_id = ? AND sender = 'system' AND event_type = 'cycle_anchor'`,
    )
    .get(sessChatId) as { body: string } | undefined;
  if (!row) throw new Error('锚点行缺失——leader 首派未开窗');
  return JSON.parse(row.body) as { cycleNo: number; taskIds: string[]; status: string };
}

/** 会话内 system 回执行（排除周期簿记行 cycle_anchor） */
function systemReceiptRows(): Array<{ taskId: string | null; body: string }> {
  return listMessagesBySession(sessChatId)
    .filter((r) => r.sender === 'system' && r.eventType !== 'cycle_anchor')
    .map((r) => ({ taskId: r.taskId, body: r.body }));
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
  for (const inst of ['inst-pm', 'inst-sub']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: 'retirement' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub', false);
  sessChatId = sess.id;
  __resetDispatchRegistryForTest();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  __resetDispatchRegistryForTest();
});

describe('① persistChainReceipt 周期链兜底（Task 3 留痕回归锁）', () => {
  it('open 周期：周期链 settle 即时落一条回执行并经投递队列叫起（不再依赖 forcedExit 补投）', async () => {
    const CYCLE_CHAIN = 'T-rt-cycle';
    const { svc, pm } = mkRouter();

    // 周期链：leader 首派开窗（锚点集 = [CYCLE_CHAIN]）→ 终态 settle
    await seedDispatch(svc, CYCLE_CHAIN);
    expect(anchorBody()).toMatchObject({ cycleNo: 1, status: 'open', taskIds: [CYCLE_CHAIN] });
    await settleCompleted(svc, CYCLE_CHAIN, '周期链结论');

    // 链落定即落行（D11）+ 经投递队列叫起（mock 无 hasActiveForSession → 视为
    // 空闲 → 在途归零 → batch 叫起一次；turnKind='wake'）
    const receipts = systemReceiptRows();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.taskId).toBe(CYCLE_CHAIN);
    expect(receipts[0]!.body).toContain('周期链结论');
    expect(pm.executeTask).toHaveBeenCalledTimes(1);
    const task = pm.executeTask.mock.calls[0]![0] as TaskConfig;
    expect(task.turnKind).toBe('wake');
    expect(task.executionSessionId).toBe(sessChatId);
    // forcedExit 补投已退役：onPmIdle 不再产生第二次派发或新行
    svc.onPmIdle(sessChatId, 'inst-pm', true, Date.now());
    await new Promise((r) => setTimeout(r, 20));
    expect(systemReceiptRows()).toHaveLength(1);
    expect(pm.executeTask).toHaveBeenCalledTimes(1);
    // 周期链任务照常两段式第一段（落行面退役不动生命周期状态机）
    expect(getTask(CYCLE_CHAIN)?.status).toBe('submitted');
  });
});

describe('② followup 轮恒落行（裁决闭环的结果回传通道）', () => {
  it('open 周期内 followup 轮 settle → 首轮 + 追问轮每轮各落一行（两轮各自经投递队列叫起——追问轮恒例外，D10）', async () => {
    const CHAIN = 'T-rt-followup';
    const { svc, pm } = mkRouter();

    await seedDispatch(svc, CHAIN);
    await settleCompleted(svc, CHAIN, '首轮结论');
    // 首轮同步消费（生产 adjudication 形态：PM 同步等待 resolve → 真实 ack
    // 路径 markConsumed）——排除 B4(ii) 补投通道，聚焦 followup settle 面
    await svc.routeEvent(
      mkEvent(TASK_REPLY_ACK_EVENT_TYPE, { task_id: CHAIN }, 'agent-inst-pm'),
      'owner',
      null,
      'inst-pm',
    );
    expect(dispatchRegistry.get(CHAIN)?.delivered).toBe(true);
    // followup 重派（followup_round=true → isFollowupRound）→ 终态 settle
    await seedDispatch(svc, CHAIN, { followupRound: true });
    await settleCompleted(svc, CHAIN, '追问结论');

    // followup 轮落行（spec 2026-11-26 §6.3：按「会话+taskId+轮次」去重——
    // 每轮回执都要进对话流与历史，不再「同链只落一行」）：首轮 + followup 轮
    // 各恰一条；两轮回执各自经投递队列叫起（追问轮恒例外，D10）
    const receipts = systemReceiptRows();
    expect(receipts).toHaveLength(2);
    expect(receipts[0]!.taskId).toBe(CHAIN);
    expect(receipts[0]!.body).toContain('首轮结论');
    expect(receipts[1]!.taskId).toBe(CHAIN);
    expect(receipts[1]!.body).toContain('追问结论');
    expect(pm.executeTask).toHaveBeenCalledTimes(2);
    for (const call of pm.executeTask.mock.calls) {
      expect((call[0] as TaskConfig).turnKind).toBe('wake');
    }
    // 前提自证：周期 open 且链在锚点集（周期语境成立——恒落行不是门没生效）
    expect(anchorBody()).toMatchObject({ status: 'open' });
    expect(anchorBody().taskIds).toContain(CHAIN);
  });
});

describe('③ acceptance 通道整体退役（P4：sink 装配与方法已删）', () => {
  it('open 周期内 origin=dispatch 提交 → 零【待验收】系统行零唤醒；验收状态经任务行呈现', async () => {
    const CHAIN = 'T-rt-acceptance';
    const { svc, pm } = mkRouter();

    await seedDispatch(svc, CHAIN);
    await submitRun(CHAIN, { summary: '周期内交付' });

    // 状态机照常（submitted——验收权归队长，泳道 waiting_leader 呈现）
    expect(getTask(CHAIN)?.status).toBe('submitted');
    // 通道退役：主进程无 sink 装配（生产形状）——恒零系统行零唤醒
    await new Promise((r) => setTimeout(r, 120));
    expect(systemReceiptRows()).toHaveLength(0);
    expect(pm.executeTask).not.toHaveBeenCalled();
    expect(anchorBody()).toMatchObject({ status: 'open' }); // 前提自证：周期语境成立
  });
});
