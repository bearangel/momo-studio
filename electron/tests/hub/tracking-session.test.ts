// electron/tests/hub/tracking-session.test.ts
//
// 任务生命周期 v2 P2 S6 回归锁（spec 2026-11-13 §8.5 发起方跟踪面）：
//   1) ensureTrackingSession：sessions 行 kind='task_execution' / 标题
//      `#T-<id> · → <节点名>` / 无成员 / execution_session_id 指向
//   2) 幂等：已有指向即复用（不重建不改题）；retryDispatch 不重建
//   3) 标题降级：组清单不可达 / 节点名缺席 → 「远端节点」
//   4) backfillTrackingSessions：无会话 active 外派行补建；已有会话 /
//      终态 / 非 out / 未派发行跳过
//   5) 服务端只读闸（终审 Finding #4 清偿）：sendUserMessage 对 out 任务执行
//      会话拒绝人话；任务完结解锁；本地执行会话不受影响
//   6) retryDispatch 成功路径经端口补建（首派失败留待处理的行）
//
// mock 边界（momo-test-rules #5）：网络面（组清单）注入 fake；DB 真实
// （origin-submitted-mirror.test.ts 同款 AP_USER_DATA_DIR 临时库）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertTask, getTask, updateTask, type TaskRow } from '../../src/main/storage/tasks/repo';
import { getSession, insertSession } from '../../src/main/storage/sessions/repo';
import { retryDispatch } from '../../src/main/hub/delegation-sync';
import {
  ensureTrackingSession,
  ensureRemoteBinding,
  backfillTrackingSessions,
  backfillRemoteBindings,
  trackingSessionTitle,
  type TrackingSessionPorts,
} from '../../src/main/hub/tracking-session';
import { logger } from '../../src/main/logger';
import { outRowWorkerNodeId } from '../../src/main/hub/remote-intervene-bridge';
import {
  getRemoteBinding,
  insertRemoteBinding,
  listRemoteBindings,
} from '../../src/main/storage/sessions/remote-bindings';
import { sendUserMessage } from '../../src/main/im/session-service';

const WORKER_NODE = 'node-worker';
const DELEGATION_ID = 'dl-s6-1';
const tmpRoot = path.join(
  os.tmpdir(),
  `ap-tracking-session-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
    .run('ws1', 'Test', '/tmp', '@owner:home');
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 组清单 fake：命中 WORKER_NODE → 研发工作站；可注入拒绝形态 */
function makePorts(opts?: { groupsError?: boolean }): TrackingSessionPorts {
  return {
    listGroups: async () => {
      if (opts?.groupsError) throw new Error('hub 不可达');
      return [{ members: [{ nodeId: WORKER_NODE, name: '研发工作站' }] }];
    },
  };
}

/** 从 openBrace 起按花括号计数找匹配的闭合位置（返回闭合括号后一位）；找不到 → -1 */
function braceBlockEnd(src: string, openBrace: number): number {
  let depth = 0;
  for (let i = openBrace; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** 截出包含指定调用的 `try { … } catch (…) { … }` 文本；找不到 → 空串 */
function extractTryCatchAround(src: string, needle: string): string {
  const callAt = src.indexOf(needle);
  if (callAt < 0) return '';
  const tryAt = src.lastIndexOf('try {', callAt);
  if (tryAt < 0) return '';
  const tryEnd = braceBlockEnd(src, src.indexOf('{', tryAt));
  if (tryEnd < 0) return '';
  const rest = src.slice(tryEnd);
  const catchMatch = /\bcatch\s*(?:\([^)]*\))?\s*\{/.exec(rest);
  if (!catchMatch) return '';
  const catchOpen = tryEnd + catchMatch.index + catchMatch[0].lastIndexOf('{');
  const catchEnd = braceBlockEnd(src, catchOpen);
  if (catchEnd < 0) return '';
  return src.slice(tryAt, catchEnd);
}

/** 种外派行（delegation_role='out' + node 路由缺省指向 WORKER_NODE） */
function seedOutTask(opts?: {
  sessionId?: string | null;
  role?: 'out' | 'in' | null;
  status?: TaskRow['status'];
  delegationId?: string | null;
  routing?: TaskRow['routing'];
}): TaskRow {
  const t = insertTask({
    workspaceId: 'ws1',
    title: '外派任务',
    creatorUserId: '@owner:home',
    status: opts?.status ?? 'pending',
    ...(opts?.sessionId !== undefined ? { executionSessionId: opts.sessionId } : {}),
    delegationId: opts?.delegationId === undefined ? DELEGATION_ID : opts.delegationId,
    routing: opts?.routing ?? { mode: 'node', groupId: 'g-1', targetNodeId: WORKER_NODE },
  });
  const role = opts?.role === undefined ? 'out' : opts.role;
  if (role !== null) updateTask(t.id, { delegationRole: role });
  return getTask(t.id)!;
}

// ── 1) 创建：行形状逐字段 ──────────────────────────────────────────────────

describe('1) ensureTrackingSession 创建', () => {
  it('kind=task_execution / 标题含节点名 / 无成员 / execution_session_id 指向', async () => {
    const task = seedOutTask();
    const sid = await ensureTrackingSession({ taskId: task.id, targetNodeId: WORKER_NODE }, makePorts());

    expect(sid).not.toBeNull();
    const session = getSession(sid!)!;
    expect(session).not.toBeNull();
    expect(session.kind).toBe('task_execution');
    expect(session.title).toBe(`#${task.id} · → 研发工作站`);
    expect(getDb().prepare('SELECT * FROM session_members WHERE session_id = ?').all(sid!)).toHaveLength(0);
    expect(getTask(task.id)!.executionSessionId).toBe(sid);
  });

  it('标题函数单源：节点名缺席 → 远端节点', () => {
    expect(trackingSessionTitle('T-007', '研发工作站')).toBe('#T-007 · → 研发工作站');
    expect(trackingSessionTitle('T-007', null)).toBe('#T-007 · → 远端节点');
  });
});

// ── 2) 幂等 ─────────────────────────────────────────────────────────────────

describe('2) 幂等：已有指向即复用', () => {
  it('二次调用返回同一 id，不新建会话不改题', async () => {
    const task = seedOutTask();
    const first = await ensureTrackingSession({ taskId: task.id, targetNodeId: WORKER_NODE }, makePorts());
    const second = await ensureTrackingSession({ taskId: task.id, targetNodeId: 'node-other' }, makePorts());

    expect(second).toBe(first);
    const count = getDb()
      .prepare(`SELECT COUNT(*) AS n FROM sessions WHERE kind = 'task_execution'`)
      .get() as { n: number };
    expect(count.n).toBe(1);
    expect(getSession(first!)!.title).toBe(`#${task.id} · → 研发工作站`);
  });

  it('非 out / 不存在的任务 → null 零副作用', async () => {
    const inTask = seedOutTask({ role: 'in' });
    expect(await ensureTrackingSession({ taskId: inTask.id, targetNodeId: WORKER_NODE }, makePorts())).toBeNull();
    expect(await ensureTrackingSession({ taskId: 'T-404', targetNodeId: WORKER_NODE }, makePorts())).toBeNull();
    expect(getDb().prepare(`SELECT COUNT(*) AS n FROM sessions`).get()).toEqual({ n: 0 });
  });
});

// ── 3) 标题降级 ─────────────────────────────────────────────────────────────

describe('3) 标题降级', () => {
  it('组清单不可达 / 节点名缺席 → 「远端节点」', async () => {
    const t1 = seedOutTask();
    await ensureTrackingSession({ taskId: t1.id, targetNodeId: WORKER_NODE }, makePorts({ groupsError: true }));
    expect(getSession(getTask(t1.id)!.executionSessionId!)!.title).toBe(`#${t1.id} · → 远端节点`);

    const t2 = seedOutTask();
    await ensureTrackingSession({ taskId: t2.id, targetNodeId: null }, makePorts());
    expect(getSession(getTask(t2.id)!.executionSessionId!)!.title).toBe(`#${t2.id} · → 远端节点`);
  });
});

// ── 4) 装配对账回填 ─────────────────────────────────────────────────────────

describe('4) backfillTrackingSessions', () => {
  it('无会话 active 外派行补建；已有会话 / 终态 / 非 out / 未派发行跳过', async () => {
    const backfillTarget = seedOutTask(); // 候选：out + 已派发 + 无会话
    const withSession = seedOutTask(); // 已有指向 → 跳过
    const sid = await ensureTrackingSession({ taskId: withSession.id, targetNodeId: WORKER_NODE }, makePorts());
    seedOutTask({ status: 'completed' }); // 终态 → 跳过
    seedOutTask({ role: 'in' }); // 承接行 → 跳过
    seedOutTask({ delegationId: null }); // 未派发（首派失败留待处理）→ 跳过

    const n = await backfillTrackingSessions(makePorts());

    expect(n).toBe(1);
    const created = getTask(backfillTarget.id)!.executionSessionId;
    expect(created).not.toBeNull();
    expect(created).not.toBe(sid);
    expect(getDb().prepare(`SELECT COUNT(*) AS n FROM sessions WHERE kind = 'task_execution'`).get()).toEqual({
      n: 2,
    });
  });
});

// ── 5) 服务端只读闸（终审 Finding #4 清偿）─────────────────────────────────

describe('5) 只读跟踪会话服务端闸（sendUserMessage）', () => {
  it('out 任务执行会话拒绝人话；消息零落库', async () => {
    insertSession({ workspaceId: 'ws1', title: '跟踪', kind: 'task_execution' });
    const sid = getDb().prepare(`SELECT id FROM sessions`).get() as { id: string };
    seedOutTask({ sessionId: sid.id });

    await expect(sendUserMessage({ sessionId: sid.id, body: '直接发消息' })).rejects.toThrow(
      '只读跟踪会话：操作经请求面板进行',
    );
    expect(
      getDb().prepare(`SELECT COUNT(*) AS n FROM messages WHERE session_id = ?`).get(sid.id),
    ).toEqual({ n: 0 });
  });

  it('任务完结 → 闸解除（与 SessionSummary readOnly 派生同源）；本地执行会话（非委派）不受影响', async () => {
    const done = insertSession({ workspaceId: 'ws1', title: '跟踪', kind: 'task_execution' });
    const task = seedOutTask({ sessionId: done.id, status: 'submitted' });
    updateTask(task.id, { status: 'completed', completedAt: Date.now() });

    const local = insertSession({ workspaceId: 'ws1', title: '本地', kind: 'chat' });
    seedOutTask({ sessionId: local.id, role: null, delegationId: null });

    // 两会话均无成员（members 空 → readOnly=true 是既有「全失效」语义，与跟踪闸
    // 无关）；此处锁「闸放行」——不抛错且消息落库
    await expect(sendUserMessage({ sessionId: done.id, body: '任务完成后可发言' })).resolves.toEqual({
      readOnly: true,
    });
    await expect(sendUserMessage({ sessionId: local.id, body: '普通会话照常' })).resolves.toEqual({
      readOnly: true,
    });
    expect(
      getDb()
        .prepare(`SELECT COUNT(*) AS n FROM messages WHERE session_id IN (?, ?)`)
        .get(done.id, local.id),
    ).toEqual({ n: 2 });
  });
});

// ── 6) retryDispatch 成功路径补建 ───────────────────────────────────────────

describe('6) retryDispatch × ensureTrackingSession 端口', () => {
  it('重派成功 → 端口补建跟踪会话（首派失败行此前无会话）；再次重派复用不重建', async () => {
    // 首派失败形态：pending + delegation_id 空（失败重派前先置 failed）
    const task = seedOutTask({ delegationId: null, status: 'failed' });
    const ensureSpy = vi.fn(async (input: { taskId: string; targetNodeId: string | null }) =>
      ensureTrackingSession(input, makePorts()),
    );

    const dispatch = async (): Promise<void> => {
      await retryDispatch(task.id, {
        getTask: (id) => getTask(id),
        workspaceNameOf: () => 'Test',
        resolveTarget: async () => WORKER_NODE,
        getTeamSnapshot: () => null,
        delegate: async () => ({ taskId: `dl-retry-${Date.now()}` }),
        ensureTrackingSession: ensureSpy,
        updateTask: (id, patch) => updateTask(id, patch),
        now: () => Date.now(),
      });
    };
    await dispatch();

    expect(ensureSpy).toHaveBeenCalledTimes(1);
    expect(ensureSpy).toHaveBeenCalledWith({ taskId: task.id, targetNodeId: WORKER_NODE });
    const sid = getTask(task.id)!.executionSessionId;
    expect(sid).not.toBeNull();
    expect(getTask(task.id)!.delegationRole).toBe('out');

    // 幂等锁：同任务再次触发（如重派后事件重放形态）→ 复用既有会话不重建
    updateTask(task.id, { status: 'failed', errorMessage: null, delegationId: null });
    await dispatch();
    expect(getTask(task.id)!.executionSessionId).toBe(sid);
    expect(getDb().prepare(`SELECT COUNT(*) AS n FROM sessions WHERE kind = 'task_execution'`).get()).toEqual({
      n: 1,
    });
  });
});


// ── 新建跟踪会话广播 listChanged（spec §12.1：派发后侧栏即时可见） ──────────

describe('新建跟踪会话 → broadcastSessionListChanged（K10 通道接线）', () => {
  it('新建路径广播一次；幂等复用路径不广播', async () => {
    const calls: number[] = [];
    const spy = vi.spyOn(await import('../../src/main/im/session-service'), 'broadcastSessionListChanged').mockImplementation(() => { calls.push(Date.now()); });
    const task = seedOutTask();
    const sid = await ensureTrackingSession({ taskId: task.id, targetNodeId: WORKER_NODE }, makePorts());
    expect(sid).toBeTruthy();
    expect(calls).toHaveLength(1);
    await ensureTrackingSession({ taskId: task.id, targetNodeId: WORKER_NODE }, makePorts());
    expect(calls).toHaveLength(1);
    spy.mockRestore();
  });
});

// ── 7) 远端会话绑定（远端会话 · 步 1 任务 6） ──────────────────────────────────

describe('7) ensureTrackingSession × 远端绑定行', () => {
  it('新建会话后绑定行存在：origin=delegation / nodeId=入参 / remoteSessionId=null / workspaceName / groupId', async () => {
    const nodeTask = seedOutTask(); // node 路由 groupId='g-1'，工作空间名 'Test'
    const sid = await ensureTrackingSession(
      { taskId: nodeTask.id, targetNodeId: WORKER_NODE },
      makePorts(),
    );
    expect(getRemoteBinding(sid!)).toMatchObject({
      origin: 'delegation',
      nodeId: WORKER_NODE,
      groupId: 'g-1',
      workspaceName: 'Test',
      remoteSessionId: null,
      gone: false,
    });

    // group 路由：groupId 取 routing 的组 id
    const groupTask = seedOutTask({ routing: { mode: 'group', groupId: 'g-2' } });
    const groupSid = await ensureTrackingSession(
      { taskId: groupTask.id, targetNodeId: WORKER_NODE },
      makePorts(),
    );
    expect(getRemoteBinding(groupSid!)?.groupId).toBe('g-2');

    // local 路由（非 group/node）：groupId 为空串
    const localTask = seedOutTask({ routing: { mode: 'local' } });
    const localSid = await ensureTrackingSession(
      { taskId: localTask.id, targetNodeId: null },
      makePorts(),
    );
    expect(getRemoteBinding(localSid!)).toMatchObject({ nodeId: null, groupId: '' });
  });

  it('幂等复用既有会话：不重复写，已有绑定行原样不动', async () => {
    const task = seedOutTask();
    const first = await ensureTrackingSession(
      { taskId: task.id, targetNodeId: WORKER_NODE },
      makePorts(),
    );
    const before = getRemoteBinding(first!);
    expect(before).not.toBeNull();

    const second = await ensureTrackingSession(
      { taskId: task.id, targetNodeId: 'node-other' },
      makePorts(),
    );
    expect(second).toBe(first);
    expect(getRemoteBinding(first!)).toEqual(before);
    expect(listRemoteBindings()).toHaveLength(1);
  });

  it('复用升级前建的既有会话（无绑定）→ 补写绑定行', async () => {
    const legacy = insertSession({ workspaceId: 'ws1', title: '旧跟踪', kind: 'task_execution' });
    const task = seedOutTask({ sessionId: legacy.id });

    const sid = await ensureTrackingSession(
      { taskId: task.id, targetNodeId: WORKER_NODE },
      makePorts(),
    );
    expect(sid).toBe(legacy.id);
    expect(getRemoteBinding(legacy.id)).toMatchObject({
      origin: 'delegation',
      nodeId: WORKER_NODE,
      groupId: 'g-1',
      workspaceName: 'Test',
      remoteSessionId: null,
    });
    await ensureTrackingSession({ taskId: task.id, targetNodeId: WORKER_NODE }, makePorts());
    expect(listRemoteBindings()).toHaveLength(1);
  });

  it('ensureRemoteBinding 返回是否写入：新建 true / 重复 false / 非 task_execution 或会话不存在 false', () => {
    const sid = insertSession({ workspaceId: 'ws1', title: '任务执行', kind: 'task_execution' }).id;
    const input = { sessionId: sid, nodeId: WORKER_NODE, groupId: 'g-1', workspaceName: 'Test' };
    expect(ensureRemoteBinding(input)).toBe(true);
    expect(ensureRemoteBinding(input)).toBe(false);
    expect(getRemoteBinding(sid)).not.toBeNull();

    const chat = insertSession({ workspaceId: 'ws1', title: '聊天', kind: 'chat' }).id;
    expect(ensureRemoteBinding({ ...input, sessionId: chat })).toBe(false);
    expect(getRemoteBinding(chat)).toBeNull();
    expect(ensureRemoteBinding({ ...input, sessionId: 'missing-session-id' })).toBe(false);
    expect(getRemoteBinding('missing-session-id')).toBeNull();
  });

  it('复用路径遇悬空的 execution_session_id → 照旧返回那个 id、不抛、没有绑定行', async () => {
    const task = seedOutTask();
    updateTask(task.id, { executionSessionId: 'dangling-session-id' });

    const sid = await ensureTrackingSession(
      { taskId: task.id, targetNodeId: WORKER_NODE },
      makePorts(),
    );
    expect(sid).toBe('dangling-session-id');
    expect(getRemoteBinding('dangling-session-id')).toBeNull();
    expect(listRemoteBindings()).toHaveLength(0);
  });

  it('复用路径遇 kind=chat 的 execution_session_id → 不写绑定（照旧返回该 id）', async () => {
    const chat = insertSession({ workspaceId: 'ws1', title: '聊天会话', kind: 'chat' });
    const task = seedOutTask({ sessionId: chat.id });

    const sid = await ensureTrackingSession(
      { taskId: task.id, targetNodeId: WORKER_NODE },
      makePorts(),
    );
    expect(sid).toBe(chat.id);
    expect(getRemoteBinding(chat.id)).toBeNull();
    expect(listRemoteBindings()).toHaveLength(0);
  });
});

describe('8) backfillRemoteBindings', () => {
  it('给升级前的终态 out 任务（已有执行会话、无绑定）补绑定；已有绑定的不重复', () => {
    // 升级前的终态 out 任务：已有执行会话、无绑定
    const doneTask = seedOutTask({ status: 'completed' });
    const doneSession = insertSession({
      workspaceId: 'ws1',
      title: '旧跟踪终态',
      kind: 'task_execution',
    });
    updateTask(doneTask.id, { executionSessionId: doneSession.id });

    // 已有绑定行的 out 任务：不重复、不改写
    const boundSession = insertSession({
      workspaceId: 'ws1',
      title: '已绑定',
      kind: 'task_execution',
    });
    insertRemoteBinding({
      sessionId: boundSession.id,
      origin: 'delegation',
      nodeId: 'node-keep',
      groupId: 'g-keep',
      workspaceName: 'Test',
    });
    seedOutTask({ sessionId: boundSession.id, status: 'pending' });

    // 无执行会话 / local 路由（outRowWorkerNodeId 为 null）/ 非 out 角色 → 跳过
    seedOutTask({ status: 'completed' });
    const localTask = seedOutTask({ status: 'completed', routing: { mode: 'local' } });
    const localSession = insertSession({
      workspaceId: 'ws1',
      title: '本地跟踪',
      kind: 'task_execution',
    });
    updateTask(localTask.id, { executionSessionId: localSession.id });
    const inTask = seedOutTask({ role: 'in', status: 'completed' });
    const inSession = insertSession({
      workspaceId: 'ws1',
      title: '承接会话',
      kind: 'task_execution',
    });
    updateTask(inTask.id, { executionSessionId: inSession.id });

    const n = backfillRemoteBindings();
    expect(n).toBe(1);
    expect(getRemoteBinding(doneSession.id)).toMatchObject({
      origin: 'delegation',
      nodeId: outRowWorkerNodeId(getTask(doneTask.id)!),
      groupId: 'g-1',
      workspaceName: 'Test',
      remoteSessionId: null,
    });
    expect(getRemoteBinding(doneSession.id)?.nodeId).toBe(WORKER_NODE);
    // 已有绑定不动
    expect(getRemoteBinding(boundSession.id)?.nodeId).toBe('node-keep');
    // 跳过的没写
    expect(getRemoteBinding(localSession.id)).toBeNull();
    expect(getRemoteBinding(inSession.id)).toBeNull();
    expect(listRemoteBindings()).toHaveLength(2);

    // 幂等：再跑不重复写
    expect(backfillRemoteBindings()).toBe(0);
  });

  it('悬空 execution_session_id 的 out 任务被 SQL 跳过（不抛、不记单任务失败 warn），合法那条照写，返回 1', () => {
    const danglingTask = seedOutTask({ status: 'completed' });
    updateTask(danglingTask.id, { executionSessionId: 'dangling-session-id' });

    const validTask = seedOutTask({ status: 'completed' });
    const validSession = insertSession({
      workspaceId: 'ws1',
      title: '合法跟踪',
      kind: 'task_execution',
    });
    updateTask(validTask.id, { executionSessionId: validSession.id });

    const warnSpy = vi.spyOn(logger, 'warn');
    try {
      const n = backfillRemoteBindings();
      expect(n).toBe(1);
      expect(getRemoteBinding(validSession.id)).toMatchObject({
        origin: 'delegation',
        nodeId: WORKER_NODE,
        groupId: 'g-1',
        workspaceName: 'Test',
      });
      expect(getRemoteBinding('dangling-session-id')).toBeNull();
      expect(
        warnSpy.mock.calls.some((c) => String(c[0]).includes('远端会话绑定回填单任务失败')),
      ).toBe(false);
      expect(
        warnSpy.mock.calls.some((c) => String(c[0]).includes('远端绑定未写入')),
      ).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('execution_session_id 指向 kind=chat 的 out 任务：回填不写绑定、返回 0', () => {
    const chat = insertSession({ workspaceId: 'ws1', title: '聊天会话', kind: 'chat' });
    const task = seedOutTask({ sessionId: chat.id, status: 'completed' });

    const n = backfillRemoteBindings();
    expect(n).toBe(0);
    expect(getRemoteBinding(chat.id)).toBeNull();
    expect(getRemoteBinding(task.executionSessionId!)).toBeNull();
    expect(listRemoteBindings()).toHaveLength(0);
  });

  it('initHub 装配：backfillRemoteBindings 调用存在且包在 try/catch 里', () => {
    const hubSrc = fs.readFileSync(
      path.join(__dirname, '../../src/main/hub/index.ts'),
      'utf-8',
    );
    const block = extractTryCatchAround(hubSrc, 'backfillRemoteBindings()');
    expect(block).not.toBe('');
    expect(block).toContain('backfillRemoteBindings()');
    expect(block).toContain("logger.warn('远端会话绑定回填失败");
  });
});
