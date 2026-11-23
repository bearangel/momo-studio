// electron/tests/task/acceptance-routing.test.ts
//
// P2 验收归属回归锁（spec 2026-11-22-dispatch-scheduling §5.4）：
// dispatch 任务的提交/验收归队长（PM），用户验收卡仅保留给 origin=user：
//   ① origin=dispatch submitRun → 不建用户 acceptance 卡（human_requests 零行）
//      + PM 收到【待验收】唤醒（insertMessage 系统行带 taskId + summary/files
//      摘要 + routeUserChat systemKickoff）——sink 绑定即 router-bootstrap
//      生产装配形状（setDispatchAcceptanceSink → deliverAcceptanceToPm）
//   ② origin=user submitRun → 用户 acceptance 卡照建（既有行为零变化）
//   ③ accept_task 工具 → run accepted + 任务 completed（两段式走通——走
//      lifecycle 既有验收服务，与 human.ipc acceptance answer 同一函数）
//   ④ reject_task(reason) 工具 → run rejected + 任务回 assigned + 放行
//      startRun(trigger='rework') 产出返工 run（既有 rework 机器）
//
// fixture 保真度（momo-test-rules）：真实 SQLite（tmp + AP_USER_DATA_DIR +
// runMigrations）+ 真实 RouterService / dispatchRegistry / lifecycle-runs 全链；
// mock 只落在 runner 进程边界（executeTask 结构子集）+ electron BrowserWindow
// （stream-relay 推送降级）——adjudication-routing.test.ts 同款模式。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import { getTask, insertTask, transitionTaskStatus } from '../../src/main/storage/tasks/repo';
import { getActiveRun, listRuns } from '../../src/main/storage/tasks/runs-repo';
import { listByTask } from '../../src/main/storage/tasks/human-requests-repo';
import {
  submitRun,
  setDispatchAcceptanceSink,
  startRun,
} from '../../src/main/task/lifecycle-runs';
import { __resetDispatchRegistryForTest } from '../../src/main/agent/dispatch-registry';
import { updateCycleAnchorStatus } from '../../src/main/agent/cycle-state';
import { DISPATCH_EVENT_TYPE } from '../../src/main/agent/dispatch';
import { RouterService, type InternalEvent } from '../../src/main/agent/router-service';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';
import { TaskTools } from '../../src/main/agent/tools/task-tools';
import type { ToolContext } from '../../src/main/agent/tools/types';

// === DB / 进程边界夹具（adjudication-routing.test.ts 同款） ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-acceptance-routing-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/** beforeEach seed 的会话 id（insertSession 自生成 uuid，测试体经此引用） */
let sessChatId = '';

function seedAgentInstance(instanceId: string): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
        default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
     VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
  ).run(instanceId, instanceId, instanceId);
  db.prepare(
    `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
     VALUES (?, 'ws', ?, ?)`,
  ).run(instanceId, instanceId, `agent-${instanceId}`);
}

/** 结构子集 mock runner：捕获 PM 唤醒派发 */
function mkMockRunner(): {
  runner: AgentRunner;
  executeTask: ReturnType<typeof vi.fn>;
} {
  const executeTask = vi.fn(async (t: TaskConfig): Promise<{ streamSessionId: string }> => ({
    streamSessionId: t.streamSessionId,
  }));
  const runner = { executeTask } as unknown as AgentRunner;
  return { runner, executeTask };
}

function mkEvent(type: string, content: Record<string, unknown>, sender: string): InternalEvent {
  return {
    getType: () => type,
    getContent: () => content,
    getSender: () => sender,
    getRoomId: () => sessChatId,
  };
}

/** 组装 PM + 子 agent 双 mock runner 的真实 RouterService，并按 router-bootstrap
 *  生产装配形状绑 dispatch-acceptance sink */
function mkRouter(): {
  svc: RouterService;
  pm: ReturnType<typeof mkMockRunner>;
} {
  const pm = mkMockRunner();
  const sub = mkMockRunner();
  const svc = new RouterService({
    runners: new Map([
      ['inst-pm', pm.runner],
      ['inst-sub', sub.runner],
    ]),
  });
  setDispatchAcceptanceSink((e) => {
    void svc.deliverAcceptanceToPm(e).catch(() => undefined);
  });
  return { svc, pm };
}

/** 经 routeEvent 走真实 routeDispatch 首轮派发（register + ledgerInsertDispatch + run #1） */
async function seedFirstDispatch(svc: RouterService, taskId: string): Promise<void> {
  await svc.routeEvent(
    mkEvent(
      DISPATCH_EVENT_TYPE,
      {
        body: '实现登录模块',
        task_id: taskId,
        dispatch_from: 'inst-pm',
        dispatch_to: 'inst-sub',
        sub_stream_session_id: 'ss-r1',
      },
      'agent-inst-pm',
    ),
    'owner',
    null,
    'inst-sub',
  );
}

/** origin=user 任务（生产同构落态：assigned → in_progress + startRun 记账） */
function seedUserTask(): string {
  const task = insertTask({
    workspaceId: 'ws',
    title: '看板任务',
    creatorUserId: '@o',
    executionSessionId: sessChatId,
    sourceSessionId: sessChatId,
  });
  transitionTaskStatus(task.id, 'assigned');
  transitionTaskStatus(task.id, 'in_progress');
  startRun(task.id, { trigger: 'initial', executionSessionId: sessChatId });
  return task.id;
}

/** 队长侧工具执行上下文（accept_task / reject_task 为队长工具——无任务上下文；
 * agentInstanceId 仿真 runtime-entry 注入形状——dispatch_from=inst-pm 即创建者） */
function leaderCtx(): ToolContext {
  return {
    wsFs: {} as ToolContext['wsFs'],
    workspaceId: 'ws',
    workspaceDir: '/tmp/ws',
    skillRegistry: {} as ToolContext['skillRegistry'],
    streamSessionId: 'ss-leader',
    roomId: sessChatId,
    sendStreamChunk: () => undefined,
    permissionConfig: { allowedTools: [], deniedTools: [] },
    creatorUserId: '@o',
    agentInstanceId: 'inst-pm',
  };
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
  for (const inst of ['inst-pm', 'inst-sub']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: 'acceptance' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub', false);
  sessChatId = sess.id;
  __resetDispatchRegistryForTest();
});

afterEach(() => {
  setDispatchAcceptanceSink(null); // 模块级 sink 复位（防跨文件泄漏）
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  __resetDispatchRegistryForTest();
});

describe('① dispatch 提交分流（不建用户卡 + PM 收到待验收）', () => {
  it('origin=dispatch submitRun → 无 acceptance 行 + PM 【待验收】系统行 + systemKickoff 唤醒', async () => {
    const CHAIN = 'T-acc-route';
    const { svc, pm } = mkRouter();
    await seedFirstDispatch(svc, CHAIN);
    expect(getActiveRun(CHAIN)?.status).toBe('running'); // 前置：run #1 已记账
    // C4 退役门语境修正：leader 首派落 open 锚点（C1 周期地基）→ 周期内提交
    // 经聚合轮（deliverAcceptanceToPm 跳过——退役锁在 cycle-delivery-retirement）。
    // 本用例锁「无周期语境」的保留路径：闭合锚点后再提交（生产形态：周期
    // 收口后的迟到提交 / 重启后补投）。
    updateCycleAnchorStatus(sessChatId, 1, 'closed');

    await submitRun(CHAIN, {
      summary: '登录模块完成：JWT + 刷新令牌',
      files: ['src/auth/jwt.ts', 'src/auth/refresh.ts'],
    });

    // run 状态机不变（submitted 照落）+ 任务投影 submitted（等待队长验收）
    expect(getActiveRun(CHAIN)?.status).toBe('submitted');
    expect(getTask(CHAIN)?.status).toBe('submitted');
    // 队长不是 human——不建用户 acceptance 卡
    expect(listByTask(CHAIN)).toHaveLength(0);

    // PM 收到【待验收】唤醒（systemKickoff 直投，steer 语义不触发）
    await vi.waitFor(() => expect(pm.executeTask).toHaveBeenCalledTimes(1));
    const wake = pm.executeTask.mock.calls[0]?.[0] as TaskConfig;
    expect(wake.body).toContain('【待验收】');
    expect(wake.body).toContain(CHAIN);
    expect(wake.body).toContain('登录模块完成：JWT + 刷新令牌');
    expect(wake.body).toContain('src/auth/jwt.ts');
    expect(wake.body).toContain('accept_task');
    expect(wake.body).toContain('reject_task');
    expect(wake.executionSessionId).toBe(sessChatId);

    // 会话落【待验收】系统行：sender='system' + taskId 归链
    const row = listMessagesBySession(sessChatId).find(
      (r) => r.sender === 'system' && r.taskId === CHAIN && r.body.includes('【待验收】'),
    );
    expect(row).toBeDefined();
  });

  it('sink 未装配（子进程外/装配前）→ 提交照落 submitted，不抛错（fire-safe）', async () => {
    const CHAIN = 'T-acc-nosink';
    const { svc } = mkRouter();
    setDispatchAcceptanceSink(null); // 模拟 sink 缺席（测试直调 / 装配前窗口）
    await seedFirstDispatch(svc, CHAIN);

    await expect(
      submitRun(CHAIN, { summary: '无 sink 提交' }),
    ).resolves.toBeUndefined();
    expect(getActiveRun(CHAIN)?.status).toBe('submitted');
  });
});

describe('② user 提交不变（用户验收卡保留）', () => {
  it('origin=user submitRun → acceptance 用户卡照建 + 无 PM 投递', async () => {
    const { pm } = mkRouter();
    const taskId = seedUserTask();

    await submitRun(taskId, { summary: '看板任务交付' });

    const reqs = listByTask(taskId);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]?.kind).toBe('acceptance');
    expect(reqs[0]?.status).toBe('pending');
    expect(getTask(taskId)?.status).toBe('submitted');
    await new Promise((r) => setTimeout(r, 20));
    expect(pm.executeTask).not.toHaveBeenCalled(); // PM 无投递语义
  });
});

describe('③④ 队长验收工具（两段式第二段）', () => {
  const tools = new TaskTools();

  it('accept_task → run accepted + 任务 completed（两段式走通）', async () => {
    const CHAIN = 'T-acc-accept';
    const { svc } = mkRouter();
    await seedFirstDispatch(svc, CHAIN);
    await submitRun(CHAIN, { summary: '首版交付' });
    expect(getTask(CHAIN)?.status).toBe('submitted'); // 前置：等待验收

    const out = JSON.parse(await tools.execute('accept_task', { taskId: CHAIN }, leaderCtx()));
    expect(out).toEqual({ ok: true, taskId: CHAIN, status: 'completed' });

    expect(getTask(CHAIN)?.status).toBe('completed');
    expect(getTask(CHAIN)?.completedAt).not.toBeNull();
    const runs = listRuns(CHAIN);
    expect(runs[runs.length - 1]?.status).toBe('accepted');
    // 终态后无悬挂验收请求
    expect(listByTask(CHAIN).filter((r) => r.status === 'pending')).toHaveLength(0);
  });

  it('reject_task(reason) → run rejected + 任务回 assigned + 放行产出 rework run', async () => {
    const CHAIN = 'T-acc-reject';
    const { svc } = mkRouter();
    await seedFirstDispatch(svc, CHAIN);
    await submitRun(CHAIN, { summary: '不合格交付' });

    const out = JSON.parse(
      await tools.execute(
        'reject_task',
        { taskId: CHAIN, reason: '缺少刷新令牌的过期处理' },
        leaderCtx(),
      ),
    );
    expect(out).toEqual({
      ok: true,
      taskId: CHAIN,
      status: 'assigned',
      rejectReason: '缺少刷新令牌的过期处理',
    });

    // 既有 rework 模型：run rejected（理由落账）+ 任务回 assigned 排队
    const runs = listRuns(CHAIN);
    expect(runs[runs.length - 1]?.status).toBe('rejected');
    expect(runs[runs.length - 1]?.rejectReason).toBe('缺少刷新令牌的过期处理');
    expect(getTask(CHAIN)?.status).toBe('assigned');
    // 放行（executor / followup 消费面）→ startRun(trigger='rework') 产出返工 run
    const rework = startRun(CHAIN, { trigger: 'rework', executionSessionId: sessChatId });
    expect(rework.runNo).toBe(2);
    expect(rework.trigger).toBe('rework');
    expect(rework.status).toBe('running');
  });

  it('验收边界人话拒绝：未提交的任务 / 空打回理由', async () => {
    const CHAIN = 'T-acc-edge';
    const { svc } = mkRouter();
    await seedFirstDispatch(svc, CHAIN); // run running，未提交

    await expect(
      tools.execute('accept_task', { taskId: CHAIN }, leaderCtx()),
    ).rejects.toThrow(/只有已提交待验收/);
    await expect(
      tools.execute('reject_task', { taskId: CHAIN, reason: '  ' }, leaderCtx()),
    ).rejects.toThrow(/打回必须填写理由|只有已提交待验收/);
  });
});

describe('⑤⑥ 验收工具机械闸（P2 Task 5④，评审 Important）', () => {
  const tools = new TaskTools();

  it('闸① 执行 agent 不得自验收：ctx.taskId === args.taskId → 人话拒绝（accept/reject 同款）', async () => {
    const CHAIN = 'T-gate-self';
    const { svc } = mkRouter();
    await seedFirstDispatch(svc, CHAIN);
    await submitRun(CHAIN, { summary: '子 agent 交付' });
    expect(getTask(CHAIN)!.status).toBe('submitted');

    // 执行 agent 上下文：runtime-entry 组装 ctx 时携带正在执行的任务 id
    const subCtx: ToolContext = { ...leaderCtx(), taskId: CHAIN };
    await expect(tools.execute('accept_task', { taskId: CHAIN }, subCtx)).rejects.toThrow(
      /不得验收自己/,
    );
    await expect(
      tools.execute('reject_task', { taskId: CHAIN, reason: '不合格' }, subCtx),
    ).rejects.toThrow(/不得验收自己/);
    // 拒绝发生在服务调用前——状态不被触碰
    expect(getTask(CHAIN)!.status).toBe('submitted');
  });

  it('闸① 不同任务不误伤：队长验收他人执行的链（ctx.taskId ≠ args.taskId）照常', async () => {
    const CHAIN = 'T-gate-other';
    const { svc } = await seedTwoChains(CHAIN, 'T-gate-other-exec');
    await submitRun(CHAIN, { summary: '另一条链交付' });
    // 队长正在执行 T-gate-other-exec（ctx.taskId），验收的是另一条链 T-gate-other
    const ctx: ToolContext = { ...leaderCtx(), taskId: 'T-gate-other-exec' };
    const out = JSON.parse(await tools.execute('accept_task', { taskId: CHAIN }, ctx));
    expect(out).toEqual({ ok: true, taskId: CHAIN, status: 'completed' });
    void svc;
  });

  it('闸③ origin=dispatch 任务：非创建者成员（agentInstanceId≠队长）代验收被拒（accept/reject 同款）', async () => {
    const CHAIN = 'T-gate-noncreator';
    await seedTwoChains(CHAIN, 'T-gate-noncreator-exec');
    await submitRun(CHAIN, { summary: '非队长代验收目标' });
    expect(getTask(CHAIN)!.status).toBe('submitted');

    // 非队长成员（inst-sub 视角）：正在执行另一任务（ctx.taskId≠目标，闸①放行），
    // 但 agentInstanceId ≠ 创建者（creatorUserId='agent:inst-pm'）→ 闸③拦截
    const bystanderCtx: ToolContext = {
      ...leaderCtx(),
      taskId: 'T-gate-noncreator-exec',
      agentInstanceId: 'inst-sub',
    };
    await expect(tools.execute('accept_task', { taskId: CHAIN }, bystanderCtx)).rejects.toThrow(
      /验收权归队长/,
    );
    await expect(
      tools.execute('reject_task', { taskId: CHAIN, reason: '成员越权打回' }, bystanderCtx),
    ).rejects.toThrow(/验收权归队长/);
    // 拒绝发生在服务调用前——状态不被触碰
    expect(getTask(CHAIN)!.status).toBe('submitted');
  });

  it('闸③ 队长本人（agentInstanceId=创建者）验收自己派发的链照常', async () => {
    const CHAIN = 'T-gate-creator';
    const { svc } = await seedTwoChains(CHAIN, 'T-gate-creator-exec');
    await submitRun(CHAIN, { summary: '队长本人验收' });
    const out = JSON.parse(await tools.execute('accept_task', { taskId: CHAIN }, leaderCtx()));
    expect(out).toEqual({ ok: true, taskId: CHAIN, status: 'completed' });
  });

  it('闸② origin=user 任务：验收权在用户的验收卡，agent 不得代答（accept/reject 同款）', async () => {
    const taskId = seedUserTask();
    await submitRun(taskId, { summary: '看板任务交付' }); // → submitted + 用户 acceptance 卡
    expect(getTask(taskId)!.status).toBe('submitted');

    await expect(tools.execute('accept_task', { taskId }, leaderCtx())).rejects.toThrow(
      /验收权在用户/,
    );
    await expect(
      tools.execute('reject_task', { taskId, reason: '代答打回' }, leaderCtx()),
    ).rejects.toThrow(/验收权在用户/);
    // 用户验收卡仍在等待用户本人
    const pending = listByTask(taskId).filter((r) => r.status === 'pending');
    expect(pending).toHaveLength(1);
    expect(getTask(taskId)!.status).toBe('submitted');
  });
});

/** 两条独立链（闸①「不同任务不误伤」用例的种子） */
async function seedTwoChains(
  taskIdA: string,
  taskIdB: string,
): Promise<{ svc: RouterService }> {
  const { svc } = mkRouter();
  await seedFirstDispatch(svc, taskIdA);
  await seedFirstDispatch(svc, taskIdB);
  return { svc };
}
