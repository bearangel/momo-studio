// electron/tests/task/task-scope.test.ts
//
// 任务路径按会话解析作用域取 runner（2026-12-01 团队作用域设计 §7.2 / §7.3，T6 回归锁）：
//   - resumeTask 续跑：按任务执行会话（sessions.team_id）解析作用域——团队任务的
//     执行会话挂团 → 续跑轮命中团队作用域键（instanceId@teamId）的 runner，能力
//     不重算、沿用 spawn 时定型的那份；无团会话命中基础 runner。
//   - steerTaskRouted 本机分支：车道 runner 查找同样按执行会话解析作用域；
//     会话不存在（解析不出）→ undefined（原语义：取不到 runner → 人话拒）。
//
// 夹具：真实迁移链 + AP_USER_DATA_DIR 临时目录；electron ipcMain 注册面 mock
// （steer-ipc.test.ts 同款）；resume 用真实 AgentRunner + fake child 捕获 child.send
// （resume.test.ts 同款——只 mock 进程边界，无任何用例真的 spawn 子进程）。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

interface IpcHandler {
  (event: unknown, ...args: unknown[]): Promise<unknown> | unknown;
}

const handlers = vi.hoisted(() => new Map<string, IpcHandler>());
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: IpcHandler): void => {
      handlers.set(channel, fn);
    },
  },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertTask } from '../../src/main/storage/tasks/repo';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { steerTaskRouted } from '../../src/main/task/ipc.handlers';
import { resumeTask } from '../../src/main/task/resume';
import { registerLane, __clearLaneForTest } from '../../src/main/agent/session-lane';
import { agentRunners } from '../../src/main/agent/runtime-registry';
import { __clearRuntimeRegistryForTest } from '../../src/main/agent/runtime-registry';
import { runtimeKey } from '../../src/main/agent/runtime-scope';
import { AgentRunner } from '../../src/main/agent/agent-runner';
import { WarmPool } from '../../src/main/agent/warm-pool';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-task-scope-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/** m1 的团队作用域键（inst1@team-1） */
const TEAM_KEY = runtimeKey({ instanceId: 'inst1', teamId: 'team-1' });

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES ('ws1', 'WS一', '', '/tmp', 0, '@owner', '📁')`,
  ).run();
  // 定义带模型 = 配置过的成员（本文件的续跑用例都以「成员有可用模型」为前提）：回合起点对
  // 「成员在、三层都没有模型」失败关闭（spec 2026-12-15 附录 C R-P14），定义留空的话续跑轮
  // 会在派发前以明确错误收尾。供应商行不需要存在——这一层不按轮下发，不解析供应商
  db.prepare(
    `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, model_provider_id)
     VALUES ('def1', 'A', 'a', '1', 'p', 'm', 'prov-scope-test')`,
  ).run();
  db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES ('inst1', 'ws1', 'def1', 'agent-bot-1', 0)`,
  ).run();
  db.prepare(
    `INSERT INTO teams (id, workspace_id, name, icon_emoji, leader_instance_id)
     VALUES ('team-1', 'ws1', '山海小队', '⛰️', 'inst1')`,
  ).run();
  db.prepare(
    `INSERT INTO team_members (team_id, instance_id, added_at) VALUES ('team-1', 'inst1', 1)`,
  ).run();
  __clearLaneForTest();
  __clearRuntimeRegistryForTest();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  __clearLaneForTest();
  __clearRuntimeRegistryForTest();
});

/** 结构子集假 runner（只带 steer——steerTaskRouted 本机分支只消费它） */
function fakeSteerRunner() {
  return { steer: vi.fn().mockReturnValue(true) };
}

// ═══ steerTaskRouted 本机分支：车道 runner 查找按会话解析作用域（§7.2）═══

describe('steerTaskRouted 车道 runner 按会话作用域取（§7.2）', () => {
  function seedLocalTask(executionSessionId: string): string {
    return insertTask({
      workspaceId: 'ws1',
      title: '本机任务',
      creatorUserId: 'owner',
      status: 'in_progress',
      executionSessionId,
    }).id;
  }

  it('团队任务的执行会话挂团 → 车道命中团队作用域 runner（基础 runner 不收）', async () => {
    const sessionId = insertSession({
      workspaceId: 'ws1',
      title: '团队执行会话',
      kind: 'task_execution',
      teamId: 'team-1',
    }).id;
    const taskId = seedLocalTask(sessionId);
    const baseRunner = fakeSteerRunner();
    const teamRunner = fakeSteerRunner();
    agentRunners.set('inst1', baseRunner as unknown as AgentRunner);
    agentRunners.set(TEAM_KEY, teamRunner as unknown as AgentRunner);
    registerLane(sessionId, {
      taskId,
      streamSessionId: 'ss-team-lane',
      assignmentId: 'inst1',
    });

    await expect(steerTaskRouted(taskId, '补充指令')).resolves.toEqual({ ok: true });
    // 2026-12-16 回应义务（R1，调用点矩阵第 8 行）：本机补充指令的 steer 六参、第 6 参带 respond
    expect(teamRunner.steer).toHaveBeenCalledWith('ss-team-lane', '补充指令', undefined, undefined, undefined, {
      respond: true,
    });
    expect(baseRunner.steer).not.toHaveBeenCalled();
  });

  it('无团会话 → 车道命中基础 runner（原行为不变）', async () => {
    const sessionId = insertSession({
      workspaceId: 'ws1',
      title: '无团执行会话',
      kind: 'task_execution',
    }).id;
    const taskId = seedLocalTask(sessionId);
    const baseRunner = fakeSteerRunner();
    const teamRunner = fakeSteerRunner();
    agentRunners.set('inst1', baseRunner as unknown as AgentRunner);
    agentRunners.set(TEAM_KEY, teamRunner as unknown as AgentRunner);
    registerLane(sessionId, {
      taskId,
      streamSessionId: 'ss-base-lane',
      assignmentId: 'inst1',
    });

    await expect(steerTaskRouted(taskId, '补充指令')).resolves.toEqual({ ok: true });
    expect(baseRunner.steer).toHaveBeenCalledWith('ss-base-lane', '补充指令', undefined, undefined, undefined, {
      respond: true,
    });
    expect(teamRunner.steer).not.toHaveBeenCalled();
  });
});

// ═══ resumeTask 续跑按任务执行会话解析作用域（§7.3）═══

describe('resumeTask 按执行会话作用域取 runner（§7.3）', () => {
  /** 真实 AgentRunner + fake child（resume.test.ts seedFakeRunner 同款，只 mock 进程边界） */
  async function seedFakeRunner(instanceId: string): Promise<ReturnType<typeof vi.fn>> {
    const child = new EventEmitter() as ChildProcess;
    const sendSpy = vi.fn();
    (child as unknown as { send: typeof sendSpy }).send = sendSpy;
    (child as unknown as { kill: () => void }).kill = vi.fn();
    (child as unknown as { connected: boolean }).connected = true;
    (child as unknown as { exitCode: number | null }).exitCode = null;
    const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await warmPool.warm(instanceId);
    const runner = new AgentRunner({
      agentAssignmentId: 'inst1',
      agentUserId: 'agent-bot-1',
      workspaceId: 'ws1',
      config: {} as never,
      warmPool,
    });
    agentRunners.set(instanceId, runner);
    return sendSpy;
  }

  it('团队任务的执行会话挂团 → 续跑命中团队作用域 runner（基础 runner 不收 task-config）', async () => {
    const sessionId = insertSession({
      workspaceId: 'ws1',
      title: '团队执行会话',
      kind: 'task_execution',
      teamId: 'team-1',
    }).id;
    const taskId = insertTask({
      workspaceId: 'ws1',
      title: '团队任务',
      creatorUserId: 'owner',
      status: 'in_progress',
      executionSessionId: sessionId,
      assigneeAgentId: 'inst1',
    }).id;
    // 基础与团队两个作用域各放一个真实 runner（不同 fake child）——ensureMemberRuntime
    // 幂等守卫按运行键判定，两个都在位时续跑按团队键命中，零 spawn
    const baseSend = await seedFakeRunner('inst1');
    const teamSend = await seedFakeRunner(TEAM_KEY);

    const result = await resumeTask(taskId);

    expect(result.streamSessionId.length).toBeGreaterThan(0);
    expect(teamSend).toHaveBeenCalledTimes(1);
    const sent = teamSend.mock.calls[0]![0] as Record<string, unknown>;
    expect(sent.type).toBe('task-config');
    expect(sent.taskId).toBe(taskId);
    expect(sent.executionSessionId).toBe(sessionId);
    expect(baseSend).not.toHaveBeenCalled();
  });

  it('无团执行会话 → 续跑命中基础 runner（原行为不变）', async () => {
    const sessionId = insertSession({
      workspaceId: 'ws1',
      title: '无团执行会话',
      kind: 'task_execution',
    }).id;
    const taskId = insertTask({
      workspaceId: 'ws1',
      title: '普通任务',
      creatorUserId: 'owner',
      status: 'in_progress',
      executionSessionId: sessionId,
      assigneeAgentId: 'inst1',
    }).id;
    const baseSend = await seedFakeRunner('inst1');
    const teamSend = await seedFakeRunner(TEAM_KEY);

    const result = await resumeTask(taskId);

    expect(result.streamSessionId.length).toBeGreaterThan(0);
    expect(baseSend).toHaveBeenCalledTimes(1);
    const sent = baseSend.mock.calls[0]![0] as Record<string, unknown>;
    expect(sent.type).toBe('task-config');
    expect(sent.executionSessionId).toBe(sessionId);
    expect(teamSend).not.toHaveBeenCalled();
  });
});
