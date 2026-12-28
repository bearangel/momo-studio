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
//   - 文末另锁插件总闸在 create_task 上的入口（计划 2026-12-05-plugin-master-switch-agents
//     Task 7；设计 §3.3）：指派目标不可用 → 工具报错、不建任务。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../../src/main/storage/db';
import {
  insertTask,
  transitionTaskStatus,
  getTask,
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
  scheduleEcho,
  TaskTools,
} from '../../../src/main/agent/tools/task-tools';
import type { ToolContext } from '../../../src/main/agent/tools/types';
import type { RuntimeRole } from '../../../src/main/agent/runtime-roles';
import { startRun } from '../../../src/main/task/lifecycle-runs';
import { AgentUnavailableError } from '../../../src/main/agent/definition-availability';
import { createTeam } from '../../../src/main/agent/team';
import { setPluginEnabled } from '../../../src/main/plugin/registry';
import { buildDispatchSubmitPorts } from '../../../src/main/hub/dispatch-ports';
import type { DispatchSubmitPorts, RemoteCreateInput } from '../../../src/main/hub/dispatch-submit';
import { __setTodosForTest } from '../../../src/main/agent/tools/todo-tools';
import { SIDEEFFECT_UNLINKED_WARNING } from '../../../src/main/agent/tools/shared/mandate-warning';
import {
  AV,
  disablePluginIn,
  seedPluginAgentDef,
  seedCustomDef,
  seedMember,
} from '../../agent/availability-fixture';

// create_task 跨节点路由分支的端口装配（hub 边界）：真实装配会拉入 hub/index 的整张模块图，
// 且用例里没有 hub 连接——只替身这一个装配函数；路由分支自身的逻辑（互斥校验 / 人话报错）
// 全是生产实现。
vi.mock('../../../src/main/hub/dispatch-ports', () => ({ buildDispatchSubmitPorts: vi.fn() }));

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

  // Task 11b 评审 F6（步 1 遗留的 direct_body 副作用）：登记会话的 owner / system 直落行落库后
  // 恰有一条 direct_body 事件（只为远端通道服务）。read_task_progress 是 readTaskProgress 的唯一
  // 消费者，把它倒进工具结果是重复正文的噪音——函数里滤掉；其它事件照常。
  it('含 direct_body 的任务会话：读出的进度里没有它，其它事件照常（Task 11b 评审 F6）', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'T-direct',
      creatorUserId: '@owner:home',
    });
    transitionTaskStatus(t.id, 'assigned');
    transitionTaskStatus(t.id, 'in_progress', { executionSessionId: '!room:home' });
    // 任务书（直落行）：只有一条 direct_body
    const owner = insertMessage({
      sessionId: '!room:home',
      sender: 'owner',
      eventType: 'm.room.message',
      body: '任务书正文',
      taskId: t.id,
    });
    insertEvent({ messageId: owner.id, seq: 0, eventType: 'direct_body', payload: { body: '任务书正文' } });
    const agent = insertMessage({
      sessionId: '!room:home',
      sender: '@bot:home',
      eventType: 'm.room.message',
      body: '',
      taskId: t.id,
    });
    insertEvent({ messageId: agent.id, seq: 0, eventType: 'text_delta', payload: { delta: '进度正文' } });

    const events = await readTaskProgress(t.id);
    // 修复前：['direct_body', 'text_delta'] → 红
    expect(events.map((e) => e.eventType)).toEqual(['text_delta']);
    expect(JSON.stringify(events)).not.toContain('任务书正文');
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

// 插件总闸（计划 2026-12-05-plugin-master-switch-agents Task 7；设计 §3.3）：停用期间不能指派新任务——
// create_task 的指派目标不可用 → 工具报错、不建任务。世界：插件 pg 在 ws1 停用；X（inst-pg）是它
// 自带的智能体 → 不可用；Y（inst-y）是自定义智能体 → 可用；甲队队长 X、乙队队长 Y（成员相同）。
describe('create_task 指派目标不可用（插件总闸）', () => {
  const tools = new TaskTools();

  function ctx(): ToolContext {
    return {
      wsFs: {} as ToolContext['wsFs'],
      workspaceId: 'ws1',
      workspaceDir: '/tmp/ws1',
      skillRegistry: {} as ToolContext['skillRegistry'],
      streamSessionId: 'ss-1',
      roomId: 'room-pg',
      sendStreamChunk: () => undefined,
      permissionConfig: { allowedTools: [], deniedTools: [] },
      creatorUserId: '@owner:home',
    };
  }

  /** 取一次调用的拒绝原因（没抛返回 undefined）——文案全等用（toThrow(字符串) 只做子串匹配） */
  async function rejectionOf(call: Promise<unknown>): Promise<unknown> {
    try {
      await call;
      return undefined;
    } catch (e) {
      return e;
    }
  }

  /** tasks 表行数——「不建任务」的零写入断言用 */
  function taskCount(): number {
    return (getDb().prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n;
  }

  beforeEach(() => {
    disablePluginIn('ws1');
    seedPluginAgentDef(); // plugin:pg:x，名字 X
    seedCustomDef(); // cust-y，名字 Y
    seedMember('inst-pg', 'ws1', AV.pluginDef);
    seedMember('inst-y', 'ws1', AV.customDef);
  });

  afterEach(() => {
    vi.mocked(buildDispatchSubmitPorts).mockReset();
  });

  it('create_task 指派不可用智能体 → 工具报错（文案逐字），不建任务', async () => {
    const before = taskCount();

    const err = await rejectionOf(
      tools.execute('create_task', { title: '指派任务', assigneeAgentId: 'inst-pg' }, ctx()),
    );

    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe('指派的智能体「X」所属插件在本工作空间已停用');
    expect(taskCount()).toBe(before);
  });

  it('create_task 把任务指给队长不可用的团队 → 工具报错（文案逐字），不建任务', async () => {
    const teamLedByX = createTeam('ws1', '甲队', '👥', ['inst-pg', 'inst-y'], 'inst-pg');
    const before = taskCount();

    const err = await rejectionOf(
      tools.execute('create_task', { title: '团队任务', targetTeamId: teamLedByX.id }, ctx()),
    );

    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe('团队「甲队」的队长所属插件在本工作空间已停用');
    expect(taskCount()).toBe(before);
  });

  it('对照：可用的目标照常创建；插件启用后同一个智能体照常', async () => {
    const teamLedByY = createTeam('ws1', '乙队', '👥', ['inst-y', 'inst-pg'], 'inst-y');

    const toY = JSON.parse(
      await tools.execute('create_task', { title: '给 Y', assigneeAgentId: 'inst-y' }, ctx()),
    );
    expect(toY).toMatchObject({ assigneeAgentId: 'inst-y', status: 'assigned' });
    const toTeamY = JSON.parse(
      await tools.execute('create_task', { title: '给乙队', targetTeamId: teamLedByY.id }, ctx()),
    );
    expect(toTeamY).toMatchObject({ targetTeamId: teamLedByY.id, status: 'assigned' });

    // 每次现算：插件启用后 X 照常可指派
    setPluginEnabled(AV.pluginId, 'ws1', true);
    const toX = JSON.parse(
      await tools.execute('create_task', { title: '启用后给 X', assigneeAgentId: 'inst-pg' }, ctx()),
    );
    expect(toX).toMatchObject({ assigneeAgentId: 'inst-pg', status: 'assigned' });
  });

  it('跨节点执行的任务不做本地校验：routing 在场 + 队长不可用的团队 → 不被本地闸拒（走到路由分支自己的报错）', async () => {
    const teamLedByX = createTeam('ws1', '甲队', '👥', ['inst-pg', 'inst-y'], 'inst-pg');
    vi.mocked(buildDispatchSubmitPorts).mockResolvedValue({
      // 路由分支拿组清单时撞上「hub 未连接」——证明这次调用已经越过本地闸、进了 createTaskRouted
      listGroups: async () => {
        throw new Error('connection refused');
      },
    } as unknown as DispatchSubmitPorts);
    const before = taskCount();

    const err = await rejectionOf(
      tools.execute(
        'create_task',
        { title: '外派团队任务', routing: { mode: 'group', groupId: 'g-lf' }, targetTeamId: teamLedByX.id },
        ctx(),
      ),
    );

    expect((err as Error).message).toBe(
      'hub 未连接——无法提交跨节点任务。可稍后重试，或省略 routing 改为本机执行',
    );
    expect(taskCount()).toBe(before);
  });

  it('routing 在场 + 不可用的 assigneeAgentId：既有的互斥校验在前、报错优先（不被插件这句抢在前面）', async () => {
    const err = await rejectionOf(
      tools.execute(
        'create_task',
        { title: 't', routing: { mode: 'group', groupId: 'g-lf' }, assigneeAgentId: 'inst-pg' },
        ctx(),
      ),
    );

    expect((err as Error).message).toBe(
      '跨节点路由与本机指派互斥——routing 存在时不可携带 assigneeAgentId / targetSessionId',
    );
  });
});

// 循环规则写入即校验（cron 化设计 R6）：create_task 落库前归一——裸表达式补
// cron: 前缀、空白 = 不重复（null）、间隔族原样；非法规则工具报错、不建任务；
// 非字符串入参由既有的参数解析先拦。listTasks 是工具模块的 async 包装，断言前 await。
describe('create_task 的循环规则（设计 R6）', () => {
  const ctx = { workspaceId: 'ws1', creatorUserId: '@owner:home', roomId: null } as unknown as ToolContext;
  it.each([
    ['', null],                                              // 空串 = 不重复
    ['0 9 * * *', 'cron:0 9 * * *'],                          // 裸表达式自动补前缀
    ['every:2h', 'every:2h'],
  ])('recurrenceRule=%j → 入库 %j', async (input, stored) => {
    const tools = new TaskTools();
    const raw = await tools.execute('create_task', { title: 'T', recurrenceRule: input }, ctx);
    const row = getTask((JSON.parse(raw) as { id: string }).id)!;
    expect(row.status).toBe('draft');                         // 无指派 → 草稿，规则照存
    expect(row.recurrenceRule).toBe(stored);
  });
  it.each([
    ['0 0 9 * * *', '只支持 5 段（分 时 日 月 周），不支持秒或年'],
    ['@daily', '无法识别的循环规则'],
  ])('非法输入 %j → 工具报错、不建任务', async (input, text) => {
    const tools = new TaskTools();
    await expect(tools.execute('create_task', { title: 'T', recurrenceRule: input }, ctx)).rejects.toThrow(`循环规则无效：${text}`);
    expect(await listTasks({ workspaceId: 'ws1' })).toHaveLength(0);
  });
  it('非字符串入参：工具报错（既有的参数解析先拦）、不建任务', async () => {
    const tools = new TaskTools();
    await expect(tools.execute('create_task', { title: 'T', recurrenceRule: 42 }, ctx)).rejects.toThrow();
    expect(await listTasks({ workspaceId: 'ws1' })).toHaveLength(0);
  });
});

// 首次运行对齐与规则回显（cron 化设计 R11）：带时间点规则的任务建即入队时第一次
// 运行排在规则的下一个时间点；返回对象带回规则人话说明与接下来 3 次运行时间；
// 循环规则与跨节点路由显式互斥（外派链路不转发该字段，静默丢弃会让 agent 以为
// 建成了循环任务）
describe('create_task 的首次对齐与规则回显（设计 R11）', () => {
  const ctx = { workspaceId: 'ws1', creatorUserId: '@owner:home', roomId: null } as unknown as ToolContext;
  it('create_task 带 cron 规则与指派：建即入队，第一次运行排在下一个时间点，结果带回说明与接下来 3 次', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 7, 19, 30).getTime());
    try {
      const tools = new TaskTools();
      const raw = await tools.execute('create_task', { title: '巡检', recurrenceRule: '0 8-18/2 * * 1-5', assigneeAgentId: 'i-1' }, ctx);
      const row = JSON.parse(raw) as { status: string; scheduledAt: number; schedule: { summary: string; nextRuns: string[] } };
      expect(row.status).toBe('assigned');
      expect(row.scheduledAt).toBe(new Date(2026, 11, 8, 8, 0).getTime());
      expect(row.schedule.summary).toBe('周一到周五 08:00–18:00，每 2 小时运行');
      expect(row.schedule.nextRuns).toEqual(['2026-12-08 08:00', '2026-12-08 10:00', '2026-12-08 12:00']);
    } finally { vi.useRealTimers(); }
  });
  it('create_task 同时带 routing 与非空 recurrenceRule → 显式拒绝、不建任务（跨节点任务不带循环规则）', async () => {
    const tools = new TaskTools();
    await expect(
      tools.execute(
        'create_task',
        { title: 'T', recurrenceRule: '0 9 * * *', routing: { mode: 'node', groupId: 'g1', targetNodeId: 'n1' } },
        ctx,
      ),
    ).rejects.toThrow('跨节点任务不支持循环规则：请去掉 recurrenceRule 或 routing');
    expect(await listTasks({ workspaceId: 'ws1' })).toHaveLength(0);
  });
  it('create_task 带旧编码 daily@09:00 → 入库换算成 cron', async () => {
    const tools = new TaskTools();
    const raw = await tools.execute('create_task', { title: 'T', recurrenceRule: 'daily@09:00' }, ctx);
    expect(getTask((JSON.parse(raw) as { id: string }).id)!.recurrenceRule).toBe('cron:0 9 * * *');
  });

  // 回显的 nextRuns 起算点（Task 7 裁定）：从「现在」与「行上的 scheduledAt」的较晚者
  // 起算，且恰在规则时间点上的计划开始时间本身就是列出的第一次——agent 显式填了未来的
  // 计划开始时间时，起点之前的时刻不会发生，nextRuns[0] 不是真正的第一次
  it('未填计划开始、直接入队：nextRuns[0] 就是首次对齐后的 scheduledAt', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 7, 19, 30).getTime());
    try {
      const tools = new TaskTools();
      const raw = await tools.execute('create_task', { title: '巡检', recurrenceRule: '0 9 * * *', assigneeAgentId: 'i-1' }, ctx);
      const row = JSON.parse(raw) as { scheduledAt: number; schedule: { nextRuns: string[] } };
      expect(row.scheduledAt).toBe(new Date(2026, 11, 8, 9, 0).getTime());
      expect(row.schedule.nextRuns[0]).toBe('2026-12-08 09:00');
    } finally { vi.useRealTimers(); }
  });
  it('显式填了未来且不在时间点上的计划开始时间：nextRuns[0] 是次日 09:00，不是当天', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 8, 8, 0).getTime());
    try {
      const tools = new TaskTools();
      const raw = await tools.execute(
        'create_task',
        { title: '巡检', recurrenceRule: '0 9 * * *', assigneeAgentId: 'i-1', scheduledAt: new Date(2026, 11, 8, 10, 0).getTime() },
        ctx,
      );
      const row = JSON.parse(raw) as { schedule: { nextRuns: string[] } };
      expect(row.schedule.nextRuns[0]).toBe('2026-12-09 09:00');
    } finally { vi.useRealTimers(); }
  });
  it('显式填了未来且恰在时间点上的计划开始时间：它本身就是 nextRuns[0]', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 8, 10, 0).getTime());
    try {
      const tools = new TaskTools();
      const raw = await tools.execute(
        'create_task',
        { title: '巡检', recurrenceRule: '0 9 * * *', assigneeAgentId: 'i-1', scheduledAt: new Date(2026, 11, 9, 9, 0).getTime() },
        ctx,
      );
      const row = JSON.parse(raw) as { schedule: { nextRuns: string[] } };
      expect(row.schedule.nextRuns[0]).toBe('2026-12-09 09:00');
    } finally { vi.useRealTimers(); }
  });
  it('计划开始时间已过去：照旧从现在起算', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 7, 19, 30).getTime());
    try {
      const tools = new TaskTools();
      const raw = await tools.execute(
        'create_task',
        { title: '巡检', recurrenceRule: '0 9 * * *', assigneeAgentId: 'i-1', scheduledAt: new Date(2026, 11, 7, 9, 0).getTime() },
        ctx,
      );
      const row = JSON.parse(raw) as { schedule: { nextRuns: string[] } };
      expect(row.schedule.nextRuns[0]).toBe('2026-12-08 09:00');
    } finally { vi.useRealTimers(); }
  });
  // scheduleEcho 的起算点对 undefined 也要按「现在」处理（防御分支，经 create_task 不可达）：
  // 旧的 `!== null` 会算出 NaN、nextRecurrenceRuns 静默返回空表
  it('计划开始时间是 undefined：按「现在」起算，时刻表不为空', () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 7, 19, 30).getTime());
    try {
      expect(scheduleEcho('cron:0 9 * * *', undefined)?.nextRuns)
        .toEqual(['2026-12-08 09:00', '2026-12-09 09:00', '2026-12-10 09:00']);
    } finally { vi.useRealTimers(); }
  });

  // 回显契约（Task 7 次要）：scheduleEcho 与 create_task 执行分支各返回点的形状——
  // 间隔族只带摘要没有时刻表；无规则时 schedule 键整个省略（JSON.stringify 落掉
  // undefined 键，不是 undefined 值的键）；路由分支的返回不带 schedule；带 schedule
  // 的三个本机返回点（无指派带 warning / 有指派失挂靠带 warning / 有指派挂靠的
  // 纯行）各有一条用例走到
  it('间隔族：schedule.summary 有、nextRuns 为空数组（无指派分支，附死局 warning）', async () => {
    const tools = new TaskTools();
    const raw = await tools.execute('create_task', { title: 'T', recurrenceRule: 'every:30m' }, ctx);
    const row = JSON.parse(raw) as { schedule: { summary: string; nextRuns: string[] }; warning?: string };
    expect(row.schedule).toEqual({ summary: '每 30 分钟', nextRuns: [] });
    expect(row.warning).toContain('未指派委派目标');
  });
  it('无规则：返回的 JSON 里没有 schedule 键', async () => {
    const tools = new TaskTools();
    const raw = await tools.execute('create_task', { title: 'T' }, ctx);
    const row = JSON.parse(raw) as Record<string, unknown>;
    expect('schedule' in row).toBe(false);
  });
  it('有指派且本轮有 user 挂靠：返回纯 TaskRow + schedule，无 warning 键', async () => {
    __setTodosForTest('ss-linked', [
      { id: 'todo-1', subject: '用户要求的巡检', status: 'in_progress', source: 'user' },
    ]);
    const linkedCtx = { ...ctx, streamSessionId: 'ss-linked' } as unknown as ToolContext;
    vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 7, 19, 30).getTime());
    try {
      const tools = new TaskTools();
      const raw = await tools.execute(
        'create_task',
        { title: '巡检', recurrenceRule: '0 9 * * *', assigneeAgentId: 'i-1' },
        linkedCtx,
      );
      const row = JSON.parse(raw) as { schedule: { summary: string; nextRuns: string[] }; warning?: string };
      expect(row.schedule.summary).toBe('每天 09:00');
      expect(row.schedule.nextRuns).toEqual(['2026-12-08 09:00', '2026-12-09 09:00', '2026-12-10 09:00']);
      expect('warning' in row).toBe(false);
    } finally { vi.useRealTimers(); }
  });
  it('有指派但本轮无 user 挂靠：schedule 照带，附失挂靠 warning（原文全等）', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 7, 19, 30).getTime());
    try {
      const tools = new TaskTools();
      const raw = await tools.execute('create_task', { title: '巡检', recurrenceRule: '0 9 * * *', assigneeAgentId: 'i-1' }, ctx);
      const row = JSON.parse(raw) as { schedule: { summary: string }; warning?: string };
      expect(row.schedule.summary).toBe('每天 09:00');
      expect(row.warning).toBe(SIDEEFFECT_UNLINKED_WARNING);
    } finally { vi.useRealTimers(); }
  });
  it('路由分支：返回里没有 schedule 键（跨节点任务不带循环规则，回显不并入）', async () => {
    // 路由分支的端口装配（hub 边界替身）：组内有一名在线节点、镜像登记表为空
    // → 无候选，submitRoutedTask 返回 dispatched=false 的落库结果（不走 delegate）
    vi.mocked(buildDispatchSubmitPorts).mockResolvedValue({
      listGroups: async () => [
        { groupId: 'g-lf', groupName: '主从组', members: [{ nodeId: 'n1', name: 'N1', online: true }] },
      ],
      hubProtoVer: () => null,
      listDelegations: async () => [],
      listMirrorRegistry: () => [],
      createRemoteTask: (input: RemoteCreateInput) =>
        insertTask({
          workspaceId: input.workspaceId,
          title: input.title,
          description: input.description,
          creatorUserId: '@owner:home',
          status: input.status,
          routing: input.routing,
        }),
      deriveBlockedBy: () => [],
    } as unknown as DispatchSubmitPorts);
    try {
      const tools = new TaskTools();
      const raw = await tools.execute(
        'create_task',
        { title: '外派', routing: { mode: 'group', groupId: 'g-lf' } },
        ctx,
      );
      const row = JSON.parse(raw) as Record<string, unknown>;
      expect('schedule' in row).toBe(false);
      expect(row.dispatched).toBe(false); // 无候选：行留待处理
      expect((await listTasks({ workspaceId: 'ws1' }))[0]?.status).toBe('pending');
    } finally {
      vi.mocked(buildDispatchSubmitPorts).mockReset();
    }
  });
});
