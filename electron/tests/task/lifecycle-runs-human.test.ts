// electron/tests/task/lifecycle-runs-human.test.ts
//
// requestHuman / answerHuman + 【人工答复】系统注入契约锁（任务生命周期 v2 Task 11，spec §6 HITL）。
// 覆盖（brief Step 1 六用例 + Review Focus #1 两条 stale/终态窗口，共 8 组）：
//   1) requestHuman(question)：请求 pending + 任务 waiting_human + run waiting_human
//      （附 manual_action 缺省 escalate + deadlineMinutes → deadline_at）
//   2) answerHuman：请求 answered + 任务 in_progress + system 消息 1 条
//      （sender='system'、event_type='human_answer'、body 前缀【人工答复】）
//      + routeHumanAnswer 调用 1 次（忙时排队 / 闲时派发——2026-12-10 agent
//      唤醒可靠性 Task 4，leader 接待目标）
//   3) 任务取消后答复（Review Focus #1）：cancelActiveRun 后 answerHuman →
//      {disposition:'stale'} + 零消息 + 零 routeHumanAnswer
//   4) manual_action completed=false + text：同样注入（正文含说明文本与未完成）
//   5) acceptance kind 走 answerHuman → throw 契约错
//   6) 双答幂等：第二次 answerHuman → stale（零增量注入）
//   7) 终态窗口（Review Focus #1 后半）：请求仍 pending 但任务已终态 →
//      答复落库 answered 但零注入零唤醒
//   8) tool_gate 分派：无注册回调 → answered 落库不抛；注册后回调收到 (requestId, answer)
// 隔离：沿 lifecycle-runs-core.test.ts 形态——每 case 独立 tmp 目录 + closeDb；
// mock 收窄到 router / push 边界（getRouterService、pushSessionMessage），DB 真实。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// router 边界打桩：human-answer-inject 经 getRouterService 取 RouterService 单例，
// 测试恒有 router（断言投递调用形状）；routeHumanAnswer 仿真真实签名（返回 Promise）
const { routeHumanAnswerMock, pushSessionMessageMock } = vi.hoisted(() => ({
  routeHumanAnswerMock: vi.fn<(input: unknown) => Promise<void>>(),
  pushSessionMessageMock: vi.fn<(msg: unknown) => void>(),
}));
vi.mock('../../src/main/agent/router-bootstrap', () => ({
  getRouterService: () => ({ routeHumanAnswer: routeHumanAnswerMock }),
}));
// push 边界打桩：保真 spread 真实模块（其余导出原样），只替换推送函数供断言
vi.mock('../../src/main/agent/stream-relay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/agent/stream-relay')>()),
  pushSessionMessage: (msg: unknown) => pushSessionMessageMock(msg),
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertTask, getTask, updateTask } from '../../src/main/storage/tasks/repo';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { getActiveRun } from '../../src/main/storage/tasks/runs-repo';
import {
  insertHumanRequest,
  getHumanRequest,
  type HumanRequestRow,
} from '../../src/main/storage/tasks/human-requests-repo';
import { AgentUnavailableError } from '../../src/main/agent/definition-availability';
import { setPluginEnabled } from '../../src/main/plugin/registry';
// 插件总闸用例的种子（文件末尾「9)」一组）：插件行 / 启停行 / 定义 / 成员取 Task 1 夹具
import {
  AV,
  seedWorkspaces,
  seedPluginWithEnablement,
  seedPluginAgentDef,
  seedMember,
} from '../agent/availability-fixture';
import {
  startRun,
  cancelActiveRun,
  submitRun,
  acceptTask,
  requestHuman,
  answerHuman,
  setToolGateHandler,
  setHumanAnswerDelivery,
} from '../../src/main/task/lifecycle-runs';
// 注入装配（Task 14 循环依赖修复后 lifecycle-runs 不再静态引 inject——生产由
// registerSandboxIpc 注册，测试在此同款装配锁「注册→注入生效」契约）
import { deliverHumanAnswer } from '../../src/main/task/human-answer-inject';
import { handleToolGateAnswer } from '../../src/main/sandbox/write-blocked-emit';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-lifecycle-runs-human-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

// human_requests.session_id 有 FK → sessions；HITL 请求种子的会话父行
let hitlSessionId = '';

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
    .run('ws1', 'Test', '/tmp', '@owner:home');
  hitlSessionId = insertSession({ workspaceId: 'ws1', title: 'HITL', kind: 'chat' }).id;
  setHumanAnswerDelivery(deliverHumanAnswer);
  routeHumanAnswerMock.mockReset().mockResolvedValue(undefined);
  pushSessionMessageMock.mockClear();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 种一个 assigned 任务（生产合法起点：assigned → in_progress 由 startRun 投影） */
function seedAssignedTask(): string {
  const t = insertTask({
    workspaceId: 'ws1',
    title: 'T',
    creatorUserId: '@owner:home',
    assigneeAgentId: 'inst-leader',
    status: 'assigned',
  });
  return t.id;
}

/** 会话种一个 leader 成员（执行会话同构：assignee 即 leader，starter 建会时标 is_leader=1） */
function seedSessionLeader(sessionId: string): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, icon_emoji)
     VALUES ('def-1', 'Worker', 'worker', '1', 'p', 'm', '🤖')`,
  ).run();
  db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES ('inst-leader', 'ws1', 'def-1', '@inst-leader:s', 1)`,
  ).run();
  addSessionMember(sessionId, 'inst-leader', true);
}

/**
 * 种一个「所属插件在本工作空间已停用」的插件智能体当会话队长（inst-pg，名字 X）。
 * 夹具的 seedPluginWithEnablement 固定写 ws-on / ws-off 的启停行（对工作空间有外键），
 * 所以先把这两个工作空间种进来，再用生产门面 setPluginEnabled 让插件在 ws1 停用。
 */
function seedDisabledPluginSessionLeader(sessionId: string): void {
  seedWorkspaces([AV.wsOn, AV.wsOff]);
  seedPluginWithEnablement();
  setPluginEnabled(AV.pluginId, 'ws1', false);
  seedPluginAgentDef();
  seedMember('inst-pg', 'ws1', AV.pluginDef);
  addSessionMember(sessionId, 'inst-pg', true);
}

/** 取一次调用抛出的错误（没抛返回 undefined）——错误类型与文案全等分开断言用 */
function errorOf(call: () => unknown): unknown {
  try {
    call();
    return undefined;
  } catch (e) {
    return e;
  }
}

/** 会话内 system 行计数（注入断言载体；stream_session_id 供投递载荷断言复用）。
 * stream_session_id 列可空（交接行等 system 行实际是 null），类型照列标 */
function systemRows(sessionId: string): Array<{
  sender: string;
  event_type: string;
  body: string;
  stream_session_id: string | null;
}> {
  return getDb()
    .prepare(
      `SELECT sender, event_type, body, stream_session_id FROM messages WHERE session_id = ? AND sender = 'system'`,
    )
    .all(sessionId) as Array<{
    sender: string;
    event_type: string;
    body: string;
    stream_session_id: string | null;
  }>;
}

describe('1) requestHuman(question)：请求 + 任务/双 waiting_human', () => {
  it('请求 pending（keep_waiting 缺省、无 deadline）+ 任务 waiting_human + run waiting_human', () => {
    const taskId = seedAssignedTask();
    const run = startRun(taskId, { trigger: 'initial' });

    const req = requestHuman({
      sessionId: hitlSessionId,
      kind: 'question',
      title: '确认方案',
      prompt: 'A 还是 B？',
      taskId,
      runId: run.id,
      optionsJson: JSON.stringify(['A', 'B']),
    });

    expect(req.status).toBe('pending');
    expect(req.kind).toBe('question');
    expect(req.timeoutPolicy).toBe('keep_waiting');
    expect(req.deadlineAt).toBeNull();
    expect(getTask(taskId)!.status).toBe('waiting_human');
    expect(getActiveRun(taskId)!.status).toBe('waiting_human');
    // 有 run 但未绑 runId 的入参透传不改动（显式 null 保持 null）
    expect(req.runId).toBe(run.id);
  });

  it('manual_action 缺省 escalate + deadlineMinutes → deadline_at = now + 分钟', () => {
    const taskId = seedAssignedTask();
    const run = startRun(taskId, { trigger: 'initial' });
    const before = Date.now();

    const req = requestHuman({
      sessionId: hitlSessionId,
      kind: 'manual_action',
      title: '手动改配置',
      prompt: '请打开设置页',
      taskId,
      runId: run.id,
      deadlineMinutes: 30,
    });

    expect(req.timeoutPolicy).toBe('escalate');
    expect(req.deadlineAt).toBeGreaterThan(before + 29 * 60_000);
    expect(req.deadlineAt).toBeLessThan(Date.now() + 31 * 60_000);
  });

  it('无任务会话仅建请求（不动任何任务态）', () => {
    const req = requestHuman({
      sessionId: hitlSessionId,
      kind: 'question',
      title: '随便问问',
      prompt: '在吗',
    });
    expect(req.taskId).toBeNull();
    expect(req.status).toBe('pending');
  });
});

describe('2) answerHuman：answered + in_progress + 系统注入 + 投递', () => {
  it('答复落库 + 任务/run 恢复 + system 消息 1 条 + routeHumanAnswer 1 次', () => {
    const taskId = seedAssignedTask();
    const run = startRun(taskId, { trigger: 'initial' });
    seedSessionLeader(hitlSessionId);
    const req = requestHuman({
      sessionId: hitlSessionId,
      kind: 'question',
      title: '确认方案',
      prompt: 'A 还是 B？',
      taskId,
      runId: run.id,
      optionsJson: JSON.stringify(['A', 'B']),
    });

    const answer = { selected: ['A'], text: '就用 A' };
    const disp = answerHuman(req.id, answer, 'user:local');

    expect(disp).toEqual({ disposition: 'answered' });
    const row = getHumanRequest(req.id)!;
    expect(row.status).toBe('answered');
    expect(row.answerJson).toBe(JSON.stringify(answer));
    expect(row.answeredByNodeId).toBe('user:local');
    expect(row.answeredAt).not.toBeNull();
    expect(getTask(taskId)!.status).toBe('in_progress');
    expect(getActiveRun(taskId)!.status).toBe('running');

    const sys = systemRows(hitlSessionId);
    expect(sys).toHaveLength(1);
    expect(sys[0]!.event_type).toBe('human_answer');
    expect(sys[0]!.body.startsWith('【人工答复】')).toBe(true);
    expect(sys[0]!.body).toContain('已选：A');
    expect(pushSessionMessageMock).toHaveBeenCalledTimes(1);
    // T11 评审顺手项：注入消息行的 streamSessionId 原样透传 routeHumanAnswer
    //（闲时派发即回合标识；忙时排队由空闲边沿叫起新回合消费）
    expect(routeHumanAnswerMock).toHaveBeenCalledTimes(1);
    // Task 4（2026-12-10）：投递走 routeHumanAnswer——忙时排队 / 空闲边沿叫起
    // 取代 steer（旧路径把答复注进一个即将结束的回合）；分流本体由
    // router-human-answer 既有测试覆盖。载荷含且只含这四个字段——精确对象断言
    // 锁四个字段的值，紧随其后的键集断言锁「只含」
    expect(routeHumanAnswerMock).toHaveBeenCalledWith({
      sessionId: hitlSessionId,
      assignmentId: 'inst-leader',
      body: sys[0]!.body,
      streamSessionId: sys[0]!.stream_session_id,
    });
    // 载荷形状：恰好这四个键——多出任何字段（包括值为 undefined 的）都红
    expect(Object.keys(routeHumanAnswerMock.mock.calls[0]![0] as object).sort()).toEqual([
      'assignmentId',
      'body',
      'sessionId',
      'streamSessionId',
    ]);
  });
});

describe('3) 任务取消后答复（Review Focus #1）：stale 防竞态', () => {
  it('cancelActiveRun 后 answerHuman → stale + 零消息 + 零 routeHumanAnswer', () => {
    const taskId = seedAssignedTask();
    const run = startRun(taskId, { trigger: 'initial' });
    seedSessionLeader(hitlSessionId);
    const req = requestHuman({
      sessionId: hitlSessionId,
      kind: 'question',
      title: '确认方案',
      prompt: '继续吗',
      taskId,
      runId: run.id,
    });

    cancelActiveRun(taskId, '用户取消');
    expect(getHumanRequest(req.id)!.status).toBe('superseded');

    const disp = answerHuman(req.id, { text: '继续' }, 'user:local');
    expect(disp).toEqual({ disposition: 'stale' });
    expect(systemRows(hitlSessionId)).toHaveLength(0);
    expect(routeHumanAnswerMock).not.toHaveBeenCalled();
    expect(pushSessionMessageMock).not.toHaveBeenCalled();
  });
});

describe('4) manual_action completed=false + text：同样注入', () => {
  it('正文含说明文本与未完成标记，任务恢复 in_progress', () => {
    const taskId = seedAssignedTask();
    const run = startRun(taskId, { trigger: 'initial' });
    seedSessionLeader(hitlSessionId);
    const req = requestHuman({
      sessionId: hitlSessionId,
      kind: 'manual_action',
      title: '手动改配置',
      prompt: '请打开设置页改回端口',
      taskId,
      runId: run.id,
    });

    const disp = answerHuman(req.id, { completed: false, text: '权限不足改不动' }, 'user:local');

    expect(disp).toEqual({ disposition: 'answered' });
    expect(getTask(taskId)!.status).toBe('in_progress');
    const sys = systemRows(hitlSessionId);
    expect(sys).toHaveLength(1);
    expect(sys[0]!.body).toContain('未完成');
    expect(sys[0]!.body).toContain('权限不足改不动');
    expect(routeHumanAnswerMock).toHaveBeenCalledTimes(1);
  });
});

describe('5) acceptance kind 走 answerHuman → 契约错', () => {
  it('acceptance 请求 answerHuman 抛错且不落任何答复', () => {
    const taskId = seedAssignedTask();
    const run = startRun(taskId, { trigger: 'initial' });
    const req = insertHumanRequest({
      sessionId: hitlSessionId,
      kind: 'acceptance',
      title: '验收',
      taskId,
      runId: run.id,
    });

    expect(() => answerHuman(req.id, { decision: 'accept' }, 'user:local')).toThrow(/acceptance/);
    expect(getHumanRequest(req.id)!.status).toBe('pending');
    expect(systemRows(hitlSessionId)).toHaveLength(0);
    expect(routeHumanAnswerMock).not.toHaveBeenCalled();
  });

  it('不存在的请求 → 人话抛错', () => {
    expect(() => answerHuman('req-nope', { text: 'x' }, 'user:local')).toThrow(/不存在/);
  });
});

describe('6) 双答幂等：第二次 answerHuman → stale', () => {
  it('重复答复 stale，零增量注入/唤醒', () => {
    const taskId = seedAssignedTask();
    const run = startRun(taskId, { trigger: 'initial' });
    seedSessionLeader(hitlSessionId);
    const req = requestHuman({
      sessionId: hitlSessionId,
      kind: 'question',
      title: '确认方案',
      prompt: '继续吗',
      taskId,
      runId: run.id,
    });

    expect(answerHuman(req.id, { text: '继续' }, 'user:local')).toEqual({ disposition: 'answered' });
    expect(answerHuman(req.id, { text: '再想想' }, 'user:local')).toEqual({ disposition: 'stale' });

    expect(getHumanRequest(req.id)!.answerJson).toBe(JSON.stringify({ text: '继续' }));
    expect(systemRows(hitlSessionId)).toHaveLength(1);
    expect(routeHumanAnswerMock).toHaveBeenCalledTimes(1);
  });
});

describe('7) 终态窗口（Review Focus #1 后半）：pending 但任务已终态', () => {
  it('任务 completed 后答复 → answered 落库但零注入零唤醒', async () => {
    const taskId = seedAssignedTask();
    startRun(taskId, { trigger: 'initial' });
    seedSessionLeader(hitlSessionId);
    // 未绑 run、不挂等人的请求（窗口形态）：submitRun 的未决闸按 run_id 计数，
    // 不拦截——run 一路 running → submitted → accepted，请求全程 pending 未被顶替
    const req = insertHumanRequest({
      sessionId: hitlSessionId,
      kind: 'question',
      title: '窗口请求',
      prompt: '确认吗',
      taskId,
      runId: null,
    });
    updateTask(taskId, { executionSessionId: hitlSessionId });

    await submitRun(taskId, { summary: '交付' });
    await acceptTask(taskId);
    expect(getTask(taskId)!.status).toBe('completed');
    expect(getHumanRequest(req.id)!.status).toBe('pending'); // 窗口：请求未被顶替

    const disp = answerHuman(req.id, { text: '迟到答复' }, 'user:local');
    expect(disp).toEqual({ disposition: 'answered' });
    expect(getHumanRequest(req.id)!.status).toBe('answered');
    expect(systemRows(hitlSessionId)).toHaveLength(0); // 零注入
    expect(routeHumanAnswerMock).not.toHaveBeenCalled(); // 零唤醒
    expect(pushSessionMessageMock).not.toHaveBeenCalled();
  });
});

describe('8) tool_gate 分派 + 未消费兜底投递（2026-11-20 批准后续跑链）', () => {
  // 语义（spec 会话级两段式断层修复）：tool_gate 答复若未被「回合内等待方」
  // （沙箱回调返回 true）消费——即 db-pro 类两段式（agent 回合已结束）——
  // 复用 humanAnswerDelivery 注入【人工答复】并投递会话；沙箱在途形态
  // 必须不唤醒（防双驱动）。
  it('无注册回调（无人消费）：answered + 注入 1 条 + 投递派发', () => {
    seedSessionLeader(hitlSessionId);
    const taskId = seedAssignedTask();
    const run = startRun(taskId, { trigger: 'initial' });
    const req = insertHumanRequest({
      sessionId: hitlSessionId,
      kind: 'tool_gate',
      title: '写目录授权',
      taskId,
      runId: run.id,
    });

    const disp = answerHuman(req.id, { decision: 'approve' }, 'user:local');
    expect(disp).toEqual({ disposition: 'answered' });
    expect(getHumanRequest(req.id)!.status).toBe('answered');
    expect(systemRows(hitlSessionId)).toHaveLength(1);
    expect(systemRows(hitlSessionId)[0]!.body).toContain('批准');
    // 兜底投递走 routeHumanAnswer：载荷含会话 / 接待目标 / 正文（含「批准」）/
    // 与消息行共享的 streamSessionId（正文是合成文本，值断言用子串）
    expect(routeHumanAnswerMock).toHaveBeenCalledTimes(1);
    expect(routeHumanAnswerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: hitlSessionId,
        assignmentId: 'inst-leader',
        body: expect.stringContaining('批准'),
        streamSessionId: systemRows(hitlSessionId)[0]!.stream_session_id,
      }),
    );
    // 载荷形状：恰好这四个键——多出任何字段（包括值为 undefined 的）都红
    expect(Object.keys(routeHumanAnswerMock.mock.calls[0]![0] as object).sort()).toEqual([
      'assignmentId',
      'body',
      'sessionId',
      'streamSessionId',
    ]);
  });

  it('回调消费（返回 true）：收到 (requestId, answer)、零注入零唤醒；任务终态时不回调不唤醒', async () => {
    const taskId = seedAssignedTask();
    const run = startRun(taskId, { trigger: 'initial' });
    const req = insertHumanRequest({
      sessionId: hitlSessionId,
      kind: 'tool_gate',
      title: '写目录授权',
      taskId,
      runId: run.id,
    });

    const calls: Array<[string, { decision?: string }]> = [];
    setToolGateHandler((id, ans) => {
      calls.push([id, ans]);
      return true;
    });
    answerHuman(req.id, { decision: 'deny', reason: '不给' }, 'user:local');
    expect(calls).toEqual([[req.id, { decision: 'deny', reason: '不给' }]]);
    expect(systemRows(hitlSessionId)).toHaveLength(0);
    expect(routeHumanAnswerMock).not.toHaveBeenCalled();

    // 终态窗口：未顶替终态 → 不回调不唤醒
    const req2 = insertHumanRequest({
      sessionId: hitlSessionId,
      kind: 'tool_gate',
      title: '再授权',
      taskId,
      runId: null,
    });
    updateTask(taskId, { executionSessionId: hitlSessionId });
    await submitRun(taskId, { summary: '交付' });
    await acceptTask(taskId);
    expect(answerHuman(req2.id, { decision: 'approve' }, 'user:local')).toEqual({
      disposition: 'answered',
    });
    expect(calls).toHaveLength(1); // 终态后不回调
    expect(systemRows(hitlSessionId)).toHaveLength(0); // 终态后不唤醒
    setToolGateHandler(null); // 还原模块态，防泄漏
  });

  it('真实生产者链（handleToolGateAnswer）+ db 载荷（db-pro 两段式）：兜底投递触发', () => {
    // 契约测试（boundary rule 4）：注册真实 handleToolGateAnswer（生产装配同款），
    // db 载荷行答复 → 回调旁路（未消费）→ answerHuman 兜底投递
    seedSessionLeader(hitlSessionId);
    setToolGateHandler(handleToolGateAnswer);
    const req = insertHumanRequest({
      sessionId: hitlSessionId,
      kind: 'tool_gate',
      title: '脚本执行：S00971511 · mysql · 3 语句',
      payloadJson: JSON.stringify({ db: { kind: 'script', connection: 'mysql', script: 'SELECT 1', opClass: 'script' } }),
    });

    const disp = answerHuman(req.id, { decision: 'approve' }, 'user:local');
    expect(disp).toEqual({ disposition: 'answered' });
    expect(systemRows(hitlSessionId)).toHaveLength(1);
    expect(systemRows(hitlSessionId)[0]!.body).toContain('批准');
    expect(systemRows(hitlSessionId)[0]!.body).toContain('S00971511');
    expect(routeHumanAnswerMock).toHaveBeenCalledTimes(1);
    setToolGateHandler(null);
  });

  it('真实生产者链 + 沙箱形态 payload（在途等待方）：回调消费、零唤醒', () => {
    seedSessionLeader(hitlSessionId);
    setToolGateHandler(handleToolGateAnswer);
    const req = insertHumanRequest({
      sessionId: hitlSessionId,
      kind: 'tool_gate',
      title: '写入请求',
      payloadJson: JSON.stringify({ toolGate: { command: 'echo hi', dirs: ['/tmp/x'] } }),
    });
    answerHuman(req.id, { decision: 'approve' }, 'user:local');
    expect(systemRows(hitlSessionId)).toHaveLength(0);
    expect(routeHumanAnswerMock).not.toHaveBeenCalled();
    setToolGateHandler(null);
  });

  it('deny + 理由同样注入（agent 需知道被拒原因）', () => {
    seedSessionLeader(hitlSessionId);
    const req = insertHumanRequest({
      sessionId: hitlSessionId,
      kind: 'tool_gate',
      title: '数据库写请求（DML）',
      payloadJson: JSON.stringify({ db: { connection: 'mysql', sql: 'UPDATE t SET a=1', opClass: 'DML' } }),
    });
    answerHuman(req.id, { decision: 'deny', reason: '主库别动' }, 'user:local');
    const rows = systemRows(hitlSessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body).toContain('拒绝');
    expect(rows[0]!.body).toContain('主库别动');
    expect(routeHumanAnswerMock).toHaveBeenCalledTimes(1);
  });
});

// ── 多未决请求下等人体保持（2026-11-16 审查 #11：resumeFromWaiting 补 count 守卫，
//    对齐 resumePaused——不变量 §5.1-3「存在未决请求 ⟺ waiting_human」）─────────
describe('2b) 一回合双问：答其一保持等人体，答其二才恢复', () => {
  it('答复 Q1 → 任务/run 仍 waiting_human（Q2 未决）+ 注入照常；答复 Q2 → running/in_progress', () => {
    const taskId = seedAssignedTask();
    const run = startRun(taskId, { trigger: 'initial' });
    seedSessionLeader(hitlSessionId);
    const q1 = requestHuman({
      sessionId: hitlSessionId, kind: 'question', title: '问一', prompt: '名字用 A？',
      taskId, runId: run.id,
    });
    const q2 = requestHuman({
      sessionId: hitlSessionId, kind: 'question', title: '问二', prompt: '格式用 md？',
      taskId, runId: run.id,
    });
    expect(getTask(taskId)!.status).toBe('waiting_human');

    const d1 = answerHuman(q1.id, { text: '用 A' }, 'user:local');
    expect(d1).toEqual({ disposition: 'answered' });
    // Q2 仍未决——等人体保持（修复前：这里会 prematurely 回 in_progress）
    expect(getTask(taskId)!.status).toBe('waiting_human');
    expect(getActiveRun(taskId)!.status).toBe('waiting_human');
    // 答复注入不受影响（kickoff 唤醒照常）
    expect(pushSessionMessageMock).toHaveBeenCalledTimes(1);

    const d2 = answerHuman(q2.id, { text: '用 md' }, 'user:local');
    expect(d2).toEqual({ disposition: 'answered' });
    expect(getTask(taskId)!.status).toBe('in_progress');
    expect(getActiveRun(taskId)!.status).toBe('running');
    expect(pushSessionMessageMock).toHaveBeenCalledTimes(2);
  });
});

// ── 9) 插件总闸：答复的投递目标（会话队长）所属插件在本工作空间已停用 → 落账之前拒绝（计划
// 2026-12-05-plugin-master-switch-agents Task 6；设计 §3.3，R17 / U5）──
// 语义：answerHuman 在 tryAnswer 之前判会话队长的可用性——不可用即抛 AgentUnavailableError，三类请求
// （question / manual_action / tool_gate）一律生效：请求保持 pending、任务 / run 不恢复、零 system
// 消息、零投递，tool_gate 的消费回调也不触发。acceptance 更前面就被既有守卫拒绝（见 5)）。
// 会话没有队长时不拦（既有的「只落库 + 投递跳过」行为不变）。
// 世界：本文件的 ws1 + 夹具（availability-fixture）的插件行 / 启停行 / 定义 / 成员；插件 pg 在 ws1 停用。
describe('9) answerHuman 插件总闸：投递目标不可用 → 落账之前拒绝', () => {
  const REJECT = '该请求的接待智能体「X」所属插件在本工作空间已停用——启用插件后再答复';

  /** 建一条绑了任务与 run 的 pending 请求（question / manual_action 走生产 requestHuman；tool_gate 直插行），
   *  返回请求行与任务 id（行上的 taskId 可空，断言要的是这一个确定绑上了的） */
  function seedRequest(kind: 'question' | 'manual_action' | 'tool_gate'): {
    req: HumanRequestRow;
    taskId: string;
  } {
    const taskId = seedAssignedTask();
    const run = startRun(taskId, { trigger: 'initial' });
    const req =
      kind === 'tool_gate'
        ? insertHumanRequest({ sessionId: hitlSessionId, kind, title: '写目录授权', taskId, runId: run.id })
        : requestHuman({
            sessionId: hitlSessionId, kind, title: '确认方案', prompt: '继续吗', taskId, runId: run.id,
          });
    return { req, taskId };
  }

  it('answerHuman：投递目标不可用 → 拒绝，请求保持 pending、零 system 消息', () => {
    seedDisabledPluginSessionLeader(hitlSessionId);
    const { req, taskId } = seedRequest('question');
    expect(getTask(taskId)!.status).toBe('waiting_human');

    const err = errorOf(() => answerHuman(req.id, { text: '继续' }, 'user:local'));

    // toThrow(字符串) 只做子串匹配——文案逐字在这里做全等
    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe(REJECT);
    // 落账之前拒绝：请求原样 pending（没有答复载荷 / 答复人 / 答复时间），任务与 run 仍在等人体
    expect(getHumanRequest(req.id)).toMatchObject({
      status: 'pending',
      answerJson: null,
      answeredByNodeId: null,
      answeredAt: null,
    });
    expect(getTask(taskId)!.status).toBe('waiting_human');
    expect(getActiveRun(taskId)!.status).toBe('waiting_human');
    // 零注入零投递
    expect(systemRows(hitlSessionId)).toHaveLength(0);
    expect(routeHumanAnswerMock).not.toHaveBeenCalled();
    expect(pushSessionMessageMock).not.toHaveBeenCalled();
  });

  it.each(['manual_action', 'tool_gate'] as const)('三类一律生效：%s 同样在落账之前拒绝', (kind) => {
    seedDisabledPluginSessionLeader(hitlSessionId);
    const { req, taskId } = seedRequest(kind);

    const err = errorOf(() => answerHuman(req.id, { text: '继续' }, 'user:local'));

    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe(REJECT);
    expect(getHumanRequest(req.id)).toMatchObject({ status: 'pending', answerJson: null, answeredAt: null });
    // tool_gate 直插的请求不改任务态（in_progress）；question / manual_action 经 requestHuman 落在等人体——都不动
    expect(getTask(taskId)!.status).toBe(kind === 'tool_gate' ? 'in_progress' : 'waiting_human');
    expect(systemRows(hitlSessionId)).toHaveLength(0);
    expect(routeHumanAnswerMock).not.toHaveBeenCalled();
    expect(pushSessionMessageMock).not.toHaveBeenCalled();
  });

  it('tool_gate 已注册消费回调：回调也不触发（闸在落账与回调之前）', () => {
    seedDisabledPluginSessionLeader(hitlSessionId);
    const handler = vi.fn(() => true);
    setToolGateHandler(handler);
    try {
      const { req } = seedRequest('tool_gate');

      expect(errorOf(() => answerHuman(req.id, { decision: 'approve' }, 'user:local'))).toBeInstanceOf(
        AgentUnavailableError,
      );

      expect(handler).not.toHaveBeenCalled();
      expect(getHumanRequest(req.id)!.status).toBe('pending');
    } finally {
      setToolGateHandler(null); // 还原模块态，防泄漏
    }
  });

  it('对照：插件启用后同一请求照常答复（判定每次现算）', () => {
    seedDisabledPluginSessionLeader(hitlSessionId);
    const { req, taskId } = seedRequest('question');
    expect(errorOf(() => answerHuman(req.id, { text: '继续' }, 'user:local'))).toBeInstanceOf(
      AgentUnavailableError,
    );

    setPluginEnabled(AV.pluginId, 'ws1', true);

    expect(answerHuman(req.id, { text: '继续' }, 'user:local')).toEqual({ disposition: 'answered' });
    expect(getHumanRequest(req.id)!.status).toBe('answered');
    expect(getTask(taskId)!.status).toBe('in_progress');
    expect(systemRows(hitlSessionId)).toHaveLength(1);
    expect(routeHumanAnswerMock).toHaveBeenCalledTimes(1);
  });

  it('对照：会话没有队长 → 不拦，既有行为不变（只落库 + 注入，投递因无目标跳过）', () => {
    const { req, taskId } = seedRequest('question');

    expect(answerHuman(req.id, { text: '继续' }, 'user:local')).toEqual({ disposition: 'answered' });

    expect(getTask(taskId)!.status).toBe('in_progress');
    expect(systemRows(hitlSessionId)).toHaveLength(1);
    expect(routeHumanAnswerMock).not.toHaveBeenCalled();
  });
});
