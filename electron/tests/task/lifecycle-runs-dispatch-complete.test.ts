// electron/tests/task/lifecycle-runs-dispatch-complete.test.ts
//
// completeDispatchChain 派发链落定契约锁（spec 2026-11-29-dispatch-chain-off-task-board
// §5.2、D1：「交回即完成」——提交与自动验收同事务走完，只发最终事件，真实 DB 无 mock）：
//   1) 全链落定：run running→submitted→accepted + 任务行 in_progress→submitted→completed
//      （submittedAt/acceptedAt/completedAt 时间戳、交付摘要、outcome=agent_submitted 落账）
//   2) 只发最终事件：runChanged 仅 accepted；不建 human_requests 行
//   3) 重复落定：第二次抛「无活动 run」，行不变（交付载荷不被覆盖）
//   4) 非 dispatch origin → 「不是派发链」人话拒，零写入
//   5) paused → 「已暂停」人话拒，零副作用
//   6) 无活动 run → 「无活动 run」人话拒
//   7) run 已 submitted（不变量违例形态，仅测试直写）→ 「不应停在待验收」人话拒
//   8) 有未决非验收请求 → 「未决人工请求」人话拒
// 隔离：沿 lifecycle-runs-submit.test.ts 形态——每 case 独立 tmp 目录 + closeDb。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertTask, getTask, transitionTaskStatus } from '../../src/main/storage/tasks/repo';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { getActiveRun, listRuns, updateRun } from '../../src/main/storage/tasks/runs-repo';
import { insertHumanRequest, listByTask } from '../../src/main/storage/tasks/human-requests-repo';
import {
  startRun,
  completeDispatchChain,
  setTaskRunChangedSink,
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

  it('只发最终事件：runChanged 仅 accepted；不建人工请求', () => {
    const taskId = seedRunningChain();
    const seen: string[] = [];
    setTaskRunChangedSink((e) => { seen.push(e.status); });
    try { completeDispatchChain(taskId, { summary: 'x' }); } finally { setTaskRunChangedSink(null); }
    expect(seen).toEqual(['accepted']);
    expect(listByTask(taskId)).toEqual([]);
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

  it('前置拒绝：已暂停 → 抛「已暂停」，零副作用', () => {
    const taskId = seedRunningChain();
    transitionTaskStatus(taskId, 'paused');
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

  it('前置拒绝：有未决人工请求 → 抛「未决人工请求」，零副作用', () => {
    const taskId = seedRunningChain();
    seedPendingQuestion(taskId, getActiveRun(taskId)!.id);   // 同文件既有夹具形态（insertHumanRequest kind=question）
    expect(() => completeDispatchChain(taskId, { summary: 'x' })).toThrow(/未决人工请求/);
    expect(getTask(taskId)!.status).toBe('in_progress');
    expect(getActiveRun(taskId)!.status).toBe('running');
    expect(getActiveRun(taskId)!.deliverableJson).toBeNull();
  });
});
