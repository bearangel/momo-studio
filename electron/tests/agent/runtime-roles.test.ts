// electron/tests/agent/runtime-roles.test.ts
//
// runtime-roles 契约锁（P2 协作机制按角色注入，计划 Task 1，设计
// docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md §5.3 / §7 锁 13）：
//   1) resolveRuntimeRoles 判定表（纯函数，六用例照任务书；集合展开序 =
//      leader → sub_agent → executor）
//   2) MECHANISM_TOOLS_BY_ROLE 逐字对照（计划 Global Constraints 的表）+
//      mechanismToolsFor 并集顺序稳定（角色序 → 表内序，去重）+ 空集 → 空数组
//   3) hasActiveBoardTask（真库无 mock，夹具沿 tests/task/lifecycle-runs-submit.test.ts）：
//      派发链在跑 false / in_progress + run running true / run waiting_human true /
//      run submitted false / 任务 completed false / 无任务 false / 他会话任务不算（对照）/
//      空会话 id false / 跨节点承接行（delegation_role='in'）true / peer_draft 在跑 true /
//      暂停中的任务仍算执行者（下游拒绝兜底）true
// 隔离：AP_USER_DATA_DIR 指向临时目录 + runMigrations，不触用户真实库。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertTask, updateTask, getTask, transitionTaskStatus } from '../../src/main/storage/tasks/repo';
import { getActiveRun } from '../../src/main/storage/tasks/runs-repo';
import { insertSession } from '../../src/main/storage/sessions/repo';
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

describe('hasActiveBoardTask（真库）', () => {
  it('派发链在跑（origin=dispatch、run running）→ false：派发链不是看板任务', () => {
    const id = seedTask({ origin: 'dispatch' });
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });

    // 前置自检：链确实在跑（任务 in_progress + run running）——
    // false 只能来自 origin <> 'dispatch' 的排除，不是没在跑
    expect(getTask(id)!.origin).toBe('dispatch');
    expect(getTask(id)!.status).toBe('in_progress');
    expect(getActiveRun(id)!.status).toBe('running');

    expect(hasActiveBoardTask(execSessionId)).toBe(false);
  });

  it('看板任务 in_progress + run running → true', () => {
    const id = seedTask();
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });

    expect(hasActiveBoardTask(execSessionId)).toBe(true);
  });

  it('run waiting_human（HITL 挂起）→ true', () => {
    const id = seedTask();
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });
    enterWaitingHuman(id);

    expect(hasActiveBoardTask(execSessionId)).toBe(true);
  });

  it('run submitted（已交回待验收）→ false：提交后同会话不再有提交 / 提问工具', async () => {
    const id = seedTask();
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });
    await submitRun(id, { summary: '交付' });

    // 前置自检：任务非终态（submitted）+ 活动 run submitted——
    // false 只能来自「submitted 不算在跑」，不是终态、不是无 run
    expect(getTask(id)!.status).toBe('submitted');
    expect(getActiveRun(id)!.status).toBe('submitted');

    expect(hasActiveBoardTask(execSessionId)).toBe(false);
  });

  it('任务已 completed（终态）→ false', async () => {
    const id = seedTask();
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });
    await submitRun(id, { summary: '交付' });
    await acceptTask(id);

    expect(getTask(id)!.status).toBe('completed'); // 前置自检：确已终态
    expect(hasActiveBoardTask(execSessionId)).toBe(false);
  });

  it('无任务 → false（空输入专项）；他会话的看板任务不算本会话（对照）', () => {
    const other = insertSession({ workspaceId: 'ws1', title: '别的会话', kind: 'chat' }).id;
    const otherTask = seedTask({ executionSessionId: other });
    startRun(otherTask, { trigger: 'initial', executionSessionId: other });

    // 对照：他会话自己查得到（任务确实在跑）→ 本会话查不到，
    // 证明 execution_session_id 过滤真实生效（不是任务不在跑而被跳过）
    expect(hasActiveBoardTask(other)).toBe(true);
    expect(hasActiveBoardTask(execSessionId)).toBe(false);
    expect(hasActiveBoardTask('ses-not-exist')).toBe(false); // 不存在的会话 id（错误路径）
  });

  it('空会话 id → false（空输入守卫：listTasks 对空串不过滤，探针先行拦截）', () => {
    // 前置：库里存在在跑的看板任务——false 只能来自空串守卫
    const id = seedTask();
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });
    expect(hasActiveBoardTask(execSessionId)).toBe(true);

    expect(hasActiveBoardTask('')).toBe(false);
  });

  it('跨节点承接行（delegation_role=in、in_progress、run running、执行会话为本会话）→ true（设计 §7 锁 13）', () => {
    const id = seedTask();
    // insertTask 不写 delegation_role 列（该列只在 updateTask 的 SET 里）——经 updateTask 落值
    updateTask(id, { delegationRole: 'in' });
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });

    expect(getTask(id)!.delegationRole).toBe('in'); // 前置自检：承接标记确已落库
    expect(hasActiveBoardTask(execSessionId)).toBe(true);
  });

  it('peer_draft 承接行在跑（origin=peer_draft、run running）→ true：peer_draft 算执行者', () => {
    const id = seedTask({ origin: 'peer_draft' });
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });

    expect(getTask(id)!.origin).toBe('peer_draft'); // 前置自检：来源确已落库
    expect(getActiveRun(id)!.status).toBe('running');

    expect(hasActiveBoardTask(execSessionId)).toBe(true);
  });

  it('暂停中的任务仍算执行者（下游拒绝兜底）→ true', () => {
    const id = seedTask();
    startRun(id, { trigger: 'initial', executionSessionId: execSessionId });
    transitionTaskStatus(id, 'paused');

    // 前置自检：任务 paused、run 仍 running（pause 不动 run）——
    // 本探针只按四条件判定，暂停语义由下游 submitRun 的「已暂停」拒绝兜底
    expect(getTask(id)!.status).toBe('paused');
    expect(getActiveRun(id)!.status).toBe('running');

    expect(hasActiveBoardTask(execSessionId)).toBe(true);
  });
});
