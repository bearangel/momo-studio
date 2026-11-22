// electron/tests/agent/runtime-residency.test.ts
//
// runtime 任务期常驻（spec 2026-11-22-dispatch-scheduling §4.1，Task 6）：
//   - 回合收尾且 agent 名下有 waiting_human 的 dispatch 工作 → releaseResident
//     （child 不 kill，residentCount=1）——常驻判定查询键 assignee_agent_id
//   - 回合收尾且任务终态（submitted→completed）→ release（kill，residentCount=0）
//   - 常驻 runtime 第二回合：旧 streamSessionId 的迟到 task-end 不串入新回合
//     （messageHandler 按流过滤是既有契约，测试锁它防回归）
//   - Step 0 检查点：ledgerInsertDispatch 落 assignee_agent_id（常驻判定查询依赖）
// 构造照 budget-exhausted-outcome.test.ts（真实 runner + mock child + 真实
// SQLite，end/task-end 消息序列注入）。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';

// extraction 最小 mock，防真实提取链跨模块读写测试库（参照系同款）
vi.mock('../../src/main/memory/extraction', () => ({
  scheduleExtraction: vi.fn(),
}));

import { AgentRunner } from '../../src/main/agent/agent-runner';
import { WarmPool } from '../../src/main/agent/warm-pool';
import { ledgerInsertDispatch } from '../../src/main/agent/dispatch-task-ledger';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertTask, getTask } from '../../src/main/storage/tasks/repo';
import { startRun, requestHuman } from '../../src/main/task/lifecycle-runs';
import { insertSession } from '../../src/main/storage/sessions/repo';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-runtime-residency-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let dispatchSessionId = '';

function setupDb(): void {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
        default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
      VALUES ('inst-sub', 'sub', 'sub', '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
  ).run();
  db.prepare(
    `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
     VALUES ('inst-sub', 'ws', 'inst-sub', 'agent-sub')`,
  ).run();
  dispatchSessionId = insertSession({ workspaceId: 'ws', title: '协作', kind: 'chat' }).id;
}

/** 建 dispatch 簿记行（v2 生产形态：行 + run #1——ledgerInsertDispatch 同款） */
function seedDispatchTask(title: string, opts: { autoAccept?: boolean } = {}): string {
  const t = insertTask({
    origin: 'dispatch',
    workspaceId: 'ws',
    title,
    status: 'in_progress',
    creatorUserId: 'agent:inst-pm',
    assigneeAgentId: 'inst-sub',
    executionSessionId: dispatchSessionId,
    sourceSessionId: dispatchSessionId,
    startedAt: Date.now(),
    autoAccept: opts.autoAccept ?? false,
  });
  startRun(t.id, { trigger: 'initial', executionSessionId: dispatchSessionId });
  return t.id;
}

function mkMockChild(): ChildProcess {
  return {
    pid: 23456,
    on: vi.fn(),
    off: vi.fn(),
    send: vi.fn(() => true),
    kill: vi.fn(),
    connected: true,
    exitCode: null,
  } as unknown as ChildProcess;
}

/**
 * 取 runner 最近一次注册到 child 上的 message handler（常驻第二回合会注册
 * 新 handler——取末位注册，budget-exhausted-outcome 单回合取首位在此推广）
 */
function getLastMessageHandler(child: ChildProcess): (msg: unknown) => void {
  const onCalls = (child.on as unknown as ReturnType<typeof vi.fn>).mock.calls;
  const handler = [...onCalls].reverse().find((c) => c[0] === 'message')?.[1] as
    | ((msg: unknown) => void)
    | undefined;
  if (!handler) throw new Error('message handler 未注册');
  return handler;
}

/** 真实 runner 上跑一回合（fake child 由 WarmPool spawn mock 提供） */
async function executeRound(
  runner: AgentRunner,
  taskId: string,
  streamSessionId: string,
): Promise<void> {
  await runner.executeTask({
    taskId,
    executionSessionId: dispatchSessionId,
    body: 'x',
    streamSessionId,
  });
}

/** 真实消息序列：end chunk 先到（落 lastFinish），task-end 随后触发收尾 */
function finishRound(child: ChildProcess, streamSessionId: string): void {
  const handler = getLastMessageHandler(child);
  handler({ type: 'end', streamSessionId, finishReason: 'stop' });
  handler({ type: 'task-end', streamSessionId });
}

describe('runtime 任务期常驻（spec §4.1）', () => {
  beforeEach(() => {
    setupDb();
  });
  afterEach(() => {
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('Step 0：ledgerInsertDispatch 落 assignee_agent_id（常驻判定查询依赖）', () => {
    const taskId = 'T-ledger-assignee';
    ledgerInsertDispatch({
      taskId,
      body: 'x',
      pmAssignmentId: 'pm',
      subAssignmentId: 'inst-sub',
      sessionId: 's',
    });
    expect(
      getDb().prepare('SELECT assignee_agent_id a FROM tasks WHERE id=?').get(taskId),
    ).toEqual({ a: 'inst-sub' });
  });

  it('回合收尾且任务进入 waiting_human → releaseResident（child 不被 kill）', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst-sub');
    const runner = new AgentRunner({
      agentAssignmentId: 'inst-sub',
      agentUserId: 'agent-sub',
      workspaceId: 'ws',
      warmPool,
      taskEndGraceMs: 10_000,
    });
    const taskId = seedDispatchTask('T-wait');

    // 生产时序（brief 关键防坑 4）：request_human 工具在回合内先行落
    // waiting_human——updateTask 先行，release 决策时读到新态
    requestHuman({
      sessionId: dispatchSessionId,
      kind: 'question',
      title: '等输入',
      prompt: '请补充细节',
      taskId,
    });
    expect(getTask(taskId)!.status).toBe('waiting_human');

    await executeRound(runner, taskId, 'ss-wait');
    finishRound(child, 'ss-wait');

    // 常驻：不 kill，入常驻表；活跃表清理照旧
    expect(child.kill).not.toHaveBeenCalled();
    expect(warmPool.residentCount()).toBe(1);
    expect(runner.activeTaskCount()).toBe(0);
    // 任务保持 waiting_human（submitRun 撞未决请求被拒，不覆盖等人态）
    expect(getTask(taskId)!.status).toBe('waiting_human');
  });

  it('回合收尾且任务终态（submitted→completed）→ release（kill）', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst-sub');
    const runner = new AgentRunner({
      agentAssignmentId: 'inst-sub',
      agentUserId: 'agent-sub',
      workspaceId: 'ws',
      warmPool,
      taskEndGraceMs: 10_000,
    });
    // dispatch 簿记行生产口径 auto_accept=1：提交即验收直达 completed
    const taskId = seedDispatchTask('T-done', { autoAccept: true });

    await executeRound(runner, taskId, 'ss-done');
    finishRound(child, 'ss-done');

    // 无等待工作 → 按现状销毁
    expect(getTask(taskId)!.status).toBe('completed');
    expect(child.kill).toHaveBeenCalled();
    expect(warmPool.residentCount()).toBe(0);
    expect(runner.activeTaskCount()).toBe(0);
  });

  it('常驻 runtime 连跑第二回合：旧 streamSessionId 的迟到 task-end 不串入新回合', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst-sub');
    const runner = new AgentRunner({
      agentAssignmentId: 'inst-sub',
      agentUserId: 'agent-sub',
      workspaceId: 'ws',
      warmPool,
      taskEndGraceMs: 10_000,
    });

    // 回合一：waiting_human → 常驻
    const taskA = seedDispatchTask('T-r1');
    requestHuman({
      sessionId: dispatchSessionId,
      kind: 'question',
      title: '等输入',
      prompt: '请补充细节',
      taskId: taskA,
    });
    await executeRound(runner, taskA, 'ss-r1');
    finishRound(child, 'ss-r1');
    expect(warmPool.residentCount()).toBe(1);

    // 回合二：acquire 命中常驻表——同一 child 复用，新任务新流
    const taskB = seedDispatchTask('T-r2');
    await executeRound(runner, taskB, 'ss-r2');
    const handler = getLastMessageHandler(child);

    // 旧流的迟到 task-end 必须被流过滤拦截（不 finalize 新回合、不动新任务）
    handler({ type: 'task-end', streamSessionId: 'ss-r1' });
    expect(runner.activeTaskCount()).toBe(1);
    expect(getTask(taskB)!.status).toBe('in_progress');

    // 新回合自己的收尾正常：taskB 提交待验收（非 auto_accept）
    handler({ type: 'end', streamSessionId: 'ss-r2', finishReason: 'stop' });
    handler({ type: 'task-end', streamSessionId: 'ss-r2' });
    expect(runner.activeTaskCount()).toBe(0);
    expect(getTask(taskB)!.status).toBe('submitted');
    // 旧任务不受串扰，仍等人
    expect(getTask(taskA)!.status).toBe('waiting_human');
    // taskB 收尾时 taskA 仍 waiting → 第二次常驻（同 agent 条目覆写，不 kill）
    expect(child.kill).not.toHaveBeenCalled();
    expect(warmPool.residentCount()).toBe(1);
  });
});
