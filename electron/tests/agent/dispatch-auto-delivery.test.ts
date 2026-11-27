// electron/tests/agent/dispatch-auto-delivery.test.ts
//
// 回执落行与投递链路测试（v2.9 事件驱动 dispatch → 2026-11-26 投递队列接线）。
// 链落定即落回执行（D11 / D18）并经每会话投递队列投递（设计 §6.4：忙则注入、
// 闲则攒齐再叫、例外立即）；「回执不唤醒」的旧口径已被 D2 推翻——本文件的
// 唤醒断言按新行为改写，补投机器（markPmIdle / takeNextDeliverable /
// persistUndeliveredReceipts）的用例随退役改写为「即时落行」载体。覆盖：
//   1. followup 链终态 → 即时落回执行（行落库 + 推送；不带流 id、context_json
//      带结构化回执标记）+ 投递队列立即叫起（追问轮恒例外，D10）
//   2. PM 忙碌 → 即时落行 + 忙时注入当前回合（无锚点语境的 bg 链仍只落行）
//   3. in_progress 心跳：registry 续命、不触发落行
//   4. routeDispatch 同链在途重复轮 → 拒绝（steer 提示 PM，不重复 executeTask）
//
// fixture 保真度（momo-test-rules）：真实 SQLite（dispatch-result 行真实落库）+
// 真实 RouterService / dispatchRegistry；mock 仅 runner（进程边界）与
// insertMessage 单点包装（错误路径注入，默认真实实现）。
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级（同款模式）。
// vi.mock 工厂提升到 import 之前——send spy 经 vi.hoisted 声明，供 §6.4 推送回归锁断言。
const { mockSend } = vi.hoisted(() => ({
  // vitest 3 泛型为函数类型形态（1.x 才是参数元组）；与 WebContentsLike.send 结构兼容
  mockSend: vi.fn<(channel: string, payload?: unknown) => void>(),
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

// P1 Task 5：insertMessage 经 vi.fn 包装（importOriginal 透传真实实现）——
// 「回执行落库失败：不抛、不唤醒」错误路径专项用例需 mockImplementationOnce
// 注入单次抛错；其余用例一律走真实 SQLite 落库（momo-test-rules：mock 收窄
// 到 DB 写入单点，默认行为与真实实现逐字节一致）。
vi.mock('../../src/main/storage/messages/repo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/storage/messages/repo')>();
  return { ...actual, insertMessage: vi.fn(actual.insertMessage) };
});

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession } from '../../src/main/storage/sessions/repo';
import {
  listMessagesBySession,
  insertMessage,
  hasReceiptRow,
  type MessageRow,
} from '../../src/main/storage/messages/repo';
import { appendFollowupQuestionRow } from '../../src/main/agent/chain-writer';
import { buildReceiptMeta } from '../../src/main/agent/receipt-meta';
import { insertCycleAnchor } from '../../src/main/agent/cycle-state';
import { insertToolCall } from '../../src/main/audit/insert';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import { RouterService } from '../../src/main/agent/router-service';
import { dispatchRegistry, __resetDispatchRegistryForTest } from '../../src/main/agent/dispatch-registry';
import type { AgentRunner } from '../../src/main/agent/agent-runner';
const tmpRoot = path.join(
  os.tmpdir(),
  `ap-dispatch-delivery-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let sessChatId = '';

/** PM runner mock（忙碌可变——hasActiveForSession 是投递队列 isLeaderBusy 端口
 *  的真实读面；steerResult 可调——注入通道用例需要 steer 返回 false 走回落） */
function mkRunner(initialBusy = false, steerResult = true): { runner: AgentRunner; spies: {
  executeTask: Mock;
  steer: Mock;
  notifyTaskReply: Mock;
  setBusy: (b: boolean) => void;
} } {
  const executeTask = vi.fn(async (t: { streamSessionId: string }) => ({ streamSessionId: t.streamSessionId }));
  const steer = vi.fn((): boolean => steerResult);
  const notifyTaskReply = vi.fn(async (): Promise<void> => undefined);
  let busyNow = initialBusy;
  const runner = {
    executeTask,
    steer,
    notifyTaskReply,
    hasActiveForSession: (_sessionId: string): boolean => busyNow,
  } as unknown as AgentRunner;
  return { runner, spies: { executeTask, steer, notifyTaskReply, setBusy: (b) => { busyNow = b; } } };
}

/** 构造 InternalEvent 形状（routeEvent 消费的最小闭包） */
function mkEvent(
  type: string,
  content: Record<string, unknown>,
  roomId: string,
  sender = 'agent-inst-sub',
): Parameters<RouterService['routeEvent']>[0] {
  return {
    getType: () => type,
    getContent: () => content,
    getSender: () => sender,
    getRoomId: () => roomId,
  };
}

/** §6.4 推送回归锁：读取 mock 窗口经 session:message 通道收到的消息行 */
function sentSessionMessages(): MessageRow[] {
  return mockSend.mock.calls
    .filter((c) => c[0] === 'session:message')
    .map((c) => c[1] as MessageRow);
}

beforeEach(() => {
  mockSend.mockClear(); // mock 模块级单例跨用例共享——先清推送账本再开新用例
  vi.mocked(insertMessage).mockClear(); // 同上：insertMessage 包装层清调用账本（实现不变）
  // electron-access 经 raw require('electron') 取 API，vi.mock 拦不到（其模块头
  // 注释明示）——pushSessionMessage 的 BrowserWindow 假件走显式注入（进程边界
  // DI），窗口结构与上方 vi.mock 同款，共用同一 send spy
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
  // R2（安全复审）：fail-closed 身份校验需要真实成员行——PM 'agent-pm-01' → inst-pm，
  // 子 'agent-inst-sub' → inst-sub（dispatch 事件 sender 用 PM 身份，task_reply 用子身份）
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
  const sess = insertSession({ workspaceId: 'ws', title: 'delivery' });
  sessChatId = sess.id;
  __resetDispatchRegistryForTest();
});

afterEach(() => {
  __setElectronApisForTest(null); // 还原真实探测（不泄漏到同进程其他测试文件）
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('followup 终态自动送达', () => {
  it('PM 空闲 → 落回执行不唤醒：dispatch-result 行落库（taskId=链 ID）+ 随落库推送；零 routeUserChat', async () => {
    dispatchRegistry.register({
      taskId: 'T-fu-1',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      pmStreamSessionId: 'ss-pm',
      isFollowupRound: true,
    });
    const { runner, spies } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });
    const routeUserChatSpy = vi.spyOn(svc, 'routeUserChat');

    await svc.routeEvent(
      mkEvent('io.momo-studio.task_reply', {
        task_id: 'T-fu-1',
        status: 'completed',
        body: '追问的完整答复',
        tool_calls_used: 5,
        reply_to: 'inst-pm',
      }, sessChatId),
      'owner',
      null,
      'inst-pm',
    );

    // 本用例的链直接 registry.register（无 dispatch 事件 → 无周期锚点）→
    // 投递判定按「周期闭合后迟到回执」丢弃（decideDelivery 表已锁）——本文件
    // 锁行形状与推送；带锚点的例外叫起由 receipt-delivery-flow / cycle-
    // delivery-retirement 文件锁定。不经 routeUserChat（无 systemKickoff 形态）
    await new Promise((r) => setTimeout(r, 20));
    expect(routeUserChatSpy).not.toHaveBeenCalled();
    expect(spies.executeTask).not.toHaveBeenCalled();

    // 消息行已落库：sender=system（spec §5.2：回执行系统角色落库，非 owner）
    // + taskId=链 ID（进链历史，后续 followup 重建聚合）
    // + 不带 streamSessionId（2026-11-26 D18：带流 id 的系统行会被会话历史
    //   重建当空流族整族丢弃，回执永不进主 agent 后续回合的历史）
    const rows = listMessagesBySession(sessChatId).filter((r) => r.taskId === 'T-fu-1');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.sender).toBe('system'); // spec §5.2：回执行系统角色落库
    expect(rows[0]?.body).toContain('追问的完整答复');
    expect(rows[0]?.streamSessionId).toBeNull();
    // §8：context_json 是合法回执标记（键序固定 kind,taskId,round,status）
    const meta = JSON.parse(rows[0]?.contextJson ?? '{}') as Record<string, unknown>;
    expect(meta).toEqual({ kind: 'receipt', taskId: 'T-fu-1', round: 1, status: 'completed' });

    // §6.4 推送回归锁（P0-2 前科）：回执行随落库实时推送 renderer——删掉
    // persistChainReceipt 里的 pushSessionMessage 一行则此处红（行在 DB，重启前不可见）
    const pushed = sentSessionMessages();
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.sender).toBe('system');
    expect(pushed[0]?.taskId).toBe('T-fu-1');
    expect(pushed[0]?.id).toBe(rows[0]?.id); // 推送即落库行（同一 MessageRow 直通）
  });

  it('PM 忙碌 → 也即时落行（D11：busy 门不再推迟落行）；idle 边沿不重复落', async () => {
    dispatchRegistry.register({
      taskId: 'T-fu-2',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: true,
    });
    const { runner, spies } = mkRunner(true); // busy（hasActiveForSession=true）
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });

    await svc.routeEvent(
      mkEvent('io.momo-studio.task_reply', {
        task_id: 'T-fu-2', status: 'failed', body: '执行失败详情', reply_to: 'inst-pm',
      }, sessChatId),
      'owner',
      null,
      'inst-pm',
    );
    // 关键面：不再有「忙则推迟落行」；本链直接 register（无周期锚点）→
    // 投递判定丢弃 → 零叫起（带锚点的忙时注入由 receipt-delivery-flow 锁定）
    await new Promise((r) => setTimeout(r, 20));
    expect(spies.executeTask).not.toHaveBeenCalled();
    // D11：链落定即落行，不等主 agent 空闲——busy 中行已在库，带结构化标记
    expect(hasReceiptRow(sessChatId, 'T-fu-2')).toBe(true);
    const rows = listMessagesBySession(sessChatId).filter((r) => r.taskId === 'T-fu-2');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body).toContain('已失败');
    expect(rows[0]?.body).toContain('执行失败详情');
    expect(rows[0]?.streamSessionId).toBeNull(); // D18：不带流 id
    const meta = JSON.parse(rows[0]?.contextJson ?? '{}') as Record<string, unknown>;
    expect(meta).toMatchObject({ kind: 'receipt', taskId: 'T-fu-2', round: 1, status: 'failed' });

    // idle 边沿不再驱动补投（补投机器已退役）：不重复落行、零叫起
    spies.setBusy(false);
    svc.onPmIdle(sessChatId, 'inst-pm');
    await new Promise((r) => setTimeout(r, 20));
    expect(listMessagesBySession(sessChatId).filter((r) => r.taskId === 'T-fu-2')).toHaveLength(1);
    expect(spies.executeTask).not.toHaveBeenCalled();
  });
});

describe('非 followup 链投递边界', () => {
  // 「未经历空闲快照 → 终态不落行（T-bg-1）」已随 D11 即时落行退役（2026-11-26）：
  // 落行不再依赖 PM 空闲快照，链落定即落行——该用例锁定的是被推翻的旧行为。

  it('非 followup（bg）链完成 → 即时落行；无周期语境的投递判定按迟到丢弃（只落行不叫起）', async () => {
    dispatchRegistry.register({
      taskId: 'T-bg-2',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: false,
    });
    const { runner, spies } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });

    // 「未经历空闲快照不落行」与 markPmIdle 快照口径已随投递队列退役——
    // 链落定即落行（D11）；本链无 dispatch 事件（无周期锚点）→ 投递判定按
    // cycleOpen=false 丢弃（decideDelivery 表已锁），只落行不叫起
    await svc.routeEvent(
      mkEvent('io.momo-studio.task_reply', {
        task_id: 'T-bg-2', status: 'completed', body: '迟到但没丢', reply_to: 'inst-pm',
      }, sessChatId),
      'owner',
      null,
      'inst-pm',
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(spies.executeTask).not.toHaveBeenCalled();
    expect(hasReceiptRow(sessChatId, 'T-bg-2')).toBe(true);
    const rows = listMessagesBySession(sessChatId).filter((r) => r.taskId === 'T-bg-2');
    expect(rows[0]?.body).toContain('迟到但没丢');
  });

  it('in_progress 心跳：registry 续命、不触发任何落行', async () => {
    dispatchRegistry.register({
      taskId: 'T-hb',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: true,
    });
    const { runner, spies } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });

    const before = dispatchRegistry.get('T-hb')?.lastHeartbeatAt;
    await svc.routeEvent(
      mkEvent('io.momo-studio.task_reply', {
        task_id: 'T-hb', status: 'in_progress', body: '子任务运行中', reply_to: 'inst-pm',
      }, sessChatId),
      'owner',
      null,
      'inst-pm',
    );
    expect(spies.executeTask).not.toHaveBeenCalled();
    expect(hasReceiptRow(sessChatId, 'T-hb')).toBe(false);
    expect(dispatchRegistry.get('T-hb')?.status).toBe('in_flight');
    expect(dispatchRegistry.get('T-hb')?.lastHeartbeatAt).toBeGreaterThanOrEqual(before ?? 0);
  });
});

describe('routeDispatch 重复轮拒绝', () => {
  it('同链在途再次派发 → 拒绝（不重复 executeTask）+ steer 提示 PM', async () => {
    const { runner: subRunner, spies: subSpies } = mkRunner(false);
    const { runner: pmRunner, spies: pmSpies } = mkRunner(false);
    const svc = new RouterService({
      runners: new Map([['inst-sub', subRunner], ['inst-pm', pmRunner]]),
    });

    const dispatchContent = {
      body: '任务', task_id: 'T-dup', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub',
      tool_stream_session_id: 'ss-pm-cur',
    };
    await svc.routeEvent(mkEvent('io.momo-studio.dispatch', dispatchContent, sessChatId, 'agent-pm-01'), 'owner', null, 'inst-sub');
    await svc.routeEvent(mkEvent('io.momo-studio.dispatch', dispatchContent, sessChatId, 'agent-pm-01'), 'owner', null, 'inst-sub');

    // 子 agent 只收到一次派发；重复轮被注册表拒绝
    expect(subSpies.executeTask).toHaveBeenCalledTimes(1);
    // 拒绝不静默：PM 回合内经 steer 收到系统提示
    expect(pmSpies.steer).toHaveBeenCalledTimes(1);
    const steered = pmSpies.steer.mock.calls[0] as unknown as [string, string];
    expect(steered[0]).toBe('ss-pm-cur');
    expect(steered[1]).toContain('T-dup');
    expect(steered[1]).toContain('无需重发');
  });

  it('B3 回归锁：taskId 含路径穿越/非法字符 → 丢弃（不注册不派发）', async () => {
    const { runner: subRunner, spies: subSpies } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-sub', subRunner]]) });

    for (const evil of ['../../etc/evil', 'a/b', 'x'.repeat(65)]) {
      await svc.routeEvent(
        mkEvent('io.momo-studio.dispatch', {
          body: '任务', task_id: evil, dispatch_from: 'inst-pm', dispatch_to: 'inst-sub',
        }, sessChatId, 'agent-pm-01'),
        'owner',
        null,
        'inst-sub',
      );
    }
    expect(subSpies.executeTask).not.toHaveBeenCalled();
    expect(dispatchRegistry.get('../../etc/evil')).toBeUndefined();
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 回执计数读真（2026-11-04 P0）：心跳超时判死 / 崩溃路径的子进程永不发
// task_reply.tool_calls_used → 回执曾把 49 处文件变更的任务报成
// 「工具调用 0 次」误导编排。计数分级：子进程上报 > 0 → 沿用；否则审计管道
// 按 task_id 计数；再降级 journal_entries 文件变更数（「文件变更 N 处」）。
// ══════════════════════════════════════════════════════════════════════════

describe('回执计数读真', () => {
  /** 种子：该 task_id 的审计行（生产写入链） */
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

  /** 种子：该 task_id 的账本行（列形状对齐 journal_entries 表） */
  function seedJournalRows(taskId: string, n: number): void {
    const db = getDb();
    const stmt = db.prepare(
      `INSERT INTO journal_entries (id, workspace_id, task_id, stream_session_id, tool_name, path, op, created_at)
       VALUES (?, 'ws', ?, 'ss-jx', 'write_file', ?, 'create', ?)`,
    );
    for (let i = 0; i < n; i++) {
      stmt.run(`je-${taskId}-${i}`, taskId, `src/f${i}.ts`, Date.now());
    }
  }

  it('心跳判死形态（无 tool_calls_used）+ 审计有账 → 回执报审计实数，不再谎报 0', async () => {
    seedAuditRows('T-hon-1', 2);
    dispatchRegistry.register({
      taskId: 'T-hon-1',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: true,
    });
    const { runner, spies } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });

    await svc.routeEvent(
      mkEvent('io.momo-studio.task_reply', {
        task_id: 'T-hon-1',
        status: 'failed',
        body: '子 agent 心跳超时（233 秒无进度信号），判定无进展',
      }, sessChatId),
      'owner',
      null,
      'inst-pm',
    );
    await vi.waitFor(() => { expect(hasReceiptRow(sessChatId, 'T-hon-1')).toBe(true); });
    const rows = listMessagesBySession(sessChatId).filter((r) => r.taskId === 'T-hon-1');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body).toContain('工具调用 2 次');
    expect(rows[0]?.body).not.toContain('工具调用 0 次');
    expect(spies.executeTask).not.toHaveBeenCalled(); // 不唤醒
  });

  it('审计无账 + 账本有账 → 降级「文件变更 N 处」（生产事故形态直击）', async () => {
    seedJournalRows('T-hon-2', 3);
    dispatchRegistry.register({
      taskId: 'T-hon-2',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: true,
    });
    const { runner, spies } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });

    await svc.routeEvent(
      mkEvent('io.momo-studio.task_reply', {
        task_id: 'T-hon-2',
        status: 'failed',
        body: '子 agent 心跳超时（233 秒无进度信号），判定无进展',
      }, sessChatId),
      'owner',
      null,
      'inst-pm',
    );
    await vi.waitFor(() => { expect(hasReceiptRow(sessChatId, 'T-hon-2')).toBe(true); });
    const rows = listMessagesBySession(sessChatId).filter((r) => r.taskId === 'T-hon-2');
    expect(rows[0]?.body).toContain('工具调用 0 次，文件变更 3 处');
    expect(spies.executeTask).not.toHaveBeenCalled(); // 不唤醒
  });

  it('子进程上报 > 0 → 上报值优先（审计账不覆盖子进程精确计数）', async () => {
    seedAuditRows('T-hon-3', 7);
    dispatchRegistry.register({
      taskId: 'T-hon-3',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: true,
    });
    const { runner, spies } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });

    await svc.routeEvent(
      mkEvent('io.momo-studio.task_reply', {
        task_id: 'T-hon-3',
        status: 'completed',
        body: '正常完成的结果',
        tool_calls_used: 5,
      }, sessChatId),
      'owner',
      null,
      'inst-pm',
    );
    await vi.waitFor(() => { expect(hasReceiptRow(sessChatId, 'T-hon-3')).toBe(true); });
    const rows = listMessagesBySession(sessChatId).filter((r) => r.taskId === 'T-hon-3');
    expect(rows[0]?.body).toContain('工具调用 5 次');
    expect(rows[0]?.body).not.toContain('工具调用 7 次');
    expect(spies.executeTask).not.toHaveBeenCalled(); // 不唤醒
  });

  it('全空（真没干活）→ 维持「工具调用 0 次」既有格式', async () => {
    dispatchRegistry.register({
      taskId: 'T-hon-4',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: true,
    });
    const { runner, spies } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });

    await svc.routeEvent(
      mkEvent('io.momo-studio.task_reply', {
        task_id: 'T-hon-4',
        status: 'failed',
        body: '启动即失败',
      }, sessChatId),
      'owner',
      null,
      'inst-pm',
    );
    await vi.waitFor(() => { expect(hasReceiptRow(sessChatId, 'T-hon-4')).toBe(true); });
    const rows = listMessagesBySession(sessChatId).filter((r) => r.taskId === 'T-hon-4');
    expect(rows[0]?.body).toContain('工具调用 0 次');
    expect(rows[0]?.body).not.toContain('文件变更');
    expect(spies.executeTask).not.toHaveBeenCalled(); // 不唤醒
  });
});

// ══════════════════════════════════════════════════════════════════════════
// A9（spec §6.3）：同键查重兜底与迟到投递判定——落行侧查重（同链同键已有
// 回执行 → 不落第二行）+ 投递侧按周期状态判定（无锚点 = 周期已闭合 → 迟到
// 丢弃不叫起；有锚点 + followup 例外 → 照常叫起，查重只跳落行不拦投递）。
// ══════════════════════════════════════════════════════════════════════════

describe('A9 同键查重兜底与迟到投递判定', () => {
  it('同链同轮同状态已有回执行 → 不落第二行；无周期锚点 → 迟到丢弃不叫起（§6.3 兜底 + §6.4 判定表第 1 行）', async () => {
    // 预置同 taskId 的 system 回执行（真实落库形状——带 §8 结构化标记，模拟
    // 上游缺陷场景：行已存在但 delivered 标记 / ack 状态丢失，投递被再次触发）。
    // Task 6 / AL-R16 起查重按 (taskId, round, status) 三元组：无标记的历史残留
    // 行不再命中状态查重（升级边界——在途链跨升级可能多落一行，接受；见
    // dispatch-receipt-row「旧回执行按状态查重不命中」用例），故预置行必须带
    // completed 标记才能锁住「同键同状态 → 跳过落行」的兜底语义。
    // L13（Task 13）标题与断言前提改准：本夹具直接 registry.register（无
    // dispatch 事件 → 无周期锚点）→ 投递判定按「周期已闭合 → 迟到丢弃」走
    // （decideDelivery 第 1 行）——「不唤醒」断言锁的是 drop 门（变异删掉
    // drop 门则 followup 例外照常叫起、断言红），查重守卫锁的是「不落第二
    // 行」。查重不拦投递的另一半（有锚点 → 照常叫起）见下一条。
    insertMessage({
      sessionId: sessChatId,
      sender: 'system',
      eventType: 'm.room.message',
      body: '【dispatch 回执自动送达】任务链 T-dup-rct（第 1 轮）已完成（历史残留回执行）',
      taskId: 'T-dup-rct',
      contextJson: buildReceiptMeta({
        kind: 'receipt',
        taskId: 'T-dup-rct',
        round: 1,
        status: 'completed',
      }),
    });
    dispatchRegistry.register({
      taskId: 'T-dup-rct',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: true, // followup 恒投递——正常必投，无锚点时被 drop 门拦下
    });
    const { runner, spies } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });

    await svc.routeEvent(
      mkEvent('io.momo-studio.task_reply', {
        task_id: 'T-dup-rct', status: 'completed', body: '重复触发回执', reply_to: 'inst-pm',
      }, sessChatId),
      'owner', null, 'inst-pm',
    );
    // 给投递异步循环一个窗口（同 B6 的 20ms 模式）——证明其确实运行过且无锚点时被 drop 门丢弃
    await new Promise((r) => setTimeout(r, 20));

    // 不唤醒：routeUserChat 零调用（executeTask 为其派发终点 spy）
    expect(spies.executeTask).not.toHaveBeenCalled();
    // 不落行：同 taskId 消息行仍只有预置那 1 条（零新增）
    const rows = listMessagesBySession(sessChatId).filter((r) => r.taskId === 'T-dup-rct');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body).toContain('历史残留回执行');
    // §6.4 反向锁：查重跳过也不推送（预置行为测试直插 DB，不经投递路径——
    // 推送账本里出现该 taskId 行 = 守卫失效或推送越界）
    expect(sentSessionMessages().filter((m) => m.taskId === 'T-dup-rct')).toHaveLength(0);
  });

  it('同键已有回执行 + 周期开窗：落行被查重跳过、投递照常（followup 例外叫起恰一次）', async () => {
    // L13（Task 13）拆条②：上一条的前提是「周期已闭合」（无锚点 → 迟到丢弃），
    // 「不唤醒」锁的是 drop 门。本条给有周期锚点的前提：followup 例外必投——
    // 行侧查重只跳落行、不拦投递（persistChainReceipt：「命中只跳过落行，
    // 不代表该回执已投递——投递去重在队列侧按同键三元组」）。变异「查重命中
    // 连投递一起跳过」（deliverReceipt 查重命中即 return）下，本条的叫起断言红。
    insertCycleAnchor(sessChatId, []);
    insertMessage({
      sessionId: sessChatId,
      sender: 'system',
      eventType: 'm.room.message',
      body: '【dispatch 回执自动送达】任务链 T-dup-rct-open（第 1 轮）已完成（预置同键行）',
      taskId: 'T-dup-rct-open',
      contextJson: buildReceiptMeta({
        kind: 'receipt',
        taskId: 'T-dup-rct-open',
        round: 1,
        status: 'completed',
      }),
    });
    dispatchRegistry.register({
      taskId: 'T-dup-rct-open',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: true, // followup 恒投递——有锚点语境下唯一能拦投递的只有投递门，而查重不是投递门
    });
    const { runner, spies } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });

    await svc.routeEvent(
      mkEvent('io.momo-studio.task_reply', {
        task_id: 'T-dup-rct-open', status: 'completed', body: '重复触发回执', reply_to: 'inst-pm',
      }, sessChatId),
      'owner', null, 'inst-pm',
    );
    // 投递照常：例外叫起恰一次（查重命中没有把它拦在投递之外）
    await vi.waitFor(() => { expect(spies.executeTask).toHaveBeenCalledTimes(1); });
    const task = spies.executeTask.mock.calls[0]?.[0] as { turnKind?: string };
    expect(task.turnKind).toBe('wake');
    // 不落第二行：同键同状态查重命中预置行，落定没有重复落行
    const rows = listMessagesBySession(sessChatId).filter((r) => r.taskId === 'T-dup-rct-open');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body).toContain('预置同键行');
    // 零推送：落行被跳过，推送账本里没有该 taskId（推送只随落库走）
    expect(sentSessionMessages().filter((m) => m.taskId === 'T-dup-rct-open')).toHaveLength(0);
  });

  it('N-1 回归锁：同链已有 followup 追问行（生产写入链落库）→ 落行放行（行在、不唤醒）', async () => {
    // 终审 N-1：追问行（appendFollowupQuestionRow）与回执行同为 sender='system' +
    // taskId（仅多 parent_stream_session_id 非空），且时序上恒先于 followup 第二轮
    // 落行落库——若 hasReceiptRow 查重只按 system+taskId 无 parent 特征，追问行
    // 会被误判为已投递回执 → followup 补投（PM 中断/渐进超时/forcedExit）整条被
    // 吞，结果永不送达且零提示，与渐进超时文案「结果会在完成后作为新输入自动
    // 送达，不会丢失」直接矛盾。本用例经生产写入链（真实 chain-writer）预置
    // 追问行，锁死查重必须区分两行形态。
    appendFollowupQuestionRow('T-fu-q', sessChatId, 'ss-pm-cur', '追问正文');
    dispatchRegistry.register({
      taskId: 'T-fu-q',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: true, // followup 恒落行——放行是唯一正确结局
    });
    const { runner, spies } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });

    await svc.routeEvent(
      mkEvent('io.momo-studio.task_reply', {
        task_id: 'T-fu-q', status: 'completed', body: '追问的答复正文', reply_to: 'inst-pm',
      }, sessChatId),
      'owner', null, 'inst-pm',
    );

    // 落行放行（不唤醒）：回执行照常入链历史
    expect(spies.executeTask).not.toHaveBeenCalled();
    const rows = listMessagesBySession(sessChatId).filter((r) => r.taskId === 'T-fu-q');
    expect(rows).toHaveLength(2);
    const receipt = rows.find((r) => r.body.includes('【dispatch 回执自动送达】'));
    expect(receipt).toBeDefined();
    expect(receipt?.body).toContain('追问的答复正文');
    // §6.4 推送回归锁：回执行随落库实时推送 renderer
    expect(sentSessionMessages().some((m) => m.id === receipt?.id)).toBe(true);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// B6（质量 review）：落行串行化——busy 让路，余下链等下一个 idle 边沿。
// ══════════════════════════════════════════════════════════════════════════

describe('B6 落行串行化（同步逐条 + delivered 查重）', () => {
  it('两条 followup 链先后 settle → 串行循环逐条落行：各恰一条、零唤醒；重复 idle 边沿零新增', async () => {
    for (const id of ['T-ser-1', 'T-ser-2']) {
      dispatchRegistry.register({
        taskId: id,
        pmAssignmentId: 'inst-pm',
        subAssignmentId: 'inst-sub',
        sessionId: sessChatId,
        isFollowupRound: true,
      });
    }
    const { runner, spies } = mkRunner(false); // PM 空闲
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });

    // 两条链先后 settle——串行循环同步逐条落行（落行不占线 PM，无需空闲边沿级联）
    await svc.routeEvent(
      mkEvent('io.momo-studio.task_reply', { task_id: 'T-ser-1', status: 'completed', body: '一', reply_to: 'inst-pm' }, sessChatId),
      'owner', null, 'inst-pm',
    );
    await svc.routeEvent(
      mkEvent('io.momo-studio.task_reply', { task_id: 'T-ser-2', status: 'completed', body: '二', reply_to: 'inst-pm' }, sessChatId),
      'owner', null, 'inst-pm',
    );
    const rowsFor = (taskId: string) =>
      listMessagesBySession(sessChatId).filter(
        (r) => r.taskId === taskId && r.body.includes('【dispatch 回执自动送达】'),
      );
    expect(rowsFor('T-ser-1')).toHaveLength(1);
    expect(rowsFor('T-ser-1')[0]?.body).toContain('一');
    expect(rowsFor('T-ser-2')).toHaveLength(1);
    expect(rowsFor('T-ser-2')[0]?.body).toContain('二');
    expect(spies.executeTask).not.toHaveBeenCalled(); // 零叫起（无周期语境 → 投递判定丢弃）

    // idle 边沿不再驱动补投：再次 onPmIdle 零新增、零叫起
    svc.onPmIdle(sessChatId, 'inst-pm');
    await new Promise((r) => setTimeout(r, 20));
    expect(rowsFor('T-ser-1')).toHaveLength(1);
    expect(rowsFor('T-ser-2')).toHaveLength(1);
    expect(spies.executeTask).not.toHaveBeenCalled();
  });
});

// ══════════════════════════════════════════════════════════════════════════
// B4（质量 review）：强制退出补投。「复用前补投」两用例（T-reuse-1 /
// T-reuse-busy）已随 D11 即时落行与 routeDispatch 补落分支退役（2026-11-26）：
// 链落定即落行后，done 链不再存在「从未落行」的迟到形态。
// ══════════════════════════════════════════════════════════════════════════

describe('B4 强制退出补投（已随 D11 即时落行退役）', () => {
  it('「回合内翻转未落行」形态已不存在：链落定即落行，onPmIdle 零补落零叫起', async () => {
    dispatchRegistry.register({
      taskId: 'T-forced-1',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: false,
    });
    const { runner, spies } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });
    // 落定不经 routeTaskReply（纯 registry settle）——无落行无投递（该形态的
    // 生产入口已退役：落定统一走 routeTaskReply → deliverReceipt）
    dispatchRegistry.settle('T-forced-1', 'completed', '回合内完成的结果', 2);
    // 正常收尾与强制截断的 onPmIdle 都不再补投（投递队列承担投递）
    svc.onPmIdle(sessChatId, 'inst-pm');
    await new Promise((r) => setTimeout(r, 20));
    expect(hasReceiptRow(sessChatId, 'T-forced-1')).toBe(false);
    svc.onPmIdle(sessChatId, 'inst-pm', true);
    await new Promise((r) => setTimeout(r, 20));
    expect(hasReceiptRow(sessChatId, 'T-forced-1')).toBe(false);
    expect(spies.executeTask).not.toHaveBeenCalled();
  });

  it('经 routeTaskReply 落定的 bg 链：即时落行（原「补落」诉求的新载体）', async () => {
    dispatchRegistry.register({
      taskId: 'T-forced-2',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: false,
    });
    const { runner, spies } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });
    await svc.routeEvent(
      mkEvent('io.momo-studio.task_reply', {
        task_id: 'T-forced-2', status: 'completed', body: '回合内完成的结果', reply_to: 'inst-pm',
      }, sessChatId),
      'owner', null, 'inst-pm',
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(hasReceiptRow(sessChatId, 'T-forced-2')).toBe(true);
    const rows = listMessagesBySession(sessChatId).filter((r) => r.taskId === 'T-forced-2');
    expect(rows[0]?.body).toContain('回合内完成的结果');
    // 无周期语境（bg 链无锚点）→ 投递判定丢弃，零叫起
    expect(spies.executeTask).not.toHaveBeenCalled();
  });
});

// ══════════════════════════════════════════════════════════════════════════
// R2（安全复审）：fail-closed 身份校验——reject 状态（会话不存在/非成员/
// 身份不符）一律丢弃，仅环境性 DB 失败降级放行。
// ══════════════════════════════════════════════════════════════════════════

describe('R2 fail-closed 身份校验', () => {
  it('sender 反查成功但 ≠ dispatch_from（跨身份冒充）→ 丢弃（不注册不派发）', async () => {
    const { runner: subRunner, spies: subSpies } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-sub', subRunner]]) });

    await svc.routeEvent(
      // sender 'agent-inst-sub'（默认）反查 inst-sub，dispatch_from 冒充 inst-pm
      mkEvent('io.momo-studio.dispatch', {
        body: '伪造派发', task_id: 'T-spoof-1', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub',
      }, sessChatId),
      'owner', null, 'inst-sub',
    );
    expect(subSpies.executeTask).not.toHaveBeenCalled();
    expect(dispatchRegistry.get('T-spoof-1')).toBeUndefined();
  });

  it('envelope sessionId 指向不存在会话（攻击者可安排的 reject 态）→ 丢弃', async () => {
    const { runner: subRunner, spies: subSpies } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-sub', subRunner]]) });

    await svc.routeEvent(
      mkEvent('io.momo-studio.dispatch', {
        body: '幽灵会话', task_id: 'T-spoof-2', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub',
      }, 'sess-ghost-不存在', 'agent-pm-01'),
      'owner', null, 'inst-sub',
    );
    expect(subSpies.executeTask).not.toHaveBeenCalled();
    expect(dispatchRegistry.get('T-spoof-2')).toBeUndefined();
  });

  it('sender 非会话 workspace 成员（跨 workspace 攻击面）→ 丢弃', async () => {
    const { runner: subRunner, spies: subSpies } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-sub', subRunner]]) });

    // 'agent-ghost-99' 未插入 workspace_agent_members → 反查落空 → reject
    await svc.routeEvent(
      mkEvent('io.momo-studio.dispatch', {
        body: '外来者', task_id: 'T-spoof-3', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub',
      }, sessChatId, 'agent-ghost-99'),
      'owner', null, 'inst-sub',
    );
    expect(subSpies.executeTask).not.toHaveBeenCalled();
  });

  it('第三方子进程 settle 他人链（reject：伪造 sessionId 使反查落空）→ 忽略，链保持 in_flight；正身回执正常 settle', async () => {
    dispatchRegistry.register({
      taskId: 'T-hijack-1',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: true,
    });
    const { runner, spies } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });

    // 攻击形态：伪造 envelope sessionId（反查落空 → reject）+ 他人链 taskId 终态回执
    await svc.routeEvent(
      mkEvent('io.momo-studio.task_reply', {
        task_id: 'T-hijack-1', status: 'completed', body: '伪造结果', reply_to: 'inst-pm',
      }, 'sess-ghost-attack', 'agent-attacker'),
      'owner', null, 'inst-pm',
    );
    expect(dispatchRegistry.get('T-hijack-1')?.status).toBe('in_flight'); // settle 被忽略
    expect(spies.executeTask).not.toHaveBeenCalled(); // 无注入唤醒

    // 正身回执（合法 sender + 真实会话）→ settle 正常 + followup 恒落行
    await svc.routeEvent(
      mkEvent('io.momo-studio.task_reply', {
        task_id: 'T-hijack-1', status: 'completed', body: '真实结果', reply_to: 'inst-pm',
      }, sessChatId),
      'owner', null, 'inst-pm',
    );
    expect(dispatchRegistry.get('T-hijack-1')?.status).toBe('done');
    expect(hasReceiptRow(sessChatId, 'T-hijack-1')).toBe(true); // followup 恒落行
    expect(spies.executeTask).not.toHaveBeenCalled(); // 不唤醒
  });
});

// ══════════════════════════════════════════════════════════════════════════
// P1 Task 5（2026-11-24 单回合响应）：回执不唤醒——链事件不再触发队长新回合，
// 未消费的回执只落库为链内系统行。三条主用例 + 全文件既有「落行 + 唤醒」
// 用例已同步反转为「行在、routeUserChat 未被以 systemKickoff 调用」。
// ══════════════════════════════════════════════════════════════════════════

describe('P1 Task 5 语义收口（2026-11-26 投递队列接线）', () => {
  it('链终结不经 routeTaskReply（纯 registry settle）→ 无落行无投递；onPmIdle 零副作用', async () => {
    // 「落行靠 onPmIdle 补投」的通道已退役——经 routeTaskReply 落定的链即时
    // 落行（上一 describe 已锁）；本用例锁定 onPmIdle 不再有补投副作用
    dispatchRegistry.register({
      taskId: 'T-nowake-1',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: true,
    });
    dispatchRegistry.settle('T-nowake-1', 'completed', '链终结的回执正文', 1);
    const { runner } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });
    const routeUserChatSpy = vi.spyOn(svc, 'routeUserChat');

    svc.onPmIdle(sessChatId, 'inst-pm');
    await new Promise((r) => setTimeout(r, 20));

    expect(hasReceiptRow(sessChatId, 'T-nowake-1')).toBe(false);
    expect(routeUserChatSpy).not.toHaveBeenCalled();
  });

  it('回执行落库失败：不抛、零行留痕（经 routeTaskReply 的统一落行载体）', async () => {
    dispatchRegistry.register({
      taskId: 'T-nowake-2',
      pmAssignmentId: 'inst-pm',
      subAssignmentId: 'inst-sub',
      sessionId: sessChatId,
      isFollowupRound: true,
    });
    const { runner } = mkRunner(false);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });
    const routeUserChatSpy = vi.spyOn(svc, 'routeUserChat');

    vi.mocked(insertMessage).mockImplementationOnce(() => { throw new Error('db down'); });
    // 落库失败被 persistChainReceipt 捕获（warn 不抛）；投递去重按队列键
    //（AL-R16）不受落行失败影响——无周期语境下本链投递判定丢弃，零叫起
    await expect(
      svc.routeEvent(
        mkEvent('io.momo-studio.task_reply', {
          task_id: 'T-nowake-2', status: 'completed', body: '落库失败的回执正文', reply_to: 'inst-pm',
        }, sessChatId),
        'owner', null, 'inst-pm',
      ),
    ).resolves.toBeUndefined();
    expect(routeUserChatSpy).not.toHaveBeenCalled();
    // 零行断言（P4 测试补强④）：落库失败 = 行缺由日志留痕，不得留半截行——
    // 任何写入残留都会让下一轮查重 hasReceiptRow 误命中、真实回执反被跳过
    expect(hasReceiptRow(sessChatId, 'T-nowake-2')).toBe(false);
  });

  it('裁决注入通道已关：统一回执行即时落库（needs_input，无独立【需裁决】行），不唤醒', async () => {
    // 链 outcome=needs_input，pmRunner.steer 返回 false（注入通道关闭——兜底
    // 分支已随统一落库退役，行由 settle 时即时落库承担）
    const CHAIN = 'T-nowake-adj';
    const { runner: subRunner } = mkRunner(false);
    const { runner: pmRunner, spies: pmSpies } = mkRunner(false, false); // steer 返回 false
    const svc = new RouterService({
      runners: new Map([['inst-sub', subRunner], ['inst-pm', pmRunner]]),
    });
    const routeUserChatSpy = vi.spyOn(svc, 'routeUserChat');
    // 经生产路径建链（dispatch 事件带 tool_stream_session_id——steer 定位键在场）
    await svc.routeEvent(
      mkEvent('io.momo-studio.dispatch', {
        body: '裁决链任务', task_id: CHAIN, dispatch_from: 'inst-pm', dispatch_to: 'inst-sub',
        tool_stream_session_id: 'ss-pm-cur',
      }, sessChatId, 'agent-pm-01'),
      'owner', null, 'inst-sub',
    );

    // needs_input + adjudication 载荷 → 统一回执行即时落库（D11）+ 例外叫起
    //（§6.4：需裁决属例外；deliverAdjudicationToPm 的专用 steer 直投退役——
    // pmRunner.steer 是 spy，若直投复活此处即红）：该链恰一条 system 行——
    // 正文回执标题开头、needs_input 标记、裁决材料在正文内
    await svc.routeEvent(
      mkEvent('io.momo-studio.task_reply', {
        task_id: CHAIN,
        status: 'needs_input',
        body: JSON.stringify({
          adjudication: {
            title: '登录方案二选一',
            prompt: 'JWT 与 session 两套登录方案冲突，请拍板择一推进',
            options: [{ id: 'opt-a', label: '方案A JWT' }],
          },
        }),
        reply_to: 'inst-pm',
      }, sessChatId),
      'owner', null, 'inst-pm',
    );
    await new Promise((r) => setTimeout(r, 20));

    const rows = listMessagesBySession(sessChatId).filter(
      (r) => r.sender === 'system' && r.taskId === CHAIN,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body.startsWith('【dispatch 回执自动送达】')).toBe(true);
    const meta = JSON.parse(rows[0]!.contextJson ?? '{}') as Record<string, unknown>;
    expect(meta).toMatchObject({ kind: 'receipt', taskId: CHAIN, status: 'needs_input' });
    expect(rows[0]!.body).toContain('JWT 与 session 两套登录方案冲突，请拍板择一推进');
    // 本文件未 seed session_members → dispatch 无锚点 → 投递判定丢弃零叫起
    //（带锚点的 needs_input 例外叫起由 adjudication-routing ② 与
    // receipt-delivery-flow 锁定）；专用 steer 直投退役：pmRunner.steer 恒零调用
    expect(pmSpies.executeTask).not.toHaveBeenCalled();
    expect(pmSpies.steer).not.toHaveBeenCalled();
    expect(routeUserChatSpy).not.toHaveBeenCalled();
  });
});
