// electron/tests/integration/lane-attribution.test.ts
//
// 泳道归属集成回归锁（spec 2026-11-22-dispatch-scheduling-linearization §6，
// P3 Task 3）——「生产端→推送→落库」一条线，T1/T2 单测不重复：
//
//   ① settle completed →【dispatch 回执自动送达】行带 taskId 落库（泳道归属）
//     + session:onLaneStatus 推出待验收 phase（submitRun 两段式：agent 只能
//     submit，waiting_leader 归队长）
//   ② needs_input 裁决 settle →【需裁决】里程碑行带 taskId + lane-status
//     phase='waiting_leader'（链不进 done + 任务 waiting_human）
//   ③ 短标题经真实 routeDispatch → ledgerInsertDispatch 落库：带 title 即短标题
//     （>20 字硬截——UI 展示上限）；缺省回退截断简报前 80 字
//
// 装配范式：真实 RouterService / dispatchRegistry / 账本投影 / lifecycle 写路径 +
// 真实 SQLite（race-regression 同款「真实生产链」口径）；差异点——mock runner
// （进程边界，dispatch-auto-delivery 同款）而非 fake child：本锁不涉 exit 竞态，
// 只锁回执投递与推送链，fake child 徒增 PM 回合噪音。推送断言走 webContents.send
// spy（可测缝——pushLaneStatus 的唯一出口）。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// extraction 最小 mock，防真实提取链跨模块读写测试库（race-regression 同款）
vi.mock('../../src/main/memory/extraction', () => ({
  scheduleExtraction: vi.fn(),
}));

// mock electron：pushSessionMessage / pushLaneStatus 的 BrowserWindow 出口。
// send spy 经 vi.hoisted 声明——session:message 与 session:onLaneStatus 双通道断言。
const { mockSend } = vi.hoisted(() => ({
  mockSend: vi.fn<(channel: string, payload?: unknown) => void>(),
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { listMessagesBySession, type MessageRow } from '../../src/main/storage/messages/repo';
import { getTask } from '../../src/main/storage/tasks/repo';
import { listRuns } from '../../src/main/storage/tasks/runs-repo';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import { RouterService } from '../../src/main/agent/router-service';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import type { AgentRunner } from '../../src/main/agent/agent-runner';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-lane-attribution-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/** beforeEach seed 的协作会话 id（insertSession 自生成 uuid，测试体经此引用） */
let sessId = '';

/** PM runner mock（busy 恒 false——回执落行即时；进程边界，executeTask 只数调用） */
function mkRunner(): { runner: AgentRunner; executeTask: ReturnType<typeof vi.fn> } {
  const executeTask = vi.fn(async (t: { streamSessionId: string }) => ({
    streamSessionId: t.streamSessionId,
  }));
  const runner = {
    executeTask,
    steer: vi.fn((): boolean => true),
    notifyTaskReply: vi.fn(async (): Promise<void> => undefined),
    get busy(): boolean {
      return false;
    },
  } as unknown as AgentRunner;
  return { runner, executeTask };
}

function setupDb(): void {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
  // B2 身份反查：inst-pm 走 '@pm:home'（dispatch 事件 sender），inst-sub 走
  // 'agent-sub'（task_reply 事件 sender）——resolveSender 按 agent_user_id 命中
  for (const [inst, userId] of [
    ['inst-pm', '@pm:home'],
    ['inst-sub', 'agent-sub'],
  ] as const) {
    db.prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
          default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
       VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
    ).run(inst, inst, inst);
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, 'ws', ?, ?)`,
    ).run(inst, inst, userId);
  }
  sessId = insertSession({ workspaceId: 'ws', title: '泳道归属回归', kind: 'chat' }).id;
}

/** 生产形态 dispatch 事件（PM 经工具调用派发——routeEvent 真实入口） */
function dispatchEvent(
  taskId: string,
  opts: { body: string; title?: string; followup?: boolean },
): Parameters<RouterService['routeEvent']>[0] {
  return {
    getType: () => 'io.momo-studio.dispatch',
    getContent: () => ({
      body: opts.body,
      task_id: taskId,
      dispatch_from: 'inst-pm',
      dispatch_to: 'inst-sub',
      sub_stream_session_id: `ss-${taskId}`,
      ...(opts.followup ? { followup_round: true } : {}),
      ...(opts.title !== undefined ? { title: opts.title } : {}),
    }),
    getSender: () => '@pm:home',
    getRoomId: () => sessId,
    getId: () => `$evt-dispatch-${taskId}-${Math.random()}:home`,
    getTs: () => Date.now(),
    isRedacted: () => false,
  } as unknown as Parameters<RouterService['routeEvent']>[0];
}

/** 子 agent task_reply 事件（runtime 回执——routeEvent 真实入口） */
function taskReplyEvent(
  taskId: string,
  status: 'completed' | 'needs_input',
  body: string,
): Parameters<RouterService['routeEvent']>[0] {
  return {
    getType: () => 'io.momo-studio.task_reply',
    getContent: () => ({ task_id: taskId, status, body }),
    getSender: () => 'agent-sub',
    getRoomId: () => sessId,
    getId: () => `$evt-reply-${taskId}-${Math.random()}:home`,
    getTs: () => Date.now(),
    isRedacted: () => false,
  } as unknown as Parameters<RouterService['routeEvent']>[0];
}

/** 会话内按关键字找 system 行（里程碑/回执行均 sender='system'） */
function findSystemRow(keyword: string): MessageRow | undefined {
  return listMessagesBySession(sessId).find(
    (m) => m.sender === 'system' && m.body.includes(keyword),
  );
}

/** 该任务收到的全部 lane-status 推送载荷（按发送序） */
function lanePayloads(
  taskId: string,
): Array<{ sessionId: string; taskId: string; phase: string }> {
  return mockSend.mock.calls
    .filter(
      (c) =>
        c[0] === 'session:onLaneStatus' &&
        (c[1] as { taskId?: string } | undefined)?.taskId === taskId,
    )
    .map((c) => c[1] as { sessionId: string; taskId: string; phase: string });
}

describe('泳道归属集成回归锁（spec §6，生产端→推送→落库）', () => {
  beforeEach(() => {
    mockSend.mockClear(); // mock 模块级单例跨用例共享——先清推送账本再开新用例
    setupDb();
    __setElectronApisForTest({
      BrowserWindow: {
        getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
      },
    });
    __resetDispatchRegistryForTest();
  });
  afterEach(() => {
    __setElectronApisForTest(null); // 还原真实探测（不泄漏到同进程其他测试文件）
    __resetDispatchRegistryForTest();
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('① settle completed：回执行带 taskId 落库（周期未开 → 只落行不投递）+ lane-status 推 terminal（交回即完成）', async () => {
    const pm = mkRunner();
    const sub = mkRunner();
    const svc = new RouterService({
      runners: new Map([
        ['inst-pm', pm.runner],
        ['inst-sub', sub.runner],
      ]),
    });
    // 生产建链：dispatch（followup 轮——终态回执落行入链历史）
    await svc.routeEvent(
      dispatchEvent('T-lane-done', {
        body: '开发登录重构，产出迁移与测试',
        title: '登录重构',
        followup: true,
      }),
      'owner',
      null,
    );
    // 建链投影：in_progress + run#1 + 首推 active（泳道随首条链消息就位）
    expect(getTask('T-lane-done')!.status).toBe('in_progress');
    expect(listRuns('T-lane-done')).toHaveLength(1);
    expect(lanePayloads('T-lane-done')).toHaveLength(1);
    expect(lanePayloads('T-lane-done')[0]!.phase).toBe('active');
    expect(lanePayloads('T-lane-done')[0]!.sessionId).toBe(sessId);

    // 子 agent 完成回执：settle → 落定直达 completed（交回即完成）→ lane-status
    // 推送 + persistChainReceipt（回执行落库 + 推送；周期未开 → 只落行不投递，
    // 设计 §6.4 出队第 1 步）
    await svc.routeEvent(
      taskReplyEvent('T-lane-done', 'completed', '登录重构完成：迁移 087 + 回归锁全绿'),
      'owner',
      null,
    );

    // 断言 1：交回即完成（2026-11-29 设计 §5.2）——任务行直达 completed
    expect(getTask('T-lane-done')!.status).toBe('completed');
    // 断言 2：回执行落库——sender='system' + taskId 归泳道 + 正文内嵌链 id 与交付
    const receipt = findSystemRow('回执自动送达');
    expect(receipt).toBeDefined();
    expect(receipt!.taskId).toBe('T-lane-done');
    expect(receipt!.body).toContain('T-lane-done');
    expect(receipt!.body).toContain('登录重构完成');
    // 断言 2b：不投递不叫起（周期未开 → 只落行不投递，设计 §6.4 出队第 1 步）
    expect(pm.executeTask).not.toHaveBeenCalled();
    expect(sub.executeTask).toHaveBeenCalledTimes(1); // 派发照常（仅首轮）
    // 断言 3：lane-status 终态推送 phase='terminal'（链 completed——交回即完成，
    // 2026-11-29 设计 §5.2；不再有 submitted → waiting_leader 的待验收相位。
    // 若 settle 后投影未同步落定，此处会读到 in_progress→active 而红）
    const phases = lanePayloads('T-lane-done').map((p) => p.phase);
    expect(phases[phases.length - 1]).toBe('terminal');
  });

  it('② needs_input 裁决 settle：【需裁决】里程碑行带 taskId（周期未开 → 只落行不投递）+ lane-status 推 waiting_leader', async () => {
    const pm = mkRunner();
    const sub = mkRunner();
    const svc = new RouterService({
      runners: new Map([
        ['inst-pm', pm.runner],
        ['inst-sub', sub.runner],
      ]),
    });
    await svc.routeEvent(
      dispatchEvent('T-lane-adj', { body: '处理 ENDPOINT 路径冲突', followup: true }),
      'owner',
      null,
    );
    expect(getTask('T-lane-adj')!.status).toBe('in_progress');

    // 子 agent 挂起请求裁决（P2 裁决协议载荷——runtime-entry 换装形态）
    const adjudicationBody = JSON.stringify({
      adjudication: {
        title: 'ENDPOINT 路径已被占用',
        prompt: '请选择处理方案',
        options: [
          { id: 'D', label: '方案 D：改用 v2 端点' },
          { id: 'E', label: '方案 E：协调对方让出' },
        ],
      },
    });
    await svc.routeEvent(
      taskReplyEvent('T-lane-adj', 'needs_input', adjudicationBody),
      'owner',
      null,
    );

    // 断言 1：任务 waiting_human（裁决分流——enterWaitingHuman，无用户卡）
    expect(getTask('T-lane-adj')!.status).toBe('waiting_human');
    // 断言 2：【需裁决】里程碑行落库带 taskId（泳道归属 + 顶层可见；周期未开
    // → 只落行不投递，设计 §6.4 出队第 1 步）
    const milestone = findSystemRow('需裁决');
    expect(milestone).toBeDefined();
    expect(milestone!.taskId).toBe('T-lane-adj');
    expect(milestone!.body).toContain('T-lane-adj');
    expect(milestone!.body).toContain('ENDPOINT 路径已被占用');
    expect(pm.executeTask).not.toHaveBeenCalled(); // 周期未开 → 只落行不投递，§6.4 出队第 1 步
    // 断言 3：链不进 done（等队长 dispatch_followup 复位——registry 需要输入态）
    const chain = dispatchRegistry.get('T-lane-adj');
    expect(chain?.status).toBe('in_flight');
    expect(chain?.outcome).toBe('needs_input');
    // 断言 4：lane-status phase='waiting_leader'（in_flight + needs_input + 裁决
    // 载荷 → 等队长拍板；而非 waiting_human——队长不是 human，P2 决议②）
    const phases = lanePayloads('T-lane-adj').map((p) => p.phase);
    expect(phases[phases.length - 1]).toBe('waiting_leader');
  });

  it('③ 短标题生产链落库：带 title 即短标题（>20 字硬截）；缺省回退截断简报前 80 字', async () => {
    const pm = mkRunner();
    const sub = mkRunner();
    const svc = new RouterService({
      runners: new Map([
        ['inst-pm', pm.runner],
        ['inst-sub', sub.runner],
      ]),
    });
    // 带 title（超 UI 展示上限 20 字——硬截）
    const longTitle = '这是一个超过二十字的泳道短标题用来锁定硬截断行为';
    await svc.routeEvent(
      dispatchEvent('T-lane-title-a', { body: '简报全文仍在 body，标题只是展示锚', title: longTitle }),
      'owner',
      null,
    );
    expect(getTask('T-lane-title-a')!.title).toBe(longTitle.slice(0, 20));
    // 简报全文不受标题影响（body 不塞标题）
    expect(findSystemRow('简报全文仍在 body')).toBeUndefined();

    // 缺省 title → 截断简报前 80 字
    const longBody = '乙'.repeat(120);
    await svc.routeEvent(dispatchEvent('T-lane-title-b', { body: longBody }), 'owner', null);
    expect(getTask('T-lane-title-b')!.title).toBe(longBody.slice(0, 80));
  });
});
