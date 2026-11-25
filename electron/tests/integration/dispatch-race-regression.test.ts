// electron/tests/integration/dispatch-race-regression.test.ts
//
// 调度线性化 P1 第一回归锁——S00971840《发票智能制证 mcp 工具》18:02:47-18:03:23
// 实录竞态重放（spec 2026-11-22-dispatch-scheduling §4.1/§4.3/§4.4）：
//
//   18:02:47 子 agent request_human（ENDPOINT 冲突 D/E/F）
//   18:02:54 runtime exit code=0（回合边界）
//   18:02:55 task 51249526 run2 → failed「agent 运行时异常退出（exit code=0）」
//   18:03:23 用户答复 D 到达——任务已死 28 秒（stale）
//
// 竞态窗口有两个落点，测试按「主进程处理退出时读到的任务态」分两侧锁定：
//
// 侧一（exit 先赢——18:02:55 判死现场的数据形态）：提问行已落库绑 run，但
//   waiting_human 迁移未及落地，任务仍在途。旧推理「在途链未 settle → 判死
//   failed」即由此触发（实录 4/4 假失败同源）。P1 后：exit(0) 不判死——run 落
//   failed+outcome='interrupted' + 中断里程碑提示队长 followup；答复晚到不再
//   stale（落账 answered）；followup 复用同链派发第二回合（run#2）。
//
// 侧二（提问先落地——设计意图路径）：request_human 已落 waiting_human + pending
//   请求，runtime 退出（常驻失效兜底形态）到达。P1 后：等人态原样保留（未被
//   exit 判死、run 不被中断改写），答复经 answerHuman 唤醒链路续跑（同 run
//   第二回合，常驻复用）。
//
// 装配范式：真实 AgentRunner + mock child + 真实 SQLite（exit-judgment-
// convergence.test.ts / runtime-residency.test.ts 同款）；followup 派发走真实
// RouterService.routeDispatch → ledgerInsertDispatch 复用路径（task-driven-
// dispatch-chain.test.ts 同款）。基线（1403866a）上本文件侧一必须红：
// tasks.status='failed' / run 无 outcome / 无里程碑 / 答复 'stale'。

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
import { __clearRuntimeRegistryForTest } from '../../src/main/agent/runtime-registry';
import { WarmPool } from '../../src/main/agent/warm-pool';
import { RouterService } from '../../src/main/agent/router-service';
import { __resetDispatchRegistryForTest } from '../../src/main/agent/dispatch-registry';
import { ledgerInsertDispatch } from '../../src/main/agent/dispatch-task-ledger';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession } from '../../src/main/storage/sessions/repo';
import {
  insertMessage,
  getMessageByStreamSessionId,
  listMessagesBySession,
} from '../../src/main/storage/messages/repo';
import { listEventsByMessage } from '../../src/main/storage/messages/events-repo';
import { getTask } from '../../src/main/storage/tasks/repo';
import { listRuns } from '../../src/main/storage/tasks/runs-repo';
import {
  insertHumanRequest,
  getHumanRequest,
} from '../../src/main/storage/tasks/human-requests-repo';
import {
  requestHuman,
  answerHuman,
  setHumanAnswerDelivery,
} from '../../src/main/task/lifecycle-runs';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-dispatch-race-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/** beforeEach seed 的协作会话 id（insertSession 自生成 uuid，测试体经此引用） */
let sessId = '';

function setupDb(): void {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
  // inst-pm 的 agent_user_id 走 Matrix 风格 '@pm:home'——routeDispatch B2 身份
  // 反查（resolveSender）按 agent_user_id 命中；inst-sub 走 'agent-sub' 本地风格
  for (const [inst, userId] of [
    ['inst-pm', '@pm:home'],
    ['inst-sub', 'agent-sub'],
  ] as const) {
    db.prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
          default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
       VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
    ).run(inst, inst, inst);
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, 'ws', ?, ?)`,
    ).run(inst, inst, userId);
  }
  sessId = insertSession({ workspaceId: 'ws', title: 'S00971840 重放', kind: 'chat' }).id;
}

/** 真实账本生产链建 dispatch 链：in_progress + run#1 + assignee 落列 */
function seedChain(taskId: string, body: string): void {
  ledgerInsertDispatch({
    taskId,
    body,
    pmAssignmentId: 'inst-pm',
    subAssignmentId: 'inst-sub',
    sessionId: sessId,
  });
}

/** 仿真存活语义的 mock child（shutdown-preserve / exit-judgment 同模式） */
function mkMockChild(): ChildProcess & { send: ReturnType<typeof vi.fn> } {
  return {
    pid: 34567,
    on: vi.fn(),
    off: vi.fn(),
    send: vi.fn(() => true),
    kill: vi.fn(),
    connected: true,
    exitCode: null,
  } as unknown as ChildProcess & { send: ReturnType<typeof vi.fn> };
}

/** 会话内找该任务的里程碑系统消息（sender='system' + task_id 归泳道 + 含关键字） */
function findMilestone(keyword: string) {
  return listMessagesBySession(sessId).find(
    (m) => m.sender === 'system' && m.taskId !== null && m.body.includes(keyword),
  );
}

/** child.send 收到的 task-config 消息（按发送序） */
function sentTaskConfigs(child: ChildProcess): Array<Record<string, unknown>> {
  const calls = (child.send as unknown as ReturnType<typeof vi.fn>).mock.calls;
  return calls
    .map((c) => c[0] as Record<string, unknown>)
    .filter((m) => m?.type === 'task-config');
}

describe('S00971840 竞态回归锁（spec 2026-11-22-dispatch-scheduling P1）', () => {
  beforeEach(() => {
    setupDb();
    __resetDispatchRegistryForTest();
    __clearRuntimeRegistryForTest();
  });
  afterEach(() => {
    setHumanAnswerDelivery(null);
    __resetDispatchRegistryForTest();
    __clearRuntimeRegistryForTest();
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('侧一（exit 先赢）：在途回合 exit(0) → 任务不判死（run interrupted + 里程碑），答复晚到非 stale，followup 续派 run#2', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst-sub');
    const runner = new AgentRunner({
      agentAssignmentId: 'inst-sub',
      agentUserId: 'agent-sub',
      workspaceId: 'ws',
      warmPool,
      taskEndGraceMs: 60_000,
    });
    const taskId = 'T-race-exit-first';
    seedChain(taskId, 'ENDPOINT 路径冲突处理');

    // 前置：账本生产形态——in_progress + run#1 + assignee 落列
    expect(getTask(taskId)!.status).toBe('in_progress');
    expect(getTask(taskId)!.assigneeAgentId).toBe('inst-sub');
    expect(listRuns(taskId)).toHaveLength(1);
    const run1 = listRuns(taskId)[0]!;

    // 第一回合在途：流式行 + executeTask 注册活跃回合
    insertMessage({
      sessionId: sessId,
      sender: 'agent-sub',
      eventType: 'm.room.message',
      body: '',
      streamSessionId: 'ss-race-r1',
      status: 'streaming',
    });
    await runner.executeTask({
      taskId,
      executionSessionId: sessId,
      body: '第一回合',
      streamSessionId: 'ss-race-r1',
    });
    expect(runner.activeTaskCount()).toBe(1);

    // 竞态窗口构造（18:02:47→18:02:54 实录数据形态）：子 agent 的提问行已落库
    // 绑 run#1，waiting_human 迁移未及落地——主进程判死时读到的任务态仍是
    // in_progress。insertHumanRequest 是 requestHuman 的落行组件（生产中由
    // request_human 工具触发），直构此中间态即被测竞态本身
    const req = insertHumanRequest({
      sessionId: sessId,
      kind: 'question',
      title: '结构性阻碍：ENDPOINT 路径已被占用',
      prompt: '请选择处理方案 D/E/F',
      taskId,
      runId: run1.id,
      timeoutPolicy: 'keep_waiting',
    });
    expect(getTask(taskId)!.status).toBe('in_progress');

    // 18:02:54 重放：runtime 先退（回合制正常自退 exit 0）
    runner.handleChildExit(child, 0);

    // —— 红点断言（基线此处全灭：failed / 无 outcome / 无里程碑）——
    // 断言 1：任务不判死（等队长 followup 续派）
    expect(getTask(taskId)!.status).toBe('in_progress');
    // 断言 2：run 诚实记录中断（run/task 解耦特例）
    const runsAfterExit = listRuns(taskId);
    expect(runsAfterExit).toHaveLength(1);
    expect(runsAfterExit[0]!.status).toBe('failed');
    expect(runsAfterExit[0]!.outcome).toBe('interrupted');
    // 断言 3：中断里程碑（sender='system'，task_id 归泳道，正文内嵌 taskId）
    const milestone = findMilestone('中断');
    expect(milestone).toBeDefined();
    expect(milestone!.taskId).toBe(taskId);
    expect(milestone!.body).toContain(taskId);
    // 消息行诚实呈现中断（final 文案「回合中断」而非「异常退出」）
    const msg = getMessageByStreamSessionId('ss-race-r1')!;
    expect(msg.status).toBe('failed');
    const final = listEventsByMessage(msg.id).filter((e) => e.eventType === 'final').pop();
    expect(final?.payload.error).toBe('回合中断（可续派）');
    // 断言 4：中断不顶替等人请求（interruptRunForRestart 无 supersede——
    // 对照 failRun 的 supersedePendingByRun；基线上 failRun 会把此行顶替掉）
    expect(getHumanRequest(req.id)!.status).toBe('pending');

    // 18:03:23 重放：答复晚到。基线上请求已被 failRun 顶替 → 'stale'
    // （「答复落在死任务上」实录原文）；P1 后任务未死 → 答复落账 answered
    // （此时无活动 run，不唤醒不等注入——链路等队长 followup，P1 §4.3 语义）
    const disposition = answerHuman(req.id, { selected: ['D'], text: '按 D 方案落地' }, 'local-node');
    expect(disposition.disposition).toBe('answered');
    expect(getHumanRequest(req.id)!.status).toBe('answered');
    expect(getTask(taskId)!.status).toBe('in_progress');

    // 队长 followup 第二回合（真实生产链）：dispatch event → RouterService
    // routeDispatch → ledgerInsertDispatch 复用路径（authoritativeReset +
    // startRun run#2）→ 真实 runner 收到第二回合 task-config
    const svc = new RouterService({ runners: new Map([['inst-sub', runner]]) });
    await svc.routeEvent(
      {
        getType: () => 'io.momo-studio.dispatch',
        getContent: () => ({
          body: '第二回合：按裁决 D 落地',
          task_id: taskId,
          dispatch_from: 'inst-pm',
          dispatch_to: 'inst-sub',
          sub_stream_session_id: 'ss-race-r2',
          followup_round: true,
        }),
        getSender: () => '@pm:home',
        getRoomId: () => sessId,
        getId: () => `$evt-race-r2-${Math.random()}:home`,
        getTs: () => Date.now(),
        isRedacted: () => false,
      } as never,
      '@pm:home',
      sessId,
      'inst-sub',
    );

    // 断言 5：run#2 产生、任务推进（复位 in_progress、上轮 errorMessage 清账）
    const runs = listRuns(taskId);
    expect(runs).toHaveLength(2);
    expect(runs[1]!.runNo).toBe(2);
    expect(runs[1]!.status).toBe('running');
    expect(runs[1]!.executionSessionId).toBe(sessId);
    expect(getTask(taskId)!.status).toBe('in_progress');
    expect(getTask(taskId)!.errorMessage).toBeNull();
    // 第二回合已派发到子 agent（同 taskId 续链）
    const cfgs = sentTaskConfigs(child);
    expect(cfgs).toHaveLength(2);
    expect(cfgs[1]!.taskId).toBe(taskId);
    expect(cfgs[1]!.body).toBe('第二回合：按裁决 D 落地');
  });

  it('侧二（提问先落地）：waiting_human 后 exit(0) → 等人态原样保留，答复唤醒链路续跑', async () => {
    const child = mkMockChild();
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm('inst-sub');
    const runner = new AgentRunner({
      agentAssignmentId: 'inst-sub',
      agentUserId: 'agent-sub',
      workspaceId: 'ws',
      warmPool,
      taskEndGraceMs: 60_000,
    });
    const taskId = 'T-race-wait-first';
    seedChain(taskId, 'TOOL id 冲突处理');
    const run1 = listRuns(taskId)[0]!;

    insertMessage({
      sessionId: sessId,
      sender: 'agent-sub',
      eventType: 'm.room.message',
      body: '',
      streamSessionId: 'ss-wait-r1',
      status: 'streaming',
    });
    await runner.executeTask({
      taskId,
      executionSessionId: sessId,
      body: '第一回合',
      streamSessionId: 'ss-wait-r1',
    });

    // 提问先落地（真实生产者：requestHuman——requestHumanFromAgent 的底层，
    // 生产时序为回合内 request_human 工具先行落 waiting_human）
    const req = requestHuman({
      sessionId: sessId,
      kind: 'question',
      title: 'ID 冲突：TOOL 90041-44 已被占用',
      prompt: '请选择处理方案 A/B/C',
      taskId,
      runId: run1.id,
    });
    expect(getTask(taskId)!.status).toBe('waiting_human');

    // runtime 退出到达（常驻失效兜底形态——standby 超时自杀 / 外部击杀）
    runner.handleChildExit(child, 0);

    // 退出确被处理过（消息行诚实落中断文案），但等人态原样保留：
    // 任务不被判死、run 不被中断改写（failTaskOnCrash 仅收 in_progress——
    // waiting_human 由常驻 + 答复唤醒承接，§4.4「waiting 原样保留」同哲学）
    expect(getMessageByStreamSessionId('ss-wait-r1')!.status).toBe('failed');
    expect(getTask(taskId)!.status).toBe('waiting_human');
    const runsAfterExit = listRuns(taskId);
    expect(runsAfterExit).toHaveLength(1);
    expect(runsAfterExit[0]!.status).toBe('waiting_human');
    expect(getHumanRequest(req.id)!.status).toBe('pending');
    // 等人态不是中断——无里程碑（真中断才提示队长 followup）
    expect(findMilestone('中断')).toBeUndefined();

    // 答复晚到 → 链路接管：注册 kickoff（生产装配位实为 sandbox/ipc.handlers.ts
    // 的 registerSandboxIpc → setHumanAnswerDelivery 接线，非 router-bootstrap），
    // 按生产形态唤醒该会话的常驻 runtime 续跑同任务第二回合
    const kickoffs: Array<{ sessionId: string; body: string }> = [];
    let round2: Promise<unknown> | null = null;
    setHumanAnswerDelivery((sessionId, body) => {
      kickoffs.push({ sessionId, body });
      round2 = runner.executeTask({
        taskId,
        executionSessionId: sessionId,
        body,
        streamSessionId: 'ss-wait-r2',
      });
    });
    try {
      const disposition = answerHuman(req.id, { selected: ['A'] }, 'local-node');
      // 答复被消费：resumeFromWaiting（run 复活 running + 任务 in_progress）
      // + 【人工答复】注入 + 常驻链第二回合
      expect(disposition.disposition).toBe('answered');
      expect(getTask(taskId)!.status).toBe('in_progress');
      expect(listRuns(taskId)[0]!.status).toBe('running');
      expect(kickoffs).toHaveLength(1);
      expect(kickoffs[0]!.sessionId).toBe(sessId);
      expect(kickoffs[0]!.body).toContain('【人工答复】');
      expect(kickoffs[0]!.body).toContain('A');
      if (!round2) throw new Error('kickoff 未触发第二回合');
      await round2;
      const cfgs = sentTaskConfigs(child);
      expect(cfgs).toHaveLength(2);
      expect(cfgs[1]!.taskId).toBe(taskId);
      expect(String(cfgs[1]!.body)).toContain('人工答复');
      expect(runner.activeTaskCount()).toBe(1);
    } finally {
      setHumanAnswerDelivery(null);
    }
  });
});
