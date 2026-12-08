// electron/tests/task/ipc-handlers.test.ts
//
// minor-11 回归锁：task:update IPC 剥离 status 字段——状态变更必须走
// task:transition / task:cancel。旧实现 patch.status 直写绕开状态机，
// 可令 cancelled 任务被"复活"或非法迁移。
// 整分支评审修复波（M-2）把 routingJson 纳入同一张剥离清单：它是 routing_json 列原文的载体，
// 不是执行位置的编辑入口——经它改道会绕过在账守卫、形状校验与指派目标闸。
//
// 另锁插件总闸在任务这一侧的入口（计划 2026-12-05-plugin-master-switch-agents Task 7；设计
// docs/specs/2026-12-05-plugin-master-switch-agents-design.md §3.3）——停用期间不能指派新任务：
// task:create / task:update 的指派目标不可用 → 拒绝、零写入；task:resume 点在 assigned /
// session_queued 的任务上、接待者不可用 → 先拒绝（见文末两个 describe）。
//
// mock 边界（momo-test-rules）：只 mock electron 边界（ipcMain.handle 注册）；
// 业务侧 updateTask / transitionTaskStatus / logger 全部真实运行。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

interface IpcHandler {
  (event: unknown, ...args: unknown[]): Promise<unknown> | unknown;
}

/** 用 hoisted 状态捕获 ipcMain.handle 注册的 handler 集合 */
const handlers = vi.hoisted(() => new Map<string, IpcHandler>());
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: IpcHandler): void => {
      handlers.set(channel, fn);
    },
  },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  insertTask,
  transitionTaskStatus,
  getTask,
  listTasks,
  type TaskStatus,
} from '../../src/main/storage/tasks/repo';
import type { TaskRow } from '../../src/main/storage/tasks/repo';
import { createGroup, archiveGroup } from '../../src/main/storage/task-groups/repo';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { registerTaskHandlers } from '../../src/main/task/ipc.handlers';
import * as executorMod from '../../src/main/task/executor';
import * as runtimeRegistryMod from '../../src/main/agent/runtime-registry';
import * as sessionServiceMod from '../../src/main/im/session-service';
import { AgentUnavailableError } from '../../src/main/agent/definition-availability';
import { createTeam } from '../../src/main/agent/team';
import { setPluginEnabled } from '../../src/main/plugin/registry';
import {
  AV,
  disablePluginIn,
  seedPluginAgentDef,
  seedCustomDef,
  seedMember,
} from '../agent/availability-fixture';

// K3：task:update 成功后需触发调度重评估 + P2P 快照广播——spy 模块导出
// （tsc→CJS 编译为属性访问，spy 生效），不断言内部实现
const notifyExecutorSpy = vi.spyOn(executorMod, 'notifyExecutor');
// K7-4/K7-5：暂停/取消联动中断 + resume kickoff 重注入——同样 spy 模块边界
const abortSpy = vi.spyOn(runtimeRegistryMod, 'abortTasksBySessionEverywhere');
const sendUserMessageSpy = vi.spyOn(sessionServiceMod, 'sendUserMessage');
// K10：新建执行会话 → 通知 renderer 刷新会话列表（停留 IM 视图时新会话实时出现）
const sessionListChangedSpy = vi.spyOn(sessionServiceMod, 'broadcastSessionListChanged');

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-ipc-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`,
    )
    .run('ws1', 'Test', '/tmp', '@owner:home');
  handlers.clear();
  registerTaskHandlers();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  notifyExecutorSpy.mockClear();
  abortSpy.mockClear();
  sendUserMessageSpy.mockClear();
  sessionListChangedSpy.mockClear();
});

describe('task:update（minor-11）', () => {
  it('patch 含 status → 静默剥离，status 不变，其他字段仍生效', async () => {
    const t = insertTask({ workspaceId: 'ws1', title: 'orig', creatorUserId: '@owner:home' });

    const handler = handlers.get('task:update');
    expect(handler).toBeDefined();
    await handler!(null, t.id, { status: 'completed', title: 'new-title' });

    const row = getTask(t.id)!;
    expect(row.status).toBe('draft'); // 未走 transition：状态保持
    expect(row.title).toBe('new-title'); // 其他字段仍生效
  });

  // 整分支评审修复波（M-2）：routingJson 是 routing_json 列原文的载体（配额续跑计数等非 hub
  // 附加键的写侧，主进程内部用），不是执行位置的编辑入口——渲染层零使用，只有直连 IPC 能带。
  // 它此前不在受保护字段剥离清单里：经它改写执行位置会同时绕过 handler 的在账守卫、形状校验与
  // 指派目标闸（见文末「routingJson 旁路」几条）。与 status 同款：静默剥离 + warn，其余字段照常生效
  it('patch 含 routingJson → 静默剥离，执行位置（routing 与 routingJson 列原值）不变，其他字段仍生效', async () => {
    const t = insertTask({ workspaceId: 'ws1', title: 'orig', creatorUserId: '@owner:home' });
    const before = getTask(t.id)!;

    const handler = handlers.get('task:update')!;
    await handler!(null, t.id, { routingJson: '{"mode":"group","groupId":"g-1"}', title: 'new-title' });

    const row = getTask(t.id)!;
    expect(row.routing).toEqual({ mode: 'local' }); // 没被改道
    expect(row.routingJson).toBe(before.routingJson); // 列原文也没被整串覆盖
    expect(row.title).toBe('new-title'); // 其他字段仍生效
  });

  it('patch 不含 status → 正常更新（基线行为保持）', async () => {
    const t = insertTask({ workspaceId: 'ws1', title: 'orig', creatorUserId: '@owner:home' });
    const handler = handlers.get('task:update')!;
    await handler(null, t.id, { title: 'renamed', priority: 5 });
    const row = getTask(t.id)!;
    expect(row.title).toBe('renamed');
    expect(row.priority).toBe(5);
  });

  it('防御：把终态任务强行 patch status=draft 也不会复活（终态保护）', async () => {
    const t = insertTask({ workspaceId: 'ws1', title: 'doomed', creatorUserId: '@owner:home' });
    transitionTaskStatus(t.id, 'cancelled'); // 用户先取消
    const handler = handlers.get('task:update')!;
    await handler(null, t.id, { status: 'draft', title: 'tried-to-revive' });
    const row = getTask(t.id)!;
    expect(row.status).toBe('cancelled'); // 终态保持
    expect(row.title).toBe('tried-to-revive'); // title 仍可改（这是 task:update 允许的）
  });

  // K3 回归锁（P0 修复）：旧实现 task:update 成功后不触发 notifyExecutor /
  // 快照广播（其余四个写通道都有）——编辑改了 assignee 的排队任务，
  // executor 不会为新指派重评估，看板远端镜像也不同步。
  it('K3: task:update 成功 → 触发调度重评估 + P2P 快照广播', async () => {
    const t = insertTask({ workspaceId: 'ws1', title: 'orig', creatorUserId: '@owner:home' });
    const handler = handlers.get('task:update')!;
    await handler(null, t.id, { assigneeAgentId: 'inst-new' });

    expect(notifyExecutorSpy).toHaveBeenCalledTimes(1);
  });

  it('K3: task:update 前置校验失败（任务不存在）→ 不触发通知', async () => {
    const handler = handlers.get('task:update')!;
    await expect(handler(null, 'T-9999', { title: 'nope' })).rejects.toThrow();
    expect(notifyExecutorSpy).not.toHaveBeenCalled();
  });
});

// K7-4/K7-5：任务暂停/取消 ↔ agent 执行的双向联动。
// 暂停/取消只改 DB 是半套语义——agent 还在跑（token 白烧 + 状态漂移）；
// 联动 abort 按 executionSessionId 匹配（kickoff 驱动的流是 ephemeral，
// taskId=null）。resume 反向：paused → in_progress + kickoff 重注入。
describe('任务暂停/取消 ↔ agent 执行联动（K7-4/K7-5）', () => {
  /** seed 一个 paused 任务（带执行会话 + assignee），走过完整合法链 */
  function seedPausedTask(execSessionId: string): string {
    const t = insertTask({
      workspaceId: 'ws1',
      title: '联动任务',
      creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-x',
      status: 'assigned',
    });
    transitionTaskStatus(t.id, 'in_progress', { executionSessionId: execSessionId });
    transitionTaskStatus(t.id, 'paused');
    return t.id;
  }

  it('K7-4: transition → paused → 联动中断该任务执行会话的活跃流', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: '暂停联动',
      creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-x',
      status: 'assigned',
    });
    transitionTaskStatus(t.id, 'in_progress', { executionSessionId: 'sess-lex' });

    const handler = handlers.get('task:transition')!;
    await handler(null, t.id, 'paused');

    expect(getTask(t.id)!.status).toBe('paused');
    // 旁系隔离（2026-11-05）：广播携带 taskId（他链豁免键）
    expect(abortSpy).toHaveBeenCalledWith('sess-lex', t.id);
  });

  it('K7-4: task:cancel → 联动中断', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: '取消联动',
      creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-x',
      status: 'assigned',
    });
    transitionTaskStatus(t.id, 'in_progress', { executionSessionId: 'sess-cex' });

    const handler = handlers.get('task:cancel')!;
    await handler(null, t.id);

    expect(getTask(t.id)!.status).toBe('cancelled');
    // 旁系隔离（2026-11-05）：广播携带 taskId（他链豁免键）
    expect(abortSpy).toHaveBeenCalledWith('sess-cex', t.id);
  });

  it('K7-4: transition 白名单外状态（如 assigned）→ 人话拒绝，不触发中断（v2 §9.3 行9）', async () => {
    const t = insertTask({ workspaceId: 'ws1', title: '无关联', creatorUserId: '@owner:home' });
    const handler = handlers.get('task:transition')!;
    await expect(handler(null, t.id, 'assigned')).rejects.toThrow('task:transition');
    expect(getTask(t.id)!.status).toBe('draft'); // 拒绝零副作用
    expect(abortSpy).not.toHaveBeenCalled();
  });

  it('K7-4: 无执行会话的任务取消（未启动的 assigned）→ 不触发中断', async () => {
    const t = insertTask({
      workspaceId: 'ws1',
      title: '未启动',
      creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-x',
      status: 'assigned',
    });
    const handler = handlers.get('task:cancel')!;
    await handler(null, t.id);
    expect(abortSpy).not.toHaveBeenCalled();
  });

  it('K7-5: task:resume → paused 转 in_progress + kickoff 重注入执行会话', async () => {
    const taskId = seedPausedTask('sess-res');
    // 局部拦截 sendUserMessage 真身（内部是 insertMessage + 接待路由重链路，
    // 本用例只断言 kickoff 注入参数）；其余用例保持 spy 直通
    sendUserMessageSpy.mockResolvedValue({ ok: true } as never);

    const handler = handlers.get('task:resume')!;
    const row = (await handler(null, taskId)) as TaskRow;

    expect(row.status).toBe('in_progress');
    expect(sendUserMessageSpy).toHaveBeenCalledTimes(1);
    const kickoff = sendUserMessageSpy.mock.calls[0]![0] as {
      sessionId: string;
      body: string;
      mentionedInstanceIds?: string[];
      systemKickoff?: boolean;
    };
    expect(kickoff.sessionId).toBe('sess-res');
    expect(kickoff.body).toContain(taskId);
    expect(kickoff.mentionedInstanceIds).toEqual(['inst-x']);
    expect(kickoff.systemKickoff).toBe(true);
  });

  it('K7-5: 非 paused 任务 resume → 状态机拦截抛错', async () => {
    const t = insertTask({ workspaceId: 'ws1', title: 'draft 任务', creatorUserId: '@owner:home' });
    const handler = handlers.get('task:resume')!;
    await expect(handler(null, t.id)).rejects.toThrow();
    expect(sendUserMessageSpy).not.toHaveBeenCalled();
  });
});

// K9：手动启动（task:start）与 executor 自动放行必须等价——startTask 只建
// 会话/转状态，kickoff 消息注入才是驱动 agent 开始执行的指令。旧实现
// task:start 漏了这半步：用户点「启动」→ 新会话创建 + in_progress，
// 但会话里没有任何消息 → agent 无事可做（用户主机报告：指派 agent/团队/
// 会话后点启动，只建会话不执行）。
describe('task:start 手动启动 kickoff 注入（K9）', () => {
  function seedAgentMember(instanceId: string): void {
    getDb()
      .prepare(
        `INSERT INTO agent_definitions
           (id, name, slug, version, runtime, system_prompt, default_tools, source, model_name, icon_emoji)
         VALUES (?, 'Worker', ?, '1', 'declarative', 'p', '[]', 'custom', 'm', '🤖')`,
      )
      .run(`def-${instanceId}`, `slug-${instanceId}`);
    getDb()
      .prepare(
        `INSERT INTO workspace_agent_members
           (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
         VALUES (?, 'ws1', ?, ?, 0)`,
      )
      .run(instanceId, `def-${instanceId}`, `@${instanceId}:s`);
  }

  it('K9: 手动启动 assigned 任务 → 真实转 in_progress + kickoff 注入执行会话', async () => {
    seedAgentMember('inst-k9');
    const t = insertTask({
      workspaceId: 'ws1',
      title: '手动启动任务',
      creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-k9',
      status: 'assigned',
    });
    sendUserMessageSpy.mockResolvedValue({ ok: true } as never);

    const handler = handlers.get('task:start')!;
    const result = (await handler(null, t.id, {})) as { executionSessionId: string };

    expect(getTask(t.id)!.status).toBe('in_progress');
    expect(result.executionSessionId).toBeTruthy();
    expect(sendUserMessageSpy).toHaveBeenCalledTimes(1);
    const kickoff = sendUserMessageSpy.mock.calls[0]![0] as {
      sessionId: string;
      body: string;
      mentionedInstanceIds?: string[];
      systemKickoff?: boolean;
    };
    expect(kickoff.sessionId).toBe(result.executionSessionId);
    expect(kickoff.body).toContain(t.id);
    expect(kickoff.mentionedInstanceIds).toEqual(['inst-k9']);
    expect(kickoff.systemKickoff).toBe(true);
  });

  it('K9: 团队目标任务 → kickoff 无 mention（leader 接待路由）', async () => {
    seedAgentMember('inst-k9-leader');
    getDb()
      .prepare(
        `INSERT INTO teams (id, workspace_id, name, leader_instance_id) VALUES ('team-k9', 'ws1', '研发组', 'inst-k9-leader')`,
      )
      .run();
    const t = insertTask({
      workspaceId: 'ws1',
      title: '团队启动任务',
      creatorUserId: '@owner:home',
      targetTeamId: 'team-k9',
      status: 'assigned',
    });
    sendUserMessageSpy.mockResolvedValue({ ok: true } as never);

    const handler = handlers.get('task:start')!;
    await handler(null, t.id, {});

    expect(sendUserMessageSpy).toHaveBeenCalledTimes(1);
    const kickoff = sendUserMessageSpy.mock.calls[0]![0] as {
      mentionedInstanceIds?: string[];
    };
    expect(kickoff.mentionedInstanceIds).toBeUndefined();
  });

  it('K9: 已 in_progress 幂等返回 → 不重复注入 kickoff', async () => {
    seedAgentMember('inst-k9-idem');
    const t = insertTask({
      workspaceId: 'ws1',
      title: '幂等启动',
      creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-k9-idem',
      status: 'assigned',
    });
    sendUserMessageSpy.mockResolvedValue({ ok: true } as never);

    const handler = handlers.get('task:start')!;
    await handler(null, t.id, {}); // 首次启动：注入一次
    await handler(null, t.id, {}); // 幂等返回：不再注入

    expect(sendUserMessageSpy).toHaveBeenCalledTimes(1);
  });

  // K10 回归锁：主进程新建执行会话（createdNewRoom）必须通知 renderer 刷新
  // 会话列表——sessions 列表只在进 IM 视图时拉取，定时任务到点自动放行建的
  // 新会话对停留在 IM 视图的用户不可见（切走再切回才出现——用户主机报告）
  it('K10: task:start 新建会话 → 通知会话列表刷新；复用/幂等路径不通知', async () => {
    seedAgentMember('inst-k10');
    const t = insertTask({
      workspaceId: 'ws1',
      title: 'K10 任务',
      creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-k10',
      status: 'assigned',
    });
    sendUserMessageSpy.mockResolvedValue({ ok: true } as never);

    const handler = handlers.get('task:start')!;
    await handler(null, t.id, {}); // 新建执行会话路径
    expect(sessionListChangedSpy).toHaveBeenCalledTimes(1);

    await handler(null, t.id, {}); // 幂等（复用已锁定会话）
    expect(sessionListChangedSpy).toHaveBeenCalledTimes(1); // 不重复通知
  });
});

describe('task:create（v29 委派目标三列 + 循环规则）', () => {
  it('task:create 支持 targetTeamId + 循环规则透传', async () => {
    const handler = handlers.get('task:create');
    expect(handler).toBeDefined();

    const created = (await handler!(null, {
      workspaceId: 'ws1',
      title: '循环任务',
      creatorUserId: 'owner',
      targetTeamId: 'team1',
      recurrenceRule: 'daily@09:00',
      scheduledAt: 123,
    })) as TaskRow;

    // 入参三列 + 循环规则落到返回 row（T1/T4/T6 消费者以此为权威源）；
    // 旧编码 daily@ 写入即换算成 cron 归一形态（cron 化设计 R1）
    expect(created.targetTeamId).toBe('team1');
    expect(created.recurrenceRule).toBe('cron:0 9 * * *');
    expect(created.scheduledAt).toBe(123);
    // 三列互斥（DB trigger 强制）：未传的两列保持 null
    expect(created.targetSessionId).toBeNull();
    expect(created.assigneeAgentId).toBeNull();
    // 循环实例链由续期写入，新建时恒 null
    expect(created.recurrenceParentId).toBeNull();
  });

  it('task:create 支持 targetSessionId 委派', async () => {
    const handler = handlers.get('task:create')!;
    const created = (await handler(null, {
      workspaceId: 'ws1',
      title: 'session 委派任务',
      creatorUserId: 'owner',
      targetSessionId: 'sess-1',
    })) as TaskRow;
    expect(created.targetSessionId).toBe('sess-1');
    expect(created.targetTeamId).toBeNull();
    expect(created.assigneeAgentId).toBeNull();
  });

  it('task:create 不传三列/规则时仍可用（基线行为保持）', async () => {
    const handler = handlers.get('task:create')!;
    const created = (await handler(null, {
      workspaceId: 'ws1',
      title: '普通任务',
      creatorUserId: 'owner',
    })) as TaskRow;
    expect(created.targetTeamId).toBeNull();
    expect(created.targetSessionId).toBeNull();
    expect(created.recurrenceRule).toBeNull();
  });

  // 泳道语义重构（2026-09-30 §4.1）：表单路径一律 draft——带定时也停待办，
  // 「启动」时 scheduledAt 由 executor 闸门消费（旧 C1「落 pending 定时管线」退役）
  it('task:create 带 scheduledAt → 落 draft（表单定时=草稿，启动时闸门接管）', async () => {
    const handler = handlers.get('task:create')!;
    const created = (await handler(null, {
      workspaceId: 'ws1',
      title: '定时任务',
      creatorUserId: 'owner',
      assigneeAgentId: 'inst1',
      scheduledAt: Date.now() + 60_000,
    })) as TaskRow;
    expect(created.status).toBe('draft');
  });

  // K1 回归锁（P0 修复 → 2026-09-30 §4.1 语义反转）：表单创建一律 draft——
  // 「创建即入队」退役（旧 P0 是 draft 被调度器无视，解法是创建即 assigned；
  // 新模型下 draft 草稿本来就不该自动跑，启动是唯一入队动作）。三类目标
  // 各锁一条，防回退到创建即执行。
  it('K1: task:create 带 assigneeAgentId → 落 draft（表单不自动入队）', async () => {
    const handler = handlers.get('task:create')!;
    const created = (await handler(null, {
      workspaceId: 'ws1',
      title: '指派任务',
      creatorUserId: 'owner',
      assigneeAgentId: 'inst1',
    })) as TaskRow;
    expect(created.status).toBe('draft');
  });

  it('K1: task:create 带 targetTeamId → 落 draft', async () => {
    const handler = handlers.get('task:create')!;
    const created = (await handler(null, {
      workspaceId: 'ws1',
      title: '团队任务',
      creatorUserId: 'owner',
      targetTeamId: 'team1',
    })) as TaskRow;
    expect(created.status).toBe('draft');
  });

  it('K1: task:create 带 targetSessionId → 落 draft', async () => {
    const handler = handlers.get('task:create')!;
    const created = (await handler(null, {
      workspaceId: 'ws1',
      title: '会话任务',
      creatorUserId: 'owner',
      targetSessionId: 'sess-1',
    })) as TaskRow;
    expect(created.status).toBe('draft');
  });

  // 无目标 = 用户暂存草稿（「不指派」语义），保持 draft 等待手动编辑指派
  it('K1: task:create 无委派目标不带 scheduledAt → 落 draft（草稿暂存）', async () => {
    const handler = handlers.get('task:create')!;
    const created = (await handler(null, {
      workspaceId: 'ws1',
      title: '手动任务',
      creatorUserId: 'owner',
    })) as TaskRow;
    expect(created.status).toBe('draft');
  });

  // 无目标 + 带 scheduledAt：维持 C1 语义落 pending（到点 scheduler 因无目标
  // 不升级，用户可手动启动——pending 允许 startTask）
  // 无目标 + 带定时：同样一律 draft（旧 C1「落 pending」随 pending 退役；
  // 用户启动时由闸门消费 scheduledAt）
  it('K1: task:create 无委派目标但带 scheduledAt → 落 draft', async () => {
    const handler = handlers.get('task:create')!;
    const created = (await handler(null, {
      workspaceId: 'ws1',
      title: '定时手动任务',
      creatorUserId: 'owner',
      scheduledAt: Date.now() + 60_000,
    })) as TaskRow;
    expect(created.status).toBe('draft');
  });

  // 循环规则写入即校验（cron 化设计 R1/R5）：合法规则以归一形态入库
  // （裸表达式补 cron: 前缀、旧编码 daily@ 换算、空白 → null）
  it('task:create：cron 与旧编码都接受，入库的是归一后的形态', async () => {
    const handler = handlers.get('task:create')!;
    const cron = (await handler!(null, { workspaceId: 'ws1', title: 'A', creatorUserId: 'owner', recurrenceRule: '0 9 * * MON-FRI' })) as TaskRow;
    expect(cron.recurrenceRule).toBe('cron:0 9 * * 1-5');
    const legacy = (await handler!(null, { workspaceId: 'ws1', title: 'B', creatorUserId: 'owner', recurrenceRule: 'daily@09:00' })) as TaskRow;
    expect(legacy.recurrenceRule).toBe('cron:0 9 * * *');
    const blank = (await handler!(null, { workspaceId: 'ws1', title: 'C', creatorUserId: 'owner', recurrenceRule: '  ' })) as TaskRow;
    expect(blank.recurrenceRule).toBeNull();
  });

  // 非法规则人话拒绝、零写入——库中没有那条任务
  it('task:create：非法规则人话拒绝、零写入', async () => {
    const handler = handlers.get('task:create')!;
    await expect(handler!(null, { workspaceId: 'ws1', title: 'X', creatorUserId: 'owner', recurrenceRule: '0 9 * *' }))
      .rejects.toThrow('循环规则无效：循环规则需要 5 段（分 时 日 月 周），收到 4 段');
    expect(listTasks({ workspaceId: 'ws1' }).filter((t) => t.title === 'X')).toHaveLength(0);
  });

});

// task:update 的循环规则写入即校验（cron 化设计 R1/R5）——从上面 task:create 那组
// describe 挪出、名实相符。口径与「指派目标只在变化时校验」一致：只在补丁带
// recurrenceRule 键、值与任务行现值不同时校验——原样回传的旧编码串不动、清空不校验、
// 值为 undefined 视同键不在；拒绝时整笔补丁不落（任务行不动，含标题等其他字段）。
describe('task:update 的循环规则（写入即校验）', () => {
  it('task:update：规则变了才校验并归一；原样回传与清空不校验', async () => {
    const update = handlers.get('task:update')!;
    const t = insertTask({ workspaceId: 'ws1', title: 'U', creatorUserId: 'owner', recurrenceRule: 'daily@09:00' });
    await update!(null, t.id, { title: 'U2', recurrenceRule: 'daily@09:00' });      // 原样回传：保持旧串
    expect(getTask(t.id)!.recurrenceRule).toBe('daily@09:00');
    await update!(null, t.id, { recurrenceRule: 'cron:0 9,12 * * *' });
    expect(getTask(t.id)!.recurrenceRule).toBe('cron:0 9,12 * * *');
    await update!(null, t.id, { recurrenceRule: null });
    expect(getTask(t.id)!.recurrenceRule).toBeNull();
    await expect(update!(null, t.id, { recurrenceRule: '0 25 * * *' })).rejects.toThrow('循环规则无效：小时 25 超出 0–23');
    expect(getTask(t.id)!.recurrenceRule).toBeNull();                              // 拒绝时不动行
  });

  // 「值变化才校验」对库里已有的坏规则同样成立——校验入口是补丁变化，不是行健康
  // 检查：不带规则键、原样回传都不校验不动行；只有真的改成另一条非法串才拒绝
  it('task:update：库里已有的坏规则——不带键 / 原样回传都不动，改成另一条非法串才拒绝', async () => {
    const update = handlers.get('task:update')!;
    const t = insertTask({ workspaceId: 'ws1', title: '坏规则', creatorUserId: 'owner', recurrenceRule: 'cron:99 9 * * *' });
    await update!(null, t.id, { title: '坏规则2' });                                // ① 不带规则键：成功、规则原样
    expect(getTask(t.id)!.recurrenceRule).toBe('cron:99 9 * * *');
    await update!(null, t.id, { recurrenceRule: 'cron:99 9 * * *' });              // ② 原样回传非法串：不校验、不动
    expect(getTask(t.id)!.recurrenceRule).toBe('cron:99 9 * * *');
    await expect(update!(null, t.id, { recurrenceRule: 'cron:9 98 * * *' }))       // ③ 改成另一条非法串：拒绝
      .rejects.toThrow('循环规则无效：小时 98 超出 0–23');
    expect(getTask(t.id)!.recurrenceRule).toBe('cron:99 9 * * *');
    expect(getTask(t.id)!.title).toBe('坏规则2');                                   // 拒绝时标题也不动
  });

  // 拒绝的零写入此前只锁了规则列——补丁里的其他字段（标题）同样不得落
  it('task:update：非法规则被拒时整笔补丁不落——标题也不变', async () => {
    const update = handlers.get('task:update')!;
    const t = insertTask({ workspaceId: 'ws1', title: '原标题', creatorUserId: 'owner' });
    await expect(update!(null, t.id, { title: 'X', recurrenceRule: '0 25 * * *' }))
      .rejects.toThrow('循环规则无效：小时 25 超出 0–23');
    expect(getTask(t.id)!.recurrenceRule).toBeNull();
    expect(getTask(t.id)!.title).toBe('原标题');
  });

  // 本文件对补丁里 undefined 值的惯例是「= 不改」（routing 键同款）：带键值为
  // undefined 视同键不在——不校验、不改规则（此前 undefined !== 现值恒成立，
  // validateRecurrenceRule(undefined) 判成「不重复」，规则被静默清空）
  it('task:update：补丁带 recurrenceRule 键、值为 undefined → 视同键不在，规则不被清空', async () => {
    const update = handlers.get('task:update')!;
    const t = insertTask({ workspaceId: 'ws1', title: 'U', creatorUserId: 'owner', recurrenceRule: 'cron:0 9 * * *' });
    await update!(null, t.id, { title: '改名', recurrenceRule: undefined });
    expect(getTask(t.id)!.title).toBe('改名');
    expect(getTask(t.id)!.recurrenceRule).toBe('cron:0 9 * * *');
  });
});

// UX 修复：新建任务可指定分组落组——三重校验（存在/同 ws/未归档）与 agent
// 工具 createTask 同款语义，错误路径中文文案直出（renderer 不做前置校验）
describe('task:create 带 groupId（看板分组落组）', () => {
  it('合法活跃组 → 任务落组成功（created.groupId 回填）', async () => {
    const group = createGroup({ workspaceId: 'ws1', name: '落地组' });
    const handler = handlers.get('task:create')!;
    const created = (await handler(null, {
      workspaceId: 'ws1',
      title: '落组任务',
      groupId: group.id,
    })) as TaskRow;
    expect(created.groupId).toBe(group.id);
    expect(getTask(created.id)?.groupId).toBe(group.id);
  });

  it('groupId 组不存在 → 拒绝（中文错误）', async () => {
    const handler = handlers.get('task:create')!;
    await expect(
      handler(null, { workspaceId: 'ws1', title: '孤儿', groupId: 'G-9999' }),
    ).rejects.toThrow('任务分组 G-9999 不存在');
  });

  it('groupId 属于其他工作空间 → 拒绝跨 ws 落组', async () => {
    getDb()
      .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
      .run('ws2', 'Other', '/tmp2', '@owner:home');
    const group = createGroup({ workspaceId: 'ws2', name: '外域组' });
    const handler = handlers.get('task:create')!;
    await expect(
      handler(null, { workspaceId: 'ws1', title: '越界', groupId: group.id }),
    ).rejects.toThrow('不属于当前工作空间');
  });

  it('groupId 已归档组 → 拒绝（归档组不可复活语义）', async () => {
    const group = createGroup({ workspaceId: 'ws1', name: '旧组' });
    archiveGroup(group.id);
    const handler = handlers.get('task:create')!;
    await expect(
      handler(null, { workspaceId: 'ws1', title: '复活', groupId: group.id }),
    ).rejects.toThrow('已归档');
  });

  it('不传 groupId → 基线不变（不落组）', async () => {
    const handler = handlers.get('task:create')!;
    const created = (await handler(null, {
      workspaceId: 'ws1',
      title: '无组任务',
    })) as TaskRow;
    expect(created.groupId).toBeNull();
  });
});

describe('D4 只读守卫：origin=dispatch 簿记行拒任务写通道', () => {
  it('update/move/setPinned/transition/cancel/resume 对 dispatch 行 reject（人话报错，P3 后守卫是纵深防御），用户行不受影响', async () => {
    const d = insertTask({
      workspaceId: 'ws1',
      title: '编排子任务',
      creatorUserId: 'agent:pm',
      origin: 'dispatch',
      status: 'in_progress',
    });
    const u = insertTask({ workspaceId: 'ws1', title: '用户任务', creatorUserId: '@owner:home' });
    const guardMsg = /派发链由会话链管理，不可从任务接口编辑/;
    await expect(handlers.get('task:update')!(undefined, d.id, { title: 'x' })).rejects.toThrow(guardMsg);
    await expect(
      handlers.get('task:move')!(undefined, d.id, { kind: 'group', groupId: null }),
    ).rejects.toThrow(guardMsg);
    await expect(handlers.get('task:setPinned')!(undefined, d.id, true)).rejects.toThrow(guardMsg);
    await expect(
      handlers.get('task:transition')!(undefined, d.id, 'paused'),
    ).rejects.toThrow(guardMsg);
    await expect(handlers.get('task:cancel')!(undefined, d.id)).rejects.toThrow(guardMsg);
    await expect(handlers.get('task:resume')!(undefined, d.id)).rejects.toThrow(guardMsg);
    // 用户行走原路径（update 成功不抛只读错误）
    await handlers.get('task:update')!(undefined, u.id, { title: '改名' });
    expect(getTask(u.id)!.title).toBe('改名');
  });
});

// 2026-11-12 看板治理：归档域豁免 D4 守卫——终态簿记行可手动归档清理（在途行
// 仍被 archive 的 isTerminal 检查拦截，拒绝语义换为「仅终态可归档」）
describe('归档域豁免：origin=dispatch 簿记行终态可归档', () => {
  it('dispatch 终态行 archive 成功（archivedAt 落值）→ unarchive 恢复（archivedAt 清空）', async () => {
    const d = insertTask({
      workspaceId: 'ws1',
      title: '已完成编排子任务',
      creatorUserId: 'agent:pm',
      origin: 'dispatch',
      status: 'completed',
    });
    const archived = (await handlers.get('task:archive')!(undefined, d.id)) as TaskRow;
    expect(archived.archivedAt).not.toBeNull();
    expect(getTask(d.id)!.archivedAt).not.toBeNull();
    const restored = (await handlers.get('task:unarchive')!(undefined, d.id)) as TaskRow;
    expect(restored.archivedAt).toBeNull();
    expect(getTask(d.id)!.archivedAt).toBeNull();
  });

  it('dispatch 在途行 archive 仍拒（isTerminal 兜底——运行链不可被归档隐藏）', async () => {
    const live = insertTask({
      workspaceId: 'ws1',
      title: '在途编排子任务',
      creatorUserId: 'agent:pm',
      origin: 'dispatch',
      status: 'in_progress',
    });
    await expect(handlers.get('task:archive')!(undefined, live.id)).rejects.toThrow(
      '仅终态任务可归档',
    );
    expect(getTask(live.id)!.archivedAt).toBeNull();
  });
});

// P3 E1：返工上限设置 IPC 往返——语义单点 lifecycle-runs（与 startRun /
// rejectTask 同一读路径），此处锁 IPC 面 + kv 持久化
describe('返工上限设置 IPC（P3 E1）', () => {
  it('缺省：task:getMaxRuns → 10（无 kv 行）', async () => {
    const got = (await handlers.get('task:getMaxRuns')!(undefined)) as number;
    expect(got).toBe(10);
  });

  it('往返：task:setMaxRuns(21) → 返回 21，task:getMaxRuns 读回 21', async () => {
    const set = (await handlers.get('task:setMaxRuns')!(undefined, 21)) as number;
    expect(set).toBe(21);
    const got = (await handlers.get('task:getMaxRuns')!(undefined)) as number;
    expect(got).toBe(21);
  });

  it('写侧归一化：99 → 50，0 → 1（delegation-settings 夹取同款）', async () => {
    expect(await handlers.get('task:setMaxRuns')!(undefined, 99)).toBe(50);
    expect(await handlers.get('task:setMaxRuns')!(undefined, 0)).toBe(1);
  });
});

// ── 插件总闸：任务写入口（计划 2026-12-05-plugin-master-switch-agents Task 7；设计 §3.3）──
//
// 停用期间不能指派新任务。世界（seedAssignWorld，每个用例一个全新的库）：插件 pg 在 ws1 停用；
// X（inst-pg）是它自带的智能体 → 不可用；Y（inst-y）是自定义智能体 → 可用。甲队与乙队成员相同，
// 只有队长不同（甲队队长 X、乙队队长 Y）。启停走生产门面 setPluginEnabled；闸与落库全是生产实现。

/** tasks 表行数——「不建任务 / 不改指派」的零写入断言用 */
function taskCount(): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n;
}

/** 取一次调用的拒绝原因（没抛返回 undefined）——文案全等用（toThrow(字符串) 只做子串匹配） */
async function rejectionOf(call: Promise<unknown> | unknown): Promise<unknown> {
  try {
    await call;
    return undefined;
  } catch (e) {
    return e;
  }
}

/** 在 ws1 种下闸用例的世界；返回甲队（队长 X，不可用）/ 乙队（队长 Y，可用）的 id */
function seedAssignWorld(): { teamLedByX: string; teamLedByY: string } {
  disablePluginIn('ws1');
  seedPluginAgentDef(); // plugin:pg:x，名字 X
  seedCustomDef(); // cust-y，名字 Y
  seedMember('inst-pg', 'ws1', AV.pluginDef);
  seedMember('inst-y', 'ws1', AV.customDef);
  const teamLedByX = createTeam('ws1', '甲队', '👥', ['inst-pg', 'inst-y'], 'inst-pg');
  const teamLedByY = createTeam('ws1', '乙队', '👥', ['inst-y', 'inst-pg'], 'inst-y');
  return { teamLedByX: teamLedByX.id, teamLedByY: teamLedByY.id };
}

describe('插件总闸：task:create / task:update 的指派目标不可用 → 拒绝', () => {
  it('task:create 指派不可用智能体 → 拒绝，不建任务（文案逐字）', async () => {
    seedAssignWorld();
    const handler = handlers.get('task:create')!;
    const before = taskCount();

    const err = await rejectionOf(
      handler(null, { workspaceId: 'ws1', title: '指派任务', assigneeAgentId: 'inst-pg' }),
    );

    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe('指派的智能体「X」所属插件在本工作空间已停用');
    expect(taskCount()).toBe(before);
    expect(notifyExecutorSpy).not.toHaveBeenCalled();
  });

  it('task:create 把任务指给队长不可用的团队 → 拒绝，不建任务（文案逐字）', async () => {
    const { teamLedByX } = seedAssignWorld();
    const handler = handlers.get('task:create')!;
    const before = taskCount();

    const err = await rejectionOf(
      handler(null, { workspaceId: 'ws1', title: '团队任务', targetTeamId: teamLedByX }),
    );

    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe('团队「甲队」的队长所属插件在本工作空间已停用');
    expect(taskCount()).toBe(before);
    expect(notifyExecutorSpy).not.toHaveBeenCalled();
  });

  it('对照：可用的目标照常创建；成员行不在 / 团队不存在不归这道闸管；插件启用后同一个目标照常', async () => {
    const { teamLedByX, teamLedByY } = seedAssignWorld();
    const handler = handlers.get('task:create')!;

    const toY = (await handler(null, {
      workspaceId: 'ws1', title: '给 Y', assigneeAgentId: 'inst-y',
    })) as TaskRow;
    expect(toY.assigneeAgentId).toBe('inst-y');
    const toTeamY = (await handler(null, {
      workspaceId: 'ws1', title: '给乙队', targetTeamId: teamLedByY,
    })) as TaskRow;
    expect(toTeamY.targetTeamId).toBe(teamLedByY);

    // 解析不出来 ≠ 不可用：不在这里报（执行器的目标校验接着处理），既有行为不变
    const ghost = (await handler(null, {
      workspaceId: 'ws1', title: '给不在的成员', assigneeAgentId: 'inst-nope',
    })) as TaskRow;
    expect(ghost.assigneeAgentId).toBe('inst-nope');
    const noTeam = (await handler(null, {
      workspaceId: 'ws1', title: '给不存在的团队', targetTeamId: 'team-nope',
    })) as TaskRow;
    expect(noTeam.targetTeamId).toBe('team-nope');

    // 每次现算：插件启用后，X 与甲队照常可指派
    setPluginEnabled(AV.pluginId, 'ws1', true);
    const toX = (await handler(null, {
      workspaceId: 'ws1', title: '启用后给 X', assigneeAgentId: 'inst-pg',
    })) as TaskRow;
    expect(toX.assigneeAgentId).toBe('inst-pg');
    const toTeamX = (await handler(null, {
      workspaceId: 'ws1', title: '启用后给甲队', targetTeamId: teamLedByX,
    })) as TaskRow;
    expect(toTeamX.targetTeamId).toBe(teamLedByX);
  });

  it('跨节点执行的任务不做本地校验：task:create 带跨节点 routing + 队长不可用的团队 → 照常创建；显式 {mode:"local"} 仍校验', async () => {
    const { teamLedByX } = seedAssignWorld();
    const handler = handlers.get('task:create')!;

    const routed = (await handler(null, {
      workspaceId: 'ws1',
      title: '外派团队任务',
      routing: { mode: 'group', groupId: 'g-1' },
      targetTeamId: teamLedByX,
    })) as TaskRow;
    expect(routed.targetTeamId).toBe(teamLedByX);
    expect(routed.routing).toEqual({ mode: 'group', groupId: 'g-1' });

    // 显式写本机路由 = 本机执行，闸照常
    const err = await rejectionOf(
      handler(null, {
        workspaceId: 'ws1',
        title: '本机团队任务',
        routing: { mode: 'local' },
        targetTeamId: teamLedByX,
      }),
    );
    expect((err as Error).message).toBe('团队「甲队」的队长所属插件在本工作空间已停用');
  });

  it('task:update 把指派改成不可用智能体 → 拒绝，原指派不变', async () => {
    seedAssignWorld();
    const t = insertTask({
      workspaceId: 'ws1', title: '原标题', creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-y', status: 'assigned',
    });
    const handler = handlers.get('task:update')!;

    // 补丁是编辑弹窗的形状（EditTaskDialog）：本地任务也带 routing:{mode:"local"} 与三列目标——
    // 显式本机路由不算「跨节点执行」，闸照常。同一笔补丁里还带了别的字段：拒绝时它们也不落
    const err = await rejectionOf(
      handler(null, t.id, {
        title: '顺手改名',
        routing: { mode: 'local' },
        assigneeAgentId: 'inst-pg',
        targetTeamId: null,
        targetSessionId: null,
      }),
    );

    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe('指派的智能体「X」所属插件在本工作空间已停用');
    const row = getTask(t.id)!;
    expect(row.assigneeAgentId).toBe('inst-y');
    expect(row.title).toBe('原标题');
    expect(notifyExecutorSpy).not.toHaveBeenCalled();
  });

  it('task:update 把目标改成队长不可用的团队 → 拒绝，原目标不变', async () => {
    const { teamLedByX } = seedAssignWorld();
    const t = insertTask({ workspaceId: 'ws1', title: '草稿', creatorUserId: '@owner:home' });
    const handler = handlers.get('task:update')!;

    const err = await rejectionOf(handler(null, t.id, { targetTeamId: teamLedByX }));

    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe('团队「甲队」的队长所属插件在本工作空间已停用');
    expect(getTask(t.id)!.targetTeamId).toBeNull();
    expect(notifyExecutorSpy).not.toHaveBeenCalled();
  });

  // ── 整分支评审修复波（M-2）：task:update 的 routingJson 旁路 ──
  //
  // routingJson 是 routing_json 列原文的载体，不是执行位置的编辑入口。它此前不在受保护字段剥离
  // 清单里，而指派目标闸按「补丁之后的实际执行位置」判：补丁带 routing 键才以补丁为准，否则看任务行
  // 现值——闸与 handler 的在账守卫、形状校验都读不到 routingJson，updateTask 却把它原样写进列。
  // 于是手构造的直连 IPC 补丁可以不经 routing 键改写执行位置（渲染层零使用，走不到这里）。
  it('routingJson 旁路：先经 routingJson 把本机行改道成跨节点、再把指派改成不可用的智能体 → 闸拒绝（文案逐字），任务行未变', async () => {
    seedAssignWorld();
    const t = insertTask({
      workspaceId: 'ws1', title: '本机行', creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-y', status: 'assigned',
    });
    const handler = handlers.get('task:update')!;

    // 第一笔：经 routingJson 改道（不带 routing 键——形状校验与在账守卫都不经）。剥离后它不落
    await handler(null, t.id, { routingJson: '{"mode":"node","groupId":"g-1","targetNodeId":"n-1"}' });
    // 第二笔：闸若以为任务已是跨节点就会跳过本地校验
    notifyExecutorSpy.mockClear();
    const err = await rejectionOf(handler(null, t.id, { assigneeAgentId: 'inst-pg' }));

    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe('指派的智能体「X」所属插件在本工作空间已停用');
    const row = getTask(t.id)!;
    expect(row.assigneeAgentId).toBe('inst-y'); // 指派没落
    expect(row.routing).toEqual({ mode: 'local' }); // 改道也没落（第一笔被剥离）
    expect(notifyExecutorSpy).not.toHaveBeenCalled();
  });

  it('routingJson 旁路·对照：本机行的单笔补丁同时带 routingJson 改道与不可用的指派 → 闸看任务行现值，照常拒绝（闸本身不读 routingJson）', async () => {
    seedAssignWorld();
    const t = insertTask({
      workspaceId: 'ws1', title: '本机行', creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-y', status: 'assigned',
    });

    const err = await rejectionOf(
      handlers.get('task:update')!(null, t.id, {
        routingJson: '{"mode":"node","groupId":"g-1","targetNodeId":"n-1"}', assigneeAgentId: 'inst-pg',
      }),
    );

    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe('指派的智能体「X」所属插件在本工作空间已停用');
    const row = getTask(t.id)!;
    expect(row.assigneeAgentId).toBe('inst-y');
    expect(row.routing).toEqual({ mode: 'local' });
    expect(notifyExecutorSpy).not.toHaveBeenCalled();
  });

  it('routingJson 旁路：跨节点行的单笔补丁同时带 routingJson（改回本机）与不可用的指派 → 改道被剥离，行仍是跨节点执行', async () => {
    seedAssignWorld();
    const t = insertTask({
      workspaceId: 'ws1', title: '外派行', creatorUserId: '@owner:home',
      status: 'pending', routing: { mode: 'group', groupId: 'g-1' },
    });

    await handlers.get('task:update')!(null, t.id, {
      routingJson: '{"mode":"local"}', assigneeAgentId: 'inst-pg',
    });

    // 改道没落：没有 routingJson 这条旁路，行不会在本闸看不见的情况下变成本机执行
    expect(getTask(t.id)!.routing).toEqual({ mode: 'group', groupId: 'g-1' });
    // 指派按既有口径落——跨节点执行的任务不做本地校验（与上面「任务行现值带跨节点 routing → 跳过」
    // 那条同一结果：不带 routingJson 的同一笔补丁也是如此）
    expect(getTask(t.id)!.assigneeAgentId).toBe('inst-pg');
  });

  it('routingJson 旁路：已派发在账的行经 routingJson 改执行位置 → 剥离（与 routing 键撞上的是同一道守卫的结果：位置不变）', async () => {
    const t = insertTask({
      workspaceId: 'ws1', title: '外派行', creatorUserId: '@owner:home',
      status: 'pending', delegationId: 'del-1', routing: { mode: 'group', groupId: 'g-1' },
    });
    const handler = handlers.get('task:update')!;

    // 守卫本身（既有行为，对照）：routing 键改回本机被拒
    await expect(handler(null, t.id, { routing: { mode: 'local' } })).rejects.toThrow(
      '任务已派发在账，不能改执行位置（失败后可重派换道）',
    );
    // 旁路：同一笔改道换成 routingJson——此前会静默写进去
    await handler(null, t.id, { routingJson: '{"mode":"local"}' });

    expect(getTask(t.id)!.routing).toEqual({ mode: 'group', groupId: 'g-1' });
  });

  it('存量任务：已指派给不可用的目标，只改标题并原样回传目标（编辑弹窗的补丁形状）→ 保存成功、目标不变', async () => {
    // 渲染层的 EditTaskDialog 每次保存都原样带三列目标：原样回传不算新指派（控制器裁定）——
    // 存量任务原地等待（U5），不在这道闸里处理
    const { teamLedByX } = seedAssignWorld();
    const handler = handlers.get('task:update')!;
    const toX = insertTask({
      workspaceId: 'ws1', title: '等插件', creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-pg', status: 'assigned',
    });
    const toTeamX = insertTask({
      workspaceId: 'ws1', title: '等插件的团队任务', creatorUserId: '@owner:home',
      targetTeamId: teamLedByX, status: 'assigned',
    });

    await handler(null, toX.id, {
      title: '只改标题',
      description: '改了描述',
      priority: 5,
      routing: { mode: 'local' },
      assigneeAgentId: 'inst-pg',
      targetTeamId: null,
      targetSessionId: null,
    });
    await handler(null, toTeamX.id, {
      title: '只改标题',
      routing: { mode: 'local' },
      assigneeAgentId: null,
      targetTeamId: teamLedByX,
      targetSessionId: null,
    });

    const rowX = getTask(toX.id)!;
    expect(rowX.title).toBe('只改标题');
    expect(rowX.description).toBe('改了描述');
    expect(rowX.priority).toBe(5);
    expect(rowX.assigneeAgentId).toBe('inst-pg'); // 指派原样保留
    expect(rowX.status).toBe('assigned');
    const rowTeamX = getTask(toTeamX.id)!;
    expect(rowTeamX.title).toBe('只改标题');
    expect(rowTeamX.targetTeamId).toBe(teamLedByX);
    expect(notifyExecutorSpy).toHaveBeenCalledTimes(2);
  });

  it('task:update 清空指派 → 不校验（把指派清空的补丁照旧放行）', async () => {
    seedAssignWorld();
    const t = insertTask({
      workspaceId: 'ws1', title: '等插件', creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-pg', status: 'assigned',
    });

    await handlers.get('task:update')!(null, t.id, {
      assigneeAgentId: null, targetTeamId: null, targetSessionId: null,
    });

    expect(getTask(t.id)!.assigneeAgentId).toBeNull();
    expect(notifyExecutorSpy).toHaveBeenCalledTimes(1);
  });

  it('跨节点执行的任务不做本地校验：task:update 的补丁切到跨节点 routing、或任务行现值带跨节点 routing → 都跳过', async () => {
    const { teamLedByX } = seedAssignWorld();
    const handler = handlers.get('task:update')!;

    // ① 补丁带跨节点 routing（编辑弹窗把草稿改成外派）+ 队长不可用的团队 → 不被本地闸拒
    const draft = insertTask({ workspaceId: 'ws1', title: '草稿', creatorUserId: '@owner:home' });
    await handler(null, draft.id, {
      routing: { mode: 'group', groupId: 'g-1' }, targetTeamId: teamLedByX,
    });
    expect(getTask(draft.id)!.targetTeamId).toBe(teamLedByX);
    expect(getTask(draft.id)!.routing).toEqual({ mode: 'group', groupId: 'g-1' });

    // ② 任务行现值带跨节点 routing（外派行 / 承接行）→ 补丁不带 routing 也跳过
    const routed = insertTask({
      workspaceId: 'ws1', title: '外派行', creatorUserId: '@owner:home',
      status: 'pending', routing: { mode: 'group', groupId: 'g-1' },
    });
    await handler(null, routed.id, { assigneeAgentId: 'inst-pg' });
    expect(getTask(routed.id)!.assigneeAgentId).toBe('inst-pg');
  });

  // 修复轮 1（任务评审 Important 1）：跳过条件要看**补丁之后**的实际执行位置，不能对补丁与任务行取「或」。
  // handler 自己的规则允许「未派发（delegationId 为空）/ 派发失败」的外派行改执行位置——用户在编辑弹窗里
  // 把外派行改回本机、同时选了已停用插件的智能体，保存之后任务是本机执行，闸必须管。
  it.each([
    ['待派发的外派行（delegationId 为空）', 'pending', null],
    ['派发失败的外派行', 'failed', 'del-1'],
  ] as Array<[string, TaskStatus, string | null]>)(
    '跨节点行被补丁改回本机（%s）+ 把指派改成不可用的智能体 → 拒绝，整笔补丁不落',
    async (_how, status, delegationId) => {
      seedAssignWorld();
      const t = insertTask({
        workspaceId: 'ws1', title: '外派行', creatorUserId: '@owner:home',
        status, delegationId, routing: { mode: 'group', groupId: 'g-1' },
      });

      const err = await rejectionOf(
        handlers.get('task:update')!(null, t.id, {
          title: '改回本机',
          routing: { mode: 'local' },
          assigneeAgentId: 'inst-pg',
          targetTeamId: null,
          targetSessionId: null,
        }),
      );

      expect(err).toBeInstanceOf(AgentUnavailableError);
      expect((err as Error).message).toBe('指派的智能体「X」所属插件在本工作空间已停用');
      const row = getTask(t.id)!;
      expect(row.assigneeAgentId).toBeNull(); // 指派没落
      expect(row.routing).toEqual({ mode: 'group', groupId: 'g-1' }); // 执行位置也没落（整笔补丁被拒）
      expect(row.title).toBe('外派行');
      expect(notifyExecutorSpy).not.toHaveBeenCalled();
    },
  );

  it('对照：跨节点行被补丁改回本机 + 可用的指派 → 照常保存（闸不误伤）', async () => {
    seedAssignWorld();
    const t = insertTask({
      workspaceId: 'ws1', title: '外派行', creatorUserId: '@owner:home',
      status: 'pending', routing: { mode: 'group', groupId: 'g-1' },
    });

    await handlers.get('task:update')!(null, t.id, {
      routing: { mode: 'local' },
      assigneeAgentId: 'inst-y',
      targetTeamId: null,
      targetSessionId: null,
    });

    const row = getTask(t.id)!;
    expect(row.routing).toEqual({ mode: 'local' });
    expect(row.assigneeAgentId).toBe('inst-y');
    expect(notifyExecutorSpy).toHaveBeenCalledTimes(1);
  });

  it('task:update 任务不存在 → 仍是既有的「不存在」报错（闸不另造一条）', async () => {
    seedAssignWorld();
    const err = await rejectionOf(
      handlers.get('task:update')!(null, 'T-9999', { assigneeAgentId: 'inst-pg' }),
    );
    expect((err as Error).message).toBe('task T-9999 不存在');
    expect(notifyExecutorSpy).not.toHaveBeenCalled();
  });
});

// 插件总闸 · task:resume（控制器裁定，Task 6 评审后的跟进）：点在 assigned / session_queued 的任务上
// 原本只是 notifyExecutor()——接待者不可用时执行器静默原地等待、不报错。用户显式点「恢复」是明确
// 动作，按 R20「和其它入口一样先拒绝」的口径在这里补一句拒绝；执行器的自动放行路径不变。
describe('插件总闸：task:resume 点在 assigned / session_queued 的任务上，接待者不可用 → 先拒绝', () => {
  // 两种状态各取它们真实的目标形态：assigned 的行指派给 X；session_queued 的行带目标会话、队长是 X
  const cases: Array<[TaskStatus, string, 'assigneeAgentId' | 'targetSessionId']> = [
    ['assigned', '指派给了 X', 'assigneeAgentId'],
    ['session_queued', '目标会话的队长是 X', 'targetSessionId'],
  ];
  it.each(cases)(
    '状态 %s（%s）：拒绝（文案逐字），任务状态不变，不触发调度',
    async (status, _how, target) => {
      seedAssignWorld();
      const sessionId = insertSession({ workspaceId: 'ws1', title: '等插件的执行会话', kind: 'task_execution' }).id;
      addSessionMember(sessionId, 'inst-pg', true);
      const t = insertTask({
        workspaceId: 'ws1', title: '等插件', creatorUserId: '@owner:home', status,
        ...(target === 'assigneeAgentId' ? { assigneeAgentId: 'inst-pg' } : { targetSessionId: sessionId }),
      });

      const err = await rejectionOf(handlers.get('task:resume')!(null, t.id));

      expect(err).toBeInstanceOf(AgentUnavailableError);
      expect((err as Error).message).toBe(
        '任务「等插件」的执行智能体「X」所属插件在本工作空间已停用，启用插件后再恢复',
      );
      expect(getTask(t.id)!.status).toBe(status);
      expect(notifyExecutorSpy).not.toHaveBeenCalled();
    },
  );

  it('对照：插件启用后照常恢复（交给执行器放行）', async () => {
    seedAssignWorld();
    const t = insertTask({
      workspaceId: 'ws1', title: '等插件', creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-pg', status: 'assigned',
    });
    setPluginEnabled(AV.pluginId, 'ws1', true);

    const out = (await handlers.get('task:resume')!(null, t.id)) as { streamSessionId: string };

    expect(out.streamSessionId).toBe('');
    expect(getTask(t.id)!.status).toBe('assigned');
    expect(notifyExecutorSpy).toHaveBeenCalledTimes(1);
  });

  it('只管 assigned / session_queued：接待者不可用的 draft 任务点恢复 → 仍是既有的「不可恢复」报错', async () => {
    seedAssignWorld();
    const t = insertTask({
      workspaceId: 'ws1', title: '草稿', creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-pg', status: 'draft',
    });

    const err = await rejectionOf(handlers.get('task:resume')!(null, t.id));

    expect((err as Error).message).toBe(`task ${t.id} 不可恢复：status=draft`);
    expect(getTask(t.id)!.status).toBe('draft');
  });
});

describe('task:previewRecurrence（设计 R7）', () => {
  const NOW = new Date(2026, 11, 7, 19, 30).getTime();
  const preview = (input: unknown): Record<string, unknown> =>
    handlers.get('task:previewRecurrence')!({}, input) as Record<string, unknown>;
  it('合法 cron：摘要、归一表达式、默认 5 次运行时间；返回字段恰好五个', () => {
    const r = preview({ rule: '0 8-18/2 * * MON-FRI', from: NOW });
    expect(r).toMatchObject({ valid: true, error: null, summary: '周一到周五 08:00–18:00，每 2 小时运行', expression: '0 8-18/2 * * 1-5' });
    expect((r.nextRuns as number[]).slice(0, 2)).toEqual([new Date(2026, 11, 8, 8, 0).getTime(), new Date(2026, 11, 8, 10, 0).getTime()]);
    expect(Object.keys(r).sort()).toEqual(['error', 'expression', 'nextRuns', 'summary', 'valid']);
  });
  it('count 夹在 1–10；间隔族没有运行时间列表；旧编码照常', () => {
    expect(preview({ rule: 'cron:0 9 * * *', from: NOW, count: 99 }).nextRuns).toHaveLength(10);
    expect(preview({ rule: 'every:30m', from: NOW })).toMatchObject({ valid: true, summary: '每 30 分钟', expression: null, nextRuns: [] });
    expect(preview({ rule: 'daily@09:00', from: NOW })).toMatchObject({ valid: true, expression: '0 9 * * *' });
  });
  it('合法但规则空白（不重复）→ 合法且全空', () => {
    expect(preview({ rule: '   ', from: NOW })).toEqual({
      valid: true,
      error: null,
      summary: null,
      expression: null,
      nextRuns: [],
    });
  });
  it.each([
    [null],
    [['0 9 * * *']],
  ])('入参不是对象 %j → 「循环规则需为字符串」', (input) => {
    expect(preview(input)).toMatchObject({
      valid: false,
      error: '循环规则需为字符串',
      summary: null,
      expression: null,
      nextRuns: [],
    });
  });
  it('count 非整数（含 NaN）/ 字符串 → 落 5；负数与 0 → 夹到 1', () => {
    expect(preview({ rule: '0 9 * * *', from: NOW, count: Number.NaN }).nextRuns).toHaveLength(5);
    expect(preview({ rule: '0 9 * * *', from: NOW, count: 2.5 }).nextRuns).toHaveLength(5);
    expect(preview({ rule: '0 9 * * *', from: NOW, count: '3' }).nextRuns).toHaveLength(5);
    expect(preview({ rule: '0 9 * * *', from: NOW, count: -3 }).nextRuns).toHaveLength(1);
    expect(preview({ rule: '0 9 * * *', from: NOW, count: 0 }).nextRuns).toHaveLength(1);
  });
  it('from 为 NaN / Infinity → 当作没传（从当前时间起算，这里冻结在 NOW）', () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    try {
      // count 缺省 5：NOW=12-07 19:30 起、每天 09:00 的接下来五次
      const expected = [8, 9, 10, 11, 12].map((day) => new Date(2026, 11, day, 9, 0).getTime());
      expect(preview({ rule: '0 9 * * *', from: Number.NaN }).nextRuns).toEqual(expected);
      expect(preview({ rule: '0 9 * * *', from: Number.POSITIVE_INFINITY }).nextRuns).toEqual(expected);
    } finally { vi.useRealTimers(); }
  });
  it.each([
    [{ rule: '0 25 * * *' }, '小时 25 超出 0–23'],
    [{ rule: '0 9 * *' }, '循环规则需要 5 段（分 时 日 月 周），收到 4 段'],
    [{}, '循环规则需为字符串'],
    [{ rule: 42 }, '循环规则需为字符串'],
  ])('非法入参 %j → valid=false + 人话', (input, error) => {
    expect(preview(input)).toMatchObject({ valid: false, error, summary: null, expression: null, nextRuns: [] });
  });
});
