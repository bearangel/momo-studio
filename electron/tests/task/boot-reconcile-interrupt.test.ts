// electron/tests/task/boot-reconcile-interrupt.test.ts
//
// 调度线性化 spec §4.4（docs/specs/2026-11-22-dispatch-scheduling-p1-design.md）：
// boot 对账三分法——重启不再批量判死。
//   in_progress            → 保持 in_progress + 活动 run 落 failed/outcome=interrupted
//                            + 队长会话落中断里程碑（提示 followup 续派）
//   waiting_human / paused → 用户权威态原样保留（答复/恢复照常走 followup）
// 样板照抄 dispatch-task-ledger.test.ts（AP_USER_DATA_DIR 临时库 + seedMembers，
// 经 ledgerInsertDispatch 造真实 dispatch 簿记行——不走手写 INSERT 旁路）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { getTask, transitionTaskStatus } from '../../src/main/storage/tasks/repo';
import {
  ledgerInsertDispatch,
  ledgerSettleDispatch,
  reconcileDispatchTasksAtBoot,
  ledgerEnqueueDispatch,
} from '../../src/main/agent/dispatch-task-ledger';
import { rejectTask, markSessionQueued } from '../../src/main/task/lifecycle-runs';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-boot-reconcile-${Date.now()}-${Math.random().toString(36).slice(2)}`,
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
  taskId: 'boot-chain-001',
  body: '写 index.html 游戏主页面',
  pmAssignmentId: 'inst-pm',
  subAssignmentId: 'inst-smith',
  sessionId: 'sess-d4',
  subStreamSessionId: 'ss-boot-sub',
};

/** 任务域四表快照（tasks/task_runs/messages/human_requests）——「完全不动」断言用 */
function snapshotTaskDomain(taskId: string): string {
  const db = getDb();
  return JSON.stringify({
    task: db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId),
    runs: db.prepare('SELECT * FROM task_runs WHERE task_id = ? ORDER BY run_no').all(taskId),
    messages: db.prepare('SELECT * FROM messages WHERE task_id = ? ORDER BY created_at, id').all(taskId),
    humanRequests: db
      .prepare('SELECT * FROM human_requests WHERE task_id = ? ORDER BY created_at, id')
      .all(taskId),
  });
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  seedMembers();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('boot 对账新语义（spec §4.4 三分法）', () => {
  it('in_progress dispatch 行：保持 in_progress + run failed/interrupted + 队长会话里程碑', () => {
    ledgerInsertDispatch(CHAIN); // in_progress + run#1 running + sourceSessionId=sess-d4
    expect(getTask(CHAIN.taskId)!.status).toBe('in_progress');

    reconcileDispatchTasksAtBoot();

    // 任务不落终态——等队长 followup 续派（ledgerInsertDispatch 复位链承接）
    expect(getTask(CHAIN.taskId)!.status).toBe('in_progress');
    const run = getDb()
      .prepare('SELECT status, outcome, reject_reason FROM task_runs WHERE task_id = ? ORDER BY run_no DESC LIMIT 1')
      .get(CHAIN.taskId) as { status: string; outcome: string | null; reject_reason: string | null };
    expect(run.status).toBe('failed');
    expect(run.outcome).toBe('interrupted');
    expect(run.reject_reason).toContain('应用重启');
    // 里程碑：system 消息落队长会话（sourceSessionId），正文含中断语义 + taskId
    const msg = getDb()
      .prepare(`SELECT session_id, sender, body FROM messages WHERE task_id = ? AND sender = 'system'`)
      .get(CHAIN.taskId) as { session_id: string; sender: string; body: string } | undefined;
    expect(msg, '中断里程碑消息应落库').toBeDefined();
    expect(msg!.session_id).toBe('sess-d4');
    expect(msg!.body).toContain('中断');
    expect(msg!.body).toContain(CHAIN.taskId);
  });

  it('waiting_human dispatch 行：完全不动（无 run 改写、无消息、未决请求保留）', () => {
    ledgerInsertDispatch({ ...CHAIN, taskId: 'boot-wait-001' });
    ledgerSettleDispatch('boot-wait-001', 'needs_input', '需要确认素材'); // → waiting_human + question 请求
    expect(getTask('boot-wait-001')!.status).toBe('waiting_human');

    const before = snapshotTaskDomain('boot-wait-001');
    reconcileDispatchTasksAtBoot();

    expect(getTask('boot-wait-001')!.status).toBe('waiting_human');
    expect(snapshotTaskDomain('boot-wait-001'), '对账不得触碰用户权威态行（含 run/消息/未决请求）').toBe(before);
  });

  it('paused dispatch 行：保持 paused 不动（run/消息零改写）', () => {
    ledgerInsertDispatch({ ...CHAIN, taskId: 'boot-pause-001' });
    transitionTaskStatus('boot-pause-001', 'paused'); // in_progress → paused 合法边（用户权威态）

    const before = snapshotTaskDomain('boot-pause-001');
    reconcileDispatchTasksAtBoot();

    expect(getTask('boot-pause-001')!.status).toBe('paused');
    expect(snapshotTaskDomain('boot-pause-001')).toBe(before);
  });

  it('空库幂等：无 dispatch in_progress 行时安静返回不抛错', () => {
    expect(() => reconcileDispatchTasksAtBoot()).not.toThrow();
  });
});

// ── 供应商并发闸门排队行的启动对账（spec 2026-11-28-dispatch-provider-concurrency
// §5.6）：链表纯内存，重启必空——仍带 dispatchQueue 标记的行说明它在排队、从未执行
// 过，标 failed + 里程碑提示队长 followup 续派（与「重启中断可续派」同口径，不自动续排）。
// 识别必须按标记：rejectTask 打回后的派发行也是「assigned 且无 quotaRetryCount」的
// 形态，不能用形态识别（spec §5.6 用途 2）——对照行锁这一条。
describe('boot 对账：闸门排队行（dispatchQueue 标记）', () => {
  it('启动对账：带标记的排队行标 failed 并落里程碑；rejectTask 产生的无标记 assigned 行不动', async () => {
    // 排队形态：闸门入队投影（assigned + dispatchQueue 标记、无 run）
    ledgerEnqueueDispatch({ ...CHAIN, queueProviderId: 'prov-1' });
    // 对照形态：提交后被打回的派发行（assigned、routing_json 为 NULL、无标记）
    ledgerInsertDispatch({ ...CHAIN, taskId: 'boot-reject-001' });
    ledgerSettleDispatch('boot-reject-001', 'completed');
    await rejectTask('boot-reject-001', '打回返工');
    expect(getTask('boot-reject-001')!.status).toBe('assigned');
    expect(getTask('boot-reject-001')!.routingJson).toBeNull();

    reconcileDispatchTasksAtBoot();

    // 排队行：标 failed + 队长会话里程碑
    const queued = getTask(CHAIN.taskId)!;
    expect(queued.status, '重启时仍在排队的行标 failed（可续派）').toBe('failed');
    expect(queued.errorMessage).toContain('供应商并发队列');
    const msg = getDb()
      .prepare(`SELECT session_id, sender, body FROM messages WHERE task_id = ? AND sender = 'system'`)
      .get(CHAIN.taskId) as { session_id: string; sender: string; body: string } | undefined;
    expect(msg, '排队中断里程碑应落库').toBeDefined();
    expect(msg!.session_id).toBe('sess-d4');
    expect(msg!.body).toContain('仍在排队');
    expect(msg!.body).toContain(CHAIN.taskId);

    // 对照行：无标记的 assigned 派发行不被对账波及（等队长 followup）
    expect(getTask('boot-reject-001')!.status).toBe('assigned');
    expect(getTask('boot-reject-001')!.errorMessage).toBeNull();
  });

  it('session_queued 形态的排队行同样标 failed（对账选 assigned / session_queued 两个排队态）', () => {
    ledgerEnqueueDispatch({ ...CHAIN, queueProviderId: 'prov-1' });
    markSessionQueued(CHAIN.taskId); // executor 车道排队投影（assigned → session_queued 合法边）
    expect(getTask(CHAIN.taskId)!.status).toBe('session_queued');

    reconcileDispatchTasksAtBoot();

    expect(getTask(CHAIN.taskId)!.status).toBe('failed');
    expect(getTask(CHAIN.taskId)!.errorMessage).toContain('供应商并发队列');
  });
});
