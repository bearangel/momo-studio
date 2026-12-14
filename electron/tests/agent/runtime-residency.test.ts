// electron/tests/agent/runtime-residency.test.ts
//
// runtime 任务期常驻（spec 2026-11-22-dispatch-scheduling §4.1，Task 6）：
//   - 回合收尾且 agent 名下有 waiting_human 的 dispatch 工作 → releaseResident
//     （child 不 kill，residentCount=1）——常驻判定查询键 assignee_agent_id
//   - 回合收尾且任务终态（dispatch 链交回即完成 completed）→ release（kill，
//     residentCount=0）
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

// runTaskChatLoop 直调需要（standby 自杀兜底用例）：LLM provider mock
vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

import { AgentRunner } from '../../src/main/agent/agent-runner';
import { WarmPool } from '../../src/main/agent/warm-pool';
import { ledgerInsertDispatch } from '../../src/main/agent/dispatch-task-ledger';
import {
  runTaskChatLoop,
  createStandbyWatchdog,
  __setActiveStandbyWatchdogForTest,
  type StandbyWatchdogController,
  type RuntimeContext,
} from '../../src/main/agent/runtime-entry';
import { createLLMProvider, type StreamDelta } from '../../src/main/agent/llm-provider';
import type { RuntimeConfig, TaskConfig } from '../../src/main/agent/runtime-config';
import { buildToolRegistry } from '../../src/main/agent/tools';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';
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

  it('回合收尾且无等待工作（dispatch 交回即完成）→ release（kill）', async () => {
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
    // 2026-11-29 设计 D13：task-end 收尾经 submitRun 入口直转落定函数——链交回
    // 即完成（completed 非等待工作，照常销毁）
    const taskId = seedDispatchTask('T-done', { autoAccept: true });

    await executeRound(runner, taskId, 'ss-done');
    finishRound(child, 'ss-done');

    // 无等待工作 → 按现状销毁（completed 终态非常驻语义——链已交付，子 agent 无责等待）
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

    // 新回合自己的收尾正常：taskB 交回即完成（D13——dispatch 链 submitRun 入口
    // 直转落定函数，不再停 submitted）
    handler({ type: 'end', streamSessionId: 'ss-r2', finishReason: 'stop' });
    handler({ type: 'task-end', streamSessionId: 'ss-r2' });
    expect(runner.activeTaskCount()).toBe(0);
    expect(getTask(taskB)!.status).toBe('completed');
    // 旧任务不受串扰，仍等人
    expect(getTask(taskA)!.status).toBe('waiting_human');
    // taskB 收尾时 taskA 仍 waiting → 第二次常驻（同 agent 条目覆写，不 kill）
    expect(child.kill).not.toHaveBeenCalled();
    expect(warmPool.residentCount()).toBe(1);
  });

  // === 作用域化常驻判定（T6：hasWaitingDispatchWork 按 runner 的 teamId 过滤） ===
  //
  // 2026-12-01 团队作用域设计——每个作用域一份 runner，等待工作也按作用域归属判定：
  // 等待链挂在团队会话上时，基础作用域 runner（teamId=null）不认领、团队作用域
  // runner（teamId='team-1'）认领；**正向两例同样在场**（T6 评审 Important 1）：
  // 无团队会话的等待链 → 基础作用域 runner 认领（锁 `IS NULL` 分支不得退化恒假
  // ——生产唯一构造点 registerTaskDrivenRuntime 只产出 null/字符串，缺省 undefined
  // 不可依赖）、别队会话的等待链 → team-1 runner 不认领（锁字符串分支不放宽成全量）。
  // teamId 缺省（旧构造 / 既有测试）不拼团队条件——INNER JOIN 本身仍排除执行会话
  // 为空 / 已删的行（生产不可达）。构造照上面 §4.1 用例：真实 runner + 假 child +
  // waiting_human 链行，任务侧判定（周期侧同 SQL 同过滤，不单列）。
  describe('作用域化常驻判定（T6）', () => {
    /** teams 行先行（sessions.team_id FK → teams；leader 指向既有成员行 inst-sub） */
    function seedTeam(id: string, name: string): void {
      getDb()
        .prepare(
          `INSERT OR IGNORE INTO teams (id, workspace_id, name, icon_emoji, leader_instance_id)
           VALUES (?, 'ws', ?, '⛰️', 'inst-sub')`,
        )
        .run(id, name);
    }

    /** 会话（teamId 缺省 = NULL，即基础作用域的会话形态）+ 挂在该会话上的
     *  waiting_human 派发链（判定两侧共用同一个数据面） */
    function seedWaitingChainInSession(teamId?: string): string {
      if (teamId !== undefined) seedTeam(teamId, teamId === 'team-1' ? '甲队' : '乙队');
      const teamSess = insertSession({
        workspaceId: 'ws',
        title: teamId ? `${teamId} 会话` : '无团队会话',
        sessionType: 'collab',
        ...(teamId !== undefined ? { teamId } : {}),
      }).id;
      const t = insertTask({
        origin: 'dispatch',
        workspaceId: 'ws',
        title: 'T-scoped-wait',
        status: 'in_progress',
        creatorUserId: 'agent:inst-pm',
        assigneeAgentId: 'inst-sub',
        executionSessionId: teamSess,
        sourceSessionId: teamSess,
        startedAt: Date.now(),
      });
      // 直写等待态（仅造数据——生产写路径红线不变；release 决策读的就是它）
      getDb()
        .prepare('UPDATE tasks SET status = ? WHERE id = ?')
        .run('waiting_human', t.id);
      return t.id;
    }

    function mkScopedRunner(warmPool: WarmPool, teamId?: string | null): AgentRunner {
      return new AgentRunner({
        agentAssignmentId: 'inst-sub',
        agentUserId: 'agent-sub',
        workspaceId: 'ws',
        warmPool,
        taskEndGraceMs: 10_000,
        ...(teamId === undefined ? {} : { teamId }),
      });
    }

    it('团队会话有等待链 → 基础作用域 runner（teamId=null）不收为常驻', async () => {
      seedWaitingChainInSession('team-1');
      const child = mkMockChild();
      const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
      await warmPool.warm('inst-sub');
      const runner = mkScopedRunner(warmPool, null);

      const taskId = seedWaitingChainInSession('team-1');
      await executeRound(runner, taskId, 'ss-base');
      finishRound(child, 'ss-base');

      // 等待链挂在团队会话上 → 基础作用域不认领：按无等待工作处置（kill、不入常驻表）
      expect(child.kill).toHaveBeenCalled();
      expect(warmPool.residentCount()).toBe(0);
    });

    it('同团队会话有等待链 → 团队作用域 runner（teamId=team-1）收为常驻', async () => {
      seedWaitingChainInSession('team-1');
      const child = mkMockChild();
      const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
      await warmPool.warm('inst-sub');
      const runner = mkScopedRunner(warmPool, 'team-1');

      const taskId = seedWaitingChainInSession('team-1');
      await executeRound(runner, taskId, 'ss-team');
      finishRound(child, 'ss-team');

      // 作用域归属一致 → 常驻（不 kill、入表）；活跃表清理照旧
      expect(child.kill).not.toHaveBeenCalled();
      expect(warmPool.residentCount()).toBe(1);
      expect(runner.activeTaskCount()).toBe(0);
    });

    it('teamId 缺省（旧构造 / 既有测试）→ 全量语义不变：团队会话等待链照常常驻', async () => {
      seedWaitingChainInSession('team-1');
      const child = mkMockChild();
      const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
      await warmPool.warm('inst-sub');
      // 不传 teamId——回归锁：作用域化不得改变缺省构造的既有行为
      const runner = mkScopedRunner(warmPool);

      const taskId = seedWaitingChainInSession('team-1');
      await executeRound(runner, taskId, 'ss-legacy');
      finishRound(child, 'ss-legacy');

      expect(child.kill).not.toHaveBeenCalled();
      expect(warmPool.residentCount()).toBe(1);
    });

    it('无团队会话有等待链 → 基础作用域 runner（teamId=null）收为常驻（T6 评审 Important 1：IS NULL 分支正向锁）', async () => {
      // 生产唯一构造点 registerTaskDrivenRuntime 只产出 null / 字符串——基础作用域
      // agent（非团队成员）的任务期常驻全靠这一分支。若 `IS NULL` 退化恒假，
      // 本用例红（基础作用域 agent 静默失去任务期常驻）；上方反向用例不设防。
      const taskId = seedWaitingChainInSession(); // 不带 teamId → sessions.team_id IS NULL
      const child = mkMockChild();
      const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
      await warmPool.warm('inst-sub');
      const runner = mkScopedRunner(warmPool, null);

      await executeRound(runner, taskId, 'ss-null');
      finishRound(child, 'ss-null');

      expect(child.kill).not.toHaveBeenCalled();
      expect(warmPool.residentCount()).toBe(1);
      expect(runner.activeTaskCount()).toBe(0);
    });

    it('别队（team-2）会话有等待链 → team-1 作用域 runner 不认领（字符串分支不放宽成全量）', async () => {
      // 只种别队的链：team-1 runner 若把 `s.team_id = ?` 放宽成全量（变异），本用例红
      const taskId = seedWaitingChainInSession('team-2'); // 等待链挂在别队会话上
      const child = mkMockChild();
      const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
      await warmPool.warm('inst-sub');
      const runner = mkScopedRunner(warmPool, 'team-1');

      await executeRound(runner, taskId, 'ss-cross');
      finishRound(child, 'ss-cross');

      // 别队的链不归 team-1 认领：按无等待工作处置（kill、不入常驻表）
      expect(child.kill).toHaveBeenCalled();
      expect(warmPool.residentCount()).toBe(0);
      expect(runner.activeTaskCount()).toBe(0);
    });
  });

  // === standby 自杀兜底按回合解装（评审 Important 修复的回归锁） ===
  //
  // 修复前缺陷：watchdog 只按入站 IPC 判活跃——长回合（长 bash / 长 LLM，无
  // steer/回执/op 入站）自 task-config 起入站为零，回合墙钟 >15min 即被
  // exit(0) 击杀健康回合（父进程存活时 safetyTimer 未武装，无兜底）。
  // 修复后：task-config 回合入口递增活跃计数并 disarm；所有并发活跃回合退出
  // （runTaskChatLoop finally 计数归零边沿）才重新 arm；standby 段 15min 自杀兜底不变（防孤儿语义不弱化）。
  // 构造：runTaskChatLoop 直调（runtime-task-driven.test.ts 同款 mock 面）+
  // 可注入时钟的 createStandbyWatchdog（review 建议：WarmPool setResidentIdleMs
  // 先例）。嵌套本 describe 共享 setupDb（runChatLoop 的会话重建触 DB）。

  function sleepMs(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** MemoryProvider stub（runtime-task-driven.test.ts 同款——空上下文即可） */
  const watchdogMemoryProvider: MemoryProvider = {
    getTaskContext: async () => null,
    getConversationContext: async () => ({ messages: [] }),
    getAgentContext: async () => ({ preferences: [], learnedPatterns: [] }),
    getUserContext: async () => ({ preferences: [] }),
    getWorkspaceContext: async () => null,
    getPinnedContext: async () => ({ hint: '', truncatedCount: 0, pinnedIds: [] }),
    searchMemories: async () => { throw new Error('测试 stub 不落库'); },
    saveMemory: async () => { throw new Error('测试 stub 不落库'); },
    deleteMemory: async () => { throw new Error('测试 stub 不落库'); },
  };

  function makeWatchdogConfig(): RuntimeConfig {
    return {
      agentAssignmentId: 'inst-sub',
      agentUserId: 'agent-sub',
      systemPrompt: 'You are a test bot.',
      modelName: 'test-model',
      llmApiKey: 'test-key',
      workspaceDir: '/tmp/test',
      workspaceId: 'ws',
      role: 'standalone',
      contextWindow: 0,
      outputTokens: 0,
      subAgents: [],
      skills: [],
      mcpNames: [],
      allowedTools: [],
      deniedTools: [],
      isLeader: false,
      devMode: false,
      maxToolCalls: 10,
    };
  }

  function makeWatchdogContext(streamSessionId = 'watchdog-session'): RuntimeContext {
    const mockWsFs = {
      readFile: vi.fn().mockResolvedValue(Buffer.from('')),
      writeFile: vi.fn().mockResolvedValue(undefined),
      listDir: vi.fn().mockResolvedValue([]),
    } as unknown as WorkspaceFS;
    const mockSkillRegistry = {
      list: () => [],
      getIndex: () => '',
    } as unknown as RuntimeContext['skillRegistry'];
    return {
      wsFs: mockWsFs,
      skillRegistry: mockSkillRegistry,
      tools: [],
      systemPrompt: 'You are a helpful assistant.',
      workspaceId: 'ws',
      workspaceDir: '/tmp/test',
      creatorUserId: '@o',
      roomId: '!r:home',
      streamSessionId,
      sendStreamChunk: () => {},
      toolModules: buildToolRegistry({
        wsFs: mockWsFs,
        workspaceId: 'ws',
        workspaceDir: '/tmp/test',
        creatorUserId: '@o',
        skillRegistry: mockSkillRegistry,
        streamSessionId,
        roomId: '!r:home',
        sendStreamChunk: () => {},
        permissionConfig: { allowedTools: [], deniedTools: [] },
      }),
    };
  }

  describe('standby 自杀兜底按回合解装（评审 Important）', () => {
    it('活跃回合不自杀；转 standby 后超阈值自杀兜底仍生效', async () => {
      // 可控时钟 + 微缩阈值（suicideMs=1000 / intervalMs=5，快进 ±2000 即模拟 ±15min+）
      let clockNow = 1_000_000;
      const exits: number[] = [];
      let watchdogRef: StandbyWatchdogController | null = null;
      const watchdog = createStandbyWatchdog({
        now: () => clockNow,
        suicideMs: 1_000,
        intervalMs: 5,
        exit: (code) => {
          exits.push(code);
          watchdogRef?.disarm(); // 模拟进程已死——计时器随之消失，防重复记录
          return undefined as never;
        },
      });
      watchdogRef = watchdog;
      const originalSend = process.send;
      process.send = ((_msg: unknown, callback?: (err: Error | null) => void): boolean => {
        if (callback) callback(null);
        return true;
      }) as NonNullable<typeof process.send>;
      // 保护桩：任何意外路径真调 process.exit 不杀测试进程（不对其断言）
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      __setActiveStandbyWatchdogForTest(watchdog);
      __setMemoryProviderForTest(watchdogMemoryProvider);
      watchdog.arm(); // 模拟 main() boot 装甲
      try {
        // 活跃回合：provider 挂起不返回——模拟长 bash 回合（零入站、零出站、零终态）
        let releaseRound!: () => void;
        const hang = new Promise<void>((resolve) => {
          releaseRound = resolve;
        });
        vi.mocked(createLLMProvider).mockReturnValue({
          chat: vi.fn(),
          chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
            await hang;
            yield { type: 'done', finishReason: 'stop' as const };
          }),
        });

        const roundPromise = runTaskChatLoop(
          {
            type: 'task-config',
            taskId: 'task-watchdog',
            executionSessionId: '!r:home',
            body: 'x',
            streamSessionId: 'ss-watchdog',
          } as TaskConfig,
          makeWatchdogConfig(),
          makeWatchdogContext('ss-watchdog'),
        );

        // 快进 15min+（远超阈值）：回合进行中——watchdog 已在回合入口解除，不退出
        clockNow += 2_000;
        await sleepMs(50);
        expect(exits).toEqual([]);

        // 回合收尾 → 计数归零重新武装转 standby → 快进超阈值 → 自杀 exit(0)
        releaseRound();
        await roundPromise;
        clockNow += 2_000;
        await sleepMs(50);
        expect(exits).toEqual([0]);
      } finally {
        __setActiveStandbyWatchdogForTest(null);
        watchdog.disarm();
        __resetMemoryProviderForTest();
        process.send = originalSend;
        exitSpy.mockRestore();
      }
    });

    it('并发双回合（spec §5.4，Review Focus #5）：回合 A 挂起期间回合 B 结束不误重装看门狗；待回合 A 也结束后才武装并超阈值退出', async () => {
      let clockNow = 1_000_000;
      const exits: number[] = [];
      let watchdogRef: StandbyWatchdogController | null = null;
      const watchdog = createStandbyWatchdog({
        now: () => clockNow,
        suicideMs: 1_000,
        intervalMs: 5,
        exit: (code) => {
          exits.push(code);
          watchdogRef?.disarm();
          return undefined as never;
        },
      });
      watchdogRef = watchdog;
      const originalSend = process.send;
      process.send = ((_msg: unknown, callback?: (err: Error | null) => void): boolean => {
        if (callback) callback(null);
        return true;
      }) as NonNullable<typeof process.send>;
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      __setActiveStandbyWatchdogForTest(watchdog);
      __setMemoryProviderForTest(watchdogMemoryProvider);
      watchdog.arm();
      let releaseA: (() => void) | undefined;
      let roundA: Promise<void> | undefined;
      try {
        const hangA = new Promise<void>((resolve) => {
          releaseA = resolve;
        });
        let markAStarted!: () => void;
        const aStarted = new Promise<void>((resolve) => {
          markAStarted = resolve;
        });

        vi.mocked(createLLMProvider)
          .mockReturnValueOnce({
            chat: vi.fn(),
            chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
              markAStarted();
              await hangA;
              yield { type: 'done', finishReason: 'stop' as const };
            }),
          })
          .mockReturnValueOnce({
            chat: vi.fn(),
            chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
              yield { type: 'done', finishReason: 'stop' as const };
            }),
          });

        // 回合 A 启动并进入慢流挂起态
        roundA = runTaskChatLoop(
          {
            type: 'task-config',
            taskId: 'task-watchdog-a',
            executionSessionId: '!r:home',
            body: 'a',
            streamSessionId: 'ss-watchdog-a',
          } as TaskConfig,
          makeWatchdogConfig(),
          makeWatchdogContext('ss-watchdog-a'),
        );
        await aStarted;

        // 并发回合 B 启动并正常结束——此时回合 A 仍活跃，不得提前 arm()
        const roundB = runTaskChatLoop(
          {
            type: 'task-config',
            taskId: 'task-watchdog-b',
            executionSessionId: '!r:home',
            body: 'b',
            streamSessionId: 'ss-watchdog-b',
          } as TaskConfig,
          makeWatchdogConfig(),
          makeWatchdogContext('ss-watchdog-b'),
        );
        await roundB;

        // 快进超阈值：回合 A 仍在跑，不得触发 exit(0)
        clockNow += 2_000;
        await sleepMs(50);
        expect(exits).toEqual([]);

        // 待回合 A 也结束 → 引用计数归零重新武装 → 快进超阈值正常触发 exit(0)
        releaseA?.();
        await roundA;
        clockNow += 2_000;
        await sleepMs(50);
        expect(exits).toEqual([0]);
      } finally {
        releaseA?.();
        await roundA?.catch(() => {});
        vi.mocked(createLLMProvider).mockReset();
        __setActiveStandbyWatchdogForTest(null);
        watchdog.disarm();
        __resetMemoryProviderForTest();
        process.send = originalSend;
        exitSpy.mockRestore();
      }
    });

    it('并发回合异常早退（spec §5.4，Review Focus #5）：回合 A 挂起期间回合 B 抛错走异常退出不误重装、不泄漏计数；回合 A 结束后归零武装并退出', async () => {
      let clockNow = 1_000_000;
      const exits: number[] = [];
      let watchdogRef: StandbyWatchdogController | null = null;
      const watchdog = createStandbyWatchdog({
        now: () => clockNow,
        suicideMs: 1_000,
        intervalMs: 5,
        exit: (code) => {
          exits.push(code);
          watchdogRef?.disarm();
          return undefined as never;
        },
      });
      watchdogRef = watchdog;
      const originalSend = process.send;
      process.send = ((_msg: unknown, callback?: (err: Error | null) => void): boolean => {
        if (callback) callback(null);
        return true;
      }) as NonNullable<typeof process.send>;
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      // 捕获并静音回合 B 预期的 stderr 异常日志（无关 stderr 原样放行）
      const originalStderrWrite = process.stderr.write.bind(process.stderr);
      const stderrLines: string[] = [];
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((
        chunk: unknown,
        ...rest: unknown[]
      ) => {
        const text = String(chunk);
        if (text.includes('runTaskChatLoop 异常:')) {
          stderrLines.push(text);
          return true;
        }
        return (originalStderrWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof process.stderr.write);
      __setActiveStandbyWatchdogForTest(watchdog);
      __setMemoryProviderForTest(watchdogMemoryProvider);
      watchdog.arm();
      let releaseA: (() => void) | undefined;
      let roundA: Promise<void> | undefined;
      try {
        const hangA = new Promise<void>((resolve) => {
          releaseA = resolve;
        });
        let markAStarted!: () => void;
        const aStarted = new Promise<void>((resolve) => {
          markAStarted = resolve;
        });

        vi.mocked(createLLMProvider)
          .mockReturnValueOnce({
            chat: vi.fn(),
            chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
              markAStarted();
              await hangA;
              yield { type: 'done', finishReason: 'stop' as const };
            }),
          })
          .mockReturnValueOnce({
            chat: vi.fn(),
            chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
              yield { type: 'text', content: '半截输出' };
              throw new Error('模拟并发回合 B 流异常');
            }),
          });

        // 回合 A 启动并进入挂起态
        roundA = runTaskChatLoop(
          {
            type: 'task-config',
            taskId: 'task-watchdog-err-a',
            executionSessionId: '!r:home',
            body: 'a',
            streamSessionId: 'ss-watchdog-err-a',
          } as TaskConfig,
          makeWatchdogConfig(),
          makeWatchdogContext('ss-watchdog-err-a'),
        );
        await aStarted;

        // 回合 B 启动后 chatStream 抛错走异常退出分支（跳过 sendTaskEndFlushed）
        const roundB = runTaskChatLoop(
          {
            type: 'task-config',
            taskId: 'task-watchdog-err-b',
            executionSessionId: '!r:home',
            body: 'b',
            streamSessionId: 'ss-watchdog-err-b',
          } as TaskConfig,
          makeWatchdogConfig(),
          makeWatchdogContext('ss-watchdog-err-b'),
        );
        await roundB;
        expect(stderrLines.some((line) => line.includes('模拟并发回合 B 流异常'))).toBe(true);

        // 回合 B 异常退出后回合 A 仍挂起：不得误重装看门狗
        clockNow += 2_000;
        await sleepMs(50);
        expect(exits).toEqual([]);

        // 随后回合 A 正常结束：引用计数准确归零（未因回合 B 早退而泄漏），重新武装并超阈值退出
        releaseA?.();
        await roundA;
        clockNow += 2_000;
        await sleepMs(50);
        expect(exits).toEqual([0]);
      } finally {
        releaseA?.();
        await roundA?.catch(() => {});
        vi.mocked(createLLMProvider).mockReset();
        __setActiveStandbyWatchdogForTest(null);
        watchdog.disarm();
        __resetMemoryProviderForTest();
        process.send = originalSend;
        exitSpy.mockRestore();
        stderrSpy.mockRestore();
      }
    });
  });
});
