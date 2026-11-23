// electron/tests/agent/cycle-delivery-retirement.test.ts
//
// C4 Task 1 退役锁（spec 2026-11-22 §9 机器退役清单 + §11 回归锁 9）：
// 待验收 / dispatch 回执系统行的周期语境退役——语境条件化而非删除。
//   ① deliverChainResult 退役：open 周期且链在锚点集（周期链）→ settle 后
//      forcedExit 补投零 system 回执行、零 PM 唤醒（结果经 tool_result 回注 +
//      守卫聚合，独立投递是冗余噪音）
//   ② bg 逃生口回归：open 周期内 dispatch_bg 链（不进锚点集）settle →
//      照常投递（恰一条回执行 + 恰一次唤醒）——spec §5.1「不进周期屏障，
//      结果异步送达」
//   ③ followup 轮豁免：open 周期内 followup 轮（无 tool_result 回注通道）
//      settle → 回执照常投递（恒投递语义保留——裁决闭环依赖）
//   ④ deliverAcceptanceToPm 退役：open 周期内 origin=dispatch 提交 →
//      零【待验收】系统行、零 PM 唤醒（验收经聚合轮）；无周期语境的保留
//      路由 acceptance-routing.test.ts ①（闭合锚点语境）覆盖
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
import { submitRun, setDispatchAcceptanceSink } from '../../src/main/task/lifecycle-runs';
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

/** 组装 PM + 子 agent 双 mock runner 的真实 RouterService，绑 acceptance sink（生产装配形状） */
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
  setDispatchAcceptanceSink((e) => {
    void svc.deliverAcceptanceToPm(e).catch(() => undefined);
  });
  return { svc, pm };
}

/** 经 routeEvent 走真实 routeDispatch（register + 锚点维护 + 账本投影 + run 记账） */
async function seedDispatch(
  svc: RouterService,
  taskId: string,
  opts?: { bg?: boolean; followupRound?: boolean },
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
        ...(opts?.bg === true ? { bg: true } : {}),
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
  setDispatchAcceptanceSink(null);
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  __resetDispatchRegistryForTest();
});

describe('①② deliverChainResult 周期语境退役 + bg 逃生口', () => {
  it('open 周期：周期链 settle 后 forcedExit 零回执行零唤醒；bg 链（不进锚点集）照常恰一条恰一次', async () => {
    const CYCLE_CHAIN = 'T-rt-cycle';
    const BG_CHAIN = 'T-rt-bg';
    const { svc, pm } = mkRouter();
    const roundStartedAt = Date.now();

    // 周期链：leader 首派开窗（锚点集 = [T-rt-cycle]）→ 终态 settle（无消费）
    await seedDispatch(svc, CYCLE_CHAIN);
    expect(anchorBody()).toMatchObject({ cycleNo: 1, status: 'open', taskIds: [CYCLE_CHAIN] });
    await settleCompleted(svc, CYCLE_CHAIN, '周期链结论');

    // bg 链：同会话 open 周期内后台派发——wire bg:true → 不开窗不追加
    await seedDispatch(svc, BG_CHAIN, { bg: true });
    expect(anchorBody().taskIds).toEqual([CYCLE_CHAIN]); // bg 不进锚点集
    await settleCompleted(svc, BG_CHAIN, '后台链结论');

    // forcedExit 补投（A8 窗口内双链均 settle → 双链进投递循环）
    svc.onPmIdle('inst-pm', true, roundStartedAt);

    // 周期链被退役门跳过；bg 链照常送达——恰一次唤醒且属 bg 链
    await vi.waitFor(() => expect(pm.executeTask).toHaveBeenCalledTimes(1));
    expect(pm.executeTask.mock.calls[0]?.[0] as TaskConfig).toMatchObject({
      executionSessionId: sessChatId,
    });
    const wakeBody = String((pm.executeTask.mock.calls[0]?.[0] as TaskConfig).body);
    expect(wakeBody).toContain(BG_CHAIN);
    expect(wakeBody).toContain('后台链结论');
    expect(wakeBody).toContain('【dispatch 回执自动送达】');

    // 会话 system 行：bg 链恰一条回执行；周期链零回执行（验收亦被 ④ 门跳过）
    await new Promise((r) => setTimeout(r, 120));
    const receipts = systemReceiptRows();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.taskId).toBe(BG_CHAIN);
    expect(receipts[0]!.body).toContain('【dispatch 回执自动送达】');
    // 周期链任务照常两段式第一段（退役只动投递面，不动生命周期状态机）
    expect(getTask(CYCLE_CHAIN)?.status).toBe('submitted');
    expect(getTask(BG_CHAIN)?.status).toBe('submitted');
  });
});

describe('③ followup 轮豁免（恒投递语义保留）', () => {
  it('open 周期内 followup 轮 settle → 回执照常投递（裁决闭环的结果回传通道）', async () => {
    const CHAIN = 'T-rt-followup';
    const { svc, pm } = mkRouter();

    await seedDispatch(svc, CHAIN);
    await settleCompleted(svc, CHAIN, '首轮结论');
    // 首轮同步消费（生产 adjudication 形态：PM 同步等待 resolve → 真实 ack
    // 路径 markConsumed）——排除 B4(ii) 补投通道，聚焦 followup settle 豁免面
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

    // followup 轮豁免退役门：恰一次唤醒 + 恰一条回执行
    await vi.waitFor(() => expect(pm.executeTask).toHaveBeenCalledTimes(1));
    const wakeBody = String((pm.executeTask.mock.calls[0]?.[0] as TaskConfig).body);
    expect(wakeBody).toContain('追问结论');
    const receipts = systemReceiptRows();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.taskId).toBe(CHAIN);
    expect(receipts[0]!.body).toContain('追问结论');
    // 前提自证：周期 open 且链在锚点集（豁免不是门没生效）
    expect(anchorBody()).toMatchObject({ status: 'open' });
    expect(anchorBody().taskIds).toContain(CHAIN);
  });
});

describe('④ deliverAcceptanceToPm 周期语境退役', () => {
  it('open 周期内 origin=dispatch 提交 → 零【待验收】系统行零唤醒；验收经聚合轮', async () => {
    const CHAIN = 'T-rt-acceptance';
    const { svc, pm } = mkRouter();

    await seedDispatch(svc, CHAIN);
    await submitRun(CHAIN, { summary: '周期内交付' });

    // 状态机照常（submitted——聚合轮裁决面不动）
    expect(getTask(CHAIN)?.status).toBe('submitted');
    // 投递面退役：sink 已装配（mkRouter 生产形状）但零系统行零唤醒
    await new Promise((r) => setTimeout(r, 120));
    expect(systemReceiptRows()).toHaveLength(0);
    expect(pm.executeTask).not.toHaveBeenCalled();
    expect(anchorBody()).toMatchObject({ status: 'open' }); // 前提自证：周期语境成立
  });
});
