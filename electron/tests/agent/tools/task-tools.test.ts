// electron/tests/agent/tools/task-tools.test.ts
//
// 任务工具（read_task / read_task_history / read_task_progress /
//   create_task / complete_task / fail_task / list_tasks）测试。
//
// 设计要点：
//   - 7 个工具是 SQLite 薄包装：read 路径走 SQLiteMemoryProvider（或纯 SELECT），
//     write 路径走 tasks repo。包成 ToolModule 后注册到 registry，统一执行。
//   - 这里只测函数本身（按 brief 的 API 表面），不重复测底层 repo / memory。
//   - 测试隔离：每个 case 用独立 tmp 目录 + closeDb + AP_USER_DATA_DIR 重置。
//     tasks 表有 FK 到 workspaces(id)，故每个 case 都 seed 一个 ws1。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../../src/main/storage/db';
import {
  insertTask,
  transitionTaskStatus,
} from '../../../src/main/storage/tasks/repo';
import { insertMessage } from '../../../src/main/storage/messages/repo';
import { insertEvent } from '../../../src/main/storage/messages/events-repo';
import { insertSession } from '../../../src/main/storage/sessions/repo';
import {
  readTask,
  readTaskHistory,
  readTaskProgress,
  createTask,
  completeTask,
  failTask,
  listTasks,
  TaskTools,
} from '../../../src/main/agent/tools/task-tools';
import type { ToolContext } from '../../../src/main/agent/tools/types';
import type { RuntimeRole } from '../../../src/main/agent/runtime-roles';
import { startRun } from '../../../src/main/task/lifecycle-runs';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-task-tools-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`,
    )
    .run('ws1', 'Test', '/tmp/ws1', '@owner:home');
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('read_task', () => {
  it('返回 task 上下文摘要（含 events + artifacts 字段）', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      description: 'do',
      creatorUserId: '@owner:home',
    });
    const ctx = await readTask(t.id);
    expect(ctx).toMatchObject({
      id: t.id,
      title: 'T1',
      status: 'draft',
    });
    expect(ctx).toHaveProperty('events');
    expect(ctx).toHaveProperty('artifacts');
  });

  it('task 不存在返回 null', async () => {
    expect(await readTask('nonexistent')).toBeNull();
  });
});

describe('read_task_history', () => {
  it('返回 execution_room 内的 messages（按 createdAt 升序）', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
    });
    transitionTaskStatus(t.id, 'assigned');
    transitionTaskStatus(t.id, 'in_progress', { executionSessionId: '!room:home' });
    insertMessage({
      sessionId: '!room:home',
      sender: '@owner:home',
      eventType: 'm.room.message',
      body: 'hi',
      taskId: t.id,
    });
    insertMessage({
      sessionId: '!room:home',
      sender: '@bot:home',
      eventType: 'm.room.message',
      body: 'hello',
      taskId: t.id,
    });
    const history = await readTaskHistory(t.id);
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ body: 'hi' });
    expect(history[1]).toMatchObject({ body: 'hello' });
  });

  it('task 还没有 execution_room 返回空数组', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
    });
    expect(await readTaskHistory(t.id)).toEqual([]);
  });
});

describe('read_task_progress', () => {
  it('返回 task 的 message_events 流（按 createdAt 升序）', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
    });
    transitionTaskStatus(t.id, 'assigned');
    transitionTaskStatus(t.id, 'in_progress', { executionSessionId: '!room:home' });
    const msg = insertMessage({
      sessionId: '!room:home',
      sender: '@bot:home',
      eventType: 'm.room.message',
      body: '',
      taskId: t.id,
    });
    insertEvent({
      messageId: msg.id,
      seq: 0,
      eventType: 'thinking_delta',
      payload: { delta: 'think' },
    });
    insertEvent({
      messageId: msg.id,
      seq: 1,
      eventType: 'tool_call_start',
      payload: { callId: 'c1', toolName: 'read_file', args: {} },
    });
    const events = await readTaskProgress(t.id);
    expect(events).toHaveLength(2);
    expect(events[0]!.eventType).toBe('thinking_delta');
    expect(events[1]!.eventType).toBe('tool_call_start');
  });

  it('task 还没有 execution_room 返回空数组', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
    });
    expect(await readTaskProgress(t.id)).toEqual([]);
  });
});

describe('create_task', () => {
  it('创建任务并返回 draft 状态', async () => {
    const t = await createTask({
      workspaceId: 'ws1',
      title: 'New',
      description: 'desc',
      creatorUserId: '@owner:home',
    });
    expect(t.title).toBe('New');
    expect(t.status).toBe('draft');
    expect(t.description).toBe('desc');
  });

  // 泳道语义重构（2026-09-30 §4.1）：agent 建的带目标任务「建即入队」assigned；
  // 带 scheduledAt（未来）同样入队，由 executor 闸门等到点（旧 C1「落 pending」
  // 随 pending 退役）。不带目标时保持 repo 单点默认 draft（不硬编码字面量）。
  it('带 scheduledAt → 落 assigned（建即入队，未来时间由闸门管）', async () => {
    const at = Date.now() + 60_000; // 单点取值：断言与入参同源，防毫秒翻转 flaky
    const t = await createTask({
      workspaceId: 'ws1',
      title: 'Scheduled',
      creatorUserId: '@owner:home',
      assigneeAgentId: 'inst1',
      scheduledAt: at,
    });
    expect(t.status).toBe('assigned');
    expect(t.scheduledAt).toBe(at);
  });

  // M3.3（spec §2.1 agent 路径）：dependsOn 走 relations 写路径单点——与表单
  // createTaskFromForm 同源校验（存在性 + 环检测 + 同事务插边）
  it('dependsOn 合法 → 落边 + 行内 blocked 派生；无依赖行为不变', async () => {
    const dep = await createTask({
      workspaceId: 'ws1',
      title: '依赖',
      creatorUserId: '@owner:home',
    });
    const t = await createTask({
      workspaceId: 'ws1',
      title: '带依赖',
      creatorUserId: '@owner:home',
      dependsOn: [dep.id],
    });
    expect(t.blocked).toBe(true);
    expect(t.blockedBy).toEqual([dep.id]);

    const plain = await createTask({
      workspaceId: 'ws1',
      title: '无依赖',
      creatorUserId: '@owner:home',
    });
    expect(plain.blocked).toBe(false);
  });

  it('dependsOn 引用不存在任务 → 人话拒绝（与表单路径同源）', async () => {
    await expect(
      createTask({
        workspaceId: 'ws1',
        title: '坏依赖',
        creatorUserId: '@owner:home',
        dependsOn: ['T-999'],
      }),
    ).rejects.toThrow('依赖任务 T-999 不存在');
  });
});

// 任务生命周期 v2（Task 14）：complete_task = submit_task 别名（in_progress →
// completed 直达边已删除，完成必经验收）；submit/fail 都要求活动 run（migration 082
// 已为存量 in_progress 回填 run #1，新链路由 starter startRun 落账）。
describe('complete_task（v2 提交语义）', () => {
  it('把 task 提交为 submitted 并返回 run 序号', async () => {
    // v2 起提交会生成 acceptance 人工请求（session_id FK → sessions 表），
    // 执行会话须是真实会话行（生产语义：execution room 本就是 sessions 行）
    const sess = insertSession({ workspaceId: 'ws1', title: '执行间', kind: 'task_execution' }).id;
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
    });
    transitionTaskStatus(t.id, 'assigned');
    transitionTaskStatus(t.id, 'in_progress', { executionSessionId: sess });
    startRun(t.id, { trigger: 'initial', executionSessionId: sess });
    const out = await completeTask(t.id, { summary: '完成' });
    expect(out).toEqual({ status: 'submitted', runNo: 1 });
    const updated = await readTask(t.id);
    expect(updated?.status).toBe('submitted');
  });
});

describe('fail_task', () => {
  it('把 task 状态改为 failed 并写入 errorMessage', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
    });
    transitionTaskStatus(t.id, 'assigned');
    transitionTaskStatus(t.id, 'in_progress', { executionSessionId: '!room:home' });
    startRun(t.id, { trigger: 'initial', executionSessionId: '!room:home' });
    await failTask(t.id, 'LLM 超时');
    const updated = await readTask(t.id);
    expect(updated?.status).toBe('failed');
    expect(updated?.errorMessage).toBe('LLM 超时');
    // agent 声明失败——run 落 outcome=agent_reported_failure（spec §8，终审 I1）
    const run = getDb()
      .prepare('SELECT outcome FROM task_runs WHERE task_id=? ORDER BY run_no DESC LIMIT 1')
      .get(t.id) as { outcome: string | null };
    expect(run.outcome).toBe('agent_reported_failure');
  });

  // 设计稿 D12（2026-11-29）：fail_task 是子 agent 的失败通道——回合级信号
  // 置位后 runtime-entry 收尾把 task_reply 判为 failed（不再错报 completed）。
  // 这里只锁「调过 fail_task → 信号被调用 1 次」的接线；状态判定表在
  // dispatch-reply-status.test.ts。
  it('fail_task 调用后 ctx.signalTaskFailure 被调用一次', async () => {
    const tools = new TaskTools();
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
    });
    transitionTaskStatus(t.id, 'assigned');
    transitionTaskStatus(t.id, 'in_progress', { executionSessionId: '!room:home' });
    startRun(t.id, { trigger: 'initial', executionSessionId: '!room:home' });
    const signalTaskFailure = vi.fn();
    // 子 agent 对本链任务报失败：ctx.taskId = 本链任务 id（生产里派发回合恒如此），
    // 失败回执信号才置位（Ruling P2-R16）
    const ctx: ToolContext = {
      wsFs: {} as ToolContext['wsFs'],
      workspaceId: 'ws1',
      workspaceDir: '/tmp/ws1',
      skillRegistry: {} as ToolContext['skillRegistry'],
      streamSessionId: 'ss-1',
      roomId: '!room:home',
      sendStreamChunk: () => undefined,
      permissionConfig: { allowedTools: [], deniedTools: [] },
      creatorUserId: '@owner:home',
      mechanismRoles: new Set<RuntimeRole>(['sub_agent']),
      taskId: t.id,
      signalTaskFailure,
    };
    await tools.execute('fail_task', { taskId: t.id, reason: 'LLM 超时' }, ctx);
    expect(signalTaskFailure).toHaveBeenCalledTimes(1);
    // 真库落账不变：任务与 run 照旧 failed
    expect((await readTask(t.id))?.status).toBe('failed');
  });

  it('ctx 未带 signalTaskFailure 时 fail_task 正常落账不抛错（非 dispatch 场景）', async () => {
    const tools = new TaskTools();
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T2',
      creatorUserId: '@owner:home',
    });
    transitionTaskStatus(t.id, 'assigned');
    transitionTaskStatus(t.id, 'in_progress', { executionSessionId: '!room:home' });
    startRun(t.id, { trigger: 'initial', executionSessionId: '!room:home' });
    const ctx: ToolContext = {
      wsFs: {} as ToolContext['wsFs'],
      workspaceId: 'ws1',
      workspaceDir: '/tmp/ws1',
      skillRegistry: {} as ToolContext['skillRegistry'],
      streamSessionId: 'ss-1',
      roomId: '!room:home',
      sendStreamChunk: () => undefined,
      permissionConfig: { allowedTools: [], deniedTools: [] },
      creatorUserId: '@owner:home',
      // 看板任务执行者报失败（非 dispatch 场景）
      mechanismRoles: new Set<RuntimeRole>(['executor']),
    };
    const out = JSON.parse(
      await tools.execute('fail_task', { taskId: t.id, reason: '依赖服务不可用' }, ctx),
    ) as { ok: boolean; status: string };
    expect(out).toMatchObject({ ok: true, status: 'failed' });
    expect((await readTask(t.id))?.status).toBe('failed');
  });
});

describe('list_tasks', () => {
  it('按 workspaceId 过滤返回任务列表', async () => {
    insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
    });
    insertTask({
      workspaceId: 'ws1',
      title: 'T2',
      creatorUserId: '@owner:home',
    });
    const all = await listTasks({ workspaceId: 'ws1' });
    expect(all).toHaveLength(2);
  });

  it('按 status 过滤', async () => {
    const t1 = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
    });
    insertTask({
      workspaceId: 'ws1',
      title: 'T2',
      creatorUserId: '@owner:home',
    });
    transitionTaskStatus(t1.id, 'assigned');
    const assigned = await listTasks({
      workspaceId: 'ws1',
      status: 'assigned',
    });
    expect(assigned).toHaveLength(1);
    expect(assigned[0]!.id).toBe(t1.id);
  });
});
