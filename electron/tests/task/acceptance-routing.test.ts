// electron/tests/task/acceptance-routing.test.ts
//
// 派发链「交回即完成」回归锁（2026-11-29-dispatch-chain-off-task-board §5.2/D13，
// 取代 2026-11-22-dispatch-scheduling §5.4 的队长验收归属）：
//   ① origin=dispatch 链落定（submitRun 工具侧 / task_reply 统一落定两条入口）
//      → 任务行 completed + run accepted，全程无 acceptance 行、零【待验收】
//      系统行；task_reply 入口统一回执行落库
//   ② origin=user submitRun → 用户 acceptance 卡照建（既有行为零变化）
//   ③④⑤⑥ accept_task / reject_task 工具与机械闸：两段式对派发链不再可达
//      （交回即完成），工具面只剩人话拒绝与权限闸（工具删除归后续计划）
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

/** 组装 PM + 子 agent 双 mock runner 的真实 RouterService。
 *  P4 清场：acceptance sink 容器已整体删除（生产无此通道，测试无需卸载装配）。 */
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
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  __resetDispatchRegistryForTest();
});

describe('① dispatch 链落定（交回即完成，无验收面）', () => {
  it('origin=dispatch submitRun（工具侧入口）→ 任务 completed + run accepted + 无 acceptance 行 + 零【待验收】系统行', async () => {
    const CHAIN = 'T-acc-route';
    const { svc, pm } = mkRouter();
    await seedFirstDispatch(svc, CHAIN);
    expect(getActiveRun(CHAIN)?.status).toBe('running'); // 前置：run #1 已记账
    // P1 runtime：acceptance 通道整体退役（不再区分 open/closed 周期语境）。
    // 闭合锚点后提交（原「无周期语境的保留路径」）同样零行零唤醒。
    updateCycleAnchorStatus(sessChatId, 1, 'closed');

    await submitRun(CHAIN, {
      summary: '登录模块完成：JWT + 刷新令牌',
      files: ['src/auth/jwt.ts', 'src/auth/refresh.ts'],
    });

    // 交回即完成（D13）：提交与自动验收同事务——事件流/行快照看不到 submitted
    expect(getTask(CHAIN)?.status).toBe('completed');
    expect(getActiveRun(CHAIN)).toBeNull(); // accepted 是终态
    expect(listRuns(CHAIN).at(-1)?.status).toBe('accepted');
    // 队长不是 human——无 acceptance 用户卡
    expect(listByTask(CHAIN)).toHaveLength(0);

    // 通道退役：零【待验收】系统行、零 PM 唤醒（任何周期语境）
    await new Promise((r) => setTimeout(r, 120));
    expect(
      listMessagesBySession(sessChatId).some(
        (r) => r.sender === 'system' && r.taskId === CHAIN && r.body.includes('【待验收】'),
      ),
    ).toBe(false);
    expect(pm.executeTask).not.toHaveBeenCalled();
  });

  it('origin=dispatch 链经 task_reply 统一落定 → 任务行 completed + 统一回执行落库', async () => {
    const CHAIN = 'T-acc-reply';
    const { svc } = mkRouter();
    await seedFirstDispatch(svc, CHAIN);
    expect(getActiveRun(CHAIN)?.status).toBe('running'); // 前置：run #1 已记账

    // 统一落定入口：子 agent 交回（task_reply → 账本 settle → 落定函数）
    await svc.routeEvent(
      {
        getType: () => 'io.momo-studio.task_reply',
        getContent: () => ({
          task_id: CHAIN,
          status: 'completed',
          body: '登录模块完成：JWT + 刷新令牌',
        }),
        getSender: () => 'agent-inst-sub',
        getRoomId: () => sessChatId,
      },
      'owner',
      null,
    );

    // 交回即完成：任务行 completed、run accepted；无 acceptance 行
    expect(getTask(CHAIN)?.status).toBe('completed');
    expect(listRuns(CHAIN).at(-1)?.status).toBe('accepted');
    expect(listByTask(CHAIN)).toHaveLength(0);

    // 统一回执行落库（sender=system、挂链 taskId、正文带链 id 与交付原文）
    await new Promise((r) => setTimeout(r, 120));
    const receipt = listMessagesBySession(sessChatId).find(
      (r) => r.sender === 'system' && r.taskId === CHAIN && r.body.includes('【dispatch 回执自动送达】'),
    );
    expect(receipt, '链落定的统一回执行应落 messages').toBeDefined();
    expect(receipt!.body).toContain(CHAIN);
    expect(receipt!.body).toContain('登录模块完成');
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

describe('③④ 验收工具状态边界（两段式对派发链不再可达——交回即完成）', () => {
  const tools = new TaskTools();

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
    expect(getTask(CHAIN)!.status).toBe('completed'); // 交回即完成

    // 执行 agent 上下文：runtime-entry 组装 ctx 时携带正在执行的任务 id
    const subCtx: ToolContext = { ...leaderCtx(), taskId: CHAIN };
    await expect(tools.execute('accept_task', { taskId: CHAIN }, subCtx)).rejects.toThrow(
      /不得验收自己/,
    );
    await expect(
      tools.execute('reject_task', { taskId: CHAIN, reason: '不合格' }, subCtx),
    ).rejects.toThrow(/不得验收自己/);
    // 拒绝发生在服务调用前——状态不被触碰
    expect(getTask(CHAIN)!.status).toBe('completed');
  });

  it('闸① 不同任务不误伤：队长验收他人执行的链（ctx.taskId ≠ args.taskId）照常放行到服务层', async () => {
    const CHAIN = 'T-gate-other';
    const { svc } = await seedTwoChains(CHAIN, 'T-gate-other-exec');
    await submitRun(CHAIN, { summary: '另一条链交付' });
    // 队长正在执行 T-gate-other-exec（ctx.taskId），验收的是另一条链 T-gate-other
    // ——闸①放行（不抛「不得验收自己」）；链已交回即完成（run accepted 终态），
    // 服务层以状态人话拒绝——拒绝来自服务层即证明闸未误伤
    const ctx: ToolContext = { ...leaderCtx(), taskId: 'T-gate-other-exec' };
    await expect(tools.execute('accept_task', { taskId: CHAIN }, ctx)).rejects.toThrow(
      /无活动 run/,
    );
    void svc;
  });

  it('闸③ origin=dispatch 任务：非创建者成员（agentInstanceId≠队长）代验收被拒（accept/reject 同款）', async () => {
    const CHAIN = 'T-gate-noncreator';
    await seedTwoChains(CHAIN, 'T-gate-noncreator-exec');
    await submitRun(CHAIN, { summary: '非队长代验收目标' });
    expect(getTask(CHAIN)!.status).toBe('completed'); // 交回即完成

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
    expect(getTask(CHAIN)!.status).toBe('completed');
  });

  it('闸③ 队长本人（agentInstanceId=创建者）验收自己派发的链照常放行到服务层', async () => {
    const CHAIN = 'T-gate-creator';
    const { svc } = await seedTwoChains(CHAIN, 'T-gate-creator-exec');
    await submitRun(CHAIN, { summary: '队长本人验收' });
    // 闸③放行（不抛「验收权归队长」）；链已交回即完成（run accepted 终态），
    // 服务层以状态人话拒绝——拒绝来自服务层即证明闸未误伤
    await expect(
      tools.execute('accept_task', { taskId: CHAIN }, leaderCtx()),
    ).rejects.toThrow(/无活动 run/);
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
