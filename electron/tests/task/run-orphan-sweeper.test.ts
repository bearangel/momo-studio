// electron/tests/task/run-orphan-sweeper.test.ts
//
// P2 Task 5 Failsafe 回归锁（计划 2026-11-22-dispatch-scheduling-p2 Task 5）：
//   ① run 孤儿扫描：running + dispatch + 无 pending 人工请求 + 静默超 15min →
//      interruptRunForRestart（run failed/interrupted、任务保持 in_progress 可续派）
//      + 队长会话落中断里程碑
//   ② 裁决等待超时：waiting_human + dispatch + 无 pending 人工请求 + 超 30min →
//      PM 再催【需裁决·超时提醒】+ 用户顶层里程碑兜底（双通道，同一任务同轮只催一次）
//   ③ 负面矩阵：未超时 / 有 pending 请求 / origin=user / paused 行——一律不触碰
//   ④ 真实重放锁（ba995fa8 悬挂实录）：manual_action 答复唤醒错位 → run 回
//      running 后无驱动者 → 永久 running → 15min 后（fake 时钟）被 ① 收口
// 样板照抄 boot-reconcile-interrupt.test.ts（AP_USER_DATA_DIR 临时库 + seedMembers +
// ledgerInsertDispatch 造真实 dispatch 簿记行）+ human-timeout-sweeper.test.ts（now 注入）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { getTask, insertTask, transitionTaskStatus } from '../../src/main/storage/tasks/repo';
import { getActiveRun } from '../../src/main/storage/tasks/runs-repo';
import { insertHumanRequest } from '../../src/main/storage/tasks/human-requests-repo';
import { insertMessage } from '../../src/main/storage/messages/repo';
import { insertEvent } from '../../src/main/storage/messages/events-repo';
import { ledgerInsertDispatch } from '../../src/main/agent/dispatch-task-ledger';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import {
  requestHuman,
  answerHuman,
  enterWaitingHuman,
  startRun,
} from '../../src/main/task/lifecycle-runs';
import { sweepRunOrphans } from '../../src/main/task/run-orphan-sweeper';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-run-orphan-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

function seedMembers(): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
  for (const inst of ['inst-pm', 'inst-smith']) {
    db.prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
          default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
       VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
    ).run(inst, inst, inst);
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, 'ws', ?, ?)`,
    ).run(inst, inst, `agent-${inst}`);
    }
  // requestHuman 的 human_requests.session_id FK → sessions——sess-d4 需为真实会话行
  db.prepare(
    `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, settings_json, created_at, updated_at, session_type)
     VALUES ('sess-d4', 'ws', '协作', 0, 'chat', NULL, ?, ?, NULL)`,
  ).run(Date.now(), Date.now());
}

const CHAIN = {
  taskId: 'orphan-chain-001',
  body: '写 index.html 游戏主页面',
  pmAssignmentId: 'inst-pm',
  subAssignmentId: 'inst-smith',
  sessionId: 'sess-d4',
  subStreamSessionId: 'ss-orphan-sub',
};

/** 会话内该任务的 system 里程碑行（sender='system' + task_id 归链） */
function systemMilestones(taskId: string): Array<{ body: string }> {
  return getDb()
    .prepare(`SELECT body FROM messages WHERE task_id = ? AND sender = 'system'`)
    .all(taskId) as Array<{ body: string }>;
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  seedMembers();
  __resetDispatchRegistryForTest();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  __resetDispatchRegistryForTest();
});

describe('① run 孤儿扫描：悬挂 run 被收口', () => {
  it('running + dispatch + 无 pending + 超 15min → run failed/interrupted + 任务 in_progress + 队长里程碑', () => {
    ledgerInsertDispatch(CHAIN); // in_progress + run#1 running
    expect(getActiveRun(CHAIN.taskId)!.status).toBe('running');

    const res = sweepRunOrphans(Date.now() + 16 * 60_000); // fake 时钟：静默超 15min

    expect(res.interrupted).toBe(1);
    // run 收口：failed + outcome=interrupted（可续派语义——非终态失败）
    const run = getActiveRun(CHAIN.taskId);
    expect(run, 'run 已离开活动态').toBeNull();
    const row = getDb()
      .prepare(`SELECT status, outcome, reject_reason FROM task_runs WHERE task_id = ?`)
      .get(CHAIN.taskId) as { status: string; outcome: string | null; reject_reason: string | null };
    expect(row.status).toBe('failed');
    expect(row.outcome).toBe('interrupted');
    expect(row.reject_reason).toContain('孤儿扫描');
    // 任务保持 in_progress（等队长 followup 续派——不落终态）
    expect(getTask(CHAIN.taskId)!.status).toBe('in_progress');
    // PM 会话里程碑：system 行落 sourceSessionId，正文带中断语义 + taskId
    const msgs = systemMilestones(CHAIN.taskId);
    expect(msgs.some((m) => m.body.includes('孤儿扫描') && m.body.includes(CHAIN.taskId))).toBe(true);
  });

  it('幂等：收口后二轮扫描零命中', () => {
    ledgerInsertDispatch(CHAIN);
    const t1 = Date.now() + 16 * 60_000;
    expect(sweepRunOrphans(t1).interrupted).toBe(1);
    expect(sweepRunOrphans(t1 + 60_000).interrupted).toBe(0);
    expect(getTask(CHAIN.taskId)!.status).toBe('in_progress');
  });
});

describe('③ 负面矩阵：不该收口/不该催的形态一律零触碰', () => {
  it('未超 15min 的健康 run 不收口', () => {
    ledgerInsertDispatch(CHAIN);
    const res = sweepRunOrphans(Date.now() + 5 * 60_000);
    expect(res.interrupted).toBe(0);
    expect(getActiveRun(CHAIN.taskId)!.status).toBe('running');
  });

  it('有 pending 人工请求的 run 不收口（等人语义归 HITL 链）', () => {
    ledgerInsertDispatch(CHAIN);
    requestHuman({
      sessionId: 'sess-d4',
      kind: 'question',
      title: '确认配色',
      prompt: '用暗色还是亮色？',
      taskId: CHAIN.taskId,
    });
    expect(getActiveRun(CHAIN.taskId)!.status).toBe('waiting_human');

    const res = sweepRunOrphans(Date.now() + 16 * 60_000);
    expect(res.interrupted).toBe(0);
    expect(getActiveRun(CHAIN.taskId)!.status).toBe('waiting_human');
  });

  it('origin=user 的 run 不进孤儿扫描（只治 dispatch 悬挂）', () => {
    const task = insertTask({ workspaceId: 'ws', title: '用户任务', creatorUserId: '@o' });
    startRun(task.id, { trigger: 'initial' }); // assigned → in_progress + run running
    expect(getActiveRun(task.id)!.status).toBe('running');

    const res = sweepRunOrphans(Date.now() + 16 * 60_000);
    expect(res.interrupted).toBe(0);
    expect(getActiveRun(task.id)!.status).toBe('running');
  });

  it('paused 行是用户权威态——孤儿扫描不触碰', () => {
    ledgerInsertDispatch(CHAIN);
    transitionTaskStatus(CHAIN.taskId, 'paused'); // in_progress → paused 合法边
    const res = sweepRunOrphans(Date.now() + 16 * 60_000);
    expect(res.interrupted).toBe(0);
    expect(getTask(CHAIN.taskId)!.status).toBe('paused');
    expect(getActiveRun(CHAIN.taskId)!.status).toBe('running'); // run 不被中断
  });
});

describe('② 裁决等待超时：双通道提醒 + 判重', () => {
  function seedWaitingChain(taskId: string): void {
    ledgerInsertDispatch({ ...CHAIN, taskId });
    // 生产形态（Task 2 裁决路由）：needs_input → enterWaitingHuman——不建 human_requests 行
    enterWaitingHuman(taskId);
    expect(getActiveRun(taskId)!.status).toBe('waiting_human');
  }

  it('waiting_human + 无 pending + 超 30min → PM 再催 + 用户顶层里程碑（双通道两行）', () => {
    seedWaitingChain('orphan-wait-001');

    const res = sweepRunOrphans(Date.now() + 31 * 60_000);

    expect(res.reminded).toBe(1);
    const msgs = systemMilestones('orphan-wait-001');
    // PM 再催通道
    expect(
      msgs.some((m) => m.body.includes('【需裁决·超时提醒】') && m.body.includes('orphan-wait-001')),
    ).toBe(true);
    // 用户顶层兜底通道
    expect(
      msgs.some((m) => m.body.includes('orphan-wait-001') && m.body.includes('等待队长裁决超时')),
    ).toBe(true);
    // run/任务状态不动（提醒不收口——裁决权仍在队长）
    expect(getActiveRun('orphan-wait-001')!.status).toBe('waiting_human');
    expect(getTask('orphan-wait-001')!.status).toBe('waiting_human');
  });

  it('判重：同轮二轮扫描不重复催（消息行数不增）', () => {
    seedWaitingChain('orphan-wait-002');
    const t1 = Date.now() + 31 * 60_000;
    sweepRunOrphans(t1);
    const after1 = systemMilestones('orphan-wait-002').length;

    const res = sweepRunOrphans(t1 + 60_000);
    expect(res.reminded).toBe(0);
    expect(systemMilestones('orphan-wait-002')).toHaveLength(after1);
  });

  it('未超 30min → 不催；有 pending question（旧 needs_input 路径）→ 该链豁免', () => {
    seedWaitingChain('orphan-wait-003');
    expect(sweepRunOrphans(Date.now() + 10 * 60_000).reminded).toBe(0);

    // 旧路径：needs_input 无 adjudication 载荷 → question 用户卡（有 pending 行）
    ledgerInsertDispatch({ ...CHAIN, taskId: 'orphan-wait-004' });
    enterWaitingHuman('orphan-wait-004');
    insertHumanRequest({
      sessionId: 'sess-d4',
      kind: 'question',
      title: '等待人工输入',
      taskId: 'orphan-wait-004',
      deadlineAt: null,
      timeoutPolicy: 'keep_waiting',
    });
    // +31min 扫描：wait-003（无请求）已合法超时会被催；wait-004 有 pending 必须豁免
    sweepRunOrphans(Date.now() + 31 * 60_000);
    expect(
      systemMilestones('orphan-wait-004').filter((m) => m.body.includes('【需裁决·超时提醒】')),
    ).toHaveLength(0);
    expect(getActiveRun('orphan-wait-004')!.status).toBe('waiting_human');
  });
});

describe('⑤ 活性交叉：健康长回合（silence 窗口内有新鲜 message_events）豁免', () => {
  /**
   * 长跑回合 + 子 agent 流式 chunk 落盘（生产形态：MessageEventBuffer 持续写
   * message_events，流行带 task_id 的 messages 行）。
   * insertEvent 恒 stamp 真实时钟（repo 无 createdAt 覆写入参），故活性窗口靠
   * 回拨 run started_at 制造 ≥1min 安全边际，不靠 fake 时钟前跳。
   */
  function seedLongRunWithLiveEvent(taskId: string): void {
    ledgerInsertDispatch({ ...CHAIN, taskId }); // in_progress + run#1 running（started_at=当下）
    getDb()
      .prepare(`UPDATE task_runs SET started_at = ? WHERE task_id = ?`)
      .run(Date.now() - 20 * 60_000, taskId); // 回拨 20min：run 起点早于事件流
    const msg = insertMessage({
      sessionId: CHAIN.sessionId,
      sender: `agent-${CHAIN.subStreamSessionId}`,
      eventType: 'm.room.message',
      body: '',
      streamSessionId: CHAIN.subStreamSessionId,
      taskId,
    });
    insertEvent({
      messageId: msg.id,
      seq: 0,
      eventType: 'text_delta',
      payload: { delta: '长回合仍在生成…' },
    });
  }

  it('run 静默超 15min 但 task 在窗口内有新鲜 message_events → 不收口（健康长跑）', () => {
    const taskId = 'orphan-live-001';
    seedLongRunWithLiveEvent(taskId);
    // fake 时钟 = 真实 +1min：started_at(-20min) ≤ deadline(-14min) 成立（候选），
    // 而事件 created_at（真实当下）> deadline → 活性豁免
    const res = sweepRunOrphans(Date.now() + 60_000);
    expect(res.interrupted).toBe(0);
    expect(getActiveRun(taskId)!.status).toBe('running');
    expect(getTask(taskId)!.status).toBe('in_progress');
  });

  it('事件停滞（窗口内无新鲜事件）仍收口——活性豁免不吞真孤儿', () => {
    const taskId = 'orphan-stale-002';
    seedLongRunWithLiveEvent(taskId); // 事件落在真实当下 ≈ fake now −16min → 陈旧
    const res = sweepRunOrphans(Date.now() + 16 * 60_000);
    expect(res.interrupted).toBe(1);
    expect(getActiveRun(taskId), 'run 已离开活动态').toBeNull();
    const row = getDb()
      .prepare(`SELECT status, outcome FROM task_runs WHERE task_id = ? ORDER BY run_no DESC LIMIT 1`)
      .get(taskId) as { status: string; outcome: string | null };
    expect(row.status).toBe('failed');
    expect(row.outcome).toBe('interrupted');
  });

  it('终审 I-2 心跳交叉：事件停滞但链心跳新鲜（子 agent 仍在定时上报）→ 本轮不收口；心跳随后停滞 → 照常收口', () => {
    const taskId = 'orphan-hbfresh-001';
    seedLongRunWithLiveEvent(taskId); // 事件停滞形态（同上一用例）
    // 生产形态：routeDispatch 注册链 + routeTaskReply 周期心跳。registry 单例时钟
    // 不可注入，lastHeartbeatAt 直接定型到 fake now −60s（< 3×60s 阈值 = 新鲜）
    dispatchRegistry.register({
      taskId,
      pmAssignmentId: CHAIN.pmAssignmentId,
      subAssignmentId: CHAIN.subAssignmentId,
      sessionId: CHAIN.sessionId,
      isFollowupRound: false,
    });
    const now = Date.now() + 16 * 60_000;
    const chain = dispatchRegistry.get(taskId)!;
    chain.lastHeartbeatAt = now - 60_000;

    const res = sweepRunOrphans(now);
    expect(res.interrupted).toBe(0);
    expect(getActiveRun(taskId)!.status).toBe('running');
    expect(getTask(taskId)!.status).toBe('in_progress');

    // 心跳停滞（同链 lastHeartbeatAt 距新扫描时刻超 3×60s）→ 判据双停滞成立，照常收口
    const res2 = sweepRunOrphans(now + 4 * 60_000);
    expect(res2.interrupted).toBe(1);
    const row = getDb()
      .prepare(`SELECT status, outcome FROM task_runs WHERE task_id = ? ORDER BY run_no DESC LIMIT 1`)
      .get(taskId) as { status: string; outcome: string | null };
    expect(row.status).toBe('failed');
    expect(row.outcome).toBe('interrupted');
  });
});

describe('④ 真实重放锁（ba995fa8 悬挂实录）', () => {
  it('manual_action 答复唤醒错位 → run 回 running 无驱动 → 15min 后被孤儿扫描收口', () => {
    const taskId = 'orphan-replay-001';
    ledgerInsertDispatch({ ...CHAIN, taskId });

    // 子 agent 发起 manual_action（生产链：requestHuman kind manual_action）
    const req = requestHuman({
      sessionId: 'sess-d4',
      kind: 'manual_action',
      title: '请部署预览环境',
      prompt: '需要人工执行 npm run deploy',
      taskId,
    });
    expect(getActiveRun(taskId)!.status).toBe('waiting_human');

    // 用户答复——ba995fa8 实录：唤醒被路由到队长会话而非子链 → run 回 running
    // 后无驱动者（测试环境 humanAnswerDelivery 未装配 = 「无人接」的同构形态）
    answerHuman(req.id, { decision: 'approve', text: '已部署完成' }, 'user:local');
    expect(getActiveRun(taskId)!.status).toBe('running'); // 悬挂形态成立

    // 15min 后（fake 时钟）孤儿扫描收口：run interrupted + 队长可 followup 续派
    const res = sweepRunOrphans(Date.now() + 16 * 60_000);
    expect(res.interrupted).toBe(1);
    const row = getDb()
      .prepare(`SELECT status, outcome FROM task_runs WHERE task_id = ? ORDER BY run_no DESC LIMIT 1`)
      .get(taskId) as { status: string; outcome: string | null };
    expect(row.status).toBe('failed');
    expect(row.outcome).toBe('interrupted');
    expect(getTask(taskId)!.status).toBe('in_progress');
    expect(
      systemMilestones(taskId).some((m) => m.body.includes('孤儿扫描')),
    ).toBe(true);
  });
});
