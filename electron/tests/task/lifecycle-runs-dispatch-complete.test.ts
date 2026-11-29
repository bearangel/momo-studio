// electron/tests/task/lifecycle-runs-dispatch-complete.test.ts
//
// completeDispatchChain 派发链落定契约锁（spec 2026-11-29-dispatch-chain-off-task-board
// §5.2、D1、§3 反目标：「交回即完成」——提交与自动验收同事务走完，「待验收」对
// 任何观察者（runChanged / 插件事件流）不可见，真实 DB 无 mock）：
//   1) 全链落定：run running→submitted→accepted + 任务行 in_progress→submitted→completed
//      （submittedAt/acceptedAt/completedAt 时间戳、交付摘要、outcome=agent_submitted 落账）
//   2) 只发最终事件：runChanged 仅 accepted（taskId/runId 逐字段）；不建 human_requests 行
//   3) 中间态不发插件事件：事件流只有 completed 两步（taskStatusChanged + taskCompleted），
//      无任何 status==='submitted' 的插件事件（repo.transitionTaskStatus emitPluginEvents 开关）
//   4) 不调 emitRemoteIntervene：远程干预桥零事件
//   5) 不调 spawnNextInstanceIfRecurring：循环链落定后续期不触发（不插子实例、不归档）
//   6) 重复落定：第二次抛「无活动 run」，行不变（交付载荷不被覆盖）
//   7) 非 dispatch origin → 「不是派发链」人话拒，零写入
//   8) paused（经生产入口 pauseForTask）→ 「已暂停」人话拒，零副作用
//   9) 无活动 run → 「无活动 run」人话拒
//   10) run 已 submitted（不变量违例形态，仅测试直写）→ 「不应停在待验收」人话拒
//   11) run waiting_human（正常等人态）→ 逐字文案「正在等待人工答复，不能落定」
//   12) 任务行与 run 不一致（任务行 waiting_human、run running）→ 逐字文案「状态为 waiting_human」
//   13) 任务不存在 → 逐字文案「任务 nope 不存在」
//   14) 有未决非验收请求（绑 run 的 question）→ 「未决人工请求」人话拒
//   15) 只绑 task 的未决请求（tool_gate 无 runId、run 仍 running）→ 「未决人工请求」人话拒
//       （按任务计数闸——插件 humanGate.create 落行形态）
//   16) 事务原子性：completed 步被 SQLite 触发器 RAISE(ABORT) 中止 → 全量回滚，
//       runChanged / remoteIntervene 两通道零事件
//   17) rebindPendingRequests: true（整分支评审 F-R2）：未决请求在落定的同一事务里
//       改绑会话级（task_id / run_id 置 NULL、仍 pending、session_id 不变）——绑 run
//       的 question 与只绑 task 的 tool_gate 两种落行形态都改；已答复的历史行不动；
//       缺省（false）时第 14 / 15 条的前置拒绝照旧
//   18) 改绑与落定同事务：completed 步被触发器中止 → 改绑一并回滚，请求仍绑在任务上
//   19) rebindPendingRequests: true 但任务上没有未决请求（空输入）→ 照常完成，不抛
// 隔离：沿 lifecycle-runs-submit.test.ts 形态——每 case 独立 tmp 目录 + closeDb。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertTask, getTask, transitionTaskStatus, listTasks } from '../../src/main/storage/tasks/repo';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { getActiveRun, listRuns, updateRun } from '../../src/main/storage/tasks/runs-repo';
import {
  insertHumanRequest,
  listByTask,
  getHumanRequest,
  tryAnswer,
} from '../../src/main/storage/tasks/human-requests-repo';
import { wirePluginEventSources } from '../../src/main/plugin/event-sources';
import { getPluginBus } from '../../src/main/plugin/bus-instance';
import {
  startRun,
  pauseForTask,
  completeDispatchChain,
  setTaskRunChangedSink,
  setRemoteInterveneSink,
  type TaskRunChangedEvent,
} from '../../src/main/task/lifecycle-runs';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-lifecycle-runs-dispatch-complete-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/** 链的执行会话（种子行挂它，与提交链测试同形） */
let execSessionId = '';

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
    .run('ws1', 'Test', '/tmp', '@owner:home');
  execSessionId = insertSession({ workspaceId: 'ws1', title: '执行', kind: 'chat' }).id;
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 种一条执行中的派发链（origin='dispatch' + 活动 running run 的生产合法形态） */
function seedRunningChain(extra: Record<string, unknown> = {}): string {
  const id = insertTask({
    workspaceId: 'ws1', title: '链', creatorUserId: 'agent:lead', assigneeAgentId: 'inst-sub',
    status: 'in_progress', origin: 'dispatch', executionSessionId: execSessionId, autoAccept: true,
    ...extra,
  }).id;
  startRun(id, { trigger: 'initial', executionSessionId: execSessionId });
  return id;
}

/** run 下未决非验收请求（question）——落定闸的对象 */
function seedPendingQuestion(taskId: string, runId: string): string {
  return insertHumanRequest({
    sessionId: execSessionId,
    kind: 'question',
    title: '需要人工输入',
    taskId,
    runId,
  }).id;
}

describe('completeDispatchChain 派发链落定', () => {
  it('派发链落定：任务行 completed、run accepted、时间戳与摘要落账', () => {
    const taskId = seedRunningChain();
    completeDispatchChain(taskId, { summary: '评审完成' });
    const task = getTask(taskId)!;
    expect(task.status).toBe('completed');
    expect([task.submittedAt, task.acceptedAt, task.completedAt]).toEqual([expect.any(Number), expect.any(Number), expect.any(Number)]);
    expect(getActiveRun(taskId)).toBeNull();
    const run = listRuns(taskId).at(-1)!;
    expect(run.status).toBe('accepted');
    expect(run.endedAt).toBeTypeOf('number');
    expect(JSON.parse(run.deliverableJson!)).toEqual({ summary: '评审完成', files: [], artifacts: [] });
    expect(run.outcome).toBe('agent_submitted');
  });

  it('只发最终事件：runChanged 仅 accepted（taskId/runId 逐字段）；不建人工请求', () => {
    const taskId = seedRunningChain();
    const seen: TaskRunChangedEvent[] = [];
    setTaskRunChangedSink((e) => { seen.push(e); });
    try { completeDispatchChain(taskId, { summary: 'x' }); } finally { setTaskRunChangedSink(null); }
    const run = listRuns(taskId).at(-1)!;
    expect(seen).toEqual([{ taskId, runId: run.id, status: 'accepted' }]);
    expect(listByTask(taskId)).toEqual([]);
  });

  it('中间态不发插件事件：事件流只有 completed 两步，无任何 submitted', () => {
    const taskId = seedRunningChain();
    const seen: Array<{ event: string; payload: unknown }> = [];
    wirePluginEventSources(getPluginBus(), (event, payload) => { seen.push({ event, payload }); });
    try { completeDispatchChain(taskId, { summary: 'x' }); } finally {
      // 恢复缺省接线（no-op emit），收集器不漏到别的用例
      wirePluginEventSources(getPluginBus(), () => undefined);
    }
    const statuses = seen.flatMap((e) => {
      const p = e.payload as { status?: unknown } | null;
      return typeof p?.status === 'string' ? [p.status] : [];
    });
    expect(statuses).not.toContain('submitted');
    expect(seen).toEqual([
      { event: 'taskStatusChanged', payload: { id: taskId, status: 'completed' } },
      { event: 'taskCompleted', payload: { id: taskId, status: 'completed' } },
    ]);
  });

  it('不调 emitRemoteIntervene：远程干预桥零事件', () => {
    const taskId = seedRunningChain();
    const seen: unknown[] = [];
    setRemoteInterveneSink((e) => { seen.push(e); });
    try { completeDispatchChain(taskId, { summary: 'x' }); } finally { setRemoteInterveneSink(null); }
    expect(seen).toEqual([]);
  });

  it('不调 spawnNextInstanceIfRecurring：循环链落定后续期不触发（不插子实例、不归档）', () => {
    const taskId = seedRunningChain({ recurrenceRule: 'daily@09:00' });
    completeDispatchChain(taskId, { summary: 'x' });
    // 续期若发生：插新实例 + 归档旧行（recurrence.ts）——两处都不许出现
    const all = listTasks({ workspaceId: 'ws1', archived: 'all' });
    expect(all).toHaveLength(1);
    expect(all[0]!.id).toBe(taskId);
    expect(all[0]!.archivedAt).toBeNull();
  });

  it('重复落定：第二次抛「无活动 run」，行不变', () => {
    const taskId = seedRunningChain();
    completeDispatchChain(taskId, { summary: 'x' });
    expect(() => completeDispatchChain(taskId, { summary: 'y' })).toThrow(/无活动 run/);
    expect(getTask(taskId)!.status).toBe('completed');
    // 行不变：首次交付载荷不被第二次调用覆盖
    expect(JSON.parse(listRuns(taskId).at(-1)!.deliverableJson!)).toEqual({
      summary: 'x', files: [], artifacts: [],
    });
  });

  it('前置拒绝：非派发来源 → 抛「不是派发链」，零写入', () => {
    const taskId = seedRunningChain({ origin: 'user' });
    expect(() => completeDispatchChain(taskId, { summary: 'x' })).toThrow(/不是派发链/);
    expect(getTask(taskId)!.status).toBe('in_progress');
    expect(getActiveRun(taskId)!.status).toBe('running');
    expect(getActiveRun(taskId)!.deliverableJson).toBeNull();
  });

  it('前置拒绝：已暂停（生产入口 pauseForTask）→ 抛「已暂停」，零副作用', () => {
    const taskId = seedRunningChain();
    pauseForTask(taskId);
    expect(() => completeDispatchChain(taskId, { summary: 'x' })).toThrow(/已暂停/);
    // pauseForTask 只动任务态不动 run——零副作用断言
    expect(getTask(taskId)!.status).toBe('paused');
    expect(getActiveRun(taskId)!.status).toBe('running');
    expect(getActiveRun(taskId)!.deliverableJson).toBeNull();
  });

  it('前置拒绝：无活动 run → 抛「无活动 run」', () => {
    // 只 insertTask（不 startRun）：执行中形态但无 run
    const taskId = insertTask({
      workspaceId: 'ws1', title: '链', creatorUserId: 'agent:lead', assigneeAgentId: 'inst-sub',
      status: 'in_progress', origin: 'dispatch', executionSessionId: execSessionId, autoAccept: true,
    }).id;
    expect(() => completeDispatchChain(taskId, { summary: 'x' })).toThrow(/无活动 run/);
    expect(getTask(taskId)!.status).toBe('in_progress');
    expect(listRuns(taskId)).toHaveLength(0);
  });

  it('前置拒绝：run 已 submitted → 抛「不应停在待验收」（不变量违例形态）', () => {
    const taskId = seedRunningChain();
    updateRun(getActiveRun(taskId)!.id, { status: 'submitted' });   // 仅测试直写，造不变量违例形态
    transitionTaskStatus(taskId, 'submitted');
    expect(() => completeDispatchChain(taskId, { summary: 'x' })).toThrow(/不应停在待验收/);
    // 零副作用：违例形态原样保留
    expect(getTask(taskId)!.status).toBe('submitted');
    expect(getActiveRun(taskId)!.status).toBe('submitted');
    expect(getActiveRun(taskId)!.deliverableJson).toBeNull();
  });

  it('前置拒绝：run 等待人工答复（waiting_human，正常等人态）→ 逐字文案', () => {
    const taskId = seedRunningChain();
    // 正常等人形态：run + 任务行都 waiting_human（enterWaitingHuman 语义，测试直写造形态）
    updateRun(getActiveRun(taskId)!.id, { status: 'waiting_human' });
    transitionTaskStatus(taskId, 'waiting_human');
    expect(() => completeDispatchChain(taskId, { summary: 'x' })).toThrow(
      `任务 ${taskId} 的 run 正在等待人工答复，不能落定`,
    );
    expect(getActiveRun(taskId)!.deliverableJson).toBeNull();
  });

  it('前置拒绝：任务行与 run 不一致（任务行 waiting_human、run running）→ 逐字文案', () => {
    const taskId = seedRunningChain();
    transitionTaskStatus(taskId, 'waiting_human'); // 只动任务行——run 仍 running
    expect(() => completeDispatchChain(taskId, { summary: 'x' })).toThrow(
      `任务 ${taskId} 状态为 waiting_human，派发链只能从执行中落定`,
    );
    expect(getActiveRun(taskId)!.status).toBe('running');
  });

  it('前置拒绝：任务不存在 → 逐字文案', () => {
    expect(() => completeDispatchChain('nope', { summary: 'x' })).toThrow('任务 nope 不存在');
  });

  it('前置拒绝：有未决人工请求（绑 run 的 question）→ 抛「未决人工请求」，零副作用', () => {
    const taskId = seedRunningChain();
    seedPendingQuestion(taskId, getActiveRun(taskId)!.id);
    expect(() => completeDispatchChain(taskId, { summary: 'x' })).toThrow(/未决人工请求/);
    expect(getTask(taskId)!.status).toBe('in_progress');
    expect(getActiveRun(taskId)!.status).toBe('running');
    expect(getActiveRun(taskId)!.deliverableJson).toBeNull();
  });

  it('前置拒绝：只绑 task 的未决请求（tool_gate 无 runId、run 仍 running）→ 抛「未决人工请求」', () => {
    const taskId = seedRunningChain();
    // 插件 humanGate.create 落行形态：tool_gate 带 taskId、无 runId、不
    // enterWaitingHuman——run 仍 running、任务行仍 in_progress，按任务计数才能闸住
    insertHumanRequest({
      sessionId: execSessionId,
      kind: 'tool_gate',
      title: '写目录授权',
      taskId,
      runId: null,
    });
    expect(() => completeDispatchChain(taskId, { summary: 'x' })).toThrow(/未决人工请求/);
    expect(getTask(taskId)!.status).toBe('in_progress');
    expect(getActiveRun(taskId)!.status).toBe('running');
    expect(getActiveRun(taskId)!.deliverableJson).toBeNull();
    expect(listByTask(taskId)).toHaveLength(1); // 请求行原样保留
  });

  it('事务原子性：completed 步被触发器 RAISE(ABORT) 中止 → 全量回滚，两通道零事件', () => {
    const taskId = seedRunningChain();
    const runChanged: TaskRunChangedEvent[] = [];
    const remote: unknown[] = [];
    setTaskRunChangedSink((e) => { runChanged.push(e); });
    setRemoteInterveneSink((e) => { remote.push(e); });
    // 临时触发器逼事务中途失败：任务行 UPDATE 到 completed 即中止（finally 必删）
    getDb().exec(`
      CREATE TRIGGER block_dispatch_complete
      BEFORE UPDATE OF status ON tasks
      WHEN NEW.status = 'completed'
      BEGIN
        SELECT RAISE(ABORT, '原子性锁：completed 更新被触发器中止');
      END
    `);
    try {
      expect(() => completeDispatchChain(taskId, { summary: 'x' })).toThrow(/原子性锁/);
    } finally {
      getDb().exec('DROP TRIGGER IF EXISTS block_dispatch_complete');
      setTaskRunChangedSink(null);
      setRemoteInterveneSink(null);
    }
    // 全量回滚：run 仍 running（无交付落账）、任务行仍 in_progress、三个时间戳均未落
    expect(getActiveRun(taskId)!.status).toBe('running');
    expect(getActiveRun(taskId)!.deliverableJson).toBeNull();
    const task = getTask(taskId)!;
    expect(task.status).toBe('in_progress');
    expect([task.submittedAt, task.acceptedAt, task.completedAt]).toEqual([null, null, null]);
    // 两通道零事件：runChanged 在事务提交后才发（未到）；远程干预桥从不发
    expect(runChanged).toEqual([]);
    expect(remote).toEqual([]);
  });

  // ── 未决请求改绑会话级（整分支评审 F-R2，取代 T2-R3 的「转等待」）──
  it('rebindPendingRequests: true → 未决请求同事务改绑会话级后完成（question 绑 run + tool_gate 只绑 task）', () => {
    const taskId = seedRunningChain();
    const runId = getActiveRun(taskId)!.id;
    const questionId = seedPendingQuestion(taskId, runId); // 绑 run 的提问卡
    const gateId = insertHumanRequest({
      // 插件 humanGate.create 落行形态：tool_gate 带 taskId、无 runId
      sessionId: execSessionId,
      kind: 'tool_gate',
      title: '写目录授权',
      taskId,
      runId: null,
    }).id;
    // 对照行：已答复的提问（历史归属不该被改写）
    const answeredId = seedPendingQuestion(taskId, runId);
    expect(tryAnswer(answeredId, JSON.stringify({ text: '已答' }), 'user:local').ok).toBe(true);

    completeDispatchChain(taskId, { summary: 'x', rebindPendingRequests: true });

    // 链照常完成（不被未决请求拦住）
    expect(getTask(taskId)!.status).toBe('completed');
    expect(getActiveRun(taskId)).toBeNull();
    expect(listRuns(taskId).at(-1)!.status).toBe('accepted');
    // 两张未决卡改绑会话级：task_id / run_id 置空、仍 pending、会话不变
    for (const id of [questionId, gateId]) {
      const r = getHumanRequest(id)!;
      expect([r.taskId, r.runId, r.status, r.sessionId], `请求 ${id}`).toEqual([
        null,
        null,
        'pending',
        execSessionId,
      ]);
    }
    // 任务上不再挂着任何未决请求；已答复的历史行保持原绑定
    expect(listByTask(taskId).map((r) => r.id)).toEqual([answeredId]);
    expect(getHumanRequest(answeredId)!.taskId).toBe(taskId);
  });

  it('改绑与落定同事务：completed 步被触发器 RAISE(ABORT) 中止 → 改绑一并回滚，请求仍绑在任务上', () => {
    const taskId = seedRunningChain();
    const runId = getActiveRun(taskId)!.id;
    const reqId = seedPendingQuestion(taskId, runId);
    // 临时触发器逼事务中途失败（与第 16 条同款；finally 必删）
    getDb().exec(`
      CREATE TRIGGER block_dispatch_complete
      BEFORE UPDATE OF status ON tasks
      WHEN NEW.status = 'completed'
      BEGIN
        SELECT RAISE(ABORT, '原子性锁：completed 更新被触发器中止');
      END
    `);
    try {
      expect(() =>
        completeDispatchChain(taskId, { summary: 'x', rebindPendingRequests: true }),
      ).toThrow(/原子性锁/);
    } finally {
      getDb().exec('DROP TRIGGER IF EXISTS block_dispatch_complete');
    }
    // 改绑随落定一起回滚：请求仍绑在任务与 run 上、仍 pending；链未落定
    const req = getHumanRequest(reqId)!;
    expect([req.taskId, req.runId, req.status]).toEqual([taskId, runId, 'pending']);
    expect(getTask(taskId)!.status).toBe('in_progress');
    expect(getActiveRun(taskId)!.status).toBe('running');
  });

  it('rebindPendingRequests: true 但任务上没有未决请求（空输入）→ 照常完成，不抛', () => {
    const taskId = seedRunningChain();
    expect(() =>
      completeDispatchChain(taskId, { summary: 'x', rebindPendingRequests: true }),
    ).not.toThrow();
    expect(getTask(taskId)!.status).toBe('completed');
    expect(getActiveRun(taskId)).toBeNull();
    expect(listByTask(taskId)).toEqual([]);
  });
});
