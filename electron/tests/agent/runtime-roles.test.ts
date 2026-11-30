// electron/tests/agent/runtime-roles.test.ts
//
// runtime-roles 契约锁（P2 协作机制按角色注入，计划 Task 1，设计
// docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md §5.3 / §7 锁 13）：
//   1) resolveRuntimeRoles 判定表（纯函数，六用例照任务书；集合展开序 =
//      leader → sub_agent → executor）
//   2) MECHANISM_TOOLS_BY_ROLE 逐字对照（计划 Global Constraints 的表）+
//      mechanismToolsFor 并集顺序稳定（角色序 → 表内序，去重）+ 空集 → 空数组
//   3) hasActiveBoardTask（真库无 mock，夹具沿 tests/task/lifecycle-runs-submit.test.ts）：
//      执行者判据按 agent 收窄（控制方裁定 P2-R6：会话级 → 执行者级）——
//      派发链在跑 false / in_progress + run running true / run waiting_human true /
//      run submitted false / 任务 completed false / 无任务 false / 他会话任务不算（对照）/
//      空会话 id false / 指派给别的实例 false / 团队目标任务（无指派）队长 true 成员 false /
//      agentInstanceId 缺省 false / 跨节点承接行（delegation_role='in'、指派给本实例）true /
//      peer_draft 在跑 true / 暂停中的任务仍算执行者（下游拒绝兜底）true
//   4) hasActiveBoardTask ↔ startTask 契约（经真实任务启动入口）：startTask 写下的
//      （assignee 入执行会话成员 / 团队目标建快照会话标 leader）= 探针读到的
// 隔离：AP_USER_DATA_DIR 指向临时目录 + runMigrations，不触用户真实库。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertTask, updateTask, getTask, transitionTaskStatus } from '../../src/main/storage/tasks/repo';
import { getActiveRun } from '../../src/main/storage/tasks/runs-repo';
import { insertSession, addSessionMember, listSessionMembers } from '../../src/main/storage/sessions/repo';
import { startTask } from '../../src/main/task/starter';
import { createCollabSession } from '../../src/main/im/session-ops';
import {
  startRun,
  submitRun,
  acceptTask,
  enterWaitingHuman,
} from '../../src/main/task/lifecycle-runs';
import {
  resolveRuntimeRoles,
  hasActiveBoardTask,
  MECHANISM_TOOLS_BY_ROLE,
  mechanismToolsFor,
  MECHANISM_TOOL_NAMES,
  subAgentRoundHint,
  visibleMechanismTools,
  isMechanismToolCallable,
  type RuntimeRole,
} from '../../src/main/agent/runtime-roles';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-runtime-roles-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/** 执行会话（tasks.execution_session_id 指它） */
let execSessionId = '';

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
    .run('ws1', 'Test', '/tmp', '@owner:home');
  execSessionId = insertSession({ workspaceId: 'ws1', title: '执行', kind: 'chat' }).id;
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 种一条 assigned 任务（生产合法起点，挂在执行会话上） */
function seedTask(extra: Record<string, unknown> = {}): string {
  const t = insertTask({
    workspaceId: 'ws1',
    title: 'T',
    creatorUserId: '@owner:home',
    assigneeAgentId: 'inst-1',
    status: 'assigned',
    executionSessionId: execSessionId,
    ...extra,
  });
  return t.id;
}

/** 种 workspace_agent_members 行（session_members / teams 的 FK 前置；每实例一枚独立 def） */
function seedInstance(instanceId: string): void {
  const db = getDb();
  const defId = `def-${instanceId}`;
  // agent_definitions 当前 NOT NULL 列：id, name, slug, version, system_prompt, model_name
  // （starter-team.test.ts 同最小列集）
  db.prepare(
    `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name)
     VALUES (?, ?, ?, '1', 'p', 'm')`,
  ).run(defId, instanceId, instanceId);
  db.prepare(
    `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
     VALUES (?, 'ws1', ?, ?)`,
  ).run(instanceId, defId, `agent-${instanceId}`);
}

/** 团队快照（starter-team.test.ts 同形态）：leader1（队长）+ member1（普通成员） */
function seedTeam(): void {
  seedInstance('leader1');
  seedInstance('member1');
  const db = getDb();
  db.prepare(
    `INSERT INTO teams (id, workspace_id, name, icon_emoji, leader_instance_id, created_at)
     VALUES ('team1', 'ws1', '组', '👥', 'leader1', 0)`,
  ).run();
  const insTm = db.prepare(`INSERT INTO team_members (team_id, instance_id, added_at) VALUES ('team1', ?, 0)`);
  insTm.run('leader1');
  insTm.run('member1');
}

describe('resolveRuntimeRoles 判定表（纯函数）', () => {
  it.each([
    [false, false, false, []],
    [false, true, false, ['leader']],
    [true, false, false, ['sub_agent']],
    [false, false, true, ['executor']],
    [false, true, true, ['leader', 'executor']],
    [true, true, false, ['leader', 'sub_agent']],
  ] as const)('dispatch=%s subs=%s exec=%s → %j', (d, s, e, expected) => {
    expect([...resolveRuntimeRoles({ dispatchContext: d, hasSessionSubs: s, executorTaskActive: e })]).toEqual(expected);
  });
});

describe('MECHANISM_TOOLS_BY_ROLE 与并集', () => {
  it('对照表逐字：leader=request_human；sub_agent=request_adjudication,fail_task；executor=submit_task,fail_task,request_human', () => {
    expect(MECHANISM_TOOLS_BY_ROLE.leader).toEqual(['request_human']);
    expect(MECHANISM_TOOLS_BY_ROLE.sub_agent).toEqual(['request_adjudication', 'fail_task']);
    expect(MECHANISM_TOOLS_BY_ROLE.executor).toEqual(['submit_task', 'fail_task', 'request_human']);
  });

  it('并集稳定：队长 + 执行者 = request_human, submit_task, fail_task（去重）', () => {
    expect(mechanismToolsFor(new Set(['leader', 'executor']))).toEqual(['request_human', 'submit_task', 'fail_task']);
  });

  it('三角色全并集顺序稳定：角色序 leader → sub_agent → executor，表内序，去重', () => {
    // 乱序传入也按规范序展开
    expect(mechanismToolsFor(new Set(['executor', 'sub_agent', 'leader']))).toEqual([
      'request_human',
      'request_adjudication',
      'fail_task',
      'submit_task',
    ]);
  });

  it('空角色集 → 空数组（空输入专项）', () => {
    expect(mechanismToolsFor(new Set())).toEqual([]);
  });
});

describe('hasActiveBoardTask（真库，执行者级判据 P2-R6）', () => {
  it('派发链在跑（origin=dispatch、run running）→ false：派发链不是看板任务', () => {
    const id = seedTask({ origin: 'dispatch' });
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });

    // 前置自检：链确实在跑（任务 in_progress + run running）——
    // false 只能来自 origin <> 'dispatch' 的排除，不是没在跑
    expect(getTask(id)!.origin).toBe('dispatch');
    expect(getTask(id)!.status).toBe('in_progress');
    expect(getActiveRun(id)!.status).toBe('running');

    expect(hasActiveBoardTask({ sessionId: execSessionId, agentInstanceId: 'inst-1' })).toBe(false);
  });

  it('看板任务 in_progress + run running（指派给本实例）→ true', () => {
    const id = seedTask();
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });

    // 前置自检：任务行确指派给 inst-1（true 来自指派人匹配）
    expect(getTask(id)!.assigneeAgentId).toBe('inst-1');
    expect(hasActiveBoardTask({ sessionId: execSessionId, agentInstanceId: 'inst-1' })).toBe(true);
  });

  it('run waiting_human（HITL 挂起）→ true', () => {
    const id = seedTask();
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });
    enterWaitingHuman(id);

    expect(hasActiveBoardTask({ sessionId: execSessionId, agentInstanceId: 'inst-1' })).toBe(true);
  });

  it('run submitted（已交回待验收）→ false：提交后同会话不再有提交 / 提问工具', async () => {
    const id = seedTask();
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });
    await submitRun(id, { summary: '交付' });

    // 前置自检：任务非终态（submitted）+ 活动 run submitted——
    // false 只能来自「submitted 不算在跑」，不是终态、不是无 run
    expect(getTask(id)!.status).toBe('submitted');
    expect(getActiveRun(id)!.status).toBe('submitted');

    expect(hasActiveBoardTask({ sessionId: execSessionId, agentInstanceId: 'inst-1' })).toBe(false);
  });

  it('任务已 completed（终态）→ false', async () => {
    const id = seedTask();
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });
    await submitRun(id, { summary: '交付' });
    await acceptTask(id);

    expect(getTask(id)!.status).toBe('completed'); // 前置自检：确已终态
    expect(hasActiveBoardTask({ sessionId: execSessionId, agentInstanceId: 'inst-1' })).toBe(false);
  });

  it('无任务 → false（空输入专项）；他会话的看板任务不算本会话（对照）', () => {
    const other = insertSession({ workspaceId: 'ws1', title: '别的会话', kind: 'chat' }).id;
    const otherTask = seedTask({ executionSessionId: other });
    startRun(otherTask, { trigger: 'initial', executionSessionId: other });

    // 对照：他会话自己查得到（任务确实在跑）→ 本会话查不到，
    // 证明 execution_session_id 过滤真实生效（不是任务不在跑而被跳过）
    expect(hasActiveBoardTask({ sessionId: other, agentInstanceId: 'inst-1' })).toBe(true);
    expect(hasActiveBoardTask({ sessionId: execSessionId, agentInstanceId: 'inst-1' })).toBe(false);
    expect(hasActiveBoardTask({ sessionId: 'ses-not-exist', agentInstanceId: 'inst-1' })).toBe(false); // 不存在的会话 id（错误路径）
  });

  it('空会话 id → false（空输入守卫：listTasks 对空串不过滤，探针先行拦截）', () => {
    // 前置：库里存在在跑的看板任务——false 只能来自空串守卫
    const id = seedTask();
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });
    expect(hasActiveBoardTask({ sessionId: execSessionId, agentInstanceId: 'inst-1' })).toBe(true);

    expect(hasActiveBoardTask({ sessionId: '', agentInstanceId: 'inst-1' })).toBe(false);
  });

  it('跨节点承接行（delegation_role=in、指派给本实例、in_progress、run running、执行会话为本会话）→ true（设计 §7 锁 13）', () => {
    const id = seedTask();
    // insertTask 不写 delegation_role 列（该列只在 updateTask 的 SET 里）——经 updateTask 落值
    updateTask(id, { delegationRole: 'in' });
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });

    expect(getTask(id)!.delegationRole).toBe('in'); // 前置自检：承接标记确已落库
    expect(hasActiveBoardTask({ sessionId: execSessionId, agentInstanceId: 'inst-1' })).toBe(true);
  });

  it('peer_draft 承接行在跑（origin=peer_draft、run running）→ true：peer_draft 算执行者', () => {
    const id = seedTask({ origin: 'peer_draft' });
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });

    expect(getTask(id)!.origin).toBe('peer_draft'); // 前置自检：来源确已落库
    expect(getActiveRun(id)!.status).toBe('running');

    expect(hasActiveBoardTask({ sessionId: execSessionId, agentInstanceId: 'inst-1' })).toBe(true);
  });

  it('暂停中的任务仍算执行者（下游拒绝兜底）→ true', () => {
    const id = seedTask();
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });
    transitionTaskStatus(id, 'paused');

    // 前置自检：任务 paused、run 仍 running（pause 不动 run）——
    // 本探针只按四条件判定，暂停语义由下游 submitRun 的「已暂停」拒绝兜底
    expect(getTask(id)!.status).toBe('paused');
    expect(getActiveRun(id)!.status).toBe('running');

    expect(hasActiveBoardTask({ sessionId: execSessionId, agentInstanceId: 'inst-1' })).toBe(true);
  });

  it('同会话任务指派给别的实例 → 我 false、被指派者 true（执行者级 P2-R6）', () => {
    const id = seedTask(); // 指派给 inst-1
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });

    // 前置自检：任务在跑（被指派者视角探针为真）
    expect(getTask(id)!.status).toBe('in_progress');
    expect(getActiveRun(id)!.status).toBe('running');
    expect(hasActiveBoardTask({ sessionId: execSessionId, agentInstanceId: 'inst-1' })).toBe(true);

    // 同会话同一条在跑任务：非指派实例一律 false——被派出的子 agent /
    // 与用户聊天的其他成员不再因「会话里挂着任务」而误判成执行者
    expect(hasActiveBoardTask({ sessionId: execSessionId, agentInstanceId: 'inst-other' })).toBe(false);
  });

  it('团队目标任务（assignee 为空）→ 会话队长 true、普通成员 false', () => {
    seedInstance('inst-1');
    seedInstance('inst-2');
    addSessionMember(execSessionId, 'inst-1', true);
    addSessionMember(execSessionId, 'inst-2', false);
    const id = seedTask({ assigneeAgentId: null });
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });

    // 前置自检：任务在跑且确无指派人（团队目标形态）+ 成员表 leader 标记在位
    expect(getTask(id)!.assigneeAgentId).toBeNull();
    expect(getActiveRun(id)!.status).toBe('running');
    expect(listSessionMembers(execSessionId).find((m) => m.instanceId === 'inst-1')!.isLeader).toBe(true);

    expect(hasActiveBoardTask({ sessionId: execSessionId, agentInstanceId: 'inst-1' })).toBe(true);
    expect(hasActiveBoardTask({ sessionId: execSessionId, agentInstanceId: 'inst-2' })).toBe(false);
  });

  it('agentInstanceId 缺省（undefined）→ false：无身份无法判定执行者', () => {
    const id = seedTask();
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });
    // 前置：任务在跑（有身份时探针为真）——false 只能来自身份缺省守卫
    expect(hasActiveBoardTask({ sessionId: execSessionId, agentInstanceId: 'inst-1' })).toBe(true);

    // 「不读库」维度（listTasks 桩未被调用）见 runtime-roles-db-fault.test.ts
    expect(hasActiveBoardTask({ sessionId: execSessionId, agentInstanceId: undefined })).toBe(false);
  });
});

describe('hasActiveBoardTask ↔ startTask 契约（真实任务启动入口写下的 = 探针读到的）', () => {
  it('startTask 启动指派给实例 X 的任务 → 执行会话里 X true、别的实例 false', async () => {
    seedInstance('inst-X');
    const t = insertTask({
      workspaceId: 'ws1',
      title: '契约锁',
      creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-X',
      status: 'assigned',
    });
    const result = await startTask(t.id);

    // 前置自检：startTask 落态——任务 in_progress 锁定执行会话、assignee 入成员表
    expect(getTask(t.id)!.status).toBe('in_progress');
    expect(getTask(t.id)!.assigneeAgentId).toBe('inst-X');
    expect(getTask(t.id)!.executionSessionId).toBe(result.executionSessionId);
    expect(listSessionMembers(result.executionSessionId).map((m) => m.instanceId)).toEqual(['inst-X']);

    expect(hasActiveBoardTask({ sessionId: result.executionSessionId, agentInstanceId: 'inst-X' })).toBe(true);
    expect(hasActiveBoardTask({ sessionId: result.executionSessionId, agentInstanceId: 'inst-Y' })).toBe(false);
  });

  it('团队目标任务（无指派）→ startTask 建的执行会话里队长 true、普通成员 false', async () => {
    seedTeam();
    const t = insertTask({
      workspaceId: 'ws1',
      title: '契约锁·团队',
      creatorUserId: '@owner:home',
      targetTeamId: 'team1',
      status: 'assigned',
    });
    const result = await startTask(t.id);

    // 前置自检：团队快照成员 + leader 标记 + 任务行确无指派人 + 已进 in_progress。
    // 成员断言无序（listSessionMembers 按 added_at ASC 排，两行同一同步循环插入
    // 同毫秒并列时顺序无保证——先例 starter-team.test.ts）
    const members = listSessionMembers(result.executionSessionId);
    expect(members).toHaveLength(2);
    const leader = members.find((m) => m.instanceId === 'leader1');
    const member = members.find((m) => m.instanceId === 'member1');
    expect(leader?.isLeader).toBe(true);
    expect(member?.isLeader).toBe(false);
    expect(getTask(t.id)!.assigneeAgentId).toBeNull();
    expect(getTask(t.id)!.status).toBe('in_progress');

    expect(hasActiveBoardTask({ sessionId: result.executionSessionId, agentInstanceId: 'leader1' })).toBe(true);
    expect(hasActiveBoardTask({ sessionId: result.executionSessionId, agentInstanceId: 'member1' })).toBe(false);
  });
});

describe('角色工具表与目录分层名单的关系（派发链摘出任务看板 P2 Task 5）', () => {
  it('各角色表内的名字都在 MECHANISM_TOOL_NAMES 里（目录层标 mechanism 的恰是角色表会用到的）', () => {
    for (const role of ['leader', 'sub_agent', 'executor'] as const) {
      for (const tool of MECHANISM_TOOLS_BY_ROLE[role]) {
        expect(MECHANISM_TOOL_NAMES.has(tool), `${role} 表内的 ${tool} 不在名单里`).toBe(true);
      }
    }
  });
});

describe('子 agent 回合提示（派发链摘出任务看板 P2 Task 7）', () => {
  it('普通派发轮：做完即结束回合；裁决与失败两条通道', () => {
    expect(subAgentRoundHint(false)).toBe(
      '你正作为子 agent 执行主 agent 派发的一项任务。做完即结束回合——你的最后一条回复就是交回给主 agent 的结果，不需要调用任何提交工具。拿不定主意时用 request_adjudication 把问题呈报主 agent；确实无法完成时用 fail_task 说明原因。',
    );
  });

  it('裁决通道已关闭（配额续跑轮）：不提 request_adjudication，只留失败通道', () => {
    expect(subAgentRoundHint(true)).toBe(
      '你正作为子 agent 执行主 agent 派发的一项任务。做完即结束回合——你的最后一条回复就是交回给主 agent 的结果，不需要调用任何提交工具；确实无法完成时用 fail_task 说明原因。',
    );
    expect(subAgentRoundHint(true)).not.toContain('request_adjudication');
  });
});

describe('可见面与可调性同源于角色表（评审 Minor M-5 的派生锁）', () => {
  const subsets: RuntimeRole[][] = [
    [],
    ['leader'],
    ['sub_agent'],
    ['executor'],
    ['leader', 'sub_agent'],
    ['leader', 'executor'],
    ['sub_agent', 'executor'],
    ['leader', 'sub_agent', 'executor'],
  ];
  const table: Record<RuntimeRole, readonly string[]> = {
    leader: ['request_human'],
    sub_agent: ['request_adjudication', 'fail_task'],
    executor: ['submit_task', 'fail_task', 'request_human'],
  };

  it.each(subsets.map((r) => [r] as const))('角色 %j：可见 = 角色表并集，减去「子 agent 不直连用户」与「裁决通道已关闭」两项', (roles) => {
    const set = new Set(roles);
    const union = new Set(roles.flatMap((r) => table[r]));
    const expectedOpen = [...union].filter((t) => !(t === 'request_human' && set.has('sub_agent')));
    expect(visibleMechanismTools(set, { adjudicationClosed: false }).sort()).toEqual(expectedOpen.sort());
    const expectedClosed = expectedOpen.filter((t) => t !== 'request_adjudication');
    expect(visibleMechanismTools(set, { adjudicationClosed: true }).sort()).toEqual(expectedClosed.sort());
    // 可调性与可见面逐项一致（complete_task 是 submit_task 的废弃别名：执行者可调、对任何角色不可见）
    for (const name of MECHANISM_TOOL_NAMES) {
      if (name === 'complete_task') {
        expect(isMechanismToolCallable(name, set)).toBe(set.has('executor'));
        continue;
      }
      expect(isMechanismToolCallable(name, set), `${name}`).toBe(expectedOpen.includes(name));
    }
  });
});

describe('跨节点承接行的生产形状（P2-R14 的契约锁——hub 建行不写指派人）', () => {
  it('createCollabSession(type agent) 标队长 + 承接行无指派人、origin 缺省 user → 该 agent 是执行者，别的实例不是', () => {
    seedInstance('worker1');
    seedInstance('bystander1');
    // 生产形态（hub/delegation-ports.ts）：执行会话由 createCollabSession 建，单 agent 目标恒标 is_leader
    const session = createCollabSession('ws1', '委派执行', { type: 'agent', instanceId: 'worker1' }, { kind: 'task_execution' });
    // 生产形态（hub/index.ts insertWorkerTaskRow）：不写 assigneeAgentId / origin / executionSessionId
    const taskId = insertTask({
      workspaceId: 'ws1',
      title: '委派任务',
      creatorUserId: 'owner',
      status: 'in_progress',
      delegationId: 'deleg-1',
      startedAt: Date.now(),
    }).id;
    // 生产形态（hub/delegation-runner.ts wireLifecycleV2）：先回写 execution_session_id，再记 lifecycle run
    updateTask(taskId, { executionSessionId: session.id });
    startRun(taskId, { trigger: 'initial', executionSessionId: session.id });
    // 前置：行上确实没有指派人、来源缺省 user（否则本用例锁的不是生产形状）
    const row = getTask(taskId)!;
    expect(row.assigneeAgentId).toBeNull();
    expect(row.origin).toBe('user');
    expect(row.delegationId).toBe('deleg-1');

    expect(hasActiveBoardTask({ sessionId: session.id, agentInstanceId: 'worker1' })).toBe(true);
    expect(hasActiveBoardTask({ sessionId: session.id, agentInstanceId: 'bystander1' })).toBe(false);
  });
});
