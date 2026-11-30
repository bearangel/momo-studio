// electron/tests/task/acceptance-routing.test.ts
//
// 派发链「交回即完成」回归锁（2026-11-29-dispatch-chain-off-task-board §5.2/D13，
// 取代 2026-11-22-dispatch-scheduling §5.4 的队长验收归属）：
//   ① origin=dispatch 链落定（submitRun 工具侧 / task_reply 统一落定两条入口）
//      → 任务行 completed + run accepted，全程无 acceptance 行、零【待验收】
//      系统行；task_reply 入口统一回执行落库
//   ② origin=user submitRun → 用户 acceptance 卡照建（既有行为零变化）
//   ③④⑤⑥（已删除）accept_task / reject_task 工具与机械闸的用例：两工具随派发链
//      摘出任务看板 P2（Task 4，迁移 090）整体删除——验收只存在于用户任务上，
//      由验收卡与 hub task.accept / task.reject 承接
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
