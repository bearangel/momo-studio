// electron/tests/agent/cycle-residency.test.ts
//
// 对话周期模型 C1 Task 4：队长常驻扩展 + 崩溃恢复回归锁（周期模型 spec §5.2）。
// 三向覆盖（brief）：
//   ① 周期 open 中队长回合结束 → releaseResident（kill 不调用）——两条消费点
//      各锁一路：task-driven 收尾（finalizeActiveTask 既有接入点）+ ephemeral
//      收尾（队长回合的生产形态——PM 周期回合即 ephemeral，谓词不接线即死代码）
//   ② 先有 open 周期再 updateCycleAnchorStatus closed → 无等待工作 → release
//      （kill 调用；不能只测无周期场景——那是 P1 既有覆盖）
//   ③ 崩溃恢复重放链：挂起期 kill 队长 runtime → 锚点行仍在库（hasOpenCycle
//      仍 true，不随 runtime 死亡丢失）→ 关库重开（模拟重启）→ 启动对账
//      （P1 机器 reconcileDispatchTasksAtBoot）收口未完链 +【任务链中断】里程碑
//      + 已完链回执在库完好 → 唤醒回合（周期仍 open）结束后队长仍常驻——续派
//      有活 runtime 依托
//   附：归属判定负向——非 leader 成员即使会话有 open 周期也不常驻（is_leader=1
//      过滤锁；无此过滤任何成员都常驻 = 判定过宽）。
//
// fixture 保真度（momo-test-rules）：真实 SQLite + 真实 repo + 真实 runner；
// mock 只落在进程边界（child IPC / electron BrowserWindow 推送）与 memory
// extraction（防跨模块读写测试库）。范式 = runtime-residency.test.ts（P1）+
// cycle-dispatch-barrier.test.ts（T2）组合。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
//（cycle-dispatch-barrier.test.ts 同款——boot 对账里程碑 pushSessionMessage 消费）
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

// extraction 最小 mock，防真实提取链跨模块读写测试库（runtime-residency 同款）
vi.mock('../../src/main/memory/extraction', () => ({
  scheduleExtraction: vi.fn(),
}));

import { AgentRunner } from '../../src/main/agent/agent-runner';
import { WarmPool } from '../../src/main/agent/warm-pool';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertTask, getTask } from '../../src/main/storage/tasks/repo';
import { startRun } from '../../src/main/task/lifecycle-runs';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import {
  insertCycleAnchor,
  hasOpenCycle,
  updateCycleAnchorStatus,
  cycleTaskIds,
} from '../../src/main/agent/cycle-state';
import { reconcileDispatchTasksAtBoot } from '../../src/main/agent/dispatch-task-ledger';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-cycle-residency-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let sessId = '';

/** seed agent 定义 + workspace 成员行（cycle-dispatch-barrier 同款） */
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

function setupDb(): void {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
  for (const inst of ['inst-pm', 'inst-other']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: 'cycle-residency' });
  // inst-pm = 本会话 leader（周期归属判定的主体）；inst-other = 普通成员（负向对照）
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-other', false);
  sessId = sess.id;
}

/**
 * 建队长的 task-driven 回合宿主任务（runtime-residency 同款：行 + run #1）。
 * assignee 刻意指向 inst-other——队长名下无 waiting_human dispatch 行，
 * 保证常驻命中只能来自周期条件（SQL 第二向），与 P1 既有判定不混淆。
 */
function seedLeaderRoundTask(title: string): string {
  const t = insertTask({
    origin: 'dispatch',
    workspaceId: 'ws',
    title,
    status: 'in_progress',
    creatorUserId: 'agent:inst-pm',
    assigneeAgentId: 'inst-other',
    executionSessionId: sessId,
    sourceSessionId: sessId,
    startedAt: Date.now(),
  });
  startRun(t.id, { trigger: 'initial', executionSessionId: sessId });
  return t.id;
}

function mkMockChild(): ChildProcess {
  return {
    pid: 34567,
    on: vi.fn(),
    off: vi.fn(),
    send: vi.fn(() => true),
    kill: vi.fn(),
    connected: true,
    exitCode: null,
  } as unknown as ChildProcess;
}

/** 取 runner 最近一次注册到 child 上的 message handler（runtime-residency 同款） */
function getLastMessageHandler(child: ChildProcess): (msg: unknown) => void {
  const onCalls = (child.on as unknown as ReturnType<typeof vi.fn>).mock.calls;
  const handler = [...onCalls].reverse().find((c) => c[0] === 'message')?.[1] as
    | ((msg: unknown) => void)
    | undefined;
  if (!handler) throw new Error('message handler 未注册');
  return handler;
}

/** 真实消息序列：end chunk 先到（落 lastFinish），task-end 随后触发收尾 */
function finishRound(child: ChildProcess, streamSessionId: string): void {
  const handler = getLastMessageHandler(child);
  handler({ type: 'end', streamSessionId, finishReason: 'stop' });
  handler({ type: 'task-end', streamSessionId });
}

/** 建一配 runner + warm pool（spawn mock 注入） */
function mkRunner(child: ChildProcess, assignmentId = 'inst-pm'): {
  runner: AgentRunner;
  pool: WarmPool;
} {
  const pool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
  void pool.warm(assignmentId);
  const runner = new AgentRunner({
    agentAssignmentId: assignmentId,
    agentUserId: `agent-${assignmentId}`,
    workspaceId: 'ws',
    warmPool: pool,
    taskEndGraceMs: 10_000,
  });
  return { runner, pool };
}

/** 已落库的系统里程碑行数（按正文前缀过滤） */
function milestoneRows(taskId: string): Array<{ body: string }> {
  return listMessagesBySession(sessId)
    .filter((m) => m.taskId === taskId && m.sender === 'system')
    .map((m) => ({ body: m.body }));
}

describe('队长常驻周期化（周期模型 spec §5.2，C1 Task 4）', () => {
  beforeEach(() => {
    setupDb();
  });
  afterEach(() => {
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('① 周期 open：ephemeral 队长回合结束 → releaseResident（kill 不调用）', async () => {
    // 队长回合的生产形态：PM 周期回合经 routeUserChat 派发即 ephemeral（taskId
    // null）——常驻谓词若只在 task-driven 收尾消费，本路径即死代码（生效性≠可见性）
    insertCycleAnchor(sessId, ['T-1']);
    expect(hasOpenCycle(sessId)).toMatchObject({ open: true, cycleNo: 1 });

    const child = mkMockChild();
    const { runner, pool } = mkRunner(child);
    await runner.executeTask({
      taskId: null,
      executionSessionId: sessId,
      body: '周期中回合',
      streamSessionId: 'ss-eph',
    });
    // 周期 open 中回合结束（ephemeral end 即回收点）
    getLastMessageHandler(child)({ type: 'end', streamSessionId: 'ss-eph', finishReason: 'stop' });

    // 常驻：不 kill，入常驻表；回合活跃表照常清理
    expect(child.kill).not.toHaveBeenCalled();
    expect(pool.residentCount()).toBe(1);
    expect(runner.activeTaskCount()).toBe(0);
  });

  it('① b 周期 open：task-driven 队长回合收尾（finalizeActiveTask 接入点）→ releaseResident', async () => {
    insertCycleAnchor(sessId, ['T-1']);
    const child = mkMockChild();
    const { runner, pool } = mkRunner(child);
    const taskId = seedLeaderRoundTask('T-round');
    await runner.executeTask({
      taskId,
      executionSessionId: sessId,
      body: 'x',
      streamSessionId: 'ss-td',
    });
    finishRound(child, 'ss-td');

    // 常驻（kill 不调用）；回合宿主任务交回即完成（收尾链路零回归）
    expect(child.kill).not.toHaveBeenCalled();
    expect(pool.residentCount()).toBe(1);
    expect(runner.activeTaskCount()).toBe(0);
    expect(getTask(taskId)!.status).toBe('completed');
  });

  it('② 先 open 后闭合（updateCycleAnchorStatus closed）且无等待工作 → release（kill）', async () => {
    // ②必须先有 open 周期再闭合（不能只测无周期场景——那是 P1 既有覆盖）
    insertCycleAnchor(sessId, ['T-1']);
    expect(hasOpenCycle(sessId).open).toBe(true);
    updateCycleAnchorStatus(sessId, 1, 'closed');
    expect(hasOpenCycle(sessId).open).toBe(false);

    const child = mkMockChild();
    const { runner, pool } = mkRunner(child);
    const taskId = seedLeaderRoundTask('T-round-closed');
    await runner.executeTask({
      taskId,
      executionSessionId: sessId,
      body: 'x',
      streamSessionId: 'ss-closed',
    });
    finishRound(child, 'ss-closed');

    // 周期已闭合且无等待工作 → 按现状销毁（宿主任务交回即完成）
    expect(getTask(taskId)!.status).toBe('completed');
    expect(child.kill).toHaveBeenCalled();
    expect(pool.residentCount()).toBe(0);
    expect(runner.activeTaskCount()).toBe(0);
  });

  it('② b 归属判定负向：非 leader 成员即使会话有 open 周期也不常驻', async () => {
    insertCycleAnchor(sessId, ['T-1']); // inst-pm 是 leader；inst-other 只是普通成员
    const child = mkMockChild();
    const { runner, pool } = mkRunner(child, 'inst-other');
    const taskId = seedLeaderRoundTask('T-round-nonleader');
    await runner.executeTask({
      taskId,
      executionSessionId: sessId,
      body: 'x',
      streamSessionId: 'ss-nonleader',
    });
    finishRound(child, 'ss-nonleader');

    // is_leader=1 过滤：普通成员回合结束照常销毁（判定不过宽）
    expect(child.kill).toHaveBeenCalled();
    expect(pool.residentCount()).toBe(0);
  });

  it('③ 崩溃恢复重放：kill 队长 runtime → 锚点在库 → 重启对账收口未完链 → 唤醒回合仍常驻', async () => {
    // --- 崩溃前：周期 open，链 A 已完（回执在库）、链 B 在途 ---
    insertCycleAnchor(sessId, ['T-A', 'T-B']);
    const tA = insertTask({
      origin: 'dispatch',
      workspaceId: 'ws',
      title: '链A（已完）',
      status: 'submitted',
      creatorUserId: 'agent:inst-pm',
      assigneeAgentId: 'inst-other',
      executionSessionId: sessId,
      sourceSessionId: sessId,
      startedAt: Date.now(),
    });
    // 链 A 回执行（子 agent 消息行，task_id=T-A——重启后队长聚合的材料）
    getDb()
      .prepare(
        `INSERT INTO messages (id, session_id, sender, event_type, body, task_id, status, created_at, updated_at)
         VALUES ('m-receipt-a', ?, 'agent-inst-other', 'm.room.message', '链A结果回执', 'T-A', 'done', ?, ?)`,
      )
      .run(sessId, Date.now(), Date.now());
    const tB = insertTask({
      origin: 'dispatch',
      workspaceId: 'ws',
      title: '链B（在途）',
      status: 'in_progress',
      creatorUserId: 'agent:inst-pm',
      assigneeAgentId: 'inst-other',
      executionSessionId: sessId,
      sourceSessionId: sessId,
      startedAt: Date.now(),
    });
    startRun(tB.id, { trigger: 'initial', executionSessionId: sessId });

    // --- 挂起期：队长 ephemeral 回合活跃中，runtime 被杀（无 end/task-end、无收尾
    //     ——SIGKILL 语义；活跃表随进程消亡，不做任何 finalize） ---
    const crashChild = mkMockChild();
    const crash = mkRunner(crashChild);
    await crash.runner.executeTask({
      taskId: null,
      executionSessionId: sessId,
      body: '挂起回合',
      streamSessionId: 'ss-crash',
    });
    crashChild.kill();
    // 模拟进程崩溃落库即断：关库（同 AP_USER_DATA_DIR 文件库持久）
    closeDb();

    // --- 重启：重开库 → 锚点行仍在，周期不丢 ---
    runMigrations();
    expect(hasOpenCycle(sessId)).toMatchObject({ open: true, cycleNo: 1 });
    expect(cycleTaskIds(sessId, 1)).toEqual(['T-A', 'T-B']);

    // --- 启动对账（P1 机器）：未完链收口 + 【任务链中断】里程碑 + 已完链原样 ---
    reconcileDispatchTasksAtBoot();
    const runB = getDb()
      .prepare('SELECT status, outcome FROM task_runs WHERE task_id = ?')
      .get(tB.id) as { status: string; outcome: string | null };
    expect(runB).toEqual({ status: 'failed', outcome: 'interrupted' });
    // 任务保持 in_progress（可续派——followup 权威复位链路承接）
    expect(getTask(tB.id)!.status).toBe('in_progress');
    const milestone = milestoneRows(tB.id).find((m) => m.body.includes('【任务链中断】'));
    expect(milestone).toBeDefined();
    // 已完链：回执在库完好 + 任务态不被对账触碰（对账只扫 in_progress）
    const receipt = listMessagesBySession(sessId).find(
      (m) => m.taskId === 'T-A' && m.body === '链A结果回执',
    );
    expect(receipt).toBeDefined();
    expect(getTask(tA.id)!.status).toBe('submitted');

    // --- 唤醒路径：重启后回合结束（用户消息/兜底 sweeper 唤醒形态，周期仍 open）
    //     → 队长仍常驻——续派（聚合已完链 +【任务链中断】续派未完链）有活 runtime 依托
    const wakeChild = mkMockChild();
    const wake = mkRunner(wakeChild);
    const wakeTask = seedLeaderRoundTask('T-wake-round');
    await wake.runner.executeTask({
      taskId: wakeTask,
      executionSessionId: sessId,
      body: 'x',
      streamSessionId: 'ss-wake',
    });
    finishRound(wakeChild, 'ss-wake');
    expect(wakeChild.kill).not.toHaveBeenCalled();
    expect(wake.pool.residentCount()).toBe(1);
    // 锚点 payload 未被回合生命周期触碰
    expect(cycleTaskIds(sessId, 1)).toEqual(['T-A', 'T-B']);
  });
});
