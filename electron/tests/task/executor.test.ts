// electron/tests/task/executor.test.ts
//
// TaskExecutor 放行测试（spec §5.1）：全局并发 gate / 放行排序 /
// 目标校验失败→failed / kickoff 失败→failed / 会话目标走显式 executionSessionId /
// startTask 抛错→本轮跳过（无死循环）。
// kickoff 走注入的 fake（不依赖 session-service / router 真链路）。
// startTask 通过 module-level vi.mock 收窄劫持，仅当新 case 的
// `rejectStartTaskForId` 标志命中时才抛错；其他 6 个 case 走真实实现。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertTask, getTask, listTasks, transitionTaskStatus, updateTask } from '../../src/main/storage/tasks/repo';
import { setTaskRelations } from '../../src/main/task/relations';
import { addSessionMember, insertSession } from '../../src/main/storage/sessions/repo';
// 插件总闸用例的种子（文件末尾「接待者所属插件已停用」一组）：插件行 / 启停行 / 定义 / 成员取 Task 1 夹具
import {
  AV,
  seedWorkspaces,
  seedPluginWithEnablement,
  seedPluginAgentDef,
  seedMember,
} from '../agent/availability-fixture';
import { setPluginEnabled } from '../../src/main/plugin/registry';
import { TaskExecutor, taskExecutor } from '../../src/main/task/executor';
import type { ExecutorDeps } from '../../src/main/task/executor';
import { startRun, enterWaitingHuman } from '../../src/main/task/lifecycle-runs';
import { dispatchGate, __resetDispatchGateForTest } from '../../src/main/agent/dispatch-concurrency-gate';
import { logger } from '../../src/main/logger';

/**
 * startTask 抛错路径回归锁专用：模块级 mock + 闭包开关。
 * vi.mock 是 module 级且 hoisted——同一份 mock 实现贯穿全文件；
 * 仅当本变量被设为某个 taskId 时，该 id 走抛错分支，其他场景一律透传
 * 真实实现，避免污染既有的 6 个用例（其中两个会调 startTask('T-001')，
 * 若固定拦截 T-001 会让它们也挂掉）。
 */
let rejectStartTaskForId: string | null = null;

vi.mock('../../src/main/task/starter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/task/starter')>();
  return {
    ...actual,
    startTask: vi.fn(async (taskId: string, opts?: Parameters<typeof actual.startTask>[1]) => {
      if (rejectStartTaskForId !== null && taskId === rejectStartTaskForId) {
        throw new Error('状态竞态：行已被并发改态');
      }
      return actual.startTask(taskId, opts);
    }),
  };
});

const tmpRoot = path.join(os.tmpdir(), `ap-exec-${Date.now()}-${Math.random().toString(36).slice(2)}`);

beforeEach(() => {
  rejectStartTaskForId = null; // 新 case 在 it() 内覆写，其他 6 个 case 保持透传
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws1', 'T', '/tmp', '@o')`)
    .run();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** agent 目标合法 seed：workspace_agent_members 有 inst1。
 *  按 Task 3 同款 DDL 修正（brief 原始 seed 缺 NOT NULL 列）：
 *  agent_definitions 当前 NOT NULL：id/name/slug/version/system_prompt/model_name
 *  （model_provider 已在 v13 DROP，无 updated_at 列）；workspace_agent_members
 *  当前 NOT NULL：instance_id/workspace_id/agent_definition_id/agent_user_id
 *  （时间列是 created_at 带 DEFAULT，无 added_at 列）。 */
function seedAgentMember(instanceId: string): void {
  getDb()
    .prepare(
      `INSERT INTO agent_definitions (id, slug, name, version, system_prompt, model_name) VALUES ('def1', 'c', 'C', '1', 'p', 'm')`,
    )
    .run();
  getDb()
    .prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id) VALUES (?, 'ws1', 'def1', ?)`,
    )
    .run(instanceId, `@${instanceId}:s`);
}

/**
 * 种一个「所属插件在本工作空间已停用」的插件智能体成员（instanceId ∈ ws1，名字 X）。
 * 夹具的 seedPluginWithEnablement 固定写 ws-on / ws-off 的启停行（对工作空间有外键），
 * 所以先把这两个工作空间种进来，再用生产门面 setPluginEnabled 让插件在 ws1 停用
 * （tests/im/session-service.test.ts 同款）。
 */
function seedDisabledPluginAgentMember(instanceId: string): void {
  seedWorkspaces([AV.wsOn, AV.wsOff]);
  seedPluginWithEnablement();
  setPluginEnabled(AV.pluginId, 'ws1', false);
  seedPluginAgentDef();
  seedMember(instanceId, 'ws1', AV.pluginDef);
}

function mkExecutor(max: number, kickoff: ExecutorDeps['sendKickoff']): TaskExecutor {
  const ex = new TaskExecutor();
  ex.init({ sendKickoff: kickoff, getGlobalMax: () => max });
  return ex;
}

describe('TaskExecutor.admitOnce', () => {
  it('并发满 → assigned 不放行', async () => {
    seedAgentMember('inst1');
    insertTask({ workspaceId: 'ws1', title: 'running', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'in_progress', startedAt: Date.now() });
    insertTask({ workspaceId: 'ws1', title: 'waiting', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned' });
    const ex = mkExecutor(1, vi.fn().mockResolvedValue(undefined));
    await ex.admitOnce();
    expect(getTask('T-002')!.status).toBe('assigned'); // 满 1 不放行
  });

  it('有空位 → 按优先级放行 + kickoff 注入执行会话（agent 目标带 mention）', async () => {
    seedAgentMember('inst1');
    insertTask({ workspaceId: 'ws1', title: 'low', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned', priority: 1 });
    insertTask({ workspaceId: 'ws1', title: 'high', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned', priority: 10 });
    const kickoff = vi.fn().mockResolvedValue(undefined);
    const ex = mkExecutor(1, kickoff);
    await ex.admitOnce();

    expect(getTask('T-002')!.status).toBe('in_progress'); // 高优先级先放行
    expect(getTask('T-001')!.status).toBe('assigned');
    expect(kickoff).toHaveBeenCalledTimes(1);
    const call = kickoff.mock.calls[0]![0];
    expect(call.mentionedInstanceIds).toEqual(['inst1']);
    expect(call.body).toContain('【任务启动】#T-002 · high');
    expect(getTask('T-002')!.executionSessionId).toBe(call.sessionId);
  });

  it('目标无效（agent 已移除）→ 转 failed 带明示错误，不占槽，后续候选继续', async () => {
    seedAgentMember('inst1');
    insertTask({ workspaceId: 'ws1', title: 'orphan', creatorUserId: 'o', assigneeAgentId: 'gone', status: 'assigned', priority: 10 });
    insertTask({ workspaceId: 'ws1', title: 'ok', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned', priority: 1 });
    const ex = mkExecutor(1, vi.fn().mockResolvedValue(undefined));
    await ex.admitOnce();

    const orphan = getTask('T-001')!;
    expect(orphan.status).toBe('failed');
    expect(orphan.errorMessage).toContain('指派 agent');
    expect(getTask('T-002')!.status).toBe('in_progress'); // 失败不占槽，下一个顶上
  });

  it('会话目标任务 → kickoff 进目标会话（显式 executionSessionId 路径）', async () => {
    // kind 按 sessions DDL CHECK 约束修正：合法值只有 'chat' | 'task_execution'
    // （brief 原写的 'quick' 是 v25 概念模型里的会话双类型用语，未落 DDL）
    const sess = insertSession({ workspaceId: 'ws1', title: '已有会话', kind: 'chat' });
    insertTask({ workspaceId: 'ws1', title: 'inplace', creatorUserId: 'o', targetSessionId: sess.id, status: 'assigned' });
    const kickoff = vi.fn().mockResolvedValue(undefined);
    await mkExecutor(3, kickoff).admitOnce();

    const t = getTask('T-001')!;
    expect(t.status).toBe('in_progress');
    expect(t.executionSessionId).toBe(sess.id);
    expect(kickoff.mock.calls[0]![0].sessionId).toBe(sess.id);
    expect(kickoff.mock.calls[0]![0].mentionedInstanceIds).toBeUndefined(); // 会话目标不 mention → 接待路由
  });

  it('kickoff 抛错 → 任务转 failed 带错误信息', async () => {
    seedAgentMember('inst1');
    insertTask({ workspaceId: 'ws1', title: 'boom', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned' });
    const kickoff = vi.fn().mockRejectedValue(new Error('session 服务不可用'));
    await mkExecutor(3, kickoff).admitOnce();

    const t = getTask('T-001')!;
    expect(t.status).toBe('failed');
    expect(t.errorMessage).toContain('session 服务不可用');
  });

  it('pending（未到点）与 draft 不参与放行', async () => {
    seedAgentMember('inst1');
    insertTask({ workspaceId: 'ws1', title: 'p', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'pending', scheduledAt: Date.now() + 60_000 });
    insertTask({ workspaceId: 'ws1', title: 'd', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'draft' });
    const kickoff = vi.fn().mockResolvedValue(undefined);
    await mkExecutor(3, kickoff).admitOnce();
    expect(kickoff).not.toHaveBeenCalled();
    expect(listTasks({ workspaceId: 'ws1', status: 'in_progress' })).toHaveLength(0);
  });

  it('三目标列全空的 assigned → 转 failed（任务无委派目标，无法自动执行）', async () => {
    // 手动 transition 产出的无目标 assigned 边角：不能静默新建会话放行，
    // 必须明示失败让用户看到（spec §9 边界表）
    insertTask({ workspaceId: 'ws1', title: 'orphan', creatorUserId: 'o', status: 'assigned' });
    const kickoff = vi.fn().mockResolvedValue(undefined);
    await mkExecutor(3, kickoff).admitOnce();

    const t = getTask('T-001')!;
    expect(t.status).toBe('failed');
    expect(t.errorMessage).toContain('无委派目标');
    expect(kickoff).not.toHaveBeenCalled();
  });

  it('startTask 抛错 → 该候选本轮跳过保持 assigned，后续候选继续放行，无死循环', async () => {
    // 守护点：executor.admitOnce 第 102 行 skipped.add(candidate.id)。
    // 若丢了这行，while 内同一候选会被反复选中，startTask 持续抛错，
    // admitOnce 永不返回——admitOnce() 能 resolve 本身就是「无死循环」的回归证据。
    seedAgentMember('inst1');
    insertTask({ workspaceId: 'ws1', title: 'high', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned', priority: 10 });
    insertTask({ workspaceId: 'ws1', title: 'low', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned', priority: 1 });
    // 启用收窄抛错：仅 T-001 走抛错分支，T-002 走真实 startTask
    rejectStartTaskForId = 'T-001';
    const kickoff = vi.fn().mockResolvedValue(undefined);
    const ex = mkExecutor(3, kickoff);

    // 无死循环证明：以下 await 能 resolve
    await ex.admitOnce();

    // T-001（高优先级，startTask 抛错）：本轮跳过，保持 assigned；
    // launch 的 catch 静默吞掉（logger.warn），不写 errorMessage 列——
    // 不同于 failQuietly 路径（目标无效 / kickoff 失败会写）。
    const high = getTask('T-001')!;
    expect(high.status).toBe('assigned');
    expect(high.errorMessage).toBeNull();

    // T-002（低优先级，正常 startTask + kickoff）：放行进 in_progress，
    // kickoff 仅被调用一次（即 T-002 的会话），T-001 的失败未污染下游
    const low = getTask('T-002')!;
    expect(low.status).toBe('in_progress');
    expect(kickoff).toHaveBeenCalledTimes(1);
    expect(kickoff.mock.calls[0]![0].sessionId).toBe(low.executionSessionId);
  });
});

// ── 委派行闸门（spec §5.1 不变量 7 的 'out' 原文 + 'in' 镜像，P3 S6）──────────
// 语义：delegation_id 非空的 assigned 行（'in' 承接 / 'out' 外派镜像 / peer-draft
// 承接 role NULL）executor 零拾起——承接行无 assignee/team/session 三目标列，
// 拾起只会 validateTarget「任务无委派目标」误转 failed（E2E 实测 B 侧 failed
// 缺口）；打回重驱由 worker 域 handleTaskRejected rework run 单点闭环。
describe('TaskExecutor.admitOnce 委派行闸门（delegation_role 判向，D7 修订）', () => {
  it("委派行（in / out）→ 零拾起仍 assigned、不误转 failed、不占槽；peer 承接行豁免放行", async () => {
    seedAgentMember('inst1');
    const tIn = insertTask({ workspaceId: 'ws1', title: 'in 承接', creatorUserId: 'o', status: 'assigned', delegationId: 'dl-in' });
    getDb().prepare(`UPDATE tasks SET delegation_role = 'in' WHERE id = ?`).run(tIn.id);
    const tPeer = insertTask({ workspaceId: 'ws1', title: 'peer 承接', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned', delegationId: 'dl-peer' });
    const tOut = insertTask({ workspaceId: 'ws1', title: 'out 外派', creatorUserId: 'o', status: 'assigned', delegationId: 'dl-out' });
    getDb().prepare(`UPDATE tasks SET delegation_role = 'out' WHERE id = ?`).run(tOut.id);
    const kickoff = vi.fn().mockResolvedValue(undefined);

    await mkExecutor(3, kickoff).admitOnce();

    // in/out 行：delegation 域驱动，本地零拾起、不误转 failed
    for (const t of [tIn, tOut]) {
      const row = getTask(t.id)!;
      expect(row.status).toBe('assigned');
      expect(row.errorMessage).toBeNull();
    }
    // peer 承接行（role NULL + delegation_id 挂 + 已指派）→ D7 豁免：本地放行启动
    expect(getTask(tPeer.id)!.status).toBe('in_progress');
    expect(kickoff).toHaveBeenCalledTimes(1);
  });

  it("'in' 高优委派行不挡道：同池本地任务正常放行（闸门按行过滤）", async () => {
    seedAgentMember('inst1');
    insertTask({ workspaceId: 'ws1', title: '委派', creatorUserId: 'o', status: 'assigned', priority: 10, delegationId: 'dl-x' });
    getDb().prepare(`UPDATE tasks SET delegation_role = 'in' WHERE id = 'T-001'`).run();
    insertTask({ workspaceId: 'ws1', title: '本地', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned', priority: 1 });
    const kickoff = vi.fn().mockResolvedValue(undefined);

    await mkExecutor(3, kickoff).admitOnce();

    expect(getTask('T-001')!.status).toBe('assigned'); // 'in' 行（高优）不被拾起
    expect(getTask('T-002')!.status).toBe('in_progress'); // 本地任务照常放行
  });
});

describe('TaskExecutor.admitOnce scheduled_at 闸门（spec 2026-09-30 §3.2）', () => {
  it('NULL 计划时间 → 立即有放行资格', async () => {
    seedAgentMember('inst1');
    insertTask({ workspaceId: 'ws1', title: 'now', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned', scheduledAt: null });
    const kickoff = vi.fn().mockResolvedValue(undefined);
    await mkExecutor(3, kickoff).admitOnce();
    expect(getTask('T-001')!.status).toBe('in_progress');
  });

  it('计划时间已过（< now）→ 立即有放行资格', async () => {
    seedAgentMember('inst1');
    insertTask({ workspaceId: 'ws1', title: 'overdue', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned', scheduledAt: Date.now() - 60_000 });
    const kickoff = vi.fn().mockResolvedValue(undefined);
    await mkExecutor(3, kickoff).admitOnce();
    expect(getTask('T-001')!.status).toBe('in_progress');
  });

  it('计划时间未来 → 留排队中不捞；到点后（scheduled_at 推回过去）再放行', async () => {
    seedAgentMember('inst1');
    insertTask({ workspaceId: 'ws1', title: 'future', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned', scheduledAt: Date.now() + 3_600_000 });
    const kickoff = vi.fn().mockResolvedValue(undefined);
    const ex = mkExecutor(3, kickoff);

    await ex.admitOnce();
    expect(getTask('T-001')!.status).toBe('assigned'); // 未来：排队中
    expect(kickoff).not.toHaveBeenCalled();

    // 模拟到点：scheduler due-wakeup 后的兜底路径——时间推回过去再评估
    getDb().prepare('UPDATE tasks SET scheduled_at = ? WHERE id = ?').run(Date.now() - 1, 'T-001');
    await ex.admitOnce();
    expect(getTask('T-001')!.status).toBe('in_progress');
    expect(kickoff).toHaveBeenCalledTimes(1);
  });

  it('未来时间任务不阻塞同池 NULL 任务放行（闸门按行过滤，非整池熔断）', async () => {
    seedAgentMember('inst1');
    insertTask({ workspaceId: 'ws1', title: 'future', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned', priority: 10, scheduledAt: Date.now() + 3_600_000 });
    insertTask({ workspaceId: 'ws1', title: 'ready', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned', priority: 1 });
    const kickoff = vi.fn().mockResolvedValue(undefined);
    await mkExecutor(3, kickoff).admitOnce();
    expect(getTask('T-001')!.status).toBe('assigned'); // 高优但未到点：跳过
    expect(getTask('T-002')!.status).toBe('in_progress'); // 低优但已就绪：放行
  });

  it('边界：scheduled_at == now → 有放行资格（<= 语义）', async () => {
    seedAgentMember('inst1');
    const now = Date.now();
    insertTask({ workspaceId: 'ws1', title: 'edge', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned', scheduledAt: now });
    const kickoff = vi.fn().mockResolvedValue(undefined);
    await mkExecutor(3, kickoff).admitOnce();
    expect(getTask('T-001')!.status).toBe('in_progress');
  });
});

// ── M3.3 blocked 派发闸（spec §2.1：peekNextAssigned NOT EXISTS 半连接）──────
// 语义：存在未完成直接依赖的 assigned/session_queued 不进入放行——与
// scheduled_at 闸门正交（逐行过滤非整池熔断）；依赖 completed 后自然放行。
describe('TaskExecutor.admitOnce blocked 闸门（M3.3）', () => {
  it('依赖未完成 → 队首候选跳过，任务保持 assigned，kickoff 零注入', async () => {
    seedAgentMember('inst1');
    const dep = insertTask({ workspaceId: 'ws1', title: '依赖', creatorUserId: '@o' });
    const blocked = insertTask({
      workspaceId: 'ws1',
      title: '被阻塞',
      creatorUserId: '@o',
      assigneeAgentId: 'inst1',
      status: 'assigned',
    });
    setTaskRelations({ taskId: blocked.id, dependsOn: [dep.id] });
    const kickoff = vi.fn(async () => {});
    const ex = mkExecutor(3, kickoff);

    await ex.admitOnce();

    expect(getTask(blocked.id)!.status).toBe('assigned'); // 不放行
    expect(kickoff).not.toHaveBeenCalled();
  });

  it('blocked 候选不挡道：同池无依赖候选正常放行（闸门按行过滤）', async () => {
    seedAgentMember('inst1');
    const dep = insertTask({ workspaceId: 'ws1', title: '依赖', creatorUserId: '@o' });
    const blocked = insertTask({
      workspaceId: 'ws1',
      title: '被阻塞',
      creatorUserId: '@o',
      assigneeAgentId: 'inst1',
      status: 'assigned',
      priority: 9, // 高优先——若闸门失效会先于自由任务被选中
    });
    setTaskRelations({ taskId: blocked.id, dependsOn: [dep.id] });
    const free = insertTask({
      workspaceId: 'ws1',
      title: '自由任务',
      creatorUserId: '@o',
      assigneeAgentId: 'inst1',
      status: 'assigned',
    });
    const kickoff = vi.fn(async () => {});
    await mkExecutor(3, kickoff).admitOnce();

    expect(getTask(free.id)!.status).toBe('in_progress'); // 自由任务放行
    expect(getTask(blocked.id)!.status).toBe('assigned'); // 被阻塞任务跳过
  });

  it('依赖 completed → 解锁自然放行（拉取式：badge 消失即有资格）', async () => {
    seedAgentMember('inst1');
    // dep 落 draft（无目标不自放行）——完成走生产合法链，避免与本测试的放行断言互相干扰
    const dep = insertTask({ workspaceId: 'ws1', title: '依赖', creatorUserId: '@o' });
    const blocked = insertTask({
      workspaceId: 'ws1',
      title: '被阻塞',
      creatorUserId: '@o',
      assigneeAgentId: 'inst1',
      status: 'assigned',
    });
    setTaskRelations({ taskId: blocked.id, dependsOn: [dep.id] });
    const kickoff = vi.fn(async () => {});
    await mkExecutor(3, kickoff).admitOnce();
    expect(getTask(blocked.id)!.status).toBe('assigned');

    // 依赖走生产合法链到 completed（v2：经 submitted 验收）
    transitionTaskStatus(dep.id, 'assigned');
    transitionTaskStatus(dep.id, 'in_progress', { executionSessionId: 's-dep' });
    transitionTaskStatus(dep.id, 'submitted');
    transitionTaskStatus(dep.id, 'completed', { completedAt: Date.now() });
    await mkExecutor(3, kickoff).admitOnce();

    expect(getTask(blocked.id)!.status).toBe('in_progress'); // 解锁放行
    expect(kickoff).toHaveBeenCalledTimes(1);
  });

  it('依赖 failed（非 completed 终态）→ 仍阻塞（仅 completed 解锁）', async () => {
    seedAgentMember('inst1');
    const dep = insertTask({
      workspaceId: 'ws1',
      title: '依赖',
      creatorUserId: '@o',
      assigneeAgentId: 'inst1',
      status: 'assigned',
    });
    const blocked = insertTask({
      workspaceId: 'ws1',
      title: '被阻塞',
      creatorUserId: '@o',
      assigneeAgentId: 'inst1',
      status: 'assigned',
    });
    setTaskRelations({ taskId: blocked.id, dependsOn: [dep.id] });
    transitionTaskStatus(dep.id, 'in_progress', { executionSessionId: 's-dep' });
    transitionTaskStatus(dep.id, 'failed', { completedAt: Date.now() });

    const kickoff = vi.fn(async () => {});
    await mkExecutor(3, kickoff).admitOnce();
    expect(getTask(blocked.id)!.status).toBe('assigned'); // failed 依赖不解锁
  });
});

// ── D7 委派行判向闸门（2026-11-16 E2E 实测钉死：peer 承接行曾被 delegation_id
// IS NULL 闸门误杀 → superviseDrafts 等 in_progress 永不到来 → peer 全链死锁）──
// 语义：判向单源 = delegation_role——'in'/'out' 排除（delegation 域驱动），
// role NULL 即本地驱动资格（peer 承接行挂 delegation_id 但已指派三目标之一）。
describe('TaskExecutor.admitOnce 委派行判向闸门（D7）', () => {
  it('peer 承接行（role NULL + delegation_id 挂 + 已指派 agent）→ 正常放行启动', async () => {
    seedAgentMember('inst1');
    insertTask({
      workspaceId: 'ws1',
      title: 'peer 承接',
      creatorUserId: '@o',
      assigneeAgentId: 'inst1',
      status: 'assigned',
      delegationId: 'peer-draft-hub-1',
    });
    const kickoff = vi.fn(async () => {});
    await mkExecutor(3, kickoff).admitOnce();
    expect(getTask('T-001')!.status).toBe('in_progress'); // 承接行被拾起（监督器接管前提）
    expect(kickoff).toHaveBeenCalledTimes(1);
  });

  it("'in' 行（hub 委派执行行）→ 不拾起（delegation-runner 域驱动，D5 语义保持）", async () => {
    seedAgentMember('inst1');
    insertTask({
      workspaceId: 'ws1',
      title: 'in 行',
      creatorUserId: '@o',
      assigneeAgentId: 'inst1',
      status: 'assigned',
      delegationId: 'hub-delg-1',
    });
    updateTask('T-001', { delegationRole: 'in' });
    const kickoff = vi.fn(async () => {});
    await mkExecutor(3, kickoff).admitOnce();
    expect(getTask('T-001')!.status).toBe('assigned'); // 本地 executor 不驱动
    expect(kickoff).not.toHaveBeenCalled();
  });

  it("'in' 降级形态（role=in 但 delegation_id 未挂）→ 放行（P1 4c 裁定：out 专属过滤）", async () => {
    seedAgentMember('inst1');
    insertTask({
      workspaceId: 'ws1',
      title: 'in 降级形态',
      creatorUserId: '@o',
      assigneeAgentId: 'inst1',
      status: 'assigned',
    });
    updateTask('T-001', { delegationRole: 'in' });
    const kickoff = vi.fn(async () => {});
    await mkExecutor(3, kickoff).admitOnce();
    expect(getTask('T-001')!.status).toBe('in_progress');
    expect(kickoff).toHaveBeenCalledTimes(1);
  });

  it("'out' 行（本机外派镜像）→ 不拾起（spec §5.1 不变量 7 原文语义保持）", async () => {
    seedAgentMember('inst1');
    insertTask({
      workspaceId: 'ws1',
      title: 'out 行',
      creatorUserId: '@o',
      assigneeAgentId: 'inst1',
      status: 'assigned',
      delegationId: 'hub-delg-2',
    });
    updateTask('T-001', { delegationRole: 'out' });
    const kickoff = vi.fn(async () => {});
    await mkExecutor(3, kickoff).admitOnce();
    expect(getTask('T-001')!.status).toBe('assigned');
    expect(kickoff).not.toHaveBeenCalled();
  });
});

// ── dispatch 让位闸门（P2 Task 5⑤，T3/T4 自报竞态）──────────────────────────
// 语义：origin='dispatch' 的 assigned 行（reject_task 打回 / followup 复位前的
// 排队形态）executor 零拾起——返工续派上下文归 PM followup（链句柄携带裁决
// 理由与轮次），通用会话 kickoff 只会给子 agent 一个无上下文的空任务头。
describe('TaskExecutor.admitOnce dispatch 让位（origin 判向）', () => {
  it('dispatch assigned 行不被放行（留给 PM followup 续派），同批 user 行照常放行', async () => {
    seedAgentMember('inst1');
    // dispatch 打回形态：高优先级抢在普通行前面——若闸门失效会先吞掉槽位
    insertTask({
      workspaceId: 'ws1',
      title: '被打回的链',
      creatorUserId: 'agent:inst-pm',
      assigneeAgentId: 'inst1',
      status: 'assigned',
      origin: 'dispatch',
      priority: 10,
    });
    insertTask({
      workspaceId: 'ws1',
      title: '普通用户任务',
      creatorUserId: 'o',
      assigneeAgentId: 'inst1',
      status: 'assigned',
      priority: 1,
    });
    const kickoff = vi.fn().mockResolvedValue(undefined);

    await mkExecutor(3, kickoff).admitOnce();

    expect(getTask('T-001')!.status, 'dispatch 行让位不被拾起').toBe('assigned');
    expect(getTask('T-002')!.status, 'user 行照常放行').toBe('in_progress');
    expect(kickoff).toHaveBeenCalledTimes(1);
    expect(kickoff.mock.calls[0]![0].taskId).toBe('T-002');
  });

  it('配额续跑标记行豁免（quotaRetryCount 在 routing_json）——既有自动续跑机器不破', async () => {
    seedAgentMember('inst1');
    // handleQuotaFailureSettle 排队形态：dispatch 行 + routing_json 带 quotaRetryCount
    //（2026-11-04 事故路径，runtime-init kickoff 分流消费——回归锁 runtime-init-quota.test.ts）
    // 注意 insertTask 不落 routingJson 列（恒 NULL）——生产路径经 updateTask 原样透传
    insertTask({
      workspaceId: 'ws1',
      title: '配额续跑链',
      creatorUserId: 'agent:inst-pm',
      assigneeAgentId: 'inst1',
      status: 'assigned',
      origin: 'dispatch',
    });
    updateTask('T-001', { routingJson: '{"quotaRetryCount":1}' });
    const kickoff = vi.fn().mockResolvedValue(undefined);

    await mkExecutor(3, kickoff).admitOnce();

    expect(getTask('T-001')!.status, '配额标记行照常放行（resumeTask 分流在 kickoff 侧）').toBe(
      'in_progress',
    );
    expect(kickoff).toHaveBeenCalledTimes(1);
  });
});

// ── 供应商并发闸门排队行排除（spec 2026-11-28-dispatch-provider-concurrency §5.6 I5）──
// 语义：带 dispatchQueue 标记的 assigned 派发行是闸门的排队行，由闸门补位启动
// （ledgerStartDispatch），executor 不拾起——否则给子 agent 一个无上下文的空任务头、
// 还与派发链双跑。含双标记形态：先配额排队、后闸门排队（quotaRetryCount 已被入队
// 写入删掉，此处直插 DB 锁「NOT LIKE dispatchQueue」谓词兜住脏残留）。
// 走真实的 taskExecutor.admitOnce()（生产单例），kickoff 走注入 fake。
describe('TaskExecutor.admitOnce 闸门排队行排除（dispatchQueue 标记）', () => {
  it('executor 不拾起带 dispatchQueue 标记的 assigned 派发行（kickoff 零注入、不误转 failed）', async () => {
    seedAgentMember('inst1');
    insertTask({
      workspaceId: 'ws1',
      title: '闸门排队链',
      creatorUserId: 'agent:inst-pm',
      assigneeAgentId: 'inst1',
      status: 'assigned',
      origin: 'dispatch',
    });
    // 入队投影形态（ledgerEnqueueDispatch 落下的标记；生产链路 Task 6 接线，
    // 此处按标记契约直插 DB——契约测试锁读取方行为）
    updateTask('T-001', { routingJson: '{"dispatchQueue":{"providerId":"prov-1","enqueuedAt":123}}' });
    const kickoff = vi.fn().mockResolvedValue(undefined);
    taskExecutor.init({ sendKickoff: kickoff, getGlobalMax: () => 3 });

    await taskExecutor.admitOnce();

    const row = getTask('T-001')!;
    expect(row.status, '排队行保持 assigned（闸门补位启动，executor 不拾起）').toBe('assigned');
    expect(row.errorMessage, '不被误转 failed').toBeNull();
    expect(kickoff).not.toHaveBeenCalled();
  });

  it('executor 照常拾起不带标记的配额续跑行（既有豁免不破）', async () => {
    seedAgentMember('inst1');
    insertTask({
      workspaceId: 'ws1',
      title: '配额续跑链',
      creatorUserId: 'agent:inst-pm',
      assigneeAgentId: 'inst1',
      status: 'assigned',
      origin: 'dispatch',
    });
    updateTask('T-001', { routingJson: '{"quotaRetryCount":1}' });
    const kickoff = vi.fn().mockResolvedValue(undefined);
    taskExecutor.init({ sendKickoff: kickoff, getGlobalMax: () => 3 });

    await taskExecutor.admitOnce();

    expect(getTask('T-001')!.status).toBe('in_progress');
    expect(kickoff).toHaveBeenCalledTimes(1);
  });

  it('同时带 quotaRetryCount 与 dispatchQueue 的行不被拾起（A2：双标记残留以 dispatchQueue 为准）', async () => {
    seedAgentMember('inst1');
    insertTask({
      workspaceId: 'ws1',
      title: '双标记残留链',
      creatorUserId: 'agent:inst-pm',
      assigneeAgentId: 'inst1',
      status: 'assigned',
      origin: 'dispatch',
    });
    updateTask('T-001', { routingJson: '{"quotaRetryCount":2,"dispatchQueue":{"providerId":"prov-1","enqueuedAt":456}}' });
    const kickoff = vi.fn().mockResolvedValue(undefined);
    taskExecutor.init({ sendKickoff: kickoff, getGlobalMax: () => 3 });

    await taskExecutor.admitOnce();

    const row = getTask('T-001')!;
    expect(row.status, '排队权归闸门——不按配额续跑拾起').toBe('assigned');
    expect(row.errorMessage).toBeNull();
    expect(kickoff).not.toHaveBeenCalled();
  });
});

// ── 配额续跑让位（并发上限 spec 2026-11-28-dispatch-provider-concurrency §5.12）──
// 语义：带 quotaRetryCount 标记、到点的 assigned 派发行在 launch 放行前，先看目标
// agent 所在供应商的有效在跑数（闸门在跑 ∪ 库口径在跑）；已满则跳过本轮——行保持
// assigned，由下一轮评估重试（任务结束的 notifyExecutor / 闸门归还名额的容量释放
// 监听 / 30s 兜底扫描）。只对「派发来源 + 带配额标记」生效：看板行不受影响；闸门
// 排队行（dispatchQueue 标记）在 peekNextAssigned 已排除，到不了这里。
// 夹具照 dispatch-concurrency-gate.test.ts：真实 SQLite + 真实 insertTask/startRun
// 建库口径在跑轮次；闸门是真实单例（用例间 __resetDispatchGateForTest 防串状态）。

/** 直接 INSERT 供应商行（不走 createProvider——它写 keychain，本套件不需要密钥） */
function insertProviderRow(id: string, maxConcurrency: number): void {
  getDb()
    .prepare(
      `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default, platform, preset_key, last_verified_at, max_concurrency)
       VALUES (?, ?, 'https://example.invalid/v1', ?, NULL, 0, 'openai', NULL, NULL, ?)`,
    )
    .run(id, `供应商-${id}`, `ref-${id}`, maxConcurrency);
}

/** 种一个成员行：agent 定义（model_provider_id 指向供应商）+ ws1 成员（照闸门套件的夹具） */
function seedProviderMember(instanceId: string, providerId: string): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
        default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
     VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', ?, 'm', 1)`,
  ).run(instanceId, instanceId, instanceId, providerId);
  db.prepare(
    `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
     VALUES (?, 'ws1', ?, ?)`,
  ).run(instanceId, instanceId, `agent-${instanceId}`);
}

/** 种一条「在跑的派发轮」：真实 insertTask（origin=dispatch、in_progress）+ 真实 startRun
 * （事务内建 running run + current_run_id 回写）——与生产 startTask 落出的库内形状一致 */
function seedActiveDispatchRound(taskId: string, instanceId: string): void {
  insertTask({
    id: taskId,
    workspaceId: 'ws1',
    title: `派发 ${taskId}`,
    creatorUserId: '@o',
    origin: 'dispatch',
    status: 'in_progress',
    assigneeAgentId: instanceId,
  });
  startRun(taskId);
}

/** 种一条到点的配额续跑行：assigned 派发行 + quotaRetryCount 标记 + scheduled_at 已到点
 *（handleQuotaFailureSettle 排队形态；insertTask 不落 routingJson 列，经 updateTask 原样透传）
 * scheduledAt 缺省取「1 秒前」；多条续跑行可用显式值拉开排序（peekNextAssigned 按
 * 优先级、计划时间、创建时间排序）*/
function seedDueResumeTask(taskId: string, instanceId: string, scheduledAt: number = Date.now() - 1000): void {
  insertTask({
    id: taskId,
    workspaceId: 'ws1',
    title: `配额续跑 ${taskId}`,
    creatorUserId: 'agent:inst-pm',
    assigneeAgentId: instanceId,
    status: 'assigned',
    origin: 'dispatch',
    scheduledAt, // 续跑时刻已到
  });
  updateTask(taskId, { routingJson: JSON.stringify({ quotaRetryCount: 1 }) });
}

/** 闸门补位启动经 Promise.resolve().then 投到微任务——setTimeout(0) 前全部微任务跑完 */
function flushGateLaunch(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('TaskExecutor.admitOnce 配额续跑让位（供应商并发上限 spec §5.12）', () => {
  beforeEach(() => {
    __resetDispatchGateForTest();
  });
  afterEach(() => {
    __resetDispatchGateForTest();
  });

  it('供应商已满：带配额标记的派发行被跳过并保持 assigned，sendKickoff 未被调用', async () => {
    insertProviderRow('prov-1', 1);
    seedProviderMember('inst-sub', 'prov-1');
    seedActiveDispatchRound('r-running', 'inst-sub'); // 库口径在跑 1 = 上限
    seedDueResumeTask('r-resume', 'inst-sub');
    const kickoff = vi.fn().mockResolvedValue(undefined);
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    taskExecutor.init({ sendKickoff: kickoff, getGlobalMax: () => 3 });
    try {
      await taskExecutor.admitOnce();

      expect(kickoff).not.toHaveBeenCalled();
      expect(getTask('r-resume')!.status).toBe('assigned');
      expect(infoSpy.mock.calls.some((c) => c[0] === '配额续跑让位：供应商并发已满')).toBe(true);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('有空位时同一行照常启动', async () => {
    insertProviderRow('prov-1', 1);
    seedProviderMember('inst-sub', 'prov-1');
    seedDueResumeTask('r-resume', 'inst-sub'); // 无在跑轮 → 有效在跑数 0 < 上限
    const kickoff = vi.fn().mockResolvedValue(undefined);
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    taskExecutor.init({ sendKickoff: kickoff, getGlobalMax: () => 3 });
    try {
      await taskExecutor.admitOnce();

      expect(kickoff).toHaveBeenCalledTimes(1);
      expect(kickoff.mock.calls[0]![0].taskId).toBe('r-resume');
      expect(getTask('r-resume')!.status).toBe('in_progress');
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('看板行不受影响', async () => {
    insertProviderRow('prov-1', 1);
    seedProviderMember('inst-sub', 'prov-1');
    seedActiveDispatchRound('r-running', 'inst-sub'); // 供应商已满
    // 看板任务：非派发来源，assignee 是同一个子 agent 实例（同一供应商）
    insertTask({
      id: 'r-board',
      workspaceId: 'ws1',
      title: '看板任务',
      creatorUserId: 'o',
      assigneeAgentId: 'inst-sub',
      status: 'assigned',
    });
    const kickoff = vi.fn().mockResolvedValue(undefined);
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    taskExecutor.init({ sendKickoff: kickoff, getGlobalMax: () => 3 });
    try {
      await taskExecutor.admitOnce();

      expect(kickoff).toHaveBeenCalledTimes(1);
      expect(kickoff.mock.calls[0]![0].taskId).toBe('r-board');
      expect(getTask('r-board')!.status).toBe('in_progress');
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('被拦下的候选在一轮里只评估一次，不热循环', async () => {
    insertProviderRow('prov-1', 1);
    seedProviderMember('inst-sub', 'prov-1');
    seedActiveDispatchRound('r-running', 'inst-sub'); // 供应商已满
    seedDueResumeTask('r-resume-1', 'inst-sub');
    seedDueResumeTask('r-resume-2', 'inst-sub');
    const kickoff = vi.fn().mockResolvedValue(undefined);
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    taskExecutor.init({ sendKickoff: kickoff, getGlobalMax: () => 3 });
    try {
      await taskExecutor.admitOnce(); // 能 resolve 本身即「无热循环」证据

      expect(kickoff).not.toHaveBeenCalled();
      expect(getTask('r-resume-1')!.status).toBe('assigned');
      expect(getTask('r-resume-2')!.status).toBe('assigned');
      const blockedLogs = infoSpy.mock.calls.filter(
        (c) => c[0] === '配额续跑让位：供应商并发已满',
      );
      expect(blockedLogs).toHaveLength(2);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('续跑任务结束后，admitOnce 末尾的 pumpAll 让排队中的派发补位', async () => {
    insertProviderRow('prov-1', 2);
    seedProviderMember('inst-sub', 'prov-1');
    seedActiveDispatchRound('r1', 'inst-sub'); // 库口径在跑 1（闸门收不到它的事件）
    const startG1 = vi.fn().mockResolvedValue(undefined);
    expect(
      dispatchGate.admitOrEnqueue({ taskId: 'g1', providerId: 'prov-1', start: startG1 }),
    ).toMatchObject({ queued: false, acquired: true }); // 有效在跑数 1 < 2
    const startG2 = vi.fn().mockResolvedValue(undefined);
    expect(
      dispatchGate.admitOrEnqueue({ taskId: 'g2', providerId: 'prov-1', start: startG2 }),
    ).toMatchObject({ queued: true, acquired: false }); // 有效在跑数 2 = 上限 → 排队
    await flushGateLaunch();
    expect(startG2).not.toHaveBeenCalled(); // 满员，无人补位

    // r1 转等待人工：库口径不再计入（有效在跑数降到 1），但闸门收不到事件
    enterWaitingHuman('r1');
    expect(getTask('r1')!.status).toBe('waiting_human');
    await flushGateLaunch();
    expect(startG2).not.toHaveBeenCalled();

    // executor 评估一轮（无 assigned 候选、循环空转），末尾 pumpAll 重估闸门容量 → g2 补位
    const kickoff = vi.fn().mockResolvedValue(undefined);
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    taskExecutor.init({ sendKickoff: kickoff, getGlobalMax: () => 3 });
    try {
      await taskExecutor.admitOnce();
      await flushGateLaunch();

      expect(startG2).toHaveBeenCalledTimes(1);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('端到端：三个续跑同时到点，按供应商上限分批启动', async () => {
    // 额度重置时刻的核心验收场景（spec §5.12 / 附录 A-8）：上限 3，1 条在跑派发轮 +
    // 3 条同时到点的续跑。第一轮：q1 启动后有效在跑数 1+1=2、q2 启动后 3 = 上限，
    // q3 被让位保持 assigned；q1 转等待人工后数据库口径降到 2（闸门收不到事件），
    // 下一轮评估把 q3 补位启动。
    insertProviderRow('prov-1', 3);
    seedProviderMember('inst-sub', 'prov-1');
    seedActiveDispatchRound('r-running', 'inst-sub');
    seedDueResumeTask('q1', 'inst-sub', Date.now() - 3000);
    seedDueResumeTask('q2', 'inst-sub', Date.now() - 2000);
    seedDueResumeTask('q3', 'inst-sub', Date.now() - 1000);
    const kickoff = vi.fn().mockResolvedValue(undefined);
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    taskExecutor.init({ sendKickoff: kickoff, getGlobalMax: () => 3 });
    try {
      // 第一轮：q1、q2 按计划时间序启动，q3 让位
      await taskExecutor.admitOnce();

      expect(kickoff).toHaveBeenCalledTimes(2);
      expect(kickoff.mock.calls.map((c) => c[0].taskId)).toEqual(['q1', 'q2']);
      expect(getTask('q3')!.status).toBe('assigned');
      expect(
        infoSpy.mock.calls.filter((c) => c[0] === '配额续跑让位：供应商并发已满'),
      ).toHaveLength(1);

      // 第二轮：q1 转等待人工（行 + run 都离开在跑口径）→ q3 补位启动，不再新增让位日志
      enterWaitingHuman('q1');
      await taskExecutor.admitOnce();

      expect(kickoff).toHaveBeenCalledTimes(3);
      expect(kickoff.mock.calls[2]![0].taskId).toBe('q3');
      expect(getTask('q3')!.status).toBe('in_progress');
      expect(
        infoSpy.mock.calls.filter((c) => c[0] === '配额续跑让位：供应商并发已满'),
      ).toHaveLength(1);
    } finally {
      infoSpy.mockRestore();
    }
  });
});

// ── 插件总闸：接待者所属插件在本工作空间已停用 → 本轮跳过（计划 2026-12-05-plugin-master-switch-agents
// Task 6；设计 §3.4，R17）──
// 语义：launch 的首条判定（先于目标校验）——接待者（指派成员 / 目标团队队长 / 目标会话队长）不可用时
// return false、行保持 assigned 原地等待：不转 failed、不建会话、不 kickoff、不占全局槽、不挡后面的候选；
// 插件启用后的下一轮评估（任务域写触发的 notify / 30 秒兜底扫描）自然放行。
// 世界：本文件的 ws1 + 夹具（availability-fixture）的插件行 / 启停行 / 定义 / 成员；插件 pg 在 ws1 停用。
describe('TaskExecutor.admitOnce 插件总闸（接待者所属插件已停用 → 本轮跳过）', () => {
  const SKIP_LOG = 'executor 跳过：接待者所属插件在本工作空间已停用';

  /** info 日志里「executor 跳过」那几条带的 taskId（按出现次序） */
  function skippedTaskIds(calls: unknown[][]): string[] {
    return calls
      .filter((c) => c[0] === SKIP_LOG)
      .map((c) => (c[1] as { taskId: string }).taskId);
  }

  /** 库里的会话 id（「不建会话」的断言载体） */
  function sessionIds(): string[] {
    return (
      getDb().prepare('SELECT id FROM sessions ORDER BY rowid').all() as Array<{ id: string }>
    ).map((r) => r.id);
  }

  it('接待者所属插件已停用 → 本轮跳过：任务行状态不变、不建会话、不 kickoff', async () => {
    seedDisabledPluginAgentMember('inst-pg');
    seedAgentMember('inst1');
    insertTask({ workspaceId: 'ws1', title: '等插件', creatorUserId: 'o', assigneeAgentId: 'inst-pg', status: 'assigned' });
    insertTask({ workspaceId: 'ws1', title: '正常', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned', priority: 1 });
    const kickoff = vi.fn().mockResolvedValue(undefined);
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      await mkExecutor(3, kickoff).admitOnce();

      expect(getTask('T-001')!.status).toBe('assigned');
      expect(getTask('T-001')!.executionSessionId).toBeNull();
      expect(kickoff).toHaveBeenCalledTimes(1);                // 只有「正常」被放行
      // 原地等待不是失败：不写 errorMessage、不留跳过日志以外的痕迹；会话只有「正常」的那一个
      expect(getTask('T-001')!.errorMessage).toBeNull();
      expect(kickoff.mock.calls[0]![0].taskId).toBe('T-002');
      expect(getTask('T-002')!.status).toBe('in_progress');
      expect(sessionIds()).toEqual([getTask('T-002')!.executionSessionId]);
      expect(skippedTaskIds(infoSpy.mock.calls)).toEqual(['T-001']);
      expect(infoSpy.mock.calls.find((c) => c[0] === SKIP_LOG)![1]).toEqual({ taskId: 'T-001' });
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('被拦下的候选不占槽、不挡道：高优先级的它先被评估，本轮唯一的槽位给了下一位；插件启用后的下一轮放行', async () => {
    seedAgentMember('inst1');
    seedDisabledPluginAgentMember('inst-pg');
    insertTask({ workspaceId: 'ws1', title: '等插件', creatorUserId: 'o', assigneeAgentId: 'inst-pg', status: 'assigned', priority: 10 });
    insertTask({ workspaceId: 'ws1', title: '正常', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned', priority: 1 });
    const kickoff = vi.fn().mockResolvedValue(undefined);
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      // 全局上限 1：队首（高优先级）的「等插件」被拦下后，这一个槽位给了「正常」
      await mkExecutor(1, kickoff).admitOnce();

      expect(getTask('T-001')!.status).toBe('assigned');
      expect(getTask('T-001')!.executionSessionId).toBeNull();
      expect(getTask('T-002')!.status).toBe('in_progress');
      expect(kickoff.mock.calls.map((c) => c[0].taskId)).toEqual(['T-002']);
      expect(skippedTaskIds(infoSpy.mock.calls)).toEqual(['T-001']); // 本轮只评估一次

      // 原地等待 → 判定每次现算：插件启用后的下一轮照常放行
      setPluginEnabled(AV.pluginId, 'ws1', true);
      await mkExecutor(2, kickoff).admitOnce();

      expect(getTask('T-001')!.status).toBe('in_progress');
      expect(getTask('T-001')!.executionSessionId).not.toBeNull();
      expect(kickoff.mock.calls.map((c) => c[0].taskId)).toEqual(['T-002', 'T-001']);
      expect(kickoff.mock.calls[1]![0].mentionedInstanceIds).toEqual(['inst-pg']);
      expect(skippedTaskIds(infoSpy.mock.calls)).toEqual(['T-001']); // 第二轮不再跳过
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('多个被拦下的候选一轮里各评估一次，admitOnce 正常返回（不热循环）', async () => {
    seedDisabledPluginAgentMember('inst-pg');
    for (const title of ['等插件一', '等插件二', '等插件三']) {
      insertTask({ workspaceId: 'ws1', title, creatorUserId: 'o', assigneeAgentId: 'inst-pg', status: 'assigned' });
    }
    const kickoff = vi.fn().mockResolvedValue(undefined);
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      await mkExecutor(3, kickoff).admitOnce(); // 能 resolve 本身即「无热循环」证据

      for (const id of ['T-001', 'T-002', 'T-003']) {
        expect(getTask(id)!.status, id).toBe('assigned');
        expect(getTask(id)!.errorMessage, id).toBeNull();
      }
      expect(kickoff).not.toHaveBeenCalled();
      expect(sessionIds()).toEqual([]);
      expect(skippedTaskIds(infoSpy.mock.calls)).toEqual(['T-001', 'T-002', 'T-003']);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('目标会话的队长所属插件已停用 → 同样跳过（不转 in_progress，不往目标会话 kickoff）', async () => {
    seedDisabledPluginAgentMember('inst-pg');
    const sess = insertSession({ workspaceId: 'ws1', title: '委派会话', kind: 'chat' });
    addSessionMember(sess.id, 'inst-pg', true);
    insertTask({ workspaceId: 'ws1', title: '会话里做', creatorUserId: 'o', targetSessionId: sess.id, status: 'assigned' });
    const kickoff = vi.fn().mockResolvedValue(undefined);

    await mkExecutor(3, kickoff).admitOnce();

    expect(getTask('T-001')!.status).toBe('assigned');
    expect(getTask('T-001')!.executionSessionId).toBeNull();
    expect(getTask('T-001')!.errorMessage).toBeNull();
    expect(kickoff).not.toHaveBeenCalled();
  });
});
