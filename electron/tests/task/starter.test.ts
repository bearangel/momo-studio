// electron/tests/task/starter.test.ts
//
// startTask execution_room 决策树测试（B8）。
//
// 测试覆盖：
//   1. 用户预设 executionSessionId → 锁定为预设（createdNewRoom=false）
//   2. 无预设 + source_room 存在 → 锁定 source_room（createdNewRoom=false）
//   3. createNewRoom=true → 强制新建会话（本地 sessions 表行，kind=task_execution）
//   4. 无预设 + 无 source_room → 创建新会话（默认行为，命名：任务 #T-XXX: 标题前 20 字）
//   5. status 不是 assigned/pending → 抛 status 错（draft / in_progress 锁定场景除外）
//   6. 已 in_progress 再次启动且 executionSessionId 不同 → 抛"锁定"错（execution_room 不可改）
//   7. 新建会话且有 assignee → assignee 写入 session_members（v2 P1 Task 11：本地成员表，
//      原 Matrix inviteBotToRoom 已删）
//   8. Task 12 原子性：三步写包任一步失败（assignee FK 不合法）→ 整笔回滚，
//      无 orphan session、任务停留 assigned
//
// 测试隔离：每个 case 独立 tmp 目录 + closeDb + AP_USER_DATA_DIR 重置。
// tasks 表有 FK 到 workspaces，故每个 case 都 seed 一个 ws1 工作空间。
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertTask, transitionTaskStatus, getTask } from '../../src/main/storage/tasks/repo';
import { insertSession, listSessionMembers } from '../../src/main/storage/sessions/repo';

// starter.ts 延迟 import（与实现模块解耦）：顶层 await 在 CJS 类型检查下不可用——
// beforeAll 懒 import 保持「延迟加载」语义（import 发生在全部 vi.mock 提升之后）。
type StarterModule = typeof import('../../src/main/task/starter');
type LifecycleModule = typeof import('../../src/main/task/lifecycle-runs');
type RunsRepoModule = typeof import('../../src/main/storage/tasks/runs-repo');
let startTask!: StarterModule['startTask'];
let submitRun!: LifecycleModule['submitRun'];
let rejectTask!: LifecycleModule['rejectTask'];
let listRuns!: RunsRepoModule['listRuns'];
beforeAll(async () => {
  ({ startTask } = await import('../../src/main/task/starter'));
  ({ submitRun, rejectTask } = await import('../../src/main/task/lifecycle-runs'));
  ({ listRuns } = await import('../../src/main/storage/tasks/runs-repo'));
});

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-starter-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  // seed workspace（tasks 表有 FK 到 workspaces）
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`,
    )
    .run('ws1', 'Test', '/tmp', '@owner:home');
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('startTask execution_room 决策树', () => {
  it('用户预设 executionSessionId → 锁定为预设', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
    });
    transitionTaskStatus(t.id, 'assigned');
    const result = await startTask(t.id, { executionSessionId: '!preset:home' });
    expect(result.executionSessionId).toBe('!preset:home');
    expect(result.createdNewRoom).toBe(false);
    expect(result.task.status).toBe('in_progress');
    expect(result.task.executionSessionId).toBe('!preset:home');
  });

  it('无预设 + source_room 存在 → 锁定 source_room', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
      sourceSessionId: '!src:home',
    });
    transitionTaskStatus(t.id, 'assigned');
    const result = await startTask(t.id);
    expect(result.executionSessionId).toBe('!src:home');
    expect(result.createdNewRoom).toBe(false);
  });

  // D1（2026-12-07 真机验收）：计划时间在真正开始执行时已被消费——带未来
  // scheduledAt 的任务启动后 scheduledAt 清成 null（与排队行启动 startRunFromQueue
  // 的清零同口径）。不清的后果：任务被打回回 assigned 后，executor 按
  // scheduled_at 闸门放行（NULL 或已到点），残留的未来时间把返工卡到对齐时刻。
  it('带未来 scheduledAt 的任务启动：scheduledAt 清成 null、startedAt 落值；已 in_progress 再调幂等不改任何字段', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
      scheduledAt: Date.now() + 86_400_000, // 入队对齐 / 用户显式填的未来计划时间
    });
    transitionTaskStatus(t.id, 'assigned');
    const result = await startTask(t.id, { executionSessionId: '!preset:home' });
    expect(result.task.startedAt).not.toBeNull();
    expect(result.task.scheduledAt).toBeNull(); // 旧实现不清（残留未来时间）在这里红

    // 幂等分支：已 in_progress 再调 → 任何字段不变（scheduledAt 不被重写）
    const before = getTask(t.id)!;
    const again = await startTask(t.id, { executionSessionId: '!preset:home' });
    expect(again.task.startedAt).toBe(before.startedAt);
    expect(again.task.updatedAt).toBe(before.updatedAt);
    expect(again.task.scheduledAt).toBe(before.scheduledAt);
  });

  it('已 in_progress 且带非空 scheduledAt 的行：幂等返回不改计划时间（锁幂等分支不写 scheduledAt）', async () => {
    const scheduledAt = Date.now() + 86_400_000;
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
      status: 'in_progress',
      startedAt: Date.now(),
      scheduledAt,
    });
    const result = await startTask(t.id);
    expect(result.task.status).toBe('in_progress');
    expect(result.task.scheduledAt).toBe(scheduledAt);
  });

  it('createNewRoom=true 强制新建会话（本地 sessions 表，kind=task_execution）', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
    });
    transitionTaskStatus(t.id, 'assigned');
    const result = await startTask(t.id, { createNewRoom: true });
    expect(result.createdNewRoom).toBe(true);
    const row = getDb()
      .prepare('SELECT id, kind, workspace_id FROM sessions WHERE id = ?')
      .get(result.executionSessionId) as { id: string; kind: string; workspace_id: string };
    expect(row).toBeDefined();
    expect(row.kind).toBe('task_execution');
    expect(row.workspace_id).toBe('ws1');
  });

  it('无预设 + 无 source_room → 创建新会话（命名：任务 #T-XXX: 标题前 20 字）', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: '实现登录功能详细设计',
      creatorUserId: '@owner:home',
    });
    transitionTaskStatus(t.id, 'assigned');
    const result = await startTask(t.id);
    expect(result.createdNewRoom).toBe(true);
    const row = getDb()
      .prepare('SELECT title FROM sessions WHERE id = ?')
      .get(result.executionSessionId) as { title: string };
    expect(row.title).toBe(`任务 #${t.id}: 实现登录功能详细设计`);
  });

  it('新建会话且有 assignee → assignee 写入 session_members', async () => {
    // session_members 有 FK 到 workspace_agent_members，先 seed 定义 + 成员
    getDb()
      .prepare(
        `INSERT INTO agent_definitions
           (id, name, slug, version, runtime, system_prompt, default_tools, source, model_name, icon_emoji)
         VALUES ('def-1', 'Worker', 'worker', '1', 'declarative', 'p', '[]', 'custom', 'm', '🤖')`,
      )
      .run();
    getDb()
      .prepare(
        `INSERT INTO workspace_agent_members
           (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
         VALUES ('inst-agent-1', 'ws1', 'def-1', '@inst-agent-1:s', 0)`,
      )
      .run();
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-agent-1',
    });
    transitionTaskStatus(t.id, 'assigned');
    const result = await startTask(t.id, { createNewRoom: true });
    const members = listSessionMembers(result.executionSessionId);
    expect(members.map((m) => m.instanceId)).toEqual(['inst-agent-1']);
  });

  // 2026-09-08 主机 bug 回归锁：assignee 执行会话无 leader → 接待路由静默。
  // 非 @ 消息只由 is_leader=1 成员接待（session-service pickRoutingTarget），
  // 建会漏标 leader 时目标解析为 null——用户在任务执行会话发言无人回应。
  // assignee 是新建执行会话的唯一成员，语义上即接待者。
  it('新建执行会话的 assignee 标记 is_leader=1（接待路由目标）', async () => {
    getDb()
      .prepare(
        `INSERT INTO agent_definitions
           (id, name, slug, version, runtime, system_prompt, default_tools, source, model_name, icon_emoji)
         VALUES ('def-2', 'Worker2', 'worker2', '1', 'declarative', 'p', '[]', 'custom', 'm', '🤖')`,
      )
      .run();
    getDb()
      .prepare(
        `INSERT INTO workspace_agent_members
           (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
         VALUES ('inst-agent-2', 'ws1', 'def-2', '@inst-agent-2:s', 0)`,
      )
      .run();
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T2',
      creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-agent-2',
    });
    transitionTaskStatus(t.id, 'assigned');
    const result = await startTask(t.id, { createNewRoom: true });
    const members = listSessionMembers(result.executionSessionId);
    expect(members).toHaveLength(1);
    expect(members[0]!.isLeader).toBe(true);
  });

  // I2：复用会话路径（显式 executionSessionId / sourceSessionId）也要补 assignee
  // 成员——否则 kickoff 的 mention 路由在复用会话里永远找不到目标 agent
  it('agent 目标 + sourceSessionId 复用 → assignee 补进 source 会话成员表', async () => {
    getDb()
      .prepare(
        `INSERT INTO agent_definitions
           (id, name, slug, version, runtime, system_prompt, default_tools, source, model_name, icon_emoji)
         VALUES ('def-s', 'Worker', 'worker', '1', 'declarative', 'p', '[]', 'custom', 'm', '🤖')`,
      )
      .run();
    getDb()
      .prepare(
        `INSERT INTO workspace_agent_members
           (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
         VALUES ('inst-src', 'ws1', 'def-s', '@inst-src:s', 0)`,
      )
      .run();
    // source 会话必须是真实 sessions 行（session_members FK 要求）
    const src = insertSession({ workspaceId: 'ws1', title: '源会话' });
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
      sourceSessionId: src.id,
      assigneeAgentId: 'inst-src',
    });
    transitionTaskStatus(t.id, 'assigned');
    const result = await startTask(t.id);
    expect(result.createdNewRoom).toBe(false);
    expect(result.executionSessionId).toBe(src.id);
    expect(listSessionMembers(src.id).map((m) => m.instanceId)).toContain('inst-src');
  });

  it('agent 目标 + 显式 executionSessionId 复用 → assignee 补进预设会话成员表（幂等）', async () => {
    getDb()
      .prepare(
        `INSERT INTO agent_definitions
           (id, name, slug, version, runtime, system_prompt, default_tools, source, model_name, icon_emoji)
         VALUES ('def-p', 'Worker', 'worker', '1', 'declarative', 'p', '[]', 'custom', 'm', '🤖')`,
      )
      .run();
    getDb()
      .prepare(
        `INSERT INTO workspace_agent_members
           (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
         VALUES ('inst-preset', 'ws1', 'def-p', '@inst-preset:s', 0)`,
      )
      .run();
    const preset = insertSession({ workspaceId: 'ws1', title: '预设会话' });
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-preset',
    });
    transitionTaskStatus(t.id, 'assigned');
    const result = await startTask(t.id, { executionSessionId: preset.id });
    expect(result.createdNewRoom).toBe(false);
    // 重复启动（幂等返回路径）不重复插成员
    await startTask(t.id, { executionSessionId: preset.id });
    expect(listSessionMembers(preset.id).map((m) => m.instanceId)).toEqual(['inst-preset']);
  });

  it('status 不是 assigned/pending/draft → 抛错', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
    });
    // completed 终态启动应失败（经 submitted 验收链到达，v2 完成必经验收）
    transitionTaskStatus(t.id, 'assigned');
    transitionTaskStatus(t.id, 'in_progress');
    transitionTaskStatus(t.id, 'submitted');
    transitionTaskStatus(t.id, 'completed');
    await expect(startTask(t.id)).rejects.toThrow(/status/);
  });

  // K2：draft 无委派目标 → 拒绝启动。手动放行无目标任务只会建出
  // 无 agent 的空会话，kickoff 无人接待（executor 侧 validateTarget 同语义）。
  it('K2: draft 无委派目标 → 抛错（防无人会话）', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
    });
    await expect(startTask(t.id)).rejects.toThrow(/目标|status/);
  });

  // K2 回归锁（P0 修复）：旧实现 draft 一律拒绝启动，而 task:create 落 draft
  // 的指派任务（K1 修复前）或手动转草稿的已指派任务在 UI 上无任何推进手段。
  // 新行为：有委派目标的 draft 视为 draft→assigned→in_progress 快捷路径。
  it('K2: draft + assignee → 启动成功（draft→assigned→in_progress 快捷路径）', async () => {
    getDb()
      .prepare(
        `INSERT INTO agent_definitions
           (id, name, slug, version, runtime, system_prompt, default_tools, source, model_name, icon_emoji)
         VALUES ('def-d1', 'Worker', 'worker', '1', 'declarative', 'p', '[]', 'custom', 'm', '🤖')`,
      )
      .run();
    getDb()
      .prepare(
        `INSERT INTO workspace_agent_members
           (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
         VALUES ('inst-draft', 'ws1', 'def-d1', '@inst-draft:s', 0)`,
      )
      .run();
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-draft',
      status: 'draft',
    });

    const result = await startTask(t.id, { createNewRoom: true });
    expect(result.task.status).toBe('in_progress');
    expect(result.task.executionSessionId).toBe(result.executionSessionId);
    expect(listSessionMembers(result.executionSessionId).map((m) => m.instanceId)).toEqual([
      'inst-draft',
    ]);
  });

  it('K2: draft + targetSessionId → 启动成功并锁定目标会话', async () => {
    getDb()
      .prepare(
        `INSERT INTO agent_definitions
           (id, name, slug, version, runtime, system_prompt, default_tools, source, model_name, icon_emoji)
         VALUES ('def-d2', 'Worker', 'worker', '1', 'declarative', 'p', '[]', 'custom', 'm', '🤖')`,
      )
      .run();
    getDb()
      .prepare(
        `INSERT INTO workspace_agent_members
           (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
         VALUES ('inst-d2', 'ws1', 'def-d2', '@inst-d2:s', 0)`,
      )
      .run();
    const target = insertSession({ workspaceId: 'ws1', title: '目标会话' });
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
      targetSessionId: target.id,
      status: 'draft',
    });

    const result = await startTask(t.id);
    expect(result.task.status).toBe('in_progress');
    expect(result.executionSessionId).toBe(target.id);
  });

  it('已 in_progress 再次启动抛错（execution_room 锁定）', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
    });
    transitionTaskStatus(t.id, 'assigned');
    await startTask(t.id, { executionSessionId: '!first:home' });
    await expect(startTask(t.id, { executionSessionId: '!second:home' })).rejects.toThrow(
      /锁定|locked/,
    );
  });

  it('三步写包原子性：addSessionMember FK 失败 → 整笔回滚（无 orphan session，任务停留 assigned）', async () => {
    // assignee 指向不存在的 assignment——addSessionMember 的 FK 约束必然失败
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T1',
      creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-not-exist',
    });
    transitionTaskStatus(t.id, 'assigned');

    await expect(startTask(t.id, { createNewRoom: true })).rejects.toThrow();

    // 回滚断言 1：没有留下任何 task_execution 会话（orphan session）
    const sessions = getDb()
      .prepare('SELECT id FROM sessions WHERE workspace_id = ?')
      .all('ws1') as Array<{ id: string }>;
    expect(sessions).toEqual([]);

    // 回滚断言 2：任务未被推进 in_progress（可重试）
    const after = getDb()
      .prepare('SELECT status FROM tasks WHERE id = ?')
      .get(t.id) as { status: string };
    expect(after.status).toBe('assigned');

    // 回滚断言 3：补齐 assignee 的成员行后重试可成功（半状态未污染后续启动）
    getDb()
      .prepare(
        `INSERT INTO agent_definitions
           (id, name, slug, version, runtime, system_prompt, default_tools, source, model_name, icon_emoji)
         VALUES ('def-2', 'Worker', 'worker', '1', 'declarative', 'p', '[]', 'custom', 'm', '🤖')`,
      )
      .run();
    getDb()
      .prepare(
        `INSERT INTO workspace_agent_members
           (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
         VALUES ('inst-not-exist', 'ws1', 'def-2', '@inst-not-exist:s', 0)`,
      )
      .run();
    const retry = await startTask(t.id, { createNewRoom: true });
    expect(retry.task.status).toBe('in_progress');
    expect(listSessionMembers(retry.executionSessionId).map((m) => m.instanceId)).toEqual([
      'inst-not-exist',
    ]);
  });
});

// ═══ F3（2026-12-09 修复，真机验收 D7）：拖拽 / 手动启动的返工 run 被记成首次运行 ═══
// 全部「进入进行中」的生产流量都经 startTask；它记账新 run 时曾固定 trigger='initial'，
// 而设计（2026-11-13 任务生命周期 spec §6.5）写的是「打回不建新 run——回 assigned 排队，
// 下次放行记 rework」。任务已有 run 再启动 = 返工；配额续跑待放行的行仍优先记 quota_retry。
describe('run 触发方式记账（F3）', () => {
  /** 生产合法链需要一个真实执行会话（submitRun 的验收请求 session_id FK → sessions） */
  function seedAssigned(): { taskId: string; execSessionId: string } {
    const exec = insertSession({ workspaceId: 'ws1', title: '执行', kind: 'chat' });
    const t = insertTask({
      workspaceId: 'ws1',
      title: '返工任务',
      creatorUserId: '@owner:home',
      status: 'assigned',
      executionSessionId: exec.id,
    });
    return { taskId: t.id, execSessionId: exec.id };
  }

  it('首跑记 initial；打回回 assigned 后再启动 → 新 run 记 rework、runNo 递增；已 in_progress 幂等不新建第三个 run', async () => {
    const { taskId, execSessionId } = seedAssigned();
    await startTask(taskId, { executionSessionId: execSessionId });
    const first = listRuns(taskId);
    expect(first).toHaveLength(1);
    expect(first[0]!.trigger).toBe('initial');

    // 生产打回链：提交 → 打回（任务回 assigned，不建新 run）→ 再启动
    await submitRun(taskId, { summary: '第一版交付' });
    await rejectTask(taskId, '缺回滚语句，补上再提交');
    expect(getTask(taskId)!.status).toBe('assigned');
    expect(listRuns(taskId)).toHaveLength(1);

    await startTask(taskId, { executionSessionId: execSessionId });
    const runs = listRuns(taskId);
    expect(runs).toHaveLength(2);
    expect(runs[1]!.runNo).toBe(2);
    expect(runs[1]!.trigger).toBe('rework'); // 旧实现固定 initial，这里红

    // startRun 的幂等分支（已有活动 run 直接返回、不新建）不受本判断影响
    await startTask(taskId, { executionSessionId: execSessionId });
    expect(listRuns(taskId)).toHaveLength(2);
  });

  it('配额续跑待放行行（routing_json 带 quotaRetryCount）→ 仍记 quota_retry（优先于 rework）', async () => {
    const { taskId, execSessionId } = seedAssigned();
    getDb()
      .prepare('UPDATE tasks SET routing_json = ? WHERE id = ?')
      .run(JSON.stringify({ quotaRetryCount: 1 }), taskId);
    await startTask(taskId, { executionSessionId: execSessionId });
    expect(listRuns(taskId)[0]!.trigger).toBe('quota_retry');
  });
});
