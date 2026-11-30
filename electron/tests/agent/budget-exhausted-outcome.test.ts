// electron/tests/agent/budget-exhausted-outcome.test.ts
//
// budget_exhausted 独立结局（spec 2026-11-22-dispatch-scheduling §4.3）：
// end chunk finishReason='budget_exhausted' 原走 submitRun 当正常收尾（成功掩盖）
// ——修复后独立落 failRun(outcome='budget_exhausted')，任务 failed + 理由含
// 「预算」，可 followup 减轻重派。
// 配额 429 回归锁（2026-11-30 裁定 A 更新）：配额错误不再早退排队——与普通失败
// 同落 failRun（任务 failed、原因保留、无「继续」指引），也不得误入 budget_exhausted
// 独立结局（那是 finishReason 分支，不是错误文本分支）。
// 构造照 agent-runner-quota.test.ts（真实 runner + mock child + 真实 SQLite，
// end/task-end 消息序列注入）。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';

import { AgentRunner } from '../../src/main/agent/agent-runner';
import { WarmPool } from '../../src/main/agent/warm-pool';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  insertTask,
  transitionTaskStatus,
  getTask,
} from '../../src/main/storage/tasks/repo';
import { startRun } from '../../src/main/task/lifecycle-runs';
import { listRuns } from '../../src/main/storage/tasks/runs-repo';
import { insertSession } from '../../src/main/storage/sessions/repo';

// extraction 最小 mock，防真实提取链跨模块读写测试库（同 exit-judgment-convergence.test.ts）
vi.mock('../../src/main/memory/extraction', () => ({
  scheduleExtraction: vi.fn(),
}));

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-budget-exhausted-${Date.now()}-${Math.random().toString(36).slice(2)}`,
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

/** 建一个普通（origin=user）已到 in_progress 的任务行（draft → assigned → in_progress 合法链）。
 *  执行会话落真实行——修复前 submitRun 路径要向该会话插验收请求（FK 真实成立，
 *  保证红的形态与生产一致：submitted + outcome=agent_submitted 成功掩盖）。 */
function seedUserInProgressTask(title: string): string {
  const sessionId = insertSession({ workspaceId: 'ws', title: '直答', kind: 'chat' }).id;
  const t = insertTask({ workspaceId: 'ws', title, creatorUserId: '@o' });
  transitionTaskStatus(t.id, 'assigned');
  transitionTaskStatus(t.id, 'in_progress', { executionSessionId: sessionId });
  startRun(t.id, { trigger: 'initial' });
  return t.id;
}

/** 建 dispatch 簿记行（v2 生产形态：行 + run #1——ledgerInsertDispatch 同款） */
function seedDispatchTask(): string {
  const t = insertTask({
    origin: 'dispatch',
    workspaceId: 'ws',
    title: '写注册页组件',
    status: 'in_progress',
    creatorUserId: 'agent:inst-pm',
    assigneeAgentId: 'inst-sub',
    executionSessionId: dispatchSessionId,
    sourceSessionId: dispatchSessionId,
    startedAt: Date.now(),
  });
  startRun(t.id, { trigger: 'initial', executionSessionId: dispatchSessionId });
  return t.id;
}

/** 事故同构 429 配额错误文本（isQuotaLimitError 双正则：HTTP 429 + 上限措辞） */
function quotaErrorText(): string {
  return (
    '模型服务连接失败：服务繁忙（限流），请稍后重试。本轮未完成，发送「继续」可从断点恢复' +
    '\n||details||\n' +
    'HTTP 429 {"error":{"code":"1308","message":"已达到 5 小时的使用上限，请稍后使用。"}}'
  );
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

/** 取 runner 注册到 child 上的 message handler（agent-runner-quota.test.ts 同款） */
function getMessageHandler(child: ChildProcess): (msg: unknown) => void {
  const onCalls = (child.on as unknown as ReturnType<typeof vi.fn>).mock.calls;
  const handler = onCalls.find((c) => c[0] === 'message')?.[1] as
    | ((msg: unknown) => void)
    | undefined;
  if (!handler) throw new Error('message handler 未注册');
  return handler;
}

const RUNNER_STREAM_SESSION = 'ss-budget';

/** 真实 runner 上执行任务（fake child 由 WarmPool spawn mock 提供） */
async function executeOnRunner(
  taskId: string,
  executionSessionId: string,
): Promise<ChildProcess> {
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
  await runner.executeTask({
    taskId,
    executionSessionId,
    body: 'x',
    streamSessionId: RUNNER_STREAM_SESSION,
  });
  return child;
}

/** 末位 run 行（listRuns 按 created_at 升序——最后一即最新） */
function lastRun(taskId: string) {
  const runs = listRuns(taskId);
  return runs[runs.length - 1]!;
}

describe('budget_exhausted 独立结局（spec §4.3）', () => {
  beforeEach(() => {
    setupDb();
  });
  afterEach(() => {
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('finishReason=budget_exhausted → run outcome=budget_exhausted，task failed，reason 含「预算」', async () => {
    const taskId = seedUserInProgressTask('T-budget');
    const child = await executeOnRunner(taskId, '!r:home');
    const handler = getMessageHandler(child);

    // 真实消息序列：end chunk 先到（落 lastFinish），task-end 随后触发终态转换
    handler({ type: 'end', streamSessionId: RUNNER_STREAM_SESSION, finishReason: 'budget_exhausted' });
    handler({ type: 'task-end', streamSessionId: RUNNER_STREAM_SESSION, toolCallsUsed: 60 });

    // 断言 1：run 落 failed + outcome='budget_exhausted'（修复前走 submitRun：outcome 为 NULL）
    const run = lastRun(taskId);
    expect(run.status).toBe('failed');
    expect(run.outcome).toBe('budget_exhausted');
    // 断言 2：任务 failed，理由含「预算」（不再 submitted/completed 成功掩盖）
    const row = getTask(taskId)!;
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toContain('预算');
  });

  it('429 配额错误 → 失败并停止（不再是排队续跑）——回归锁', async () => {
    const taskId = seedDispatchTask();
    const child = await executeOnRunner(taskId, dispatchSessionId);
    const handler = getMessageHandler(child);

    handler({ type: 'end', streamSessionId: RUNNER_STREAM_SESSION, finishReason: 'error', error: quotaErrorText() });
    handler({ type: 'task-end', streamSessionId: RUNNER_STREAM_SESSION, error: quotaErrorText() });

    // 断言 1：终态 failed（2026-11-30 裁定 A：派发链失败即停止）
    const row = getTask(taskId)!;
    expect(row.status).toBe('failed');
    expect(row.scheduledAt).toBeNull();
    expect(row.errorMessage).toContain('使用上限');
    expect(row.errorMessage).not.toContain('发送「继续」');
    // 断言 2：不得误入 budget_exhausted 独立结局（那是 finishReason 分支）
    expect(lastRun(taskId).outcome).toBeNull();
  });
});
