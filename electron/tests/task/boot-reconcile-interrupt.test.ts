// electron/tests/task/boot-reconcile-interrupt.test.ts
//
// 调度线性化 spec §4.4（docs/specs/2026-11-22-dispatch-scheduling-p1-design.md）：
// boot 对账三分法——重启不再批量判死。
//   in_progress            → 保持 in_progress + 活动 run 落 failed/outcome=interrupted
//                            + 队长会话落中断里程碑（提示 followup 续派）
//   waiting_human / paused → 用户权威态原样保留（答复/恢复照常走 followup）
// 样板照抄 dispatch-task-ledger.test.ts（AP_USER_DATA_DIR 临时库 + seedMembers，
// 经 ledgerInsertDispatch 造真实 dispatch 簿记行——不走手写 INSERT 旁路）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { getTask, transitionTaskStatus } from '../../src/main/storage/tasks/repo';
import { getActiveRun } from '../../src/main/storage/tasks/runs-repo';
import {
  ledgerInsertDispatch,
  ledgerSettleDispatch,
  reconcileDispatchTasksAtBoot,
  ledgerEnqueueDispatch,
} from '../../src/main/agent/dispatch-task-ledger';
import { cancelActiveRun, authoritativeReset, markSessionQueued } from '../../src/main/task/lifecycle-runs';
import { taskExecutor } from '../../src/main/task/executor';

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
    expect(run.reject_reason, 'reject_reason 逐字（调度线性化 §4.4 文案）').toBe(
      '应用重启，编排链中断（可续派）',
    );
    // 里程碑：system 消息落队长会话（sourceSessionId），正文逐字 + taskId
    const msg = getDb()
      .prepare(`SELECT session_id, sender, body FROM messages WHERE task_id = ? AND sender = 'system'`)
      .get(CHAIN.taskId) as { session_id: string; sender: string; body: string } | undefined;
    expect(msg, '中断里程碑消息应落库').toBeDefined();
    expect(msg!.session_id).toBe('sess-d4');
    expect(msg!.body).toBe(
      `【任务链中断】应用重启中断（可续派，taskId=${CHAIN.taskId}）——请队长 followup 续派`,
    );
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
// 识别必须按标记：assigned 且无 quotaRetryCount 的派发行（迁移 089 后旧版
// rejectTask 打回形态的残留等）也是合法在册形态，不能用形态识别（spec §5.6
// 用途 2）——对照行锁这一条。
describe('boot 对账：闸门排队行（dispatchQueue 标记）', () => {
  it('启动对账：带标记的排队行标 failed 并落里程碑；rejectTask 产生的无标记 assigned 行不动', async () => {
    // 排队形态：闸门入队投影（assigned + dispatchQueue 标记、无 run）
    ledgerEnqueueDispatch({ ...CHAIN, queueProviderId: 'prov-1' });
    // 对照形态：无标记的 assigned 派发行（P1 起打回形态不再产生——交回即完成后
    // run 直达 accepted 终态；迁移 089 后旧版仍可能残留该形态行）。经生产单点
    // 构造同形行：settle 落定（run 终态）+ 权威复位 assigned
    ledgerInsertDispatch({ ...CHAIN, taskId: 'boot-reject-001' });
    ledgerSettleDispatch('boot-reject-001', 'completed');
    authoritativeReset('boot-reject-001', { status: 'assigned' });
    expect(getTask('boot-reject-001')!.status).toBe('assigned');
    expect(getTask('boot-reject-001')!.routingJson).toBeNull();

    reconcileDispatchTasksAtBoot();

    // 排队行：标 failed（errorMessage 逐字）+ 清排队标记 + 队长会话里程碑（正文逐字）
    const queued = getTask(CHAIN.taskId)!;
    expect(queued.status, '重启时仍在排队的行标 failed（可续派）').toBe('failed');
    expect(queued.errorMessage).toBe('应用重启时任务仍在供应商并发队列中，未开始执行（可续派）');
    expect(
      JSON.parse(queued.routingJson ?? '{}') as Record<string, unknown>,
      '对账出口显式清除排队标记——残留会污染后续复活链（后果 A/B）',
    ).not.toHaveProperty('dispatchQueue');
    const msg = getDb()
      .prepare(`SELECT session_id, sender, body FROM messages WHERE task_id = ? AND sender = 'system'`)
      .get(CHAIN.taskId) as { session_id: string; sender: string; body: string } | undefined;
    expect(msg, '排队中断里程碑应落库').toBeDefined();
    expect(msg!.session_id).toBe('sess-d4');
    expect(msg!.body).toBe(
      `【任务链中断】应用重启时任务仍在排队，未执行（可续派，taskId=${CHAIN.taskId}）——请队长 followup 续派`,
    );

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
    expect(getTask(CHAIN.taskId)!.errorMessage).toBe(
      '应用重启时任务仍在供应商并发队列中，未开始执行（可续派）',
    );
  });

  // ── 出口清除的复活链回归锁（2026-11-29 评审 Important：标记只有入口没有出口）──
  // 缺陷条件还原：入队 → 重启对账（行 failed，标记必须在此清掉）→ 队长 followup
  // 复活（直接启动）→ 后续离队。若对账/复活不清标记，陈旧标记随行复活：
  //   后果 A：复活行撞配额 → 配额续跑排队（assigned + quotaRetryCount + 旧
  //           dispatchQueue 残留）→ executor 新谓词排除 → 「将于 HH:MM 自动续跑」
  //           通知永不兑现；
  //   后果 B：复活行被打回 → assigned + 陈旧标记 → 下次启动被对账误标 failed
  //           （「应用重启时任务仍在排队」——它从没进过闸门队列）。
  it('出口清除（后果 A）：对账清标记后复活→撞配额→续跑行只带 quotaRetryCount，executor 可拾起', async () => {
    ledgerEnqueueDispatch({ ...CHAIN, queueProviderId: 'prov-1' });
    reconcileDispatchTasksAtBoot();
    expect(getTask(CHAIN.taskId)!.status).toBe('failed');

    // 队长 followup 续派：followup 权威复位（直接启动）→ in_progress + run#1
    ledgerInsertDispatch(CHAIN);
    expect(getTask(CHAIN.taskId)!.status).toBe('in_progress');

    // 撞配额（真实 handleQuotaFailureSettle）：HTTP 429 + 配额措辞 + 未来重置时刻
    const resetAt = new Date(Date.now() + 3_600_000);
    const p = (n: number): string => String(n).padStart(2, '0');
    const resetText =
      `${resetAt.getFullYear()}-${p(resetAt.getMonth() + 1)}-${p(resetAt.getDate())} ` +
      `${p(resetAt.getHours())}:${p(resetAt.getMinutes())}:${p(resetAt.getSeconds())}`;
    ledgerSettleDispatch(
      CHAIN.taskId,
      'failed',
      `HTTP 429 已达到使用上限。您的限额将在 ${resetText} 重置。`,
    );

    const row = getTask(CHAIN.taskId)!;
    expect(row.status, '配额续跑排队：assigned + scheduled_at').toBe('assigned');
    const env = JSON.parse(row.routingJson!) as Record<string, unknown>;
    expect(env.quotaRetryCount, '配额计数标记在').toBe(1);
    expect(
      env.dispatchQueue,
      '旧排队标记已清——残留会让 executor 谓词排除本行，续跑通知永不兑现（后果 A）',
    ).toBeUndefined();
    expect(row.scheduledAt).not.toBeNull();

    // 到点（scheduled_at 推回过去）→ executor 拾起走配额续跑放行链
    getDb().prepare('UPDATE tasks SET scheduled_at = ? WHERE id = ?').run(Date.now() - 1, CHAIN.taskId);
    const kickoff = vi.fn().mockResolvedValue(undefined);
    taskExecutor.init({ sendKickoff: kickoff, getGlobalMax: () => 3 });
    await taskExecutor.admitOnce();

    expect(getTask(CHAIN.taskId)!.status, '配额续跑行被 executor 拾起').toBe('in_progress');
    expect(kickoff).toHaveBeenCalledTimes(1);
    expect(kickoff.mock.calls[0]![0].taskId).toBe(CHAIN.taskId);
  });

  it('出口清除（后果 B）：对账清标记后复活→打回形态行→ assigned 无标记，再次对账不误标 failed', async () => {
    ledgerEnqueueDispatch({ ...CHAIN, queueProviderId: 'prov-1' });
    reconcileDispatchTasksAtBoot();
    ledgerInsertDispatch(CHAIN); // followup 复活（直接启动）
    // 打回形态 P1 起不再产生（交回即完成，run 直达 accepted 终态）；夹具经生产
    // 单点构造同形行（run 终结 + 权威复位 assigned——旧版打回行的落态形状）
    cancelActiveRun(CHAIN.taskId, '构造打回形态：先终结活动 run');
    authoritativeReset(CHAIN.taskId, { status: 'assigned' });

    const row = getTask(CHAIN.taskId)!;
    expect(row.status).toBe('assigned');
    expect(getActiveRun(CHAIN.taskId), '打回形态行无活动 run').toBeNull();
    expect(
      JSON.parse(row.routingJson ?? '{}') as Record<string, unknown>,
      '打回行无陈旧排队标记',
    ).not.toHaveProperty('dispatchQueue');

    // 再次启动对账：无标记的 assigned 派发行不被误判「重启时仍在排队」
    reconcileDispatchTasksAtBoot();
    expect(getTask(CHAIN.taskId)!.status).toBe('assigned');
    expect(getTask(CHAIN.taskId)!.errorMessage).toBeNull();
  });
});
