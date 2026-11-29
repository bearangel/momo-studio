// electron/tests/task/dispatch-task-ledger.test.ts
//
// D4（验收报告 2026-10-31 T22）：dispatch 子任务入 tasks 账本——registry 的单向
// 持久化投影。spec docs/specs/2026-10-31-ledger-storage-package-design.md §3。
// 覆盖：行形状 / followup 权威复位 / settle 三态映射（needs_input→waiting_human
// + question 请求，Task 15 v2 语义）/ cancel / sweepDead fail / 启动对账 /
// 写失败韧性（投影失败不断运行链）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { getTask, listTasks, updateTask, transitionTaskStatus } from '../../src/main/storage/tasks/repo';
import { getActiveRun, updateRun } from '../../src/main/storage/tasks/runs-repo';
import { insertHumanRequest, listByTask, tryAnswer } from '../../src/main/storage/tasks/human-requests-repo';
import {
  ledgerInsertDispatch,
  ledgerSettleDispatch,
  ledgerCancelDispatch,
  ledgerFailDispatch,
  reconcileDispatchTasksAtBoot,
  ledgerEnqueueDispatch,
  ledgerStartDispatch,
} from '../../src/main/agent/dispatch-task-ledger';
import { requestHuman, setTaskRunChangedSink } from '../../src/main/task/lifecycle-runs';
import { logger } from '../../src/main/logger';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-d4-ledger-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

function seedMembers(): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
  for (const inst of ['inst-pm', 'inst-smith']) {
    db.prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
          default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
       VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
    ).run(inst, inst, inst);
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, 'ws', ?, ?)`,
    ).run(inst, inst, `agent-${inst}`);
  }
  // settle completed 落定 / needs_input 的 question 请求均挂会话
  //（human_requests.session_id FK → sessions）——sess-d4 需为真实会话行
  db.prepare(
    `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, settings_json, created_at, updated_at, session_type)
     VALUES ('sess-d4', 'ws', '协作', 0, 'chat', NULL, ?, ?, NULL)`,
  ).run(Date.now(), Date.now());
}

const CHAIN = {
  taskId: 'd4-chain-001',
  body: '写 index.html 游戏主页面',
  pmAssignmentId: 'inst-pm',
  subAssignmentId: 'inst-smith',
  sessionId: 'sess-d4',
  subStreamSessionId: 'ss-d4-sub',
};

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  seedMembers();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('D4 dispatch-task-ledger（registry → tasks 单向投影）', () => {
  it('register 投影：origin=dispatch 直插 in_progress（id=链 taskId 原样沿用），title=body', () => {
    ledgerInsertDispatch(CHAIN);
    const row = getTask(CHAIN.taskId);
    expect(row, '行应落 tasks 表').toBeDefined();
    expect(row!.origin).toBe('dispatch');
    expect(row!.status).toBe('in_progress');
    expect(row!.title).toBe(CHAIN.body);
    expect(row!.assigneeAgentId).toBe('inst-smith');
    expect(row!.executionSessionId).toBe('sess-d4');
    expect(row!.workspaceId).toBe('ws');
  });

  it('title 截断 80 字符（簿记行防超长）', () => {
    ledgerInsertDispatch({ ...CHAIN, body: '长'.repeat(120) });
    const row = getTask(CHAIN.taskId)!;
    expect(row.title).toHaveLength(80);
  });

  it('followup 链复用：终态行权威复位回 in_progress + 新 run（禁 DELETE——迁移 555 触发器会把挂链消息 task_id 置 NULL 断链）', () => {
    ledgerInsertDispatch(CHAIN);
    // P1 交回即完成：settle completed 直达 completed 终态，followup 从终态复位
    ledgerSettleDispatch(CHAIN.taskId, 'completed');
    expect(getTask(CHAIN.taskId)!.status).toBe('completed');
    // 下一轮派发（同链 id）——行 id 稳定不动（触发器零触发）
    ledgerInsertDispatch({ ...CHAIN, body: '第二轮任务' });
    const row = getTask(CHAIN.taskId)!;
    expect(row.status).toBe('in_progress');
    expect(row.title).toBe('第二轮任务');
  });

  it('followup 复活已归档行（2026-11-12 看板治理）：复位 in_progress 同时清 archivedAt——否则运行链被归档隐藏、看板不可见', () => {
    ledgerInsertDispatch(CHAIN);
    ledgerSettleDispatch(CHAIN.taskId, 'completed');
    updateTask(CHAIN.taskId, { archivedAt: 9999 }); // 终态后被用户归档（archive handler 同款落值）
    expect(getTask(CHAIN.taskId)!.archivedAt).not.toBeNull();
    ledgerInsertDispatch({ ...CHAIN, body: '第二轮（复活）' });
    const row = getTask(CHAIN.taskId)!;
    expect(row.status).toBe('in_progress');
    expect(row.archivedAt).toBeNull();
  });

  it('settle 三态映射：completed→completed（交回即完成） / failed→failed+errorMessage / needs_input→waiting_human+question 请求', () => {
    ledgerInsertDispatch(CHAIN);
    ledgerSettleDispatch(CHAIN.taskId, 'failed', '连接中断：terminated');
    let row = getTask(CHAIN.taskId)!;
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toBeTruthy();

    ledgerInsertDispatch(CHAIN); // 复位（followup 权威重置 + 新 run）
    ledgerSettleDispatch(CHAIN.taskId, 'needs_input', '需要补充素材');
    row = getTask(CHAIN.taskId)!;
    expect(row.status, 'v2：needs_input=HITL 等人——waiting_human 投影（不再落 paused）').toBe('waiting_human');
    const req = listByTask(CHAIN.taskId).find((r) => r.kind === 'question' && r.status === 'pending');
    expect(req, 'body 作 prompt 的 question 人工请求').toBeDefined();
    expect(req!.prompt).toBe('需要补充素材');

    // 上一段的 question 卡先答复（生产时序：用户答复 → 队长 followup 重派）——
    // 否则按任务口径的未决预检会把 completed 回执转等待而不是落定
    tryAnswer(req!.id, JSON.stringify({ text: '素材已补' }), 'user:local');

    ledgerInsertDispatch(CHAIN);
    ledgerSettleDispatch(CHAIN.taskId, 'completed');
    row = getTask(CHAIN.taskId)!;
    expect(row.status, '2026-11-29 §5.2：交回即完成——提交与自动验收同事务，不再停 submitted').toBe('completed');
  });

  it('cancel 投影 → cancelled', () => {
    ledgerInsertDispatch(CHAIN);
    ledgerCancelDispatch(CHAIN.taskId);
    expect(getTask(CHAIN.taskId)!.status).toBe('cancelled');
  });

  it('sweepDead 判死投影 → failed + 判死原因', () => {
    ledgerInsertDispatch(CHAIN);
    ledgerFailDispatch(CHAIN.taskId, '心跳超时判死');
    const row = getTask(CHAIN.taskId)!;
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toContain('心跳超时判死');
  });

  it('settle failed：run 落 outcome=agent_reported_failure（spec §8 agent 声明类结局接线，终审 I1）', () => {
    ledgerInsertDispatch(CHAIN);
    ledgerSettleDispatch(CHAIN.taskId, 'failed', '连接中断：terminated');
    const run = getDb()
      .prepare('SELECT outcome FROM task_runs WHERE task_id=? ORDER BY run_no DESC LIMIT 1')
      .get(CHAIN.taskId) as { outcome: string | null };
    expect(run.outcome).toBe('agent_reported_failure');
  });

  it('启动对账（§4.4 新语义）：in_progress 保持可续派、waiting_human 不动，用户任务不动', () => {
    const db = getDb();
    ledgerInsertDispatch(CHAIN); // in_progress
    ledgerInsertDispatch({ ...CHAIN, taskId: 'd4-chain-002' });
    ledgerSettleDispatch('d4-chain-002', 'needs_input'); // → waiting_human（v2 语义）
    // 用户任务对照
    db.prepare(
      `INSERT INTO tasks (id, workspace_id, title, creator_user_id, status, created_at, updated_at)
       VALUES ('T-9001', 'ws', '用户任务', '@o', 'in_progress', ?, ?)`,
    ).run(Date.now(), Date.now());

    reconcileDispatchTasksAtBoot();

    // 对账语义按 spec §4.4 更新（2026-11-22 调度线性化）：in_progress 行不再判死——
    // 保持 in_progress 等队长 followup 续派（run 落 interrupted 的细分断言见
    // boot-reconcile-interrupt.test.ts）
    expect(getTask(CHAIN.taskId)!.status, 'in_progress 重启中断可续派（不落 failed）').toBe('in_progress');
    expect(getTask(CHAIN.taskId)!.errorMessage).toBeNull();
    expect(getTask('d4-chain-002')!.status, 'waiting_human 用户权威态原样保留').toBe('waiting_human');
    expect(getTask('T-9001')!.status, '用户任务不被对账波及').toBe('in_progress');
  });

  it('写失败韧性：成员行缺失（workspace 无法解析）→ 不抛错不落行（投影失败不断运行链）', () => {
    expect(() =>
      ledgerInsertDispatch({ ...CHAIN, subAssignmentId: 'inst-ghost' }),
    ).not.toThrow();
    expect(getTask(CHAIN.taskId)).toBeNull();
  });

  it('对不存在行的 settle/cancel/fail 幂等不抛错（迟到钩子防崩）', () => {
    expect(() => ledgerSettleDispatch('ghost', 'completed')).not.toThrow();
    expect(() => ledgerCancelDispatch('ghost')).not.toThrow();
    expect(() => ledgerFailDispatch('ghost', 'x')).not.toThrow();
  });
});

// ── 交回即完成（2026-11-29-dispatch-chain-off-task-board §5.2 / D1）──
// settle completed 直达 completed：事件流无 submitted、不变量违例 warn 跳过、
// 未决请求按任务口径预检（只绑 task 不绑 run 的形态也拦得住）。
describe('D4 settle completed 直达 completed（交回即完成）', () => {
  it('链落定 completed → 任务行 completed、run accepted，事件流无 submitted', () => {
    ledgerInsertDispatch(CHAIN); // 内部 startRun 建 run #1（in_progress + running）
    const seen: Array<{ taskId: string; runId: string; status: string }> = [];
    setTaskRunChangedSink((e) => seen.push({ taskId: e.taskId, runId: e.runId, status: e.status }));
    try {
      ledgerSettleDispatch(CHAIN.taskId, 'completed', '正文');
    } finally {
      setTaskRunChangedSink(null);
    }

    expect(getTask(CHAIN.taskId)!.status).toBe('completed');
    expect(getActiveRun(CHAIN.taskId), 'accepted 是终态，无活动 run').toBeNull();
    // 「待验收」不可见：只发最终事件 accepted，不补发 submitted
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ taskId: CHAIN.taskId, status: 'accepted' });
  });

  it('行已处于 submitted（不变量违例）→ 跳过并 warn，零写入', () => {
    ledgerInsertDispatch({ ...CHAIN, taskId: 'd4-inv-001' });
    // P1 起生产路径不再产生 submitted 派发行（交回即完成 + 迁移 089 清存量），
    // 只有旧库残留 / 手工改动能到——夹具经合法边直写构造（run running→submitted
    // + 任务 in_progress→submitted）
    updateRun(getActiveRun('d4-inv-001')!.id, { status: 'submitted' });
    transitionTaskStatus('d4-inv-001', 'submitted');

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      expect(() =>
        ledgerSettleDispatch('d4-inv-001', 'completed', '重复回执', {
          promptTokens: 10,
          completionTokens: 5,
        }),
      ).not.toThrow();

      expect(warnSpy).toHaveBeenCalledWith(
        'dispatch 账本 settle：派发链处于 submitted（不变量违例，设计 2026-11-29 §5.2），跳过',
        { taskId: 'd4-inv-001', outcome: 'completed' },
      );
      // 零写入：行与 run 原样、usage 不累积（闸在 usage 写之前）
      expect(getTask('d4-inv-001')!.status).toBe('submitted');
      expect(getActiveRun('d4-inv-001')!.status).toBe('submitted');
      expect(getTask('d4-inv-001')!.actualTokens ?? 0).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('未决请求只绑 task（tool_gate 无 runId，humanGate 形态）→ settle completed 转等待，不落定', () => {
    ledgerInsertDispatch({ ...CHAIN, taskId: 'd4-gate-bytask' });
    // 插件 humanGate.create 落行形态：tool_gate 带 taskId、无 runId、不
    // enterWaitingHuman——run 照常 running，run 口径计数恒 0
    insertHumanRequest({
      sessionId: 'sess-d4',
      kind: 'tool_gate',
      title: '写授权',
      prompt: '请求写入 src/',
      taskId: 'd4-gate-bytask',
      runId: null,
    });
    expect(getActiveRun('d4-gate-bytask')!.status).toBe('running');

    expect(() =>
      ledgerSettleDispatch('d4-gate-bytask', 'completed', '交付说明', {
        promptTokens: 100,
        completionTokens: 50,
      }),
    ).not.toThrow();

    // 预检与落定函数同口径（按任务计数）命中 → 转等待，链不落定：
    // run/task waiting_human，无验收面（落定函数一次都没执行）
    expect(getTask('d4-gate-bytask')!.status).toBe('waiting_human');
    expect(getActiveRun('d4-gate-bytask')!.status).toBe('waiting_human');
    expect(listByTask('d4-gate-bytask').filter((r) => r.kind === 'acceptance')).toHaveLength(0);
  });
});

describe('回执撞未决人工请求 → 转等待（回执不丢）', () => {
  it('completed 回执撞未决人工请求闸 → run/task 转 waiting_human（不再 warn 丢弃）', () => {
    ledgerInsertDispatch(CHAIN);
    const run = getActiveRun(CHAIN.taskId)!;
    // 生产形态：子 agent 的 manual_action 未决挂 run 上（run 已投影 waiting_human），
    // 迟到 completed 回执到达——旧实现 submitRun 抛「有未决人工请求」仅 warn 丢回执
    requestHuman({
      sessionId: 'sess-d4',
      kind: 'manual_action',
      title: '请部署预览',
      prompt: '人工部署预览环境',
      taskId: CHAIN.taskId,
      runId: run.id,
    });
    expect(getActiveRun(CHAIN.taskId)!.status).toBe('waiting_human');

    expect(() =>
      ledgerSettleDispatch(CHAIN.taskId, 'completed', '交付说明', { promptTokens: 100, completionTokens: 50 }),
    ).not.toThrow();

    // 回执不丢：run 停 waiting_human（未提交未失败），任务投影等待——答复后经
    // 既有 resume 链续跑，交付语义由下一轮 settle/submit 承接
    const after = getActiveRun(CHAIN.taskId)!;
    expect(after.status).toBe('waiting_human');
    expect(getTask(CHAIN.taskId)!.status).toBe('waiting_human');
    // 不建验收面（未过提交闸）
    expect(listByTask(CHAIN.taskId).filter((r) => r.kind === 'acceptance')).toHaveLength(0);
    // 终审 M-1：run 已等待中 = 重复钩子语义，usage 不累积
    expect(getTask(CHAIN.taskId)!.actualTokens ?? 0).toBe(0);
  });

  it('闸拦幂等（终审 M-1）：running 撞闸转等待的首份回执计一次 usage，重复回执不再累积', () => {
    ledgerInsertDispatch({ ...CHAIN, taskId: 'd4-gate-002' });
    const run = getActiveRun('d4-gate-002')!;
    // 生产形态（run 尚 running 时回执到达）：manual_action 挂 run 但 run 未转等待
    // ——insertHumanRequest 直插不触碰 run 状态，回执由 settle 走闸拦转等待
    insertHumanRequest({
      sessionId: 'sess-d4',
      kind: 'manual_action',
      title: '请部署预览',
      prompt: '人工部署预览环境',
      taskId: 'd4-gate-002',
      runId: run.id,
      deadlineAt: null,
      timeoutPolicy: 'keep_waiting',
    });
    expect(getActiveRun('d4-gate-002')!.status).toBe('running');

    ledgerSettleDispatch('d4-gate-002', 'completed', '第一份回执', { promptTokens: 120, completionTokens: 80 });
    ledgerSettleDispatch('d4-gate-002', 'completed', '第二份重复回执', { promptTokens: 120, completionTokens: 80 });

    expect(getActiveRun('d4-gate-002')!.status).toBe('waiting_human');
    // 首份计数、重复不双计：两次回执后 usage 只计一次（120+80=200）
    expect(getTask('d4-gate-002')!.actualTokens).toBe(200);
  });
});

describe('D4 excludeOrigin 过滤（Oracle MUST FIX 1 的 repo 面）', () => {
  it('listTasks({executionSessionId, status:in_progress, excludeOrigin:dispatch}) 不回 dispatch 行——跑链会话冲突检测的消费形态', () => {
    ledgerInsertDispatch(CHAIN); // executionSessionId=sess-d4, in_progress
    getDb()
      .prepare(
        `INSERT INTO tasks (id, workspace_id, title, creator_user_id, status, execution_session_id, created_at, updated_at)
         VALUES ('T-9100', 'ws', '用户执行室任务', '@o', 'in_progress', 'sess-d4', ?, ?)`,
      )
      .run(Date.now(), Date.now());
    const rows = listTasks({
      executionSessionId: 'sess-d4',
      status: 'in_progress',
      excludeOrigin: 'dispatch',
    });
    expect(rows.map((r) => r.id)).toEqual(['T-9100']);
    // 不过滤则两行都在（对照组——排除确因 origin 生效）
    const all = listTasks({ executionSessionId: 'sess-d4', status: 'in_progress' });
    expect(all).toHaveLength(2);
  });
});

// ── 供应商并发闸门排队投影（spec 2026-11-28-dispatch-provider-concurrency §5.6）──
// 排队行的账本投影生命周期：入队（assigned + dispatchQueue 标记、无 run、
// 不设 startedAt）→ 闸门补位启动（in_progress + run #1、标记消失）→ 期间可取消。
describe('ledgerEnqueueDispatch / ledgerStartDispatch（供应商并发排队投影）', () => {
  it('新链入队：行 assigned、无活动 run、startedAt 为空、带 dispatchQueue 标记', () => {
    ledgerEnqueueDispatch({ ...CHAIN, queueProviderId: 'prov-1' });
    const row = getTask(CHAIN.taskId)!;
    expect(row, '行应落 tasks 表').toBeDefined();
    expect(row.origin).toBe('dispatch');
    expect(row.status, '排队行以 assigned 落库（泳道相位 queued 的数据源）').toBe('assigned');
    expect(row.startedAt, '未启动不设 startedAt').toBeNull();
    expect(row.autoAccept, 'dispatch 簿记行生而 auto_accept（spec §6.9 同语义）').toBe(true);
    expect(getActiveRun(CHAIN.taskId), '排队不建 run').toBeNull();
    const env = JSON.parse(row.routingJson!) as Record<string, unknown>;
    expect(env.dispatchQueue, 'routing_json 带排队标记').toEqual({
      providerId: 'prov-1',
      enqueuedAt: expect.any(Number),
    });
  });

  it('启动：行 in_progress、有 run #1、startedAt 非空、标记消失', () => {
    ledgerEnqueueDispatch({ ...CHAIN, queueProviderId: 'prov-1' });
    ledgerStartDispatch(CHAIN.taskId, 'sess-d4');
    const row = getTask(CHAIN.taskId)!;
    expect(row.status).toBe('in_progress');
    expect(row.startedAt).not.toBeNull();
    expect(row.scheduledAt, 'scheduledAt 清零（排队行的放行闸门复位）').toBeNull();
    expect(row.errorMessage).toBeNull();
    const run = getActiveRun(CHAIN.taskId)!;
    expect(run.status).toBe('running');
    expect(run.trigger, '闸门补位启动 = 首次执行（trigger=initial）').toBe('initial');
    expect(run.executionSessionId).toBe('sess-d4');
    const env = JSON.parse(row.routingJson ?? '{}') as Record<string, unknown>;
    expect(env.dispatchQueue, '启动后排队标记消失').toBeUndefined();
  });

  it('followup 入队：滞留 run 被终结，行复位 assigned，不建新 run', () => {
    ledgerInsertDispatch(CHAIN);
    ledgerSettleDispatch(CHAIN.taskId, 'needs_input', '需要补充素材'); // run → waiting_human（滞留活动 run）
    expect(getActiveRun(CHAIN.taskId)!.status).toBe('waiting_human');

    ledgerEnqueueDispatch({ ...CHAIN, body: '第二轮任务', queueProviderId: 'prov-1' });

    const row = getTask(CHAIN.taskId)!;
    expect(row.status).toBe('assigned');
    expect(getActiveRun(CHAIN.taskId), '滞留 run 已终结且不建新 run').toBeNull();
    const runs = getDb()
      .prepare('SELECT status, reject_reason FROM task_runs WHERE task_id = ?')
      .all(CHAIN.taskId) as Array<{ status: string; reject_reason: string | null }>;
    expect(runs, '不建新 run（排队行零 run——启动时才建）').toHaveLength(1);
    expect(runs[0]!.status).toBe('cancelled');
    expect(runs[0]!.reject_reason).toContain('排队');
    expect(row.title, 'followup 入队同步更新短标题').toBe('第二轮任务');
    const env = JSON.parse(row.routingJson!) as Record<string, unknown>;
    expect(env.dispatchQueue).toEqual({ providerId: 'prov-1', enqueuedAt: expect.any(Number) });
  });

  it('带旧 quotaRetryCount 的链入队后：有 dispatchQueue，没有 quotaRetryCount', () => {
    ledgerInsertDispatch(CHAIN);
    // 配额排队形态（handleQuotaFailureSettle 落下的计数标记）
    updateTask(CHAIN.taskId, { routingJson: '{"quotaRetryCount":2}' });
    // 队长 followup 重派又被闸门排队——spec A2 场景：双标记残留会让 executor
    // 把行当配额续跑拾起
    ledgerEnqueueDispatch({ ...CHAIN, queueProviderId: 'prov-1' });
    const env = JSON.parse(getTask(CHAIN.taskId)!.routingJson!) as Record<string, unknown>;
    expect(env.dispatchQueue).toEqual({ providerId: 'prov-1', enqueuedAt: expect.any(Number) });
    expect(env.quotaRetryCount, 'quotaRetryCount 被删（executor 拾取谓词的唯一豁免标记归闸门）').toBeUndefined();
  });

  it('脏 routing_json（非法 JSON、数组、null）：入队不抛错，标记正确写入', () => {
    ledgerInsertDispatch(CHAIN);
    for (const dirty of ['not-json{', '[1,2]', null] as Array<string | null>) {
      updateTask(CHAIN.taskId, { routingJson: dirty });
      expect(() => ledgerEnqueueDispatch({ ...CHAIN, queueProviderId: null })).not.toThrow();
      const env = JSON.parse(getTask(CHAIN.taskId)!.routingJson!) as Record<string, unknown>;
      expect(env.dispatchQueue, `脏原文 ${JSON.stringify(dirty)} 按空对象处理后写入标记`).toEqual({
        providerId: null,
        enqueuedAt: expect.any(Number),
      });
    }
  });

  it('入队行被取消：行 cancelled，无 run（取消排队链的账本终态收尾）', () => {
    ledgerEnqueueDispatch({ ...CHAIN, queueProviderId: 'prov-1' });
    ledgerCancelDispatch(CHAIN.taskId);
    const row = getTask(CHAIN.taskId)!;
    expect(row.status).toBe('cancelled');
    expect(getActiveRun(CHAIN.taskId)).toBeNull();
  });

  it('成员行缺失（workspace 无法解析）：入队投影跳过不落行、不抛错（与 insert 同纪律）', () => {
    expect(() =>
      ledgerEnqueueDispatch({ ...CHAIN, subAssignmentId: 'inst-ghost', queueProviderId: 'prov-1' }),
    ).not.toThrow();
    expect(getTask(CHAIN.taskId)).toBeNull();
  });

  // ── 出口清除（2026-11-29 评审裁定双保险之 (a)）：排队行从闸门队列离队的每个
  // 出口都要显式清标记——否则陈旧标记随行进终态/复活链，污染对账识别与 executor
  // 谓词（后果 A/B，回归锁详版见 boot-reconcile-interrupt.test.ts）。
  it('出口清除（取消）：入队行被取消 → cancelled 且无 dispatchQueue 标记', () => {
    ledgerEnqueueDispatch({ ...CHAIN, queueProviderId: 'prov-1' });
    ledgerCancelDispatch(CHAIN.taskId);
    const row = getTask(CHAIN.taskId)!;
    expect(row.status).toBe('cancelled');
    expect(
      JSON.parse(row.routingJson ?? '{}') as Record<string, unknown>,
      '取消出口清除排队标记',
    ).not.toHaveProperty('dispatchQueue');
    // 入队新链的原文只有标记一个键——清完应恰好是空对象
    expect(row.routingJson).toBe('{}');
  });

  it('出口清除（判死）：入队行被判死 → failed 且无 dispatchQueue 标记', () => {
    ledgerEnqueueDispatch({ ...CHAIN, queueProviderId: 'prov-1' });
    ledgerFailDispatch(CHAIN.taskId, '心跳超时判死');
    const row = getTask(CHAIN.taskId)!;
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toBe('心跳超时判死');
    expect(
      JSON.parse(row.routingJson ?? '{}') as Record<string, unknown>,
      '判死出口清除排队标记',
    ).not.toHaveProperty('dispatchQueue');
  });

  it('零行为变化锁：不带标记的行 followup 复位，routing_json 逐字保留（复位补丁不含 routingJson 键）', () => {
    ledgerInsertDispatch(CHAIN);
    // 夹具带空白：routing_json 一旦被重新序列化（「无条件加 routingJson 键」的回归），
    // '{"hub": "x"}' 会变成 '{"hub":"x"}'——逐字比对拦得住；规范形式的 '{"hub":"x"}' 拦不住
    updateTask(CHAIN.taskId, { routingJson: '{"hub": "x"}' });
    ledgerInsertDispatch(CHAIN); // followup 复位（不带标记 → 当且仅当带标记才写 routingJson）
    expect(getTask(CHAIN.taskId)!.status).toBe('in_progress');
    expect(getTask(CHAIN.taskId)!.routingJson, '无标记行复位不触碰 routing_json').toBe('{"hub": "x"}');
  });

  // ── followup 复位去标记（裁定双保险之 (b)）的真分支。此前没有用例走到它——经账本
  // 出口离队的排队行（取消 / 判死 / 启动对账）都先被 (a) 清过标记，删掉条件展开用例仍
  // 全绿。真分支只被「不经账本出口的离队」走到：任务级取消 / 暂停（cancelTask 直接调
  // markTaskCancelled）、分组归档级联这类直接写行的路径留下的带标记行。
  it('followup 复位去标记（(b) 的真分支）：入队后不经任何出口直接 ledgerInsertDispatch → 标记被清掉、同对象的其它键保留', () => {
    ledgerEnqueueDispatch({ ...CHAIN, queueProviderId: 'prov-1' });
    // 标记之外再造一个同对象的其它键：锁「只去掉 dispatchQueue、不误伤别的键」
    updateTask(CHAIN.taskId, {
      routingJson: '{"hub":"x","dispatchQueue":{"providerId":"prov-1","enqueuedAt":1}}',
    });
    ledgerInsertDispatch({ ...CHAIN, body: '第二轮任务' }); // followup 复用——不经取消 / 判死 / 对账

    const row = getTask(CHAIN.taskId)!;
    expect(row.status).toBe('in_progress');
    expect(row.title).toBe('第二轮任务');
    expect(getActiveRun(CHAIN.taskId)?.status, 'followup 复位建新 run').toBe('running');
    expect(row.routingJson, '排队标记随复位一并去掉，其余键原样保留').toBe('{"hub":"x"}');
  });
});
