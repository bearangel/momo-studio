// electron/tests/agent/router-scope.test.ts
//
// 路由按会话解析作用域取 runner（2026-12-01 团队作用域设计 §4.2 / §7.1，T6 回归锁）：
// RouterService 的每一次 runner 查找都先按会话解析作用域——挂团会话（sessions.team_id
// 非空）落到团队作用域键（instanceId@teamId）的 runner，无团会话落到基础作用域键
// （= instanceId 本身）；会话不存在（或读库故障）→ 放弃 + warn，绝不静默回落基础作用域。
//
// 缺口背景（T5 评审 Important 1 裁定）：T5 让 buildDispatchSnapshot 按会话团队过滤后，
// 团队会话若仍由基础作用域的运行时服务，队长会失去派发工具面（isLeader=false、
// subAgents=[]）——挂团会话必须解析到团队作用域的运行时，本文件是合入前的硬门槛。
// 用例 6 锁 routeDispatch 的 PM steer / 周期语境通知落在团队作用域的 PM runner 上。
//
// 夹具：真实迁移链 + AP_USER_DATA_DIR 临时目录 + 结构子集假 runner（同一成员实例
// 在 runners Map 里放基础 / 团队两个假 runner）。无任何用例真的 spawn 子进程。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { RouterService } from '../../src/main/agent/router-service';
import { __resetDispatchRegistryForTest } from '../../src/main/agent/dispatch-registry';
import { __clearLaneForTest, registerLane } from '../../src/main/agent/session-lane';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { createCollabSession } from '../../src/main/im/session-ops';
import { insertCycleAnchor } from '../../src/main/agent/cycle-state';
import { endCycle as runEndCycle } from '../../src/main/agent/cycle-lifecycle';
import { runtimeKey, type RuntimeScope } from '../../src/main/agent/runtime-scope';
import type { AgentRunner } from '../../src/main/agent/agent-runner';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-router-scope-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/** 结构子集假 runner：RouterService 各路径只消费 executeTask / steer / notifyCycleContext */
function fakeRunner() {
  return {
    executeTask: vi.fn().mockResolvedValue({ streamSessionId: 'ss-x' }),
    steer: vi.fn().mockReturnValue(true),
    notifyCycleContext: vi.fn(),
  };
}

/** 挂团 / 无团会话 id 与四个假 runner（beforeEach 重建） */
let teamSessionId: string;
let baseSessionId: string;
let baseRunner: ReturnType<typeof fakeRunner>;
let teamRunner: ReturnType<typeof fakeRunner>;
let runners: Map<string, AgentRunner>;

/** m1 在挂团会话里的团队作用域（断言 ensureRunner 收到的第二参用） */
const M1_TEAM_SCOPE: RuntimeScope = { instanceId: 'm1', teamId: 'team-1' };

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES ('ws1', 'WS一', '', '/tmp', 0, '@owner:s', '📁')`,
  ).run();
  db.prepare(
    `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name)
     VALUES ('def1', 'A', 'a', '1', 'p', 'm')`,
  ).run();
  // 同 workspace 同 def 唯一（workspace_agent_members 约束）——m2 用独立 def
  db.prepare(
    `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name)
     VALUES ('def2', 'B', 'b', '1', 'p', 'm')`,
  ).run();
  for (const [m, def] of [
    ['m1', 'def1'],
    ['m2', 'def2'],
  ] as const) {
    db.prepare(
      `INSERT INTO workspace_agent_members
         (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
       VALUES (?, 'ws1', ?, ?, 0)`,
    ).run(m, def, `agent-${m}`);
  }
  db.prepare(
    `INSERT INTO teams (id, workspace_id, name, icon_emoji, leader_instance_id)
     VALUES ('team-1', 'ws1', '山海小队', '⛰️', 'm1')`,
  ).run();
  db.prepare(
    `INSERT INTO team_members (team_id, instance_id, added_at) VALUES ('team-1', 'm1', 1)`,
  ).run();

  // 真实建会路径（生产入口）：挂团会话（type team）+ 无团会话（type agent）
  teamSessionId = createCollabSession('ws1', '挂团会话', { type: 'team', teamId: 'team-1' }).id;
  baseSessionId = createCollabSession('ws1', '无团会话', { type: 'agent', instanceId: 'm1' }).id;

  // 同一成员实例 m1 的两个作用域假 runner：键 m1（基础）与 m1@team-1（团队）
  baseRunner = fakeRunner();
  teamRunner = fakeRunner();
  runners = new Map<string, AgentRunner>([
    ['m1', baseRunner as unknown as AgentRunner],
    [runtimeKey(M1_TEAM_SCOPE), teamRunner as unknown as AgentRunner],
  ]);
  __resetDispatchRegistryForTest();
  __clearLaneForTest();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  __clearLaneForTest();
});

describe('routeUserChat 按会话作用域取 runner（§4.2）', () => {
  it('用例 1：挂团会话的用户消息落团队 runner（基础 runner 0 次）', async () => {
    const svc = new RouterService({ runners });

    await svc.routeUserChat({ sessionId: teamSessionId, assignmentId: 'm1', body: '你好' });

    expect(teamRunner.executeTask).toHaveBeenCalledTimes(1);
    expect(baseRunner.executeTask).not.toHaveBeenCalled();
    const task = teamRunner.executeTask.mock.calls[0]![0] as { executionSessionId: string };
    expect(task.executionSessionId).toBe(teamSessionId);
  });

  it('用例 2：无团会话落基础 runner（团队 runner 0 次）', async () => {
    const svc = new RouterService({ runners });

    await svc.routeUserChat({ sessionId: baseSessionId, assignmentId: 'm1', body: '继续' });

    expect(baseRunner.executeTask).toHaveBeenCalledTimes(1);
    expect(teamRunner.executeTask).not.toHaveBeenCalled();
  });

  it('用例 3：团队作用域缺失时按团队作用域拉起（ensureRunner 收到 (instanceId, scope, { sessionId })）', async () => {
    // runners 里只放基础 runner；ensureRunner 模拟 start 链——按收到的 scope 把
    // 团队 runner 注册进共享 Map（生产接线 = ensureMemberRuntime(instanceId, scope, opts)）
    const onlyBase = new Map<string, AgentRunner>([
      ['m1', baseRunner as unknown as AgentRunner],
    ]);
    const ensureRunner = vi.fn().mockImplementation(async () => {
      onlyBase.set(runtimeKey(M1_TEAM_SCOPE), teamRunner as unknown as AgentRunner);
    });
    const svc = new RouterService({ runners: onlyBase, ensureRunner });

    await svc.routeUserChat({ sessionId: teamSessionId, assignmentId: 'm1', body: '你好' });

    expect(ensureRunner).toHaveBeenCalledTimes(1);
    // 第三实参是这条消息所在的会话（未配置成员的冷启动出路按它查会话临时模型，spec 2026-12-15 附录 C R-P14）
    expect(ensureRunner).toHaveBeenCalledWith('m1', M1_TEAM_SCOPE, { sessionId: teamSessionId });
    // 拉起把团队 runner 放进 Map → 消息落到团队 runner、基础 runner 0 次
    expect(teamRunner.executeTask).toHaveBeenCalledTimes(1);
    expect(baseRunner.executeTask).not.toHaveBeenCalled();
  });

  it('用例 4：会话不存在——两个 runner 都不收、ensureRunner 不被调（不静默回落基础作用域）', async () => {
    const ensureRunner = vi.fn();
    const svc = new RouterService({ runners, ensureRunner });

    await expect(
      svc.routeUserChat({ sessionId: randomUUID(), assignmentId: 'm1', body: '你好' }),
    ).resolves.toBeUndefined();

    expect(baseRunner.executeTask).not.toHaveBeenCalled();
    expect(teamRunner.executeTask).not.toHaveBeenCalled();
    expect(ensureRunner).not.toHaveBeenCalled();
  });
});

// ═══ routeDispatch（§4.2：派发目标与 PM steer / 周期语境同走会话作用域）═══

/** 构造 mock event（与 router-service.test.ts 的 mkMockEvent 同形状子集） */
function mkMockEvent(
  type: string,
  content: Record<string, unknown>,
  sender = '@user:home',
  roomId = '!room:home',
) {
  return {
    getType: () => type,
    getContent: () => content,
    getSender: () => sender,
    getRoomId: () => roomId,
    getId: () => '$evt:home',
    getTs: () => Date.now(),
    isRedacted: () => false,
  } as never;
}

describe('routeDispatch 按会话作用域取 runner（§7.1）', () => {
  it('用例 6：挂团会话的派发——子任务与 PM 周期语境通知都落团队作用域 runner', async () => {
    // 专门为本用例建一条挂团会话（不与 routeUserChat 用例共用——周期锚点互不干扰）
    const dispatchSessionId = createCollabSession('ws1', '派发挂团会话', {
      type: 'team',
      teamId: 'team-1',
    }).id;
    // m2 的基础 / 团队两个假 runner（派发目标子 agent）
    const baseSub = fakeRunner();
    const teamSub = fakeRunner();
    runners.set('m2', baseSub as unknown as AgentRunner);
    runners.set(runtimeKey({ instanceId: 'm2', teamId: 'team-1' }), teamSub as unknown as AgentRunner);
    const svc = new RouterService({ runners });

    const event = mkMockEvent(
      'io.momo-studio.dispatch',
      {
        body: '写登录页',
        task_id: 'task-scope-dispatch',
        dispatch_from: 'm1',
        dispatch_to: 'm2',
      },
      'agent-m1', // sender 反查 workspace_agent_members.agent_user_id → m1，与 dispatch_from 一致
      dispatchSessionId,
    );
    await svc.routeEvent(event, 'owner', dispatchSessionId);

    // 子任务派发给团队作用域的 m2；基础作用域 m2 不收
    expect(teamSub.executeTask).toHaveBeenCalledTimes(1);
    const dispatched = teamSub.executeTask.mock.calls[0]![0] as {
      executionSessionId: string;
      dispatchContext?: { fromAssignmentId: string };
    };
    expect(dispatched.executionSessionId).toBe(dispatchSessionId);
    expect(dispatched.dispatchContext?.fromAssignmentId).toBe('m1');
    expect(baseSub.executeTask).not.toHaveBeenCalled();
    // 周期语境通知（maintainCycleAnchor → notifyCycleContext）落在团队作用域的 PM runner
    expect(teamRunner.notifyCycleContext).toHaveBeenCalledTimes(1);
    const notified = teamRunner.notifyCycleContext.mock.calls[0] as unknown[];
    expect(notified[0]).toBe(dispatchSessionId);
    expect(notified[2]).toContain('task-scope-dispatch');
    expect(baseRunner.notifyCycleContext).not.toHaveBeenCalled();
    expect(baseRunner.executeTask).not.toHaveBeenCalled();
  });
});

// ═══ endCycle 聚合注入按作用域取 runner（评审 I-1 行为锁）═══
// 硬超时闭合的「回合内聚合注入」按队长自己的在跑流（车道）解析目标 runner——
// 解析必须走 runnerFor（会话 → 作用域键）。修复前 cycle-lifecycle 用裸键
// runners.get(leaderAssignmentId)：挂团会话队长的 runner 挂在 m1@team-1 键上，
// 裸键取不到 → steer 零调用 → aggregateInjected 恒 false，聚合注入静默失效。

describe('endCycle 聚合注入按作用域取 runner（评审 I-1）', () => {
  it('用例 7：挂团会话 + 车道在场 + inst@team 假 runner——timeout 闭合注入团队 runner，aggregateInjected=true', () => {
    insertCycleAnchor(teamSessionId, []);
    // 队长（m1）自己的在跑流在挂团会话的车道表里（AL-R9 按 (会话, agent) 的在跑表）
    registerLane(teamSessionId, { taskId: null, streamSessionId: 'ss-leader-timeout', assignmentId: 'm1' });
    const svc = new RouterService({ runners });

    const out = svc.endCycle(teamSessionId, 'timeout', 'm1');

    expect(out.status).toBe('closed');
    expect(out.aggregateInjected).toBe(true);
    // 注入落在团队作用域 runner（会话挂团 → 键 m1@team-1）；基础 runner 零触碰
    expect(teamRunner.steer).toHaveBeenCalledTimes(1);
    const steerCall = teamRunner.steer.mock.calls[0] as unknown[];
    expect(steerCall[0]).toBe('ss-leader-timeout');
    expect(steerCall[4]).toBe('timeout');
    expect(baseRunner.steer).not.toHaveBeenCalled();
  });

  it('用例 8：旧 deps 形态（不注入 runnerFor）+ 团队专属 runner Map——裸键取不到，保持既有行为 aggregateInjected=false', () => {
    // 只有团队键的 runner（生产里挂团会话队长的真实形态）：
    // 修复前裸键 runners.get('m1') 永远落空 → 注入静默失效（本用例锁该旧形态
    // 的回退分支仍在、行为不变——不因注入改造误改未注入路径的语义）
    insertCycleAnchor(teamSessionId, []);
    registerLane(teamSessionId, { taskId: null, streamSessionId: 'ss-leader-timeout', assignmentId: 'm1' });
    const teamOnly = new Map<string, AgentRunner>([
      [runtimeKey(M1_TEAM_SCOPE), teamRunner as unknown as AgentRunner],
    ]);

    const out = runEndCycle(teamSessionId, 'timeout', {
      runners: teamOnly,
      leaderAssignmentId: 'm1',
    });

    expect(out.status).toBe('closed');
    expect(out.aggregateInjected).toBe(false);
    expect(teamRunner.steer).not.toHaveBeenCalled();
  });
});
