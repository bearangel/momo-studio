// electron/tests/agent/agent-runner.test.ts
//
// AgentRunner（task-driven 核心重构）测试。
// 覆盖核心场景：
//   1. executeTask 从 warm pool 取 runtime，注入 task config
//   2. ephemeral chat（taskId=null）end chunk → 立即 release（旧语义保持）
//   3. abortStream 中断指定 task
//   4. destroy 释放所有活跃 runtime + warm pool
//   5. notifyTaskReply 转发
// C1/C3 回归锁（task-driven，taskId 非空，真实 SQLite）：
//   6. end 后不 kill（等 task-end）——旧实现 end 即 SIGTERM，掐断后续
//      task_reply/task-end，PM 侧 dispatch 挂满 9 分钟（C3）
//   7. task-end 到达 → 任务行转终态（completed/failed/cancelled 映射）→ 再 kill
//   8. 幂等与防御：终态已定跳过 / dispatch 派生 task_id 无任务行跳过
//   9. 15s 安全兜底（可配 taskEndGraceMs）强制回收
// C2 回归锁：
//   10. child exit（无 end）→ 活跃表清理 + streaming 消息置 failed +
//       in_progress 任务转 failed（中文 errorMessage）
// ChildProcess 用 mock（与 warm-pool.test.ts 同模式，避免真实 fork）——
// 按真实语义构造：运行中 exitCode === null / connected === true。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { AgentRunner } from '../../src/main/agent/agent-runner';
import { markShuttingDown, __resetShuttingDownForTest } from '../../src/main/agent/agent-runner';
import { logger } from '../../src/main/logger';
import { WarmPool } from '../../src/main/agent/warm-pool';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  registerProcessGroup,
  registerFromChildMsg,
  __registeredForTest,
  __clearRegistryForTest,
  __setWinEngineForTest,
} from '../../src/main/sandbox/process-registry';
import {
  OwnershipEngine,
  attribute,
  rootKeyOf,
} from '../../src/main/sandbox/win-process-ownership';
import type { WinSnapshot } from '../../src/main/sandbox/win-process-view';
import {
  insertTask,
  transitionTaskStatus,
  getTask,
} from '../../src/main/storage/tasks/repo';
import { startRun } from '../../src/main/task/lifecycle-runs';
import {
  insertMessage,
  getMessageByStreamSessionId,
} from '../../src/main/storage/messages/repo';
import type { ChildProcess } from 'node:child_process';

// v2.2 记忆 P2 Task 4：runner 收尾接线 scheduleExtraction（fire-and-forget）。
// 本文件聚焦 runner 生命周期语义——extraction 模块最小 mock，防真实提取链
// 在收尾用例里跨模块读写测试库（触发断言在 tests/memory/extraction-triggers.test.ts）。
vi.mock('../../src/main/memory/extraction', () => ({
  scheduleExtraction: vi.fn(),
}));

/**
 * 构造 mock 子进程——记录 message handler 以便测试模拟子进程发 chunk。
 * send() 收到 task-config 后异步回 task-ack（模拟真实子进程握手）。
 */
function mkMockChild(): ChildProcess & { kill: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn>; off: ReturnType<typeof vi.fn> } {
  const handlers: Record<string, (...args: unknown[]) => void> = {};
  return {
    pid: 12345,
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
  } as unknown as ChildProcess & { kill: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn>; off: ReturnType<typeof vi.fn> };
}

/** 死通道 mock：task-config 握手正常，其余消息 send 同步抛 EPIPE（真实死亡形态） */
function mkDeadChannelChild(): ChildProcess & { kill: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn>; off: ReturnType<typeof vi.fn> } {
  const base = mkMockChild();
  const origSend = base.send as unknown as ReturnType<typeof vi.fn>;
  base.send = vi.fn((msg: unknown) => {
    const type = (msg as { type?: string } | null)?.type;
    if (type === 'task-config') return origSend(msg);
    const e = new Error('write EPIPE');
    (e as NodeJS.ErrnoException).code = 'EPIPE';
    throw e;
  }) as unknown as typeof base.send;
  return base;
}

/** 从 mock child 的 on() 调用记录里取回注册的 message handler */
function getMessageHandler(child: ChildProcess): (msg: unknown) => void {
  const onCalls = (child.on as unknown as ReturnType<typeof vi.fn>).mock.calls;
  const handler = onCalls.find((c) => c[0] === 'message')?.[1] as
    | ((msg: unknown) => void)
    | undefined;
  if (!handler) throw new Error('message handler 未注册');
  return handler;
}

function mkRunner(pool: WarmPool, taskEndGraceMs?: number, workspaceDir?: string): AgentRunner {
  return new AgentRunner({
    agentAssignmentId: 'inst1',
    agentUserId: 'agent-bot-x1',
    workspaceId: 'ws1',
    ...(workspaceDir !== undefined ? { workspaceDir } : {}),
    warmPool: pool,
    ...(taskEndGraceMs !== undefined ? { taskEndGraceMs } : {}),
  });
}

// === 基础场景（无需 DB：taskId 均为 null） ===

describe('AgentRunner', () => {
  it('executeTask 从 warm pool 取 runtime，注入 task config', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');

    const runner = mkRunner(warmPool);

    const result = await runner.executeTask({
      taskId: null,
      executionSessionId: '!room:home',
      body: 'hi',
      streamSessionId: 'ss-1',
    });
    expect(result.streamSessionId).toBe('ss-1');
    expect(child.send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'task-config',
        streamSessionId: 'ss-1',
        body: 'hi',
      }),
    );
    expect(runner.activeTaskCount()).toBe(1);
  });

  it('ephemeral chat（taskId=null）end chunk → 立即 release + 活跃表清理（旧语义保持）', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');

    const runner = mkRunner(warmPool);

    await runner.executeTask({
      taskId: null,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-1',
    });
    getMessageHandler(child)({ type: 'end', streamSessionId: 'ss-1', finishReason: 'stop' });
    expect(runner.activeTaskCount()).toBe(0);
    expect(child.kill).toHaveBeenCalled(); // ephemeral 无后续 IPC 依赖，end 即回收
  });

  it('abortStream 中断指定 task', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');

    const runner = mkRunner(warmPool);

    await runner.executeTask({
      taskId: null,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-1',
    });
    runner.abortStream('ss-1');
    expect(child.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'abort', streamSessionId: 'ss-1' }),
      expect.any(Function),
    );
  });

  it('destroy 释放所有活跃 runtime + warm pool', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');

    const runner = mkRunner(warmPool);
    await runner.executeTask({
      taskId: null,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-1',
    });
    runner.destroy();
    // destroy → release → child.kill（与 warm-pool.test.ts 同断言模式）
    expect(child.kill).toHaveBeenCalled();
  });

  it('A8 回归锁：onIdle 第三参 roundStartedAt = executeTask 入口时刻，每回合刷新', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const onIdle = vi.fn();
    const runner = new AgentRunner({
      agentAssignmentId: 'inst1',
      agentUserId: 'agent-bot-x1',
      workspaceId: 'ws1',
      warmPool,
      onIdle,
    });
    // 双回合共用同一 mock child：executeTask 各自注册 message handler（后者覆盖
    // handlers 表），断言前取「最新」handler——共享 helper getMessageHandler 取
    // 首个（单回合用例语义），会按旧 streamSessionId 过滤掉第二回合的 end chunk
    const lastMessageHandler = (): ((msg: unknown) => void) => {
      const onCalls = (child.on as unknown as ReturnType<typeof vi.fn>).mock.calls;
      const handler = onCalls.filter((c) => c[0] === 'message').at(-1)?.[1] as
        | ((msg: unknown) => void)
        | undefined;
      if (!handler) throw new Error('message handler 未注册');
      return handler;
    };

    // 第一回合：记录点 = executeTask 调用瞬间的 Date.now()
    const round1Start = Date.now();
    await runner.executeTask({
      taskId: null,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-a8-r1',
    });
    lastMessageHandler()({ type: 'end', streamSessionId: 'ss-a8-r1', finishReason: 'error', error: 'boom' });
    expect(onIdle).toHaveBeenCalledTimes(1);
    const round1Reported = (onIdle.mock.calls[0] as unknown[])[2] as number;
    expect(round1Reported).toBeGreaterThanOrEqual(round1Start);
    expect(round1Reported).toBeLessThanOrEqual(Date.now());

    // 第二回合：记录点刷新（窗口不滞留在老回合——否则老链窗口误放大）
    await new Promise((r) => setTimeout(r, 25)); // 拉开墙钟，保证严格递增可断言
    await runner.executeTask({
      taskId: null,
      executionSessionId: '!r:home',
      body: 'y',
      streamSessionId: 'ss-a8-r2',
    });
    lastMessageHandler()({ type: 'end', streamSessionId: 'ss-a8-r2', finishReason: 'error', error: 'boom' });
    expect(onIdle).toHaveBeenCalledTimes(2);
    const round2Reported = (onIdle.mock.calls[1] as unknown[])[2] as number;
    expect(round2Reported).toBeGreaterThan(round1Reported);
  });

  it('Ruling-8 回归锁：并发交叠回合的窗口锚点取存活并集（最早起点），后回合不覆写前回合锚点', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const onIdle = vi.fn();
    const runner = new AgentRunner({
      agentAssignmentId: 'inst1',
      agentUserId: 'agent-bot-x1',
      workspaceId: 'ws1',
      warmPool,
      onIdle,
    });
    const nthMessageHandler = (n: number): ((msg: unknown) => void) => {
      const onCalls = (child.on as unknown as ReturnType<typeof vi.fn>).mock.calls;
      const handlers = onCalls.filter((c) => c[0] === 'message').map((c) => c[1]) as
        | ((msg: unknown) => void)[]
        | undefined[];
      const handler = handlers[n];
      if (!handler) throw new Error(`message handler #${String(n)} 未注册`);
      return handler;
    };

    // 回合 1 起跑（activeTasks 0→1，锚点 = 本行时刻）
    const round1Before = Date.now();
    await runner.executeTask({
      taskId: null,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-a8-ov-r1',
    });

    // 回合 2 交叠起跑（activeTasks 1→2，旧行为锚点被覆写为新时刻）
    await new Promise((r) => setTimeout(r, 25)); // 拉开墙钟，保证两锚点可分辨
    const round2Before = Date.now();
    await runner.executeTask({
      taskId: null,
      executionSessionId: '!r:home',
      body: 'y',
      streamSessionId: 'ss-a8-ov-r2',
    });

    // 后回合先结束（size 2→1，未归零不触发 idle）
    nthMessageHandler(1)({ type: 'end', streamSessionId: 'ss-a8-ov-r2', finishReason: 'error', error: 'boom' });
    expect(runner.activeTaskCount()).toBe(1);
    expect(onIdle).not.toHaveBeenCalled();

    // 前回合最后结束（size 1→0，触发 idle）——第三参必须仍是回合 1 锚点：
    // 若被回合 2 覆写，[round1, round2) 窗口内 settle 的链将逃出补投（搁浅）
    nthMessageHandler(0)({ type: 'end', streamSessionId: 'ss-a8-ov-r1', finishReason: 'error', error: 'boom' });
    expect(runner.activeTaskCount()).toBe(0);
    expect(onIdle).toHaveBeenCalledTimes(1);
    const reported = (onIdle.mock.calls[0] as unknown[])[2] as number;
    expect(reported).toBeGreaterThanOrEqual(round1Before);
    expect(reported).toBeLessThan(round2Before); // 锚点未被后回合覆写——并集语义
  });

  it('notifyTaskReply 转发给活跃 ephemeral task 的子进程（PM 等待 dispatch 场景）', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');

    const runner = mkRunner(warmPool);

    // PM 正在跑 ephemeral chat（taskId=null）时收到子 agent 的回执。
    // dispatch 的 task_id 由 PM 子进程内部生成，runner 无法按 taskId 匹配——
    // 必须转发给活跃子进程，由子进程的 pendingReplies 精确匹配。
    await runner.executeTask({
      taskId: null,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-1',
    });

    await runner.notifyTaskReply({
      taskId: 'task-dispatch-9',
      status: 'completed',
      body: 'ok',
      toolCallsUsed: 2,
    });

    expect(child.send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'task-reply',
        reply: expect.objectContaining({ taskId: 'task-dispatch-9', status: 'completed', body: 'ok' }),
      }),
      expect.any(Function),
    );
  });
});

// === C1/C3/C2：task-driven 生命周期（真实 SQLite） ===

const tmpRoot = path.join(os.tmpdir(), `ap-runner-${Date.now()}-${Math.random().toString(36).slice(2)}`);

// v2.2 起 executeTask 内 resolveMaxToolCalls 会触达 DB——基础场景（无 setupDb 的
// describe）也必须指到临时目录，否则 getDb 落到默认用户目录（~/.momo-studio），
// 既污染开发环境又让后续 setupDb 复用同一单例造成 ws1 UNIQUE 冲突。
// 未迁移的空库上 getSessionSettings 抛 no-such-table，由 executeTask 的
// try/catch 回退（不携带 maxToolCalls），基础场景断言不受影响。
fs.mkdirSync(tmpRoot, { recursive: true });
process.env.AP_USER_DATA_DIR = tmpRoot;

function setupDb(): string {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  // seed workspace（tasks / messages 表 FK 要求）
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`,
  ).run('ws1', 'Test', '/tmp', '@owner:home');
  // v2：submitRun 验收请求挂执行会话（human_requests.session_id FK → sessions）
  db.prepare(
    `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, settings_json, created_at, updated_at, session_type)
     VALUES ('!r:home', 'ws1', '执行', 0, 'chat', NULL, ?, ?, NULL)`,
  ).run(Date.now(), Date.now());
  return 'ws1';
}

/** 建一个已到 in_progress 的任务行（v2 生产形态：行 + run #1——Task 15 起
 *  task-end 终态走 submitRun/failRun/cancelActiveRun，需活动 run） */
function seedInProgressTask(title: string): string {
  const t = insertTask({
    workspaceId: 'ws1',
    title,
    creatorUserId: '@owner:home',
    executionSessionId: '!r:home',
  });
  transitionTaskStatus(t.id, 'assigned');
  transitionTaskStatus(t.id, 'in_progress');
  startRun(t.id, { trigger: 'initial', executionSessionId: '!r:home' });
  return t.id;
}

describe('AgentRunner task-driven 生命周期（C1/C3）', () => {
  beforeEach(() => {
    setupDb();
  });
  afterEach(() => {
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('C3 回归锁：end chunk 到达后不 kill（等 task-end / exit），活跃表保持', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool, 10_000); // 宽限拉长，确保观察窗口内兜底不触发
    const taskId = seedInProgressTask('T-c3');

    await runner.executeTask({
      taskId,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-c3',
    });

    // 模拟子进程发 end chunk——旧实现此刻 SIGTERM，掐断后续 task_reply / task-end
    getMessageHandler(child)({ type: 'end', streamSessionId: 'ss-c3', finishReason: 'stop' });

    expect(child.kill).not.toHaveBeenCalled(); // 关键断言：不提前 kill
    expect(runner.activeTaskCount()).toBe(1); // 活跃表等待 task-end
    expect(getTask(taskId)!.status).toBe('in_progress'); // 终态只由 task-end 转换
  });

  it('C1 回归锁：task-end 到达 → 任务行转 completed（含 toolCallsUsed/completedAt）→ 之后才 kill', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);
    const taskId = seedInProgressTask('T-c1-ok');

    await runner.executeTask({
      taskId,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-c1-ok',
    });

    // 子进程时序：end → task_reply（经桥，不经本 handler）→ task-end
    getMessageHandler(child)({ type: 'end', streamSessionId: 'ss-c1-ok', finishReason: 'stop' });
    getMessageHandler(child)({
      type: 'task-end',
      streamSessionId: 'ss-c1-ok',
      taskId,
      toolCallsUsed: 3,
    });

    const row = getTask(taskId)!;
    // v2：in_progress→completed 直达边已删——task-end 正常收尾 = 提交验收（submitted），
    // 完成（completed）只经验收（acceptTask / auto_accept）进入
    expect(row.status).toBe('submitted');
    expect(row.submittedAt).not.toBeNull();
    expect(row.toolCallsUsed).toBe(3);
    // 先转换后回收：kill 在终态落库之后发生（同 tick 内顺序由实现保证，
    // 此处断言终态与 kill 均已发生）
    expect(child.kill).toHaveBeenCalled();
    expect(runner.activeTaskCount()).toBe(0);
    expect(child.off).toHaveBeenCalled(); // handler 已反注册
  });

  it('进程组收割（2026-09-25 生命周期立项）：task-end 收尾时该回合登记的进程组全灭', async () => {
    // 真进程语义（momo-test-rules）：登记一个真实 sleeper 组，task-end 后组死
    const sleeper = spawn('sleep', ['60'], { stdio: 'ignore', detached: true });
    sleeper.unref();
    registerProcessGroup('ss-reap', sleeper.pid!);
    try {
      expect(() => process.kill(sleeper.pid!, 0)).not.toThrow();

      const child = mkMockChild();
      const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
      await warmPool.warm('inst1');
      const runner = mkRunner(warmPool);
      const taskId = seedInProgressTask('T-reap');

      await runner.executeTask({
        taskId,
        executionSessionId: '!r:home',
        body: 'x',
        streamSessionId: 'ss-reap',
      });
      getMessageHandler(child)({ type: 'end', streamSessionId: 'ss-reap', finishReason: 'stop' });
      getMessageHandler(child)({ type: 'task-end', streamSessionId: 'ss-reap', taskId, toolCallsUsed: 0 });

      expect(runner.activeTaskCount()).toBe(0);
      await vi.waitFor(
        () => {
          expect(() => process.kill(sleeper.pid!, 0)).toThrow();
        },
        { timeout: 3000, interval: 50 },
      );
      // 登记条目已清
      expect(__registeredForTest().has('ss-reap')).toBe(false);
    } finally {
      try {
        process.kill(sleeper.pid!, 'SIGKILL');
      } catch {
        // 已被收割
      }
      __clearRegistryForTest();
    }
  });

  it('逃逸补扫（2026-09-25 缺口修复）：setsid/孤儿化形态进程随 task-end 被清扫', async () => {
    // 逃逸形态：中间 bash 退出后 sleep 孤儿化（ppid=1）——脱离注册进程组，
    // 组杀打不着，靠 sweepRoundEscapes（时间窗 + cwd）补杀
    const wsDir = path.join(os.tmpdir(), `ap-escape-${Date.now()}`);
    fs.mkdirSync(wsDir, { recursive: true });
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool, undefined, wsDir);
    const taskId = seedInProgressTask('T-escape');

    await runner.executeTask({
      taskId,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-escape',
    });

    // 回合进行中制造逃逸孤儿（晚于 startedAt → 落入清扫时间窗）
    const orphan = spawn('bash', ['-c', 'sleep 60 & echo $!'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      cwd: wsDir,
    });
    const orphanPid = await new Promise<number>((resolve) => {
      let buf = '';
      orphan.stdout!.on('data', (d: Buffer) => {
        buf += d.toString();
      });
      orphan.on('exit', () => resolve(Number(buf.trim())));
    });
    await new Promise((r) => setTimeout(r, 300));

    getMessageHandler(child)({ type: 'end', streamSessionId: 'ss-escape', finishReason: 'stop' });
    getMessageHandler(child)({ type: 'task-end', streamSessionId: 'ss-escape', taskId, toolCallsUsed: 0 });
    expect(runner.activeTaskCount()).toBe(0);
    await vi.waitFor(
      () => {
        expect(() => process.kill(orphanPid, 0)).toThrow();
      },
      { timeout: 3000, interval: 50 },
    );
  });

  it('逃逸补扫——ephemeral 路径（taskId=null，end 即回收）：同样收割（普通用户对话回合全覆盖）', async () => {
    const wsDir = path.join(os.tmpdir(), `ap-escape-eph-${Date.now()}`);
    fs.mkdirSync(wsDir, { recursive: true });
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool, undefined, wsDir);

    await runner.executeTask({
      taskId: null,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-escape-eph',
    });

    const orphan = spawn('bash', ['-c', 'sleep 60 & echo $!'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      cwd: wsDir,
    });
    const orphanPid = await new Promise<number>((resolve) => {
      let buf = '';
      orphan.stdout!.on('data', (d: Buffer) => {
        buf += d.toString();
      });
      orphan.on('exit', () => resolve(Number(buf.trim())));
    });
    await new Promise((r) => setTimeout(r, 300));

    // ephemeral：end chunk 即收尾（无 task-end）
    getMessageHandler(child)({ type: 'end', streamSessionId: 'ss-escape-eph', finishReason: 'stop' });
    expect(runner.activeTaskCount()).toBe(0);
    await vi.waitFor(
      () => {
        expect(() => process.kill(orphanPid, 0)).toThrow();
      },
      { timeout: 3000, interval: 50 },
    );
  });

  it('C1：task-end 携带 error（子进程错误路径）→ failed + errorMessage', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);
    const taskId = seedInProgressTask('T-c1-fail');

    await runner.executeTask({
      taskId,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-c1-fail',
    });

    getMessageHandler(child)({ type: 'end', streamSessionId: 'ss-c1-fail', finishReason: 'error', error: 'LLM 服务不可用' });
    getMessageHandler(child)({
      type: 'task-end',
      streamSessionId: 'ss-c1-fail',
      taskId,
      error: 'LLM 服务不可用',
    });

    const row = getTask(taskId)!;
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toBe('LLM 服务不可用');
  });

  it('C1：abortStream 中断（end finishReason=interrupted 先于 task-end）→ cancelled', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);
    const taskId = seedInProgressTask('T-c1-abort');

    await runner.executeTask({
      taskId,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-c1-abort',
    });

    // 用户点停止 → 子进程 end(interrupted) → task-end（无 error）
    getMessageHandler(child)({ type: 'end', streamSessionId: 'ss-c1-abort', finishReason: 'interrupted' });
    getMessageHandler(child)({ type: 'task-end', streamSessionId: 'ss-c1-abort', taskId });

    expect(getTask(taskId)!.status).toBe('cancelled');
  });

  it('C1 幂等：任务行已是终态（用户提前 task:cancel）→ task-end 跳过转换，不抛错', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);
    const taskId = seedInProgressTask('T-c1-cancelled');

    await runner.executeTask({
      taskId,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-c1-cancelled',
    });

    // 运行中用户取消（in_progress → cancelled 合法）
    transitionTaskStatus(taskId, 'cancelled');
    getMessageHandler(child)({ type: 'end', streamSessionId: 'ss-c1-cancelled', finishReason: 'interrupted' });
    expect(() =>
      getMessageHandler(child)({ type: 'task-end', streamSessionId: 'ss-c1-cancelled', taskId }),
    ).not.toThrow();
    expect(getTask(taskId)!.status).toBe('cancelled'); // 保持用户取消的终态
    expect(child.kill).toHaveBeenCalled(); // runtime 仍被正确回收
  });

  it('C1：dispatch 派生 task_id（tasks 表无对应行）→ 跳过转换但正常回收', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);

    // routeDispatch 注入的 taskId 是 dispatch task_id（randomUUID，无任务行）
    const dispatchTaskId = '01928374-1111-4222-8333-444455556666';
    await runner.executeTask({
      taskId: dispatchTaskId,
      executionSessionId: '!r:home',
      body: 'sub task',
      streamSessionId: 'ss-c1-dispatch',
    });

    expect(() =>
      getMessageHandler(child)({ type: 'task-end', streamSessionId: 'ss-c1-dispatch', taskId: dispatchTaskId }),
    ).not.toThrow();
    expect(runner.activeTaskCount()).toBe(0);
    expect(child.kill).toHaveBeenCalled();
  });

  it('C3：安全兜底——end 后宽限期内无 task-end/exit → 强制回收 + 终态转换', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool, 20); // 注入小宽限期
    const taskId = seedInProgressTask('T-c3-grace');

    await runner.executeTask({
      taskId,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-c3-grace',
    });

    getMessageHandler(child)({ type: 'end', streamSessionId: 'ss-c3-grace', finishReason: 'stop' });
    expect(child.kill).not.toHaveBeenCalled();

    // 宽限期耗尽（子进程 hang，task-end 永不到达）
    await new Promise((r) => setTimeout(r, 60));

    expect(child.kill).toHaveBeenCalled(); // 强制 kill
    expect(runner.activeTaskCount()).toBe(0);
    expect(getTask(taskId)!.status).toBe('submitted'); // v2：按 lastFinish(stop) 提交验收
  });

  it('C3：task-end 先于宽限期到达 → 兜底计时器被清除，不重复收尾', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool, 20);
    const taskId = seedInProgressTask('T-c3-clear');

    await runner.executeTask({
      taskId,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-c3-clear',
    });

    getMessageHandler(child)({ type: 'end', streamSessionId: 'ss-c3-clear', finishReason: 'stop' });
    getMessageHandler(child)({ type: 'task-end', streamSessionId: 'ss-c3-clear', taskId });
    const killCount = (child.kill as ReturnType<typeof vi.fn>).mock.calls.length;

    // 越过宽限期后不应有第二次 kill / 状态翻转
    await new Promise((r) => setTimeout(r, 60));
    expect((child.kill as ReturnType<typeof vi.fn>).mock.calls.length).toBe(killCount);
    expect(getTask(taskId)!.status).toBe('submitted');
  });
});

describe('AgentRunner child exit 清理链（C2）', () => {
  beforeEach(() => {
    setupDb();
  });
  afterEach(() => {
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  // 2026-11-03 成员停止卡流回归锁（实锤案例：成员行「停止」→ stopAgentRuntime →
  // destroy）：destroy 同步清空活跃表，child exit 异步到达时 handleChildExit 无
  // 活跃可收尾——终态事件生产者被短路，消息行滞留 streaming，renderer 永显
  // 「处理中 + 停止钮」。destroy 必须自产终态（与 handleChildExit 同款
  // finalizeStreamOnCrash；幂等——后续 exit 回调见非 streaming 状态 no-op）。
  it('destroy 对在途流补终态：消息行 → failed + final 事件落库（不再滞留 streaming）', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);
    // 真实生产者路径建行：流式消息行（start chunk 落库形态）
    insertMessage({
      sessionId: '!r:home',
      sender: '@agent:localhost',
      eventType: 'message',
      body: '',
      streamSessionId: 'ss-destroy-1',
      status: 'streaming',
    });
    await runner.executeTask({
      taskId: null,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-destroy-1',
    });
    expect(runner.activeTaskCount()).toBe(1);

    runner.destroy();

    const msg = getMessageByStreamSessionId('ss-destroy-1');
    expect(msg).not.toBeNull();
    expect(msg!.status).toBe('failed');
    const events = getDb()
      .prepare('SELECT event_type, payload_json FROM message_events WHERE message_id = ?')
      .all(msg!.id) as Array<{ event_type: string; payload_json: string }>;
    const final = events.find((e) => e.event_type === 'final');
    expect(final).toBeDefined();
    expect((JSON.parse(final!.payload_json) as { status: string }).status).toBe('failed');
  });

  it('I-8：steer IPC 载荷形状锁——带 receipt/forceRoll 时 child.send 收到完整形状；缺省不带这两个键', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = new AgentRunner({
      agentAssignmentId: 'inst1',
      agentUserId: 'agent-bot-x1',
      workspaceId: 'ws-1',
      warmPool,
    });
    await runner.executeTask({
      taskId: null,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-i8',
    });
    child.send.mockClear();

    // 带 receipt + forceRoll 的回执注入：完整形状（Task 4 子进程侧解析的发送方）
    const sent = runner.steer('ss-i8', '做完了', undefined, 'receipt', undefined, {
      receipt: { taskId: 't-9', round: 2, status: 'completed', toolCallsUsed: 3 },
      forceRoll: true,
    });
    expect(sent).toBe(true);
    expect(child.send).toHaveBeenCalledTimes(1);
    expect(child.send.mock.calls[0]![0]).toEqual({
      type: 'steer',
      streamSessionId: 'ss-i8',
      body: '做完了',
      injectKind: 'receipt',
      receipt: { taskId: 't-9', round: 2, status: 'completed', toolCallsUsed: 3 },
      forceRoll: true,
    });

    // 缺省 steer（无 injectKind / 无 opts）：载荷无 receipt / forceRoll / respond 键
    //（respond 只在为 true 时携带——toEqual 忽略值为 undefined 的键，「无此键」靠 in 锁）
    child.send.mockClear();
    expect(runner.steer('ss-i8', '普通补充', undefined)).toBe(true);
    const plain = child.send.mock.calls[0]![0] as Record<string, unknown>;
    expect(plain).toEqual({
      type: 'steer',
      streamSessionId: 'ss-i8',
      body: '普通补充',
    });
    expect('receipt' in plain).toBe(false);
    expect('forceRoll' in plain).toBe(false);
    expect('respond' in plain).toBe(false);

    // 无活跃流 → false 且不 send
    child.send.mockClear();
    expect(runner.steer('ss-ghost', 'x', undefined, 'receipt', undefined, {
      receipt: { taskId: 't-x', round: 1, status: 'failed', toolCallsUsed: 0 },
      forceRoll: true,
    })).toBe(false);
    expect(child.send).not.toHaveBeenCalled();

    // 带回应义务的用户插话（设计 2026-12-16 R1）：respond 仅在为 true 时随 IPC 下发
    child.send.mockClear();
    expect(runner.steer('ss-i8', '现在起了哪些服务？', undefined, undefined, undefined, { respond: true })).toBe(true);
    expect(child.send.mock.calls[0]![0]).toEqual({
      type: 'steer', streamSessionId: 'ss-i8', body: '现在起了哪些服务？', respond: true,
    });
  });

  it('R1 回归锁（复审）：退出路径 forced 空闲边沿仅在中止活跃任务时触发——崩溃触发、例行退出不触发、关机不触发', async () => {
    // 三用例共用夹具构造helper
    const mk = async () => {
      const child = mkMockChild();
      const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
      await warmPool.warm('inst1');
      const onIdle = vi.fn();
      const runner = new AgentRunner({
        agentAssignmentId: 'inst1',
        agentUserId: 'agent-bot-x1',
        workspaceId: 'ws-1',
        warmPool,
        onIdle,
      });
      return { child, runner, onIdle };
    };

    // (a) 崩溃中止活跃任务（ephemeral）→ exit 清理活跃表 → forced 空闲边沿触发
    {
      const { child, runner, onIdle } = await mk();
      await runner.executeTask({
        taskId: null,
        executionSessionId: '!r:home',
        body: 'x',
        streamSessionId: 'ss-r1-crash',
      });
      expect(runner.activeTaskCount()).toBe(1);
      onIdle.mockClear(); // executeTask 本身不触发 idle（尚有活跃）
      runner.handleChildExit(child, 1);
      expect(runner.activeTaskCount()).toBe(0);
      expect(onIdle).toHaveBeenCalledTimes(1);
      // 崩溃 = forcedExit；第三参 roundStartedAt（A8 窗口锚点）随行透传；
      // 第四参 executionSessionId（AL-R22：空闲边沿按会话生效）= 结束回合的
      // executionSessionId；第五参 finishReason（2026-11-26 onIdle 扩展）：
      // exit 路径未见 end chunk → 无 finishReason（undefined）
      expect(onIdle).toHaveBeenCalledWith('inst1', true, expect.any(Number), '!r:home', undefined);
    }

    // (b) 例行退出（活跃表已空——正常收尾后 warmPool.release kill 到达）→ 不触发
    // （否则每个正常回合都会补投已消费结果，违反「正常收尾不补投」契约）
    {
      const { child, runner, onIdle } = await mk();
      runner.handleChildExit(child, 0);
      expect(onIdle).not.toHaveBeenCalled();
    }

    // (c) 关机期（shuttingDown）即便崩溃也不触发——避免退出时经补投拉起新回合
    {
      const { child, runner, onIdle } = await mk();
      await runner.executeTask({
        taskId: null,
        executionSessionId: '!r:home',
        body: 'x',
        streamSessionId: 'ss-r1-shutdown',
      });
      markShuttingDown();
      try {
        runner.handleChildExit(child, 1);
        expect(onIdle).not.toHaveBeenCalled();
      } finally {
        __resetShuttingDownForTest();
      }
    }
  });

  it('C2 回归锁：子进程退出（未发 end）→ 活跃表清理 + streaming 消息置 failed + in_progress 任务转 failed', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);
    const taskId = seedInProgressTask('T-c2-crash');

    // 消息行处于 streaming（正常应由 end chunk 收尾；子进程崩溃则永远滞留）
    insertMessage({
      sessionId: '!r:home',
      sender: 'agent-bot-x1',
      eventType: 'm.room.message',
      body: '',
      streamSessionId: 'ss-c2-crash',
      status: 'streaming',
    });

    await runner.executeTask({
      taskId,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-c2-crash',
    });
    expect(runner.activeTaskCount()).toBe(1);

    // 子进程异常退出（exit code 1，无 end / task-end）
    runner.handleChildExit(child, 1);

    expect(runner.activeTaskCount()).toBe(0);
    const msg = getMessageByStreamSessionId('ss-c2-crash')!;
    expect(msg.status).toBe('failed');
    const row = getTask(taskId)!;
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toContain('agent 运行时异常退出');
  });

  it('C2 幂等：正常 task-end 路径已收尾 → 事后 exit 事件 no-op（消息不被二次改写）', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);
    const taskId = seedInProgressTask('T-c2-idem');

    insertMessage({
      sessionId: '!r:home',
      sender: 'agent-bot-x1',
      eventType: 'm.room.message',
      body: '',
      streamSessionId: 'ss-c2-idem',
      status: 'streaming',
    });

    await runner.executeTask({
      taskId,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-c2-idem',
    });

    // 正常链路收尾（end stop → task-end → v2 提交验收 submitted）
    getMessageHandler(child)({ type: 'end', streamSessionId: 'ss-c2-idem', finishReason: 'stop' });
    getMessageHandler(child)({ type: 'task-end', streamSessionId: 'ss-c2-idem', taskId });
    expect(getTask(taskId)!.status).toBe('submitted');

    // 迟到的 exit 事件不得把已收尾的任务/消息改成 failed
    expect(() => runner.handleChildExit(child, 1)).not.toThrow();
    expect(getTask(taskId)!.status).toBe('submitted');
  });

  it('C2：非 in_progress 状态的任务（如 paused）不被崩溃收尾改写（状态机合法性）', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);
    const taskId = seedInProgressTask('T-c2-paused');
    transitionTaskStatus(taskId, 'paused'); // in_progress → paused（被抢占）

    await runner.executeTask({
      taskId,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-c2-paused',
    });

    runner.handleChildExit(child, 1);
    expect(getTask(taskId)!.status).toBe('paused'); // paused → failed 非法，不动
  });

  // K7-2 回归锁：任务被用户暂停（先转 paused 再 abort 流）后，agent 侧
  // task-end 携带 interrupted 到达时不得把 paused 覆盖成 cancelled——
  // 暂停语义必须保留（恢复按钮依赖 paused 状态）
  it('K7-2: 任务行已 paused 时 task-end(interrupted) 不覆盖状态', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool, 10_000);
    const taskId = seedInProgressTask('T-k7-2');
    transitionTaskStatus(taskId, 'paused'); // 用户暂停在先

    await runner.executeTask({
      taskId,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-k7-2',
    });

    // abort 后子进程时序：end(interrupted) → task-end
    getMessageHandler(child)({ type: 'end', streamSessionId: 'ss-k7-2', finishReason: 'interrupted' });
    getMessageHandler(child)({ type: 'task-end', streamSessionId: 'ss-k7-2', taskId });

    expect(getTask(taskId)!.status).toBe('paused');
  });

  // K7-3 回归锁：任务暂停/取消联动中断——按 executionSessionId 匹配活跃流
  // 发 abort（kickoff 驱动的流是 ephemeral，taskId=null，不能按 taskId 匹配）
  it('K7-3: abortTasksBySession 匹配会话 → 发 abort 到对应 streamSessionId', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);

    await runner.executeTask({
      taskId: null, // kickoff 驱动的 ephemeral 流——taskId 为 null 是常态
      executionSessionId: 'sess-exec-1',
      body: 'kickoff',
      streamSessionId: 'ss-eph-1',
    });

    expect(runner.abortTasksBySession('sess-exec-1')).toBe(true);
    expect(child.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'abort', streamSessionId: 'ss-eph-1' }),
      expect.any(Function),
    );
    // 活跃表不清理——abort 后由 end/task-end 正常收尾（与 abortStream 同语义）
    expect(runner.activeTaskCount()).toBe(1);
  });

  it('K7-3: abortTasksBySession 无匹配会话 → false 且不发 abort', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);

    await runner.executeTask({
      taskId: null,
      executionSessionId: 'sess-exec-1',
      body: 'kickoff',
      streamSessionId: 'ss-eph-2',
    });

    const sendCallsBefore = (child.send as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(runner.abortTasksBySession('sess-other')).toBe(false);
    const sendCallsAfter = (child.send as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(sendCallsAfter).toBe(sendCallsBefore);
  });
});

  it('task-op 桥路由（2026-11-09）：list_workgroups / 未知 op → 主进程执行 → 应答原路回送（hub 未连接人话透传）', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);
    await runner.executeTask({
      taskId: null,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-taskop',
    });

    // list_workgroups：测试环境无 hub 连接 → 主进程侧执行落到人话错误（ok:false 透传）
    // waitFor 放宽 10s：首次触发 task-tools 动态 import，冷启实测可近 1s（默认预算贴线）
    getMessageHandler(child)({ type: 'task-op', requestId: 'req-tw', op: 'list_workgroups' });
    await vi.waitFor(() => {
      const calls = (child.send as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
      const reply = calls.find(
        (m) => (m as { type?: string }).type === 'task-op:result' && (m as { requestId?: string }).requestId === 'req-tw',
      ) as { ok?: boolean; error?: string } | undefined;
      expect(reply).toBeDefined();
      expect(reply!.ok).toBe(false);
      expect(reply!.error).toContain('hub 未连接');
    }, 10_000);

    // 未知 op：人话错误回送
    getMessageHandler(child)({ type: 'task-op', requestId: 'req-x', op: 'nonsense' });
    await vi.waitFor(() => {
      const calls = (child.send as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
      const reply = calls.find(
        (m) => (m as { type?: string }).type === 'task-op:result' && (m as { requestId?: string }).requestId === 'req-x',
      ) as { ok?: boolean; error?: string } | undefined;
      expect(reply!.ok).toBe(false);
      expect(reply!.error).toContain('未知 task-op');
    });
  });

  it('process-op 桥路由（E-A）：list/kill 请求 → 主进程执行 → 应答原路回送', async () => {
    // 真实语义：登记一个真 sleeper 组，经消息桥 list 应答带出成员
    const sleeper = spawn('sleep', ['60'], { stdio: 'ignore', detached: true });
    sleeper.unref();
    registerProcessGroup('ss-procop', sleeper.pid!);
    try {
      const child = mkMockChild();
      const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
      await warmPool.warm('inst1');
      const runner = mkRunner(warmPool);
      await runner.executeTask({
        taskId: null,
        executionSessionId: '!r:home',
        body: 'x',
        streamSessionId: 'ss-procop',
      });

      getMessageHandler(child)({ type: 'process-op', requestId: 'req-1', op: 'list', streamSessionId: 'ss-procop' });
      await new Promise((r) => setTimeout(r, 200));
      const calls = (child.send as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
      const reply = calls.find(
        (m) => (m as { type?: string }).type === 'process-op:result' && (m as { requestId?: string }).requestId === 'req-1',
      ) as { ok?: boolean; payload?: { groups?: Array<{ pgid: number; members: Array<{ pid: number }> }> } } | undefined;
      expect(reply?.ok).toBe(true);
      expect(reply!.payload!.groups!.some((g) => g.members.some((mem) => mem.pid === sleeper.pid))).toBe(true);

      // kill 应答：按 pid 击杀 + requestId 透传
      getMessageHandler(child)({ type: 'process-op', requestId: 'req-2', op: 'kill', streamSessionId: 'ss-procop', pid: sleeper.pid! });
      await vi.waitFor(
        () => {
          expect(() => process.kill(sleeper.pid!, 0)).toThrow();
        },
        { timeout: 3000, interval: 50 },
      );
      const calls2 = (child.send as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
      const reply2 = calls2.find(
        (m) => (m as { type?: string }).type === 'process-op:result' && (m as { requestId?: string }).requestId === 'req-2',
      ) as { ok?: boolean; payload?: { killedGroups?: number } } | undefined;
      expect(reply2?.ok).toBe(true);
      expect(reply2!.payload!.killedGroups).toBe(1);
    } finally {
      try {
        process.kill(sleeper.pid!, 'SIGKILL');
      } catch {
        // 已被击杀
      }
      __clearRegistryForTest();
    }
  });


// === 2026-10-14 EPIPE 主进程崩溃回归锁（第二轮终止验收实录）===
// 时序：中断级联杀死 PM runtime → 子链 settle 的 task_reply 在途 →
// routeTaskReply → notifyTaskReply → child.send 打向已死通道 → EPIPE 同步
// 抛穿 IPC handler → Uncaught Exception 弹窗。护栏语义：目标已死 = 消息合法
// 不可达，warn 记痕丢弃，绝不抛穿。
describe('AgentRunner 父→子发信护栏（EPIPE 死通道）', () => {
  async function startWithDeadChannel(): Promise<{
    runner: AgentRunner;
    child: ReturnType<typeof mkDeadChannelChild>;
  }> {
    const child = mkDeadChannelChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);
    await runner.executeTask({
      taskId: null,
      executionSessionId: '!room:home',
      body: 'hi',
      streamSessionId: 'ss-epipe',
    });
    expect(runner.activeTaskCount()).toBe(1);
    return { runner, child };
  }

  it('notifyTaskReply 打向死通道 → 不抛穿（resolved）+ 消息已尝试投递', async () => {
    const { runner, child } = await startWithDeadChannel();
    await expect(
      runner.notifyTaskReply({ taskId: 't1', status: 'completed', body: '结果' } as never),
    ).resolves.toBeUndefined();
    expect(child.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'task-reply' }), expect.any(Function));
    runner.destroy();
  });

  it('notifyWriteGrantDenied 打向死通道 → 不抛穿', async () => {
    const { runner } = await startWithDeadChannel();
    expect(() => runner.notifyWriteGrantDenied(['/ws/out'])).not.toThrow();
    runner.destroy();
  });

  it('abortStream 打向死通道 → 不抛穿（中断级联主路径）', async () => {
    const { runner } = await startWithDeadChannel();
    expect(() => runner.abortStream('ss-epipe')).not.toThrow();
    runner.destroy();
  });

  it('abortTasksBySession 打向死通道 → 命中仍计 true 且不抛穿', async () => {
    const { runner } = await startWithDeadChannel();
    expect(runner.abortTasksBySession('!room:home')).toBe(true);
    runner.destroy();
  });
});

// === 2026-11-11 EPIPE 异步路径回归锁（会话停止竞速实录）===
// 时序：停止杀死 runtime（P2 前为 abortTurn，现 stopAll 急停 / abortStream）→
// 子进程退出前最后一条 task_reply 在途 →
// notifyTaskReply → child.send 写向已断管道。Node 的 EPIPE 可不同步抛，
// 而是异步投递——有 callback 进 callback，无 callback 打 'error' 事件
// （后者由 runtime-spawner 的吞并网兜底，另有专项测试）。2026-10-14 的
// 修复只堵了同步抛；本组锁「safeSend 必须传 callback 且异步错误进 warn」。
describe('AgentRunner 父→子发信护栏（EPIPE 异步投递）', () => {
  /** 异步死通道 mock：task-config 握手正常；其余消息 send 同步成功（已入队），
   * 写失败经 callback 异步投递（真实 Node 形态——同步 true + nextTick 回调 EPIPE） */
  function mkAsyncEpipeChild(): ReturnType<typeof mkDeadChannelChild> {
    const base = mkMockChild();
    const origSend = base.send as unknown as ReturnType<typeof vi.fn>;
    base.send = vi.fn((msg: unknown, cb?: (err: Error | null) => void) => {
      const type = (msg as { type?: string } | null)?.type;
      if (type === 'task-config') return origSend(msg);
      if (typeof cb === 'function') {
        const e = new Error('write EPIPE');
        (e as NodeJS.ErrnoException).code = 'EPIPE';
        process.nextTick(() => cb(e));
        return true;
      }
      return origSend(msg);
    }) as unknown as typeof base.send;
    return base;
  }

  async function startWithAsyncEpipeChannel(): Promise<{
    runner: AgentRunner;
    child: ReturnType<typeof mkDeadChannelChild>;
  }> {
    const child = mkAsyncEpipeChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);
    await runner.executeTask({
      taskId: null,
      executionSessionId: '!room:home',
      body: 'hi',
      streamSessionId: 'ss-epipe-async',
    });
    expect(runner.activeTaskCount()).toBe(1);
    return { runner, child };
  }

  it('notifyTaskReply 异步 EPIPE → safeSend 传 callback 承接 + warn 记痕 + 不抛穿', async () => {
    const { runner, child } = await startWithAsyncEpipeChannel();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await expect(
        runner.notifyTaskReply({ taskId: 't1', status: 'completed', body: '结果' } as never),
      ).resolves.toBeUndefined();
      // 契约：task-reply 消息必须带 callback 投递（异步写失败的唯一承接点）
      const sendCalls = (child.send as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c) => (c[0] as { type?: string } | null)?.type === 'task-reply',
      );
      expect(sendCalls.length).toBeGreaterThan(0);
      for (const c of sendCalls) {
        expect(typeof c[1]).toBe('function');
      }
      // 等 nextTick 的异步 EPIPE 回调落地 → 进 warn（而非 uncaught）
      await new Promise((r) => setImmediate(r));
      expect(warnSpy).toHaveBeenCalledWith(
        '父→子发信失败（目标 runtime 已退出，消息丢弃）',
        expect.objectContaining({ label: 'task-reply' }),
      );
    } finally {
      warnSpy.mockRestore();
      runner.destroy();
    }
  });
});

describe('AgentRunner process-op Windows 路由与错误透传', () => {
  it('winEngine 在场时分派到 *Win；kill 零击杀报错转 { ok: false, error }，部分击杀带 error 透传 payload', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    const runner = mkRunner(warmPool);

    const snapshotFailErr = new Error('超时');
    const snapshotTwoRoots: WinSnapshot = {
      takenAt: 9000,
      rows: new Map([
        [500, { pid: 500, ppid: 42, startMs: 1200, name: 'a.exe', command: 'cmd-500' }],
        [700, { pid: 700, ppid: 43, startMs: 1200, name: 'b.exe', command: 'cmd-700' }],
      ]),
      listeners: new Map([[8080, [500, 700]]]),
    };
    const roots = [
      { pid: 42, spawnCalledAt: 1000, spawnedAt: 1000, exitedAt: 1500, lastSeenAt: null, streamSessionId: 'ss-win-op', kept: false },
      { pid: 43, spawnCalledAt: 1000, spawnedAt: 1000, exitedAt: 1500, lastSeenAt: null, streamSessionId: 'ss-win-op', kept: false },
    ];
    const attrTwoRoots = attribute(snapshotTwoRoots, roots, []);

    const eng = {
      register: vi.fn(),
      markExited: vi.fn(() => true),
      setKept: vi.fn(() => true),
      forgetRoot: vi.fn(),
      keyOfPid: vi.fn((pid: number) => (pid === 42 || pid === 43 ? rootKeyOf(pid, 1000) : null)),
      rootsOfStream: vi.fn(() => []),
      hasRoots: vi.fn(() => true),
      refresh: vi.fn(),
      killRoots: vi.fn(),
      reapRound: vi.fn(),
      sweep: vi.fn(),
    };
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 'ss-win-op', pgid: 42, spawnedAt: 1000 });
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 'ss-win-op', pgid: 43, spawnedAt: 1000 });

    const waitReply = async (requestId: string): Promise<{ ok?: boolean; payload?: unknown; error?: string }> => {
      let found: { ok?: boolean; payload?: unknown; error?: string } | undefined;
      await vi.waitFor(() => {
        const calls = (child.send as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
        found = calls.find(
          (m) => (m as { type?: string }).type === 'process-op:result' && (m as { requestId?: string }).requestId === requestId,
        ) as { ok?: boolean; payload?: unknown; error?: string } | undefined;
        expect(found).toBeDefined();
      });
      return found!;
    };

    try {
      await runner.executeTask({
        taskId: null,
        executionSessionId: '!r:home',
        body: 'x',
        streamSessionId: 'ss-win-op',
      });
      const handler = getMessageHandler(child);

      // 1. list 快照失败 → ok=false，error 含「无法获取进程信息」
      eng.refresh.mockRejectedValueOnce(snapshotFailErr);
      handler({ type: 'process-op', requestId: 'win-list-fail', op: 'list', streamSessionId: 'ss-win-op', workspaceId: 'ws1' });
      const listFail = await waitReply('win-list-fail');
      expect(listFail.ok).toBe(false);
      expect(listFail.error).toContain('无法获取进程信息（超时）');

      // 2. kill 零击杀且带 error（快照失败）→ ok=false，error 原样透传（不能包成 ok=true 的 0 击杀）
      eng.refresh.mockRejectedValueOnce(snapshotFailErr);
      handler({ type: 'process-op', requestId: 'win-kill-fail', op: 'kill', streamSessionId: 'ss-win-op', workspaceId: 'ws1', pid: 500 });
      const killFail = await waitReply('win-kill-fail');
      expect(killFail.ok).toBe(false);
      expect(killFail.error).toBe('无法获取进程信息（超时）');

      // 3. kill 部分击杀成功（killedGroups=1）且带 error → ok=true，payload 保留 killedGroups 与 error 供 process-tools 展示
      eng.refresh.mockResolvedValueOnce({ snapshot: snapshotTwoRoots, attribution: attrTwoRoots });
      eng.killRoots.mockResolvedValueOnce({
        targets: [{ pid: 500, startMs: 1200 }, { pid: 700, startMs: 1200 }],
        outcomes: [
          { pid: 500, ok: true, status: 'kill', killed: 1 },
          { pid: 700, ok: false, status: 'kill', error: '拒绝访问' },
        ],
      });
      handler({ type: 'process-op', requestId: 'win-kill-partial', op: 'kill', streamSessionId: 'ss-win-op', workspaceId: 'ws1', port: 8080 });
      const killPartial = await waitReply('win-kill-partial');
      expect(killPartial.ok).toBe(true);
      expect(killPartial.payload).toEqual({ killedGroups: 1, refused: [], error: '拒绝访问' });

      // 4. keep by pgid（免快照）→ 走 keepRoundProcessWin 并通知引擎 setKept
      handler({ type: 'process-op', requestId: 'win-keep-ok', op: 'keep', streamSessionId: 'ss-win-op', workspaceId: 'ws1', pgid: 43 });
      const keepOk = await waitReply('win-keep-ok');
      expect(keepOk.ok).toBe(true);
      expect(keepOk.payload).toEqual({ ok: true, pgid: 43 });
      expect(eng.setKept).toHaveBeenCalledWith(43, true);
    } finally {
      __setWinEngineForTest(null);
      __clearRegistryForTest();
      runner.destroy();
    }
  });
});

// === update_task / cancel_task 的 task-op 桥路由（2026-12-24 agent 修改与取消看板任务：Task 8 增 op、Task 9 补路由锁） ===
// 两个 op 在主进程侧经动态 import 的 agent-task-edit 执行（agent 改任务 / 取消只在主进程做得到）：
// 应答原路回送、载荷是真落库结果；未知 op 路径由上方既有用例锁住。
describe('AgentRunner task-op 桥路由：update_task / cancel_task', () => {
  let runner: AgentRunner | undefined;

  beforeEach(() => {
    setupDb();
  });

  afterEach(() => {
    runner?.destroy();
    runner = undefined;
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('update_task / cancel_task 经主进程入口执行 → 应答原路回送（改标题真落库 / 取消走取消单点）', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst1');
    runner = mkRunner(warmPool);
    await runner.executeTask({
      taskId: null,
      executionSessionId: '!r:home',
      body: 'x',
      streamSessionId: 'ss-taskop-edit',
    });
    const handler = getMessageHandler(child);
    const waitReply = async (requestId: string): Promise<{ ok?: boolean; payload?: unknown; error?: string }> => {
      let reply: { ok?: boolean; payload?: unknown; error?: string } | undefined;
      await vi.waitFor(
        () => {
          const calls = (child.send as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
          reply = calls.find(
            (m) =>
              (m as { type?: string }).type === 'task-op:result' &&
              (m as { requestId?: string }).requestId === requestId,
          ) as typeof reply;
          expect(reply).toBeDefined();
        },
        10_000,
      );
      return reply!;
    };

    const t = insertTask({ workspaceId: 'ws1', title: '原标题', creatorUserId: '@owner:home' });

    handler({
      type: 'task-op',
      requestId: 'req-upd',
      op: 'update_task',
      input: { taskId: t.id, workspaceId: 'ws1', patch: { title: '新标题' } },
    });
    const upd = await waitReply('req-upd');
    expect(upd.ok).toBe(true);
    expect(upd.payload).toMatchObject({ id: t.id, title: '新标题', queued: false });
    expect(getTask(t.id)!.title).toBe('新标题');

    handler({
      type: 'task-op',
      requestId: 'req-cancel',
      op: 'cancel_task',
      input: { taskId: t.id, workspaceId: 'ws1' },
    });
    const cancelled = await waitReply('req-cancel');
    expect(cancelled.ok).toBe(true);
    expect(cancelled.payload).toEqual({ id: t.id, status: 'cancelled' });
    expect(getTask(t.id)!.status).toBe('cancelled');
  });
});
