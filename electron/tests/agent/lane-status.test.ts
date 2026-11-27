// electron/tests/agent/lane-status.test.ts
//
// 泳道状态实时通道（P3 spec §6.3，取代 2026-11-04 的【进度分段】会话行）：
//   1. 心跳 piggyback 首推：payload 形状契约（sessionId/taskId/toolCalls/
//      fileChanges/phase/updatedAt）+ 不再产生【进度分段】消息行（语义退役）
//   2. 节流：每链 ≥5s 且值变化才发（5s 内值同不发、值变也不发；跨窗值变发）；
//      phase 翻转即时发（不受 5s 窗约束——泳道头部状态必须及时）
//   3. phase 推导矩阵：settle completed→waiting_leader（submitted 待验收）/
//      failed→terminal / needs_input 裁决→waiting_leader / 提问→waiting_human /
//      cancelChain→terminal
//   4. fire-safe：发送抛错 / 无窗口 → 主链路（routeEvent）不受影响
//
// fixture 保真度：真实 SQLite + 真实 RouterService / dispatchRegistry / 账本投影 /
// 审计写入链（insertToolCall）；mock 仅 runner（进程边界）与 electron 推送。
// （回执行带 taskId 落库的契约锁在 dispatch-auto-delivery.test.ts，此处不重复。）
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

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
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import { insertToolCall } from '../../src/main/audit/insert';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import {
  RouterService,
  LANE_STATUS_MIN_INTERVAL_MS,
} from '../../src/main/agent/router-service';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { ledgerInsertDispatch } from '../../src/main/agent/dispatch-task-ledger';
import type { AgentRunner } from '../../src/main/agent/agent-runner';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-lane-status-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let sessChatId = '';

/** 注册链的捷径（bg 形态 isFollowupRound=false——状态推送与投递无关） */
function registerChain(taskId: string): void {
  dispatchRegistry.register({
    taskId,
    pmAssignmentId: 'inst-pm',
    subAssignmentId: 'inst-sub',
    sessionId: sessChatId,
    isFollowupRound: false,
  });
}

/** 经真实 routeEvent 驱动一次 task_reply（applyRegistryReply 的真实入口） */
async function reply(
  svc: RouterService,
  taskId: string,
  status: 'in_progress' | 'completed' | 'failed' | 'needs_input',
  body: string,
): Promise<void> {
  await svc.routeEvent(
    {
      getType: () => 'io.momo-studio.task_reply',
      getContent: () => ({ task_id: taskId, status, body }),
      getSender: () => 'agent-inst-sub',
      getRoomId: () => sessChatId,
    },
    'owner',
    null,
  );
}

function mockRunner(): AgentRunner {
  return {
    executeTask: vi.fn(async (t: { streamSessionId: string }) => ({
      streamSessionId: t.streamSessionId,
    })),
    steer: vi.fn(),
    notifyTaskReply: vi.fn(async (_n: { body: string }): Promise<void> => undefined),
    get busy(): boolean {
      return false;
    },
  } as unknown as AgentRunner;
}

function seedAuditRows(taskId: string, n: number): void {
  for (let i = 0; i < n; i++) {
    insertToolCall({
      workspaceId: 'ws',
      agentBotUserId: 'agent-inst-sub',
      toolName: 'write_file',
      inputSummary: '',
      outputSummary: '',
      success: true,
      durationMs: 1,
      taskId,
    });
  }
}

function seedJournalRows(taskId: string, n: number): void {
  const db = getDb();
  const stmt = db.prepare(
    `INSERT INTO journal_entries (id, workspace_id, task_id, stream_session_id, tool_name, path, op, created_at)
     VALUES (?, 'ws', ?, 'ss-ls', 'write_file', ?, 'create', ?)`,
  );
  for (let i = 0; i < n; i++) {
    stmt.run(`je-${taskId}-${Date.now()}-${i}`, taskId, `src/f${i}.ts`, Date.now());
  }
}

/** 已发出的 lane-status 载荷序列 */
function laneStatusCalls(): Array<Record<string, unknown>> {
  return mockSend.mock.calls
    .filter((c) => c[0] === 'session:onLaneStatus')
    .map((c) => c[1] as Record<string, unknown>);
}

/** 落一条 dispatch 账本任务行（含 run #1——settle completed → submitRun 前置） */
function seedLedgerTask(taskId: string, body: string): void {
  ledgerInsertDispatch({
    taskId,
    body,
    pmAssignmentId: 'inst-pm',
    subAssignmentId: 'inst-sub',
    sessionId: sessChatId,
  });
}

beforeEach(() => {
  mockSend.mockClear();
  __setElectronApisForTest({
    BrowserWindow: {
      getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
    },
  });
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
  for (const [inst, uid] of [['inst-pm', 'agent-pm-01'], ['inst-sub', 'agent-inst-sub']] as const) {
    db.prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
          default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
       VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
    ).run(inst, inst, inst);
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, 'ws', ?, ?)`,
    ).run(inst, inst, uid);
  }
  const sess = insertSession({ workspaceId: 'ws', title: 'lane-status' });
  sessChatId = sess.id;
  __resetDispatchRegistryForTest();
});

afterEach(() => {
  __setElectronApisForTest(null);
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('lane-status：心跳 piggyback 首推 + 进度分段退役', () => {
  it('心跳推送 payload 形状（active + 双计数）；会话不再产生【进度分段】行', async () => {
    seedLedgerTask('T-act', '重构登录模块');
    registerChain('T-act');
    seedAuditRows('T-act', 3);
    seedJournalRows('T-act', 2);
    const runner = mockRunner();
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });

    await reply(svc, 'T-act', 'in_progress', '子任务运行中');

    const calls = laneStatusCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      sessionId: sessChatId,
      taskId: 'T-act',
      toolCalls: 3,
      fileChanges: 2,
      phase: 'active',
    });
    expect(typeof calls[0]?.['updatedAt']).toBe('number');

    // 进度分段语义退役：进度可见性不再走会话消息行
    expect(
      listMessagesBySession(sessChatId).some((r) => r.body.includes('【进度分段】')),
    ).toBe(false);
    // 心跳不唤醒 PM leader（lane-status 是纯可见性通道）
    expect(runner.executeTask).not.toHaveBeenCalled();
  });

  it('未注册链的心跳零推送（历史遗留 / 伪造 task_id）', async () => {
    const svc = new RouterService({ runners: new Map() });
    await reply(svc, 'T-ghost', 'in_progress', '幽灵心跳');
    expect(laneStatusCalls()).toHaveLength(0);
  });
});

describe('lane-status：节流（≥5s 且值变化；phase 翻转即时）', () => {
  it('5s 内值同不发；5s 内值变也不发；跨 5s 且值变发；随后值同再抑制', async () => {
    vi.useFakeTimers();
    try {
      let now = 1_700_000_000_000;
      vi.setSystemTime(now);
      seedLedgerTask('T-th', '登录模块重构');
      registerChain('T-th');
      const svc = new RouterService({ runners: new Map() });

      // t0：首推（active · 3 次调用）
      seedAuditRows('T-th', 3);
      await reply(svc, 'T-th', 'in_progress', '运行中');
      expect(laneStatusCalls()).toHaveLength(1);

      // t0+1s：值同 → 不发
      now += 1_000;
      vi.setSystemTime(now);
      await reply(svc, 'T-th', 'in_progress', '运行中');
      expect(laneStatusCalls()).toHaveLength(1);

      // t0+2s：值变（+1 工具调用）但 <5s → 仍不发
      now += 1_000;
      vi.setSystemTime(now);
      seedAuditRows('T-th', 1);
      await reply(svc, 'T-th', 'in_progress', '运行中');
      expect(laneStatusCalls()).toHaveLength(1);

      // t0+7s（距上次发射 ≥5s）：值变 → 发（累计计数 4）
      now += LANE_STATUS_MIN_INTERVAL_MS;
      vi.setSystemTime(now);
      await reply(svc, 'T-th', 'in_progress', '运行中');
      const calls = laneStatusCalls();
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({ taskId: 'T-th', toolCalls: 4, phase: 'active' });

      // t0+8s：值同 → 不发
      now += 1_000;
      vi.setSystemTime(now);
      await reply(svc, 'T-th', 'in_progress', '运行中');
      expect(laneStatusCalls()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('phase 翻转即时发：settle completed 距上次推送 <5s 也立刻发 waiting_leader', async () => {
    vi.useFakeTimers();
    try {
      let now = 1_700_000_000_000;
      vi.setSystemTime(now);
      seedLedgerTask('T-flip', '短任务');
      registerChain('T-flip');
      seedAuditRows('T-flip', 2);
      const svc = new RouterService({ runners: new Map([['inst-pm', mockRunner()]]) });

      await reply(svc, 'T-flip', 'in_progress', '运行中');
      expect(laneStatusCalls()).toHaveLength(1);

      // +1s（远小于节流窗）settle completed → submitted 待验收即时推送
      now += 1_000;
      vi.setSystemTime(now);
      await reply(svc, 'T-flip', 'completed', '交付完成');
      const calls = laneStatusCalls();
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        taskId: 'T-flip',
        toolCalls: 2,
        phase: 'waiting_leader',
      });
      expect(dispatchRegistry.get('T-flip')?.status).toBe('done');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('lane-status：phase 推导矩阵（registry + tasks 双源）', () => {
  it('settle failed → terminal', async () => {
    seedLedgerTask('T-fail', '失败任务');
    registerChain('T-fail');
    const svc = new RouterService({ runners: new Map([['inst-pm', mockRunner()]]) });
    await reply(svc, 'T-fail', 'failed', '子进程崩溃');
    const calls = laneStatusCalls();
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[calls.length - 1]).toMatchObject({ taskId: 'T-fail', phase: 'terminal' });
  });

  it('needs_input 带裁决载荷 → waiting_leader（等队长拍板）', async () => {
    seedLedgerTask('T-adj', '裁决任务');
    registerChain('T-adj');
    const svc = new RouterService({ runners: new Map([['inst-pm', mockRunner()]]) });
    const body = JSON.stringify({
      adjudication: {
        title: '接口选型',
        prompt: 'REST 还是 gRPC？',
        options: [{ id: 'rest', label: 'REST' }],
      },
    });
    await reply(svc, 'T-adj', 'needs_input', body);
    const calls = laneStatusCalls();
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[calls.length - 1]).toMatchObject({ taskId: 'T-adj', phase: 'waiting_leader' });
  });

  it('needs_input 无裁决载荷（存量格式）→ waiting_human（等用户答复）', async () => {
    seedLedgerTask('T-q', '提问任务');
    registerChain('T-q');
    const svc = new RouterService({ runners: new Map([['inst-pm', mockRunner()]]) });
    await reply(svc, 'T-q', 'needs_input', '请用户补充需求文档');
    const calls = laneStatusCalls();
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[calls.length - 1]).toMatchObject({ taskId: 'T-q', phase: 'waiting_human' });
  });

  it('cancelChain → terminal（取消终态即时推送）', async () => {
    seedLedgerTask('T-cc', '取消任务');
    registerChain('T-cc');
    seedAuditRows('T-cc', 1);
    // 占位主 agent runner（纯记录）：止损例外投递会叫起队长——空 Map 会走
    // AL-R17 的 error 留痕（绿用例噪声）；叫起路径不产生链级 lane-status 推送，
    // 本用例「恰 1 条 terminal 推送」的断言不受影响
    const svc = new RouterService({
      runners: new Map([['inst-pm', mockRunner()], ['inst-sub', mockRunner()]]),
    });
    const res = svc.cancelChain({ taskId: 'T-cc' });
    expect(res).toEqual({ status: 'cancelled' });
    const calls = laneStatusCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ taskId: 'T-cc', toolCalls: 1, phase: 'terminal' });
  });
});

describe('lane-status：fire-safe', () => {
  it('webContents.send 抛错 → routeEvent 正常返回（推送失败只 warn 不上抛）', async () => {
    const boom = vi.fn<(channel: string, payload?: unknown) => void>(() => {
      throw new Error('send boom');
    });
    __setElectronApisForTest({
      BrowserWindow: {
        getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: boom } }],
      },
    });
    seedLedgerTask('T-boom', '爆炸任务');
    registerChain('T-boom');
    seedAuditRows('T-boom', 1);
    const svc = new RouterService({ runners: new Map() });

    await expect(reply(svc, 'T-boom', 'in_progress', '运行中')).resolves.toBeUndefined();
    expect(boom).toHaveBeenCalledWith('session:onLaneStatus', expect.anything());
  });

  it('无可用窗口 → 静默跳过，主链路不受影响', async () => {
    __setElectronApisForTest({
      BrowserWindow: { getAllWindows: () => [] },
    });
    seedLedgerTask('T-nowin', '无窗任务');
    registerChain('T-nowin');
    seedAuditRows('T-nowin', 1);
    const svc = new RouterService({ runners: new Map() });

    await expect(reply(svc, 'T-nowin', 'in_progress', '运行中')).resolves.toBeUndefined();
  });
});
