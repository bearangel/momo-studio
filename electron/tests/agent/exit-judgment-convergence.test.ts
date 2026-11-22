// electron/tests/agent/exit-judgment-convergence.test.ts
//
// 判死收敛回归锁（spec 2026-11-22-dispatch-scheduling §4.3，S00971840 假失败根治）：
// runtime 回合制正常自退（exit 0）不得判死在途任务——S00971840 实录 4/4 dispatch
// 任务被旧推理误标 failed「agent 运行时异常退出（exit code=0）」。
// 新判定表：
//   - exit(0) + active round：task 保持 in_progress；run 落 failed + outcome=
//     'interrupted'（interruptRunForRestart）；落含「中断」字样的里程碑系统消息
//     （sender='system'，task_id 归泳道）提示队长 followup 续派
//   - exit ≠ 0：infra_crash 判死（failRun outcome 分层）
//   - exit(null)（信号杀）：infra_crash 判死，errorMessage 不带 exit code 后缀
// 构造照 shutdown-preserve.test.ts（真实 runner + mock child + 真实 SQLite）。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';

// 与 shutdown-preserve.test.ts 同款：extraction 最小 mock，防真实提取链跨模块读写测试库
vi.mock('../../src/main/memory/extraction', () => ({
  scheduleExtraction: vi.fn(),
}));

import { AgentRunner, __resetShuttingDownForTest } from '../../src/main/agent/agent-runner';
import { logger } from '../../src/main/logger';
import { __clearRuntimeRegistryForTest } from '../../src/main/agent/runtime-registry';
import { WarmPool } from '../../src/main/agent/warm-pool';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  insertTask,
  transitionTaskStatus,
  getTask,
} from '../../src/main/storage/tasks/repo';
import { startRun } from '../../src/main/task/lifecycle-runs';
import { listRuns } from '../../src/main/storage/tasks/runs-repo';
import {
  insertMessage,
  getMessageByStreamSessionId,
  listMessagesBySession,
} from '../../src/main/storage/messages/repo';
import { listEventsByMessage } from '../../src/main/storage/messages/events-repo';

/**
 * 构造仿真存活语义的 mock child（shutdown-preserve.test.ts 同模式）：
 * 运行中 exitCode === null / connected === true；含 off 反注册。
 */
function mkMockChild(): ChildProcess & {
  kill: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  off: ReturnType<typeof vi.fn>;
} {
  return {
    pid: 12345,
    on: vi.fn(),
    off: vi.fn(),
    send: vi.fn(() => true),
    kill: vi.fn(),
    connected: true,
    exitCode: null,
  } as unknown as ChildProcess & {
    kill: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    off: ReturnType<typeof vi.fn>;
  };
}

function mkRunner(pool: WarmPool): AgentRunner {
  return new AgentRunner({
    agentAssignmentId: 'inst1',
    agentUserId: 'agent-bot-x1',
    workspaceId: 'ws1',
    warmPool: pool,
  });
}

const tmpRoot = path.join(os.tmpdir(), `ap-exit-judgment-${Date.now()}-${Math.random().toString(36).slice(2)}`);

function setupDb(): void {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`,
    )
    .run('ws1', 'Test', '/tmp', '@owner:home');
}

/** 建一个已到 in_progress 的任务行（draft → assigned → in_progress 合法链）。
 *  executionSessionId 落行——里程碑消息的会话落点（sourceSessionId ?? executionSessionId）。 */
function seedInProgressTask(title: string): string {
  const t = insertTask({ workspaceId: 'ws1', title, creatorUserId: '@owner:home' });
  transitionTaskStatus(t.id, 'assigned');
  transitionTaskStatus(t.id, 'in_progress', { executionSessionId: '!r:home' });
  startRun(t.id, { trigger: 'initial' });
  return t.id;
}

/** 会话内找该任务的里程碑系统消息（sender='system' + task_id 归泳道 + 含关键字） */
function findMilestone(keyword: string) {
  return listMessagesBySession('!r:home').find(
    (m) =>
      m.sender === 'system' &&
      m.taskId !== null &&
      m.body.includes(keyword),
  );
}

describe('判死收敛（spec §4.3）', () => {
  beforeEach(() => {
    setupDb();
    __resetShuttingDownForTest();
    __clearRuntimeRegistryForTest();
  });
  afterEach(() => {
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
    __resetShuttingDownForTest();
    __clearRuntimeRegistryForTest();
  });

  it('exit(0) + active round：task 保持 in_progress，run 落 interrupted，落中断里程碑', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);
    const taskId = seedInProgressTask('T-exit0');

    insertMessage({
      sessionId: '!r:home',
      sender: 'agent-bot-x1',
      eventType: 'm.room.message',
      body: '',
      streamSessionId: 'ss-exit0',
      status: 'streaming',
    });

    await runner.executeTask({
      taskId,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-exit0',
    });
    expect(runner.activeTaskCount()).toBe(1);

    // spec §4.3 判定表行 2：竞态路径须 warn 留痕（spyOn 范式照 installer.test.ts，
    // 不 mockImplementation——保留真实日志行为，只记录调用）
    const warnSpy = vi.spyOn(logger, 'warn');

    // runtime 回合制正常自退（S00971840 实录形态——exit 0，无 end / task-end）
    runner.handleChildExit(child, 0);

    // 断言 1：任务不判死（等队长 followup 续派）
    expect(getTask(taskId)!.status).toBe('in_progress');
    // 竞态 warn 已落（interruptRunForRestart 内部是 info——异常不可辨，须显式 warn）
    expect(
      warnSpy.mock.calls.some(([msg]) => String(msg).includes('回合边界竞态')),
    ).toBe(true);
    warnSpy.mockRestore();
    // 断言 2：run 落 failed + outcome='interrupted'（run/task 解耦特例）
    const runs = listRuns(taskId);
    const last = runs[runs.length - 1]!;
    expect(last.status).toBe('failed');
    expect(last.outcome).toBe('interrupted');
    // 断言 3：会话内落含「中断」字样的里程碑系统消息（sender='system'，task_id=该任务）
    const milestone = findMilestone('中断');
    expect(milestone).toBeDefined();
    expect(milestone!.taskId).toBe(taskId);
    expect(milestone!.body).toContain(taskId); // 正文含 taskId（后续泳道归属依赖）
    // 消息行诚实呈现中断：status='failed'，final 事件文案用「回合中断」而非「异常退出」
    const msg = getMessageByStreamSessionId('ss-exit0')!;
    expect(msg.status).toBe('failed');
    const final = listEventsByMessage(msg.id).filter((e) => e.eventType === 'final').pop();
    expect(final?.payload.error).toBe('回合中断（可续派）');
    // 活跃表清理照旧（runtime 回收语义不变）
    expect(runner.activeTaskCount()).toBe(0);
  });

  it('exit(1) + active round：infra_crash 判死', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);
    const taskId = seedInProgressTask('T-exit1');

    insertMessage({
      sessionId: '!r:home',
      sender: 'agent-bot-x1',
      eventType: 'm.room.message',
      body: '',
      streamSessionId: 'ss-exit1',
      status: 'streaming',
    });

    await runner.executeTask({
      taskId,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-exit1',
    });

    runner.handleChildExit(child, 1);

    expect(getTask(taskId)!.status).toBe('failed');
    const runs = listRuns(taskId);
    const last = runs[runs.length - 1]!;
    expect(last.status).toBe('failed');
    expect(last.outcome).toBe('infra_crash');
    expect(getTask(taskId)!.errorMessage).toContain('exit code=1');
    // 无中断里程碑（真崩溃不提示续派）
    expect(findMilestone('中断')).toBeUndefined();
  });

  it('exit(null)（信号杀）：infra_crash 判死，errorMessage 不带 exit code 后缀', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);
    const taskId = seedInProgressTask('T-exitnull');

    insertMessage({
      sessionId: '!r:home',
      sender: 'agent-bot-x1',
      eventType: 'm.room.message',
      body: '',
      streamSessionId: 'ss-exitnull',
      status: 'streaming',
    });

    await runner.executeTask({
      taskId,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-exitnull',
    });

    runner.handleChildExit(child, null);

    expect(getTask(taskId)!.status).toBe('failed');
    const runs = listRuns(taskId);
    const last = runs[runs.length - 1]!;
    expect(last.status).toBe('failed');
    expect(last.outcome).toBe('infra_crash');
    expect(getTask(taskId)!.errorMessage).toBe('agent 运行时异常退出');
  });
});
