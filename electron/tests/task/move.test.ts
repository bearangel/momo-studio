// electron/tests/task/move.test.ts
//
// 看板重构 Task 5 回归锁:executeMove 语义表逐格断言(spec §3.2/§4)。
// 本文件锁的是「move 选了哪个动作」的映射 + 落点计算 + 换组校验;
// 动作本身的语义(start/resume/cancel 全链)由 Task 4 的 lifecycle.test.ts 锁——
// 两层各司其职(momo-test-rules)。
//
// mock 边界(controller 裁决):只 mock lifecycle 三函数
// (startTaskAndKickoff / resumePausedTask / cancelTask),send-message 不 mock
// (lifecycle 已被整体替换,其内部依赖不会加载);状态机 / repo / starter /
// executor / recurrence 全部真实运行。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

vi.mock('../../src/main/task/lifecycle', () => ({
  startTaskAndKickoff: vi.fn(),
  resumePausedTask: vi.fn(),
  cancelTask: vi.fn(),
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  insertTask,
  getTask,
  updateTask,
  transitionTaskStatus,
  listTasks,
  type TaskRow,
  type TaskStatus,
} from '../../src/main/storage/tasks/repo';
import { createGroup, archiveGroup } from '../../src/main/storage/task-groups/repo';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { executeMove } from '../../src/main/task/move';
import { startRun, submitRun } from '../../src/main/task/lifecycle-runs';
import { setTaskRelations } from '../../src/main/task/relations';
import {
  startTaskAndKickoff,
  resumePausedTask,
  cancelTask,
} from '../../src/main/task/lifecycle';

const startMock = vi.mocked(startTaskAndKickoff);
const resumeMock = vi.mocked(resumePausedTask);
const cancelMock = vi.mocked(cancelTask);

// mock 返回值:move 不读动作返回值(只 await),给最小成功形状即可
startMock.mockResolvedValue({ task: undefined as never, executionSessionId: '', createdNewRoom: false });
resumeMock.mockResolvedValue(undefined as never);
cancelMock.mockResolvedValue(undefined);

const WS = 'wsm';
const tmpRoot = path.join(os.tmpdir(), `ap-move-${Date.now()}-${Math.random().toString(36).slice(2)}`);

/** 直插任务(初始态 draft/pending/assigned 直接插即生产合法;派生态走 seedViaChain) */
const seed = (status: TaskStatus, extra: Partial<TaskRow> = {}) =>
  insertTask({ workspaceId: WS, title: 't', creatorUserId: 'owner', status, ...extra });

/**
 * 经生产合法链 seed 派生态(momo-test-rules 第 1 条:直插 status 不贴真实运行时)。
 * v2 状态机:assigned → in_progress(+会话) → submitted → completed 按需续走
 * (in_progress → completed 直达边已删,completed 必经 submitted 验收)。
 */
function seedViaChain(
  status: 'in_progress' | 'submitted' | 'paused' | 'completed',
  extra: Partial<TaskRow> = {},
): TaskRow {
  const t = seed('assigned', { assigneeAgentId: 'i-1', ...extra });
  transitionTaskStatus(t.id, 'in_progress', { executionSessionId: 'sess-1' });
  if (status === 'paused') transitionTaskStatus(t.id, 'paused');
  if (status === 'completed') {
    transitionTaskStatus(t.id, 'submitted', { submittedAt: Date.now() });
    transitionTaskStatus(t.id, 'completed', { completedAt: Date.now() });
  }
  return getTask(t.id)!;
}

beforeEach(() => {
  vi.clearAllMocks(); // 清调用记录,保留模块级 mockResolvedValue 基线
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
    .run(WS, 'Test', '/tmp', 'owner');
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('executeMove 语义表——同列(2026-09-30 排序退役:no-op/换泳道)', () => {
  it('同列同组 = no-op:返回当前行,updated_at 不动', async () => {
    const t = seed('draft');
    const before = getTask(t.id)!;
    await new Promise((r) => setTimeout(r, 2)); // 隔开时间戳粒度
    const returned = await executeMove(t.id, { column: 'backlog', groupId: null });
    expect(returned.updatedAt).toBe(before.updatedAt); // 未走 updateTask
    expect(getTask(t.id)?.status).toBe('draft');
  });

  it('in_progress 留在 active 列同组 = no-op,不触发任何动作', async () => {
    const t = seedViaChain('in_progress');
    await executeMove(t.id, { column: 'active', groupId: null });
    expect(getTask(t.id)?.status).toBe('in_progress'); // 原样保持
    expect(startMock).not.toHaveBeenCalled();
    expect(resumeMock).not.toHaveBeenCalled();
  });

  it('paused 同列同组拖动 = no-op(controller 修订:断点续跑无拖拽入口)', async () => {
    // 断点续跑是重副作用——只走卡片/抽屉的 task:resume 按钮
    const t = seedViaChain('paused');
    await executeMove(t.id, { column: 'active', groupId: null });
    expect(getTask(t.id)?.status).toBe('paused'); // 原样保持
    expect(resumeMock).not.toHaveBeenCalled();
    expect(startMock).not.toHaveBeenCalled();
  });

  it('同列跨泳道 → 仅 group_id 更新(状态不动,pinned_at 不受影响)', async () => {
    const g = createGroup({ workspaceId: WS, name: 'v1' });
    const t = seed('draft', { pinnedAt: 1000 });
    await executeMove(t.id, { column: 'backlog', groupId: g.id });
    expect(getTask(t.id)?.groupId).toBe(g.id);
    expect(getTask(t.id)?.status).toBe('draft');
    expect(getTask(t.id)?.pinnedAt).toBe(1000); // 顶置跨泳道保留
  });
});

describe('executeMove 语义表——跨列动作映射', () => {
  it('draft→assigned 列:有委派目标 → transition assigned;无目标 → 拒且零副作用', async () => {
    const ok = seed('draft', { assigneeAgentId: 'i-1' });
    await executeMove(ok.id, { column: 'assigned', groupId: null });
    expect(getTask(ok.id)?.status).toBe('assigned');

    const bare = seed('draft');
    await expect(executeMove(bare.id, { column: 'assigned', groupId: null })).rejects.toThrow('委派目标');
    expect(getTask(bare.id)?.status).toBe('draft');
    expect(getTask(bare.id)?.pinnedAt).toBeNull(); // Review Focus ①:不写半套
    expect(getTask(bare.id)?.groupId).toBeNull(); // 组/落点全部不写
  });

  it('pending→assigned:transition + 手动放行(状态落 assigned)', async () => {
    const t = seed('pending');
    await executeMove(t.id, { column: 'assigned', groupId: null });
    expect(getTask(t.id)?.status).toBe('assigned');
    expect(startMock).not.toHaveBeenCalled(); // 放行不等于启动
  });

  it('assigned→active:走 startTaskAndKickoff(Review Focus ②)', async () => {
    const t = seed('assigned', { assigneeAgentId: 'i-1' });
    await executeMove(t.id, { column: 'active', groupId: null });
    expect(startMock).toHaveBeenCalledWith(t.id);
    expect(resumeMock).not.toHaveBeenCalled();
  });

  it('session_queued→active:同样走 startTaskAndKickoff', async () => {
    const t = seed('assigned');
    transitionTaskStatus(t.id, 'session_queued');
    await executeMove(t.id, { column: 'active', groupId: null });
    expect(startMock).toHaveBeenCalledWith(t.id);
  });

  it('paused 跨列格不变:→assigned/done 拒;→closed 走 cancelTask', async () => {
    const p1 = seedViaChain('paused');
    await expect(executeMove(p1.id, { column: 'assigned', groupId: null })).rejects.toThrow();
    const p2 = seedViaChain('paused');
    await expect(executeMove(p2.id, { column: 'done', groupId: null })).rejects.toThrow();
    expect(getTask(p2.id)?.status).toBe('paused'); // 拒后原样
    const p3 = seedViaChain('paused');
    await executeMove(p3.id, { column: 'closed', groupId: null });
    expect(cancelMock).toHaveBeenCalledWith(p3.id);
    expect(resumeMock).not.toHaveBeenCalled();
  });

  it('in_progress→done:路由 submitRun+acceptTask(一步提交+验收,Task 10 已接线)', async () => {
    // v2 生命周期:完成必经验收——done 不再直转 completed,改走 lifecycle-runs;
    // 动作语义的细节锁在 lifecycle-runs-submit.test.ts / move-v2.test.ts,此处锁路由选择
    const ses = insertSession({ workspaceId: WS, title: '执行', kind: 'chat' });
    const t = seed('assigned', { assigneeAgentId: 'i-1', executionSessionId: ses.id });
    startRun(t.id, { trigger: 'initial', executionSessionId: ses.id });
    expect(getTask(t.id)?.status).toBe('in_progress');

    await executeMove(t.id, { column: 'done', groupId: null });

    const after = getTask(t.id)!;
    expect(after.status).toBe('completed'); // 提交+验收一步到位
    expect(after.completedAt).not.toBeNull();
  });

  it('in_progress→done 且带循环规则:验收通过后续期(children=1,落 assigned)', async () => {
    const ses = insertSession({ workspaceId: WS, title: '执行', kind: 'chat' });
    const t = seed('assigned', {
      assigneeAgentId: 'i-1',
      executionSessionId: ses.id,
      recurrenceRule: 'daily@09:00',
    });
    startRun(t.id, { trigger: 'initial', executionSessionId: ses.id });

    await executeMove(t.id, { column: 'done', groupId: null });

    expect(getTask(t.id)?.status).toBe('completed');
    const children = listTasks({ workspaceId: WS }).filter((r) => r.recurrenceParentId === t.id);
    expect(children).toHaveLength(1); // 验收通过才续期
    expect(children[0]!.status).toBe('assigned'); // 续期即入队
  });

  it('submitted→done 且带循环规则:验收通过同样续期', async () => {
    const ses = insertSession({ workspaceId: WS, title: '执行', kind: 'chat' });
    const t = seed('assigned', {
      assigneeAgentId: 'i-1',
      executionSessionId: ses.id,
      recurrenceRule: 'daily@09:00',
    });
    startRun(t.id, { trigger: 'initial', executionSessionId: ses.id });
    await submitRun(t.id, { summary: '' }); // 先到待验收列

    await executeMove(t.id, { column: 'done', groupId: null });

    expect(getTask(t.id)?.status).toBe('completed');
    const children = listTasks({ workspaceId: WS }).filter((r) => r.recurrenceParentId === t.id);
    expect(children).toHaveLength(1);
    expect(children[0]!.status).toBe('assigned');
  });

  it('in_progress→closed:走 cancelTask(确认框在 renderer,main 不再二次确认)', async () => {
    const t = seedViaChain('in_progress');
    await executeMove(t.id, { column: 'closed', groupId: null });
    expect(cancelMock).toHaveBeenCalledWith(t.id);
  });

  it('任意非终态→closed 一律走 cancelTask(抽验 draft 格)', async () => {
    const t = seed('draft');
    await executeMove(t.id, { column: 'closed', groupId: null });
    expect(cancelMock).toHaveBeenCalledWith(t.id);
  });
});

describe('executeMove 语义表——拒绝格(错误路径)', () => {
  it('任意→backlog 拒(待办只出不进)', async () => {
    const t = seedViaChain('in_progress');
    await expect(executeMove(t.id, { column: 'backlog', groupId: null })).rejects.toThrow('待办');
    expect(getTask(t.id)?.status).toBe('in_progress');
  });

  it('终态跨列一律拒(completed→active / failed→done / completed→closed)', async () => {
    const c = seedViaChain('completed');
    await expect(executeMove(c.id, { column: 'active', groupId: null })).rejects.toThrow();
    const f = seedViaChain('in_progress');
    updateTask(f.id, { status: 'failed', completedAt: Date.now() }); // 终态直写(终态只读,move 只读它)
    await expect(executeMove(f.id, { column: 'done', groupId: null })).rejects.toThrow();
    await expect(executeMove(c.id, { column: 'closed', groupId: null })).rejects.toThrow();
    // 拒绝后终态原样(零副作用)
    expect(getTask(c.id)?.status).toBe('completed');
    expect(getTask(f.id)?.status).toBe('failed');
  });

  it('任务不存在 → 抛错(预检)', async () => {
    await expect(executeMove('T-999', { column: 'backlog', groupId: null })).rejects.toThrow('不存在');
  });

  it('归档任务 → 拒(archivedAt 预检;即使同列纯排序也不放行)', async () => {
    const t = seedViaChain('completed'); // completed 属 done 列,同列 move 本是纯排序
    updateTask(t.id, { archivedAt: Date.now() }); // 归档终态卡
    await expect(executeMove(t.id, { column: 'done', groupId: null })).rejects.toThrow('任务已归档');
    expect(getTask(t.id)?.groupId).toBeNull(); // 零副作用:组不写
  });
});

describe('executeMove 换组校验', () => {
  it('目标组已归档 → 拒(归档)', async () => {
    const t = seed('draft');
    const archived = createGroup({ workspaceId: WS, name: 'old' });
    archiveGroup(archived.id);
    await expect(executeMove(t.id, { column: 'backlog', groupId: archived.id })).rejects.toThrow('归档');
    expect(getTask(t.id)?.groupId).toBeNull(); // 零副作用
  });

  it('目标组不存在 → 拒(不存在)', async () => {
    const t = seed('draft');
    await expect(executeMove(t.id, { column: 'backlog', groupId: 'G-999' })).rejects.toThrow('不存在');
  });

  it('目标组属其他 workspace → 拒(视同不存在)', async () => {
    getDb()
      .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
      .run('ws-other', 'Other', '/tmp', 'owner');
    const foreign = createGroup({ workspaceId: 'ws-other', name: '外域' });
    const t = seed('draft');
    await expect(executeMove(t.id, { column: 'backlog', groupId: foreign.id })).rejects.toThrow('不存在');
  });

  it('换列 + 非法组同时发生 → 组校验前置,语义动作零副作用', async () => {
    // 回归锁:校验全部先于写动作——不能「先 completed 再发现组不存在」
    const t = seedViaChain('in_progress');
    await expect(executeMove(t.id, { column: 'done', groupId: 'G-999' })).rejects.toThrow('不存在');
    const after = getTask(t.id)!;
    expect(after.status).toBe('in_progress');
    expect(after.completedAt).toBeNull();
    expect(after.pinnedAt).toBeNull();
  });
});

// ── M3.3 blocked 派发闸（spec §2.1：assigned/active 目标检查追加）──────────────
// 人话口径「存在未完成依赖」；同列 no-op 不受闸（未触状态迁移）。
describe('executeMove blocked 派发闸（M3.3）', () => {
  it('draft→assigned：有委派目标但存在未完成依赖 → 拒绝入队，状态不动', async () => {
    const dep = seed('draft');
    const t = seed('draft', { assigneeAgentId: 'i-1' });
    setTaskRelations({ taskId: t.id, dependsOn: [dep.id] });
    await expect(executeMove(t.id, { column: 'assigned', groupId: null })).rejects.toThrow(
      `任务存在未完成依赖（${dep.id}），依赖完成前不可入队`,
    );
    expect(getTask(t.id)!.status).toBe('draft'); // 拒绝零副作用
  });

  it('assigned→active：存在未完成依赖 → 拒绝启动且不触 startTaskAndKickoff', async () => {
    const dep = seed('draft');
    const t = seed('assigned', { assigneeAgentId: 'i-1' });
    setTaskRelations({ taskId: t.id, dependsOn: [dep.id] });
    await expect(executeMove(t.id, { column: 'active', groupId: null })).rejects.toThrow(
      `任务存在未完成依赖（${dep.id}），依赖完成前不可启动`,
    );
    expect(getTask(t.id)!.status).toBe('assigned');
    expect(startMock).not.toHaveBeenCalled();
  });

  it('依赖 completed → 入队/启动放行（闸门随派生消失）', async () => {
    const dep = seedViaChain('completed');
    const t = seed('assigned', { assigneeAgentId: 'i-1' });
    setTaskRelations({ taskId: t.id, dependsOn: [dep.id] });
    await expect(executeMove(t.id, { column: 'active', groupId: null })).resolves.toBeDefined();
    expect(startMock).toHaveBeenCalledTimes(1);
  });

  it('同列 no-op：blocked 任务同列跨组换泳道不受闸（无状态迁移）', async () => {
    const dep = seed('draft');
    const g = createGroup({ workspaceId: WS, name: 'g1' });
    const t = seed('draft', { groupId: g.id });
    setTaskRelations({ taskId: t.id, dependsOn: [dep.id] });
    const row = await executeMove(t.id, { column: 'backlog', groupId: null });
    expect(row.groupId).toBeNull();
    expect(row.status).toBe('draft');
  });
});

// ── 首次运行对齐（设计 R11）──────────────────────────────────────────────────
// 入队（拖进排队中）时带时间点规则且未填计划开始 → 第一次运行排在规则的下一个
// 时间点；显式计划开始时间、间隔族、旧编码（非 cron: 前缀原值）都不对齐；
// 拖进「进行中」是用户显式的「现在就跑」，计划时间不参与入队对齐（不被改写为
// 对齐值），启动时按 D1（2026-12-07 真机验收）被消费清零；打回
// （submitted→assigned）的返工照旧立刻跑，同样不对齐。
describe('首次运行对齐（设计 R11）', () => {
  const MONDAY_EVENING = new Date(2026, 11, 7, 19, 30).getTime();
  it('draft + cron 规则 + 无计划开始时间 → 入队时排到下一个时间点', async () => {
    vi.useFakeTimers(); vi.setSystemTime(MONDAY_EVENING);
    try {
      const t = seed('draft', { assigneeAgentId: 'i-1', recurrenceRule: 'cron:0 8-18/2 * * 1-5' });
      await executeMove(t.id, { column: 'assigned', groupId: null });
      expect(getTask(t.id)!.status).toBe('assigned');
      expect(getTask(t.id)!.scheduledAt).toBe(new Date(2026, 11, 8, 8, 0).getTime());
    } finally { vi.useRealTimers(); }
  });
  it('显式计划开始时间、间隔族、旧编码：都不对齐', async () => {
    const a = seed('draft', { assigneeAgentId: 'i-1', recurrenceRule: 'cron:0 9 * * *', scheduledAt: 123 });
    const b = seed('draft', { assigneeAgentId: 'i-1', recurrenceRule: 'every:30m' });
    const c = seed('draft', { assigneeAgentId: 'i-1', recurrenceRule: 'daily@09:00' });
    for (const t of [a, b, c]) await executeMove(t.id, { column: 'assigned', groupId: null });
    expect(getTask(a.id)!.scheduledAt).toBe(123);
    expect(getTask(b.id)!.scheduledAt).toBeNull();
    expect(getTask(c.id)!.scheduledAt).toBeNull();
  });
  // D1 真机流程（2026-12-07 验收）：前提是任务在入队时已经按规则对齐出未来的
  // scheduledAt（先经入队分支对齐）→ 拖进「进行中」→ 启动 mock 委托真实
  // startTask（move 的边界只替换 lifecycle 外壳，真机链路 move →
  // startTaskAndKickoff → startTask 才走到启动事务里的 scheduledAt 清零）→
  // 计划时间随启动被消费成 null。旧实现不清 scheduledAt：任务打回回 assigned 后
  // executor 按 scheduled_at 闸门（NULL 或已到点）放行，残留的未来时间把返工
  // 卡到对齐时刻——那条缺陷在这里红。
  it('拖进「进行中」立刻跑（真机流程）：入队对齐出的未来计划时间随启动清成 null', async () => {
    // 委派目标用会话（真实存在的行）：draft→assigned 要求三列之一；不带 assignee
    // 则真实 startTask 不会往 session_members 补成员（FK 到 workspace_agent_members，
    // 本文件的 mock 边界从未 seed 成员行）。本锁的目标是启动事务里的 scheduledAt
    // 清零，与目标列形态无关
    const ses = insertSession({ workspaceId: WS, title: '执行', kind: 'chat' });
    const seeded = seed('draft', { targetSessionId: ses.id, recurrenceRule: 'cron:0 8-18/2 * * 1-5' });
    vi.useFakeTimers(); vi.setSystemTime(MONDAY_EVENING);
    try {
      await executeMove(seeded.id, { column: 'assigned', groupId: null }); // 入队对齐
    } finally { vi.useRealTimers(); }
    const aligned = getTask(seeded.id)!;
    expect(aligned.scheduledAt).toBe(new Date(2026, 11, 8, 8, 0).getTime()); // 前提：已对齐出明早 08:00
    startMock.mockImplementationOnce(async (id: string) =>
      (await import('../../src/main/task/starter')).startTask(id),
    );
    await executeMove(seeded.id, { column: 'active', groupId: null });
    expect(startMock).toHaveBeenCalledTimes(1);
    expect(getTask(seeded.id)!.status).toBe('in_progress');
    expect(getTask(seeded.id)!.scheduledAt).toBeNull(); // 旧实现残留未来时间，在这里红
  });
  // 启动分支的「不对齐」此前锁不住：旧夹具带非空 scheduledAt，而 firstRunAt 对
  // 非空 scheduledAt 恒回 null——实现对不对都绿。补一条不带 scheduledAt 的：
  // 启动被触发，且计划开始时间仍是空（move 的启动分支没把首次运行对齐写进去）
  it('拖进「进行中」（无计划开始时间）：启动、且 scheduledAt 仍为 null（启动分支不对齐）', async () => {
    const t = seed('assigned', { assigneeAgentId: 'i-1', recurrenceRule: 'cron:0 9 * * *' });
    await executeMove(t.id, { column: 'active', groupId: null });
    expect(startMock).toHaveBeenCalledWith(t.id);
    expect(getTask(t.id)!.scheduledAt).toBeNull();
  });
  // 打回分支同样不对齐（走生产合法链造 submitted 态——直插派生态不贴真实运行时）：
  // 带理由移回排队中 → 落 assigned、scheduledAt 仍为 null，返工照旧立刻跑
  it('打回（submitted→assigned）：落 assigned、scheduledAt 仍为 null（打回分支不对齐）', async () => {
    const ses = insertSession({ workspaceId: WS, title: '执行', kind: 'chat' });
    const t = seed('assigned', { assigneeAgentId: 'i-1', executionSessionId: ses.id, recurrenceRule: 'cron:0 9 * * *' });
    startRun(t.id, { trigger: 'initial', executionSessionId: ses.id });
    await submitRun(t.id, { summary: '' });
    expect(getTask(t.id)!.status).toBe('submitted');
    await executeMove(t.id, { column: 'assigned', groupId: null }, { reason: '返工' });
    expect(getTask(t.id)!.status).toBe('assigned');
    expect(getTask(t.id)!.scheduledAt).toBeNull();
  });
  // D1 打回链（2026-12-07 真机验收缺陷的完整链）：入队对齐出未来计划时间 → 启动
  // （计划时间被清）→ 提交 → 带理由打回 → 任务回 assigned 且 scheduledAt 为
  // null——按 executor 拾起排队行的判据（peekNextAssigned 的放行条件）逐项断言
  // 这一行「现在就会被拾起」，返工不再被残留的未来计划时间卡住。
  it('打回链：入队对齐 → 启动清计划时间 → 提交 → 打回 → 回 assigned 且现在就会被 executor 拾起', async () => {
    // 委派目标用会话（同上：draft→assigned 要求三列之一；无 assignee 不触发补成员 FK）
    const ses = insertSession({ workspaceId: WS, title: '执行', kind: 'chat' });
    const seeded = seed('draft', { targetSessionId: ses.id, recurrenceRule: 'cron:0 9 * * *' });
    vi.useFakeTimers(); vi.setSystemTime(MONDAY_EVENING);
    try {
      await executeMove(seeded.id, { column: 'assigned', groupId: null }); // 入队对齐
    } finally { vi.useRealTimers(); }
    const aligned = getTask(seeded.id)!;
    expect(aligned.scheduledAt).toBe(new Date(2026, 11, 8, 9, 0).getTime()); // 前提：对齐出明早 09:00
    startMock.mockImplementationOnce(async (id: string) =>
      (await import('../../src/main/task/starter')).startTask(id),
    );
    await executeMove(seeded.id, { column: 'active', groupId: null }); // 启动
    expect(getTask(seeded.id)!.scheduledAt).toBeNull();
    await submitRun(seeded.id, { summary: '' }); // 提交验收
    expect(getTask(seeded.id)!.status).toBe('submitted');
    await executeMove(seeded.id, { column: 'assigned', groupId: null }, { reason: '返工' }); // 带理由打回
    const after = getTask(seeded.id)!;
    expect(after.status).toBe('assigned');
    expect(after.scheduledAt).toBeNull(); // 打回不重建计划时间（rejectTask 不动它；启动时已清）
    // 以下四条断言逐一照抄 executor 拾起排队行的放行条件（electron/src/main/task/executor.ts
    // 的 peekNextAssigned：函数未导出、不新开测试专用导出，故在此手抄）——status IN
    // (assigned, session_queued) + origin<>dispatch + delegation 闸门 +
    // scheduled_at IS NULL OR <= now + 无未完成依赖
    expect(after.origin).not.toBe('dispatch');
    expect(after.delegationRole).toBeNull();
    expect(after.blocked).toBe(false);
    expect(after.scheduledAt === null || after.scheduledAt <= Date.now()).toBe(true);
  });
});
