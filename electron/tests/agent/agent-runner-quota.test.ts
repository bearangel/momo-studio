// electron/tests/agent/agent-runner-quota.test.ts
//
// 派发链 LLM 失败 / 配额上限 → 失败并停止（2026-11-30 产品裁定 A，验收测试 1-6）。
// 链路：子 agent runChatLoop 抛 429 配额错误 → task-end(error=错误文本) →
// transitionTaskTerminal → failRun。原 2026-11-04 事故的 assigned + scheduled_at
// 自动续跑退役（主 agent 自己的回合不受影响，仍保留「继续」补救）。
// ChildProcess 用 mock（与 agent-runner.test.ts 同模式，避免真实 fork）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AgentRunner } from '../../src/main/agent/agent-runner';
import { WarmPool } from '../../src/main/agent/warm-pool';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { getTask, insertTask } from '../../src/main/storage/tasks/repo';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { startRun, submitRun } from '../../src/main/task/lifecycle-runs';
import type { ChildProcess } from 'node:child_process';

// 与 agent-runner.test.ts 同法：extraction 最小 mock，防真实提取链跨模块写测试库
vi.mock('../../src/main/memory/extraction', () => ({
  scheduleExtraction: vi.fn(),
}));

const tmpRoot = path.join(os.tmpdir(), `ap-runner-quota-${Date.now()}-${Math.random().toString(36).slice(2)}`);
fs.mkdirSync(tmpRoot, { recursive: true });
process.env.AP_USER_DATA_DIR = tmpRoot;

const TASK_ID = 'q-chain-r1';
let sessionId = '';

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
  sessionId = insertSession({ workspaceId: 'ws', title: '协作', kind: 'chat' }).id;
}

/** 事故同构 429 配额错误文本（无重置句 → 退避模式，断言用相对时刻） */
function quotaErrorText(): string {
  return (
    '模型服务连接失败：服务繁忙（限流），请稍后重试（已自动重试 5 次）。本轮未完成，发送「继续」可从断点恢复' +
    '\n||details||\n' +
    'HTTP 429 {"error":{"code":"1308","message":"已达到 5 小时的使用上限，请稍后使用。"}}'
  );
}

/** 建 dispatch 簿记行（v2 生产形态：行 + run #1——ledgerInsertDispatch 同款） */
function seedDispatchTask(): void {
  insertTask({
    id: TASK_ID,
    origin: 'dispatch',
    workspaceId: 'ws',
    title: '写注册页组件',
    status: 'in_progress',
    creatorUserId: 'agent:inst-pm',
    assigneeAgentId: 'inst-sub',
    executionSessionId: sessionId,
    sourceSessionId: sessionId,
    startedAt: Date.now(),
  });
  startRun(TASK_ID, { trigger: 'initial', executionSessionId: sessionId });
}

/** 建以任务身份跑的 in_progress 行 + run #1（origin=user，执行经 executeTask）——锁定循环检测终止的落态 */
function seedUserTask(taskId: string): void {
  insertTask({
    id: taskId,
    origin: 'user',
    workspaceId: 'ws',
    title: '用户看板任务',
    status: 'in_progress',
    creatorUserId: 'user-owner',
    assigneeAgentId: 'inst-sub',
    executionSessionId: sessionId,
    startedAt: Date.now(),
  });
  startRun(taskId, { trigger: 'initial', executionSessionId: sessionId });
}

function mkMockChild(): ChildProcess {
  const handlers: Record<string, (...args: unknown[]) => void> = {};
  return {
    pid: 23456,
    on: vi.fn((event: string, h: (...args: unknown[]) => void) => {
      handlers[event] = h;
    }),
    off: vi.fn(),
    send: vi.fn((msg: unknown) => {
      if (
        typeof msg === 'object' &&
        msg !== null &&
        (msg as { type?: string }).type === 'task-config'
      ) {
        setTimeout(
          () =>
            handlers['message']?.({
              type: 'task-ack',
              streamSessionId: (msg as { streamSessionId: string }).streamSessionId,
            }),
          0,
        );
      }
      return true;
    }),
    kill: vi.fn(),
    connected: true,
    exitCode: null,
  } as unknown as ChildProcess;
}

function getMessageHandler(child: ChildProcess): (msg: unknown) => void {
  const onCalls = (child.on as unknown as ReturnType<typeof vi.fn>).mock.calls;
  const handler = onCalls.find((c) => c[0] === 'message')?.[1] as
    | ((msg: unknown) => void)
    | undefined;
  if (!handler) throw new Error('message handler 未注册');
  return handler;
}

function mkRunner(pool: WarmPool): AgentRunner {
  return new AgentRunner({
    agentAssignmentId: 'inst-sub',
    agentUserId: 'agent-sub',
    workspaceId: 'ws',
    warmPool: pool,
    taskEndGraceMs: 10_000,
  });
}

async function executeOnRunner(taskId: string = TASK_ID): Promise<ChildProcess> {
  const child = mkMockChild();
  const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
  await warmPool.warm('inst-sub');
  const runner = mkRunner(warmPool);
  await runner.executeTask({
    taskId,
    executionSessionId: sessionId,
    body: 'x',
    streamSessionId: 'ss-quota',
  });
  return child;
}

function quotaNotices(): Array<{ body: string }> {
  return getDb()
    .prepare(
      `SELECT body FROM messages WHERE session_id = ? AND task_id = ? AND sender = 'system' AND body LIKE '【配额受限自动续跑】%'`,
    )
    .all(sessionId, TASK_ID) as Array<{ body: string }>;
}

describe('AgentRunner task-end：派发链 LLM 失败 / 配额上限 → 失败并停止（2026-11-30 裁定 A）', () => {
  beforeEach(() => {
    setupDb();
  });
  afterEach(() => {
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('task-end 携带 429 配额错误 → 任务 failed、原因保留配额信息且不含「继续」指引、不排续跑', async () => {
    seedDispatchTask();
    const child = await executeOnRunner();

    getMessageHandler(child)({ type: 'task-end', streamSessionId: 'ss-quota', taskId: TASK_ID, error: quotaErrorText() });

    const row = getTask(TASK_ID)!;
    expect(row.status, '配额失败 = 终态 failed（不再排队续跑）').toBe('failed');
    expect(row.scheduledAt).toBeNull();
    expect(row.errorMessage).toContain('使用上限');
    expect(row.errorMessage).not.toContain('发送「继续」');
    expect(child.kill).toHaveBeenCalled();
    expect(quotaNotices()).toHaveLength(0);
    // 活动 run 一并落 failed（单活动 run 槽释放）
    const run = getDb()
      .prepare('SELECT status FROM task_runs WHERE task_id = ? ORDER BY run_no DESC LIMIT 1')
      .get(TASK_ID) as { status: string };
    expect(run.status).toBe('failed');
  });

  it('非配额错误（连接中断）→ 行为不变：failed + errorMessage + 清计数 + 无通知', async () => {
    seedDispatchTask();
    getDb()
      .prepare(`UPDATE tasks SET routing_json = ? WHERE id = ?`)
      .run(JSON.stringify({ quotaRetryCount: 1 }), TASK_ID);
    const child = await executeOnRunner();

    getMessageHandler(child)({ type: 'task-end', streamSessionId: 'ss-quota', taskId: TASK_ID, error: '连接中断：terminated' });

    const row = getTask(TASK_ID)!;
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toContain('连接中断');
    expect(quotaNotices()).toHaveLength(0);
    const routingJson = (
      getDb().prepare('SELECT routing_json FROM tasks WHERE id = ?').get(TASK_ID) as { routing_json: string | null }
    ).routing_json;
    expect(routingJson === null || !Object.prototype.hasOwnProperty.call(JSON.parse(routingJson), 'quotaRetryCount'), '非配额失败清计数').toBe(true);
  });

  it('两个 settle 入口（ledger 先到 / task-end 迟到）→ 只落一次 failed，状态不被改写、无通知', async () => {
    seedDispatchTask();
    const child = await executeOnRunner();
    const { ledgerSettleDispatch } = await import('../../src/main/agent/dispatch-task-ledger');
    ledgerSettleDispatch(TASK_ID, 'failed', quotaErrorText());
    expect(getTask(TASK_ID)!.status).toBe('failed');

    getMessageHandler(child)({ type: 'task-end', streamSessionId: 'ss-quota', taskId: TASK_ID, error: quotaErrorText() });

    const row = getTask(TASK_ID)!;
    expect(row.status).toBe('failed');
    expect(row.scheduledAt).toBeNull();
    expect(quotaNotices()).toHaveLength(0);
  });

  it('计数已 3（旧预算耗尽）→ 仍是 failed（不再有回落分支）', async () => {
    seedDispatchTask();
    getDb()
      .prepare(`UPDATE tasks SET routing_json = ? WHERE id = ?`)
      .run(JSON.stringify({ quotaRetryCount: 3 }), TASK_ID);
    const child = await executeOnRunner();

    getMessageHandler(child)({ type: 'task-end', streamSessionId: 'ss-quota', taskId: TASK_ID, error: quotaErrorText() });

    expect(getTask(TASK_ID)!.status).toBe('failed');
    expect(quotaNotices()).toHaveLength(0);
  });

  it('终态先行（submit_task 完成）→ 迟到 task-end 清计数不改状态', async () => {
    seedDispatchTask();
    getDb()
      .prepare(`UPDATE tasks SET routing_json = ? WHERE id = ?`)
      .run(JSON.stringify({ quotaRetryCount: 1 }), TASK_ID);
    const child = await executeOnRunner();
    await submitRun(TASK_ID, { summary: '续跑轮交付' });
    expect(getTask(TASK_ID)!.status).toBe('completed');

    getMessageHandler(child)({ type: 'task-end', streamSessionId: 'ss-quota', taskId: TASK_ID, toolCallsUsed: 2 });

    expect(getTask(TASK_ID)!.status, '终态不被迟到 task-end 改写').toBe('completed');
    const raw = getDb()
      .prepare('SELECT routing_json FROM tasks WHERE id = ?')
      .get(TASK_ID) as { routing_json: string | null };
    expect(
      raw.routing_json === null || !Object.prototype.hasOwnProperty.call(JSON.parse(raw.routing_json), 'quotaRetryCount'),
      '成功结局清计数（防 followup 复用链 id 时计数串轮）',
    ).toBe(true);
  });

  it('循环检测终止的 end chunk（finishReason=error + 说明）→ 以任务身份启动的回合 failed、原因就是说明', async () => {
    // 回归锁（设计 2026-12-09）：任务 1 把循环检测终止的结束信号从 stop 改成
    // error + 说明。主进程零改动——这里锁的是「以任务身份启动的回合」（task-driven，
    // 如派发链 / 重启后的断点续跑）在收到 finishReason=error 的结束信号后经
    // transitionTaskTerminal 落 failed：只发 end chunk（不带 task-end 的 error），
    // 失败原因必须取 lastFinish.error 那句说明，而不是回落成「agent 执行出错」；
    // 不能进 submitted 或 waiting_human。注意不是看板任务 ephemeral kickoff 回合的
    // 行为——那个回合不经过 transitionTaskTerminal，任务停在进行中。
    const userTaskId = 'q-user-loop';
    seedUserTask(userTaskId);
    const child = await executeOnRunner(userTaskId);
    const loopGuardText = '检测到连续 3 次重复调用 bash，回合已强制终止（防循环保护）';

    getMessageHandler(child)({
      type: 'end',
      streamSessionId: 'ss-quota',
      finishReason: 'error',
      error: loopGuardText,
    });
    getMessageHandler(child)({ type: 'task-end', streamSessionId: 'ss-quota', taskId: userTaskId });

    const row = getTask(userTaskId)!;
    expect(row.status, '循环检测终止 = 失败的回合').toBe('failed');
    expect(row.errorMessage, '失败原因就是结束信号里的那句说明（不被包裹）').toBe(loopGuardText);
    expect(row.status).not.toBe('submitted');
    expect(row.status).not.toBe('waiting_human');
    const run = getDb()
      .prepare('SELECT status FROM task_runs WHERE task_id = ? ORDER BY run_no DESC LIMIT 1')
      .get(userTaskId) as { status: string };
    expect(run.status, '活动 run 一并落 failed').toBe('failed');
  });
});
