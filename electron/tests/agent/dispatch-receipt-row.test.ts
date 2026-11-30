// electron/tests/agent/dispatch-receipt-row.test.ts
//
// 回执行落库统一回归锁（spec 2026-11-26-autonomous-leader-continuous-reply
// §6.3 + D11/D13/D18 + AL-R16）：
//   1. 链落定即落回执行，不等主 agent 空闲（D11——busy 门退役）
//   2. 回执行不带流 id（D18——带流 id 的系统行会被会话历史重建当空流族整族
//      丢弃）、context_json 带结构化标记 {kind:'receipt', taskId, round, status}（§8）
//   3. 按「会话 + taskId + 轮次 + 状态」三元组去重（AL-R16 落库侧）：追问轮
//      每轮各一行（每轮回执都要进对话流与历史）；同轮状态各异各一行
//      （先「需裁决」后「已被取消」不互吞），同键同状态重复落定才跳过
//   4. 完成类正文尾句 = 交回即结束附 dispatch_followup 入口（不再教验收——
//      派发链摘出任务看板 P1 Task 4；负向锁 accept_task / reject_task / 等待你验收）
//   5. 需裁决也落统一回执行（正文沿用裁决通知模板），不再产生独立【需裁决】
//      里程碑行（该前缀只留给历史行）
//   6. 旧回执行（无 context_json 标记）按第 1 轮参与去重；按状态查重不命中
//      （升级边界——宁多落一行不吞新回执）
//   7. 坏 JSON 的 context_json：repo 侧 json_valid 守卫（B7 及其更正）——查重
//      不抛、落库不吞行；坏行不参与匹配（同链回执落两次行不产生重复行），
//      只带 status 的形态同守卫（直调断言）
//
// fixture 保真度（momo-test-rules）：真实 SQLite + 真实 RouterService /
// dispatchRegistry / dispatch-task-ledger + 真实 routeEvent(task_reply) 事件路由；
// mock 仅 runner（进程边界）。注册链 + 经 routeEvent 回执的既有套路沿用
// dispatch-cancelled-receipt.test.ts。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级（同款模式）。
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
import {
  insertMessage,
  hasReceiptRow,
  listMessagesBySession,
} from '../../src/main/storage/messages/repo';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import { RouterService, type InternalEvent } from '../../src/main/agent/router-service';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { ledgerInsertDispatch } from '../../src/main/agent/dispatch-task-ledger';
import { buildReceiptMeta } from '../../src/main/agent/receipt-meta';
import { TASK_REPLY_EVENT_TYPE } from '../../src/main/agent/dispatch';
import { rebuildSessionContext } from '../../src/main/agent/turn-reconstructor';
import type { AgentRunner } from '../../src/main/agent/agent-runner';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-dispatch-receipt-row-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/** 固定会话 id（任务书用例字面值）；resolveSender 需要真实会话行反查 workspace */
const SESS = 'sess-1';
/** PM runner key（任务书用例字面值） */
const PM = 'pm-1';
/** 子 agent assignmentId（真实身份反查行：agent_user_id → inst-sub） */
const SUB = 'inst-sub';
/** 子 agent 本地身份（生产值形态：config.agentUserId） */
const SUB_USER = 'agent-inst-sub';

// —— runner（进程边界 mock）：busy 可变——D11 用例验证「忙时也即时落行」；
// steer 直投放行（需裁决用例锁「落回执行 + steer 直投并存，无独立里程碑行」）
const busyFlags = new Map<string, boolean>();
let svc: RouterService | undefined;

function ensureSvc(): RouterService {
  if (!svc) {
    const runner = {
      executeTask: vi.fn(async (t: { streamSessionId: string }) => ({
        streamSessionId: t.streamSessionId,
      })),
      steer: vi.fn((): boolean => true),
      notifyTaskReply: vi.fn(async (): Promise<void> => undefined),
      get busy(): boolean {
        return busyFlags.get(PM) ?? false;
      },
    } as unknown as AgentRunner;
    svc = new RouterService({ runners: new Map([[PM, runner]]) });
  }
  return svc;
}

/** 翻转 PM runner 的 busy 态（getter 直读——真实 AgentRunner.busy 同语义） */
function setRunnerBusy(assignmentId: string, busy: boolean): void {
  busyFlags.set(assignmentId, busy);
}

/** 内部事件构造（dispatch-cancelled-receipt 同款：真实 routeEvent 入口的 event 形状） */
function mkEvent(type: string, content: Record<string, unknown>, sender: string): InternalEvent {
  return {
    getType: () => type,
    getContent: () => content,
    getSender: () => sender,
    getRoomId: () => SESS,
  };
}

/** 注册一条链（账本投影 + 注册表——生产次序：派发时两者都落） */
function registerChain(input: { taskId: string; pmAssignmentId: string; sessionId: string }): void {
  ledgerInsertDispatch({
    taskId: input.taskId,
    body: `${input.taskId} 任务正文`,
    pmAssignmentId: input.pmAssignmentId,
    subAssignmentId: SUB,
    sessionId: input.sessionId,
  });
  dispatchRegistry.register({
    taskId: input.taskId,
    pmAssignmentId: input.pmAssignmentId,
    subAssignmentId: SUB,
    sessionId: input.sessionId,
    isFollowupRound: false,
  });
}

/**
 * 子 agent task_reply 终态经真实 routeEvent（routeTaskReply → applyRegistryReply）。
 * 落行发生在 routeEvent 的同步前缀内——调用返回时行已在库（同步 it 无需 await）。
 */
function settleViaReply(
  taskId: string,
  status: 'completed' | 'failed' | 'needs_input',
  body: string,
): void {
  void ensureSvc().routeEvent(
    mkEvent(
      TASK_REPLY_EVENT_TYPE,
      { task_id: taskId, status, body, tool_calls_used: 1, reply_to: PM },
      SUB_USER,
    ),
    'owner',
    null,
    PM,
  );
}

/** 第 n 轮落定（前置自证：注册表轮次与预期一致——防夹具静默错轮） */
function settleRound(taskId: string, round: number): void {
  expect(dispatchRegistry.get(taskId)?.round).toBe(round);
  settleViaReply(taskId, 'completed', `第 ${round} 轮结果正文`);
}

/** followup 重注册（链复用：round+1——生产 dispatch_followup 同路径） */
function registerFollowup(taskId: string): void {
  const ok = dispatchRegistry.register({
    taskId,
    pmAssignmentId: PM,
    subAssignmentId: SUB,
    sessionId: SESS,
    isFollowupRound: true,
  });
  if (!ok) throw new Error('fixture：followup 重注册被拒（链在途？）');
}

/** 时序最后的链回执行行（system + taskId；测试断言用的窄形状） */
interface ReceiptRowView {
  streamSessionId: string | null;
  contextJson: string | null;
  body: string;
}

function latestReceiptRow(sessionId: string, taskId: string): ReceiptRowView {
  const row = getDb()
    .prepare(
      `SELECT stream_session_id AS streamSessionId, context_json AS contextJson, body
       FROM messages
       WHERE session_id = ? AND task_id = ? AND sender = 'system'
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(sessionId, taskId) as ReceiptRowView | undefined;
  if (!row) throw new Error(`fixture：链回执行不存在（sess=${sessionId} task=${taskId}）`);
  return row;
}

/** 会话内按谓词计数（任意 sender——【需裁决】里程碑行的存在性断言用） */
function countRows(sessionId: string, pred: (r: { body: string }) => boolean): number {
  return listMessagesBySession(sessionId).filter((r) => pred({ body: r.body })).length;
}

/** 会话内某链的回执行条数（system + 回执标题前缀——「每轮各一行」的行数断言用） */
function countReceiptRows(sessionId: string, taskId: string): number {
  return listMessagesBySession(sessionId).filter(
    (r) => r.taskId === taskId && r.sender === 'system' && r.body.startsWith('【dispatch 回执自动送达】'),
  ).length;
}

/** 旧回执行行形状（2026-11-26 前）：sender=system、带独立流 id、无 context_json */
function insertLegacyReceiptRow(sessionId: string, taskId: string): void {
  insertMessage({
    sessionId,
    sender: 'system',
    eventType: 'm.room.message',
    body: `【dispatch 回执自动送达】任务链 ${taskId}（第 1 轮）已完成（旧形状行）`,
    taskId,
    streamSessionId: randomUUID(),
  });
}

/** 裁决载荷正文（线协议：JSON.stringify({adjudication: payload})，同子 agent signalAdjudication 形态） */
function adjudicationBody(prompt: string): string {
  return JSON.stringify({ adjudication: { title: '方案抉择', prompt } });
}

beforeEach(() => {
  mockSend.mockClear();
  busyFlags.clear();
  svc = undefined;
  __setElectronApisForTest({
    BrowserWindow: {
      getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
    },
  });
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
  // B2 fail-closed 身份校验需要真实成员行：子 agent 身份 → inst-sub（task_reply sender 反查）
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
        default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
     VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
  ).run(SUB, SUB, SUB);
  db.prepare(
    `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
     VALUES (?, 'ws', ?, ?)`,
  ).run(SUB, SUB, SUB_USER);
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions (id, workspace_id, title, created_at, updated_at) VALUES (?, 'ws', 'receipt-row', ?, ?)`,
  ).run(SESS, now, now);
  __resetDispatchRegistryForTest();
});

afterEach(() => {
  __setElectronApisForTest(null); // 还原真实探测（不泄漏到同进程其他测试文件）
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('回执行即时落库统一（D11/D13/D18）', () => {
  it('链落定即落回执行，不等主 agent 空闲', () => {
    registerChain({ taskId: 't-1', pmAssignmentId: 'pm-1', sessionId: 'sess-1' });
    setRunnerBusy('pm-1', true);
    settleViaReply('t-1', 'completed', '做完了');
    expect(hasReceiptRow('sess-1', 't-1')).toBe(true);
  });

  it('回执行不带流 id，带结构化标记', () => {
    registerChain({ taskId: 't-1', pmAssignmentId: 'pm-1', sessionId: 'sess-1' });
    settleViaReply('t-1', 'completed', '做完了');
    const row = latestReceiptRow('sess-1', 't-1');
    expect(row.streamSessionId).toBeNull();
    expect(JSON.parse(row.contextJson!)).toEqual({
      kind: 'receipt',
      taskId: 't-1',
      round: 1,
      status: 'completed',
    });
  });

  it('追问轮每轮各落一行', () => {
    registerChain({ taskId: 't-1', pmAssignmentId: 'pm-1', sessionId: 'sess-1' });
    settleRound('t-1', 1);
    registerFollowup('t-1');
    settleRound('t-1', 2);
    expect(hasReceiptRow('sess-1', 't-1', 1)).toBe(true);
    expect(hasReceiptRow('sess-1', 't-1', 2)).toBe(true);
    // 行数锁（防两参 hasReceiptRow 旧语义下被单行误命中而假绿）：
    // 今天「同链只落一行」口径下 round-1 行缺席（只有 1 条），新口径恰 2 条
    expect(countReceiptRows('sess-1', 't-1')).toBe(2);
  });

  it('完成类正文尾句：交回即结束 + dispatch_followup 入口（尾句整句逐字锁）', () => {
    registerChain({ taskId: 't-1', pmAssignmentId: 'pm-1', sessionId: 'sess-1' });
    settleViaReply('t-1', 'completed', '做完了');
    // 派发链摘出任务看板 P1 Task 4：原为两段式验收指引逐字锁（accept_task /
    // reject_task），交回即完成后尾句改锁「已交回结果 + dispatch_followup 入口
    // + 持久化说明」（与 buildChainReceiptBody 的 completed tail 模板逐字对齐，
    // chainIdText 经 safeTaskIdText 净化后即 t-1），并以 endsWith 钉住「尾句
    // 在正文末尾」——模板任何一字漂移即红。
    const body = latestReceiptRow('sess-1', 't-1').body;
    expect(body.endsWith('该子 agent 已交回结果。如需追问或返工，使用 dispatch_followup(t-1)；本通知已持久化到会话历史。')).toBe(true);
    // 负向锁：完成回执不再教验收。内层正文是子 agent 自己的终文（不在锁的
    // 范围内——子 agent 可能自己提到「验收」），只锁系统文案的工具名与
    // 「等待你验收」句式。
    expect(body).not.toMatch(/accept_task|reject_task|等待你验收/);
  });

  it('需裁决落回执行，不再产生【需裁决】里程碑行', () => {
    registerChain({ taskId: 't-2', pmAssignmentId: 'pm-1', sessionId: 'sess-1' });
    settleViaReply('t-2', 'needs_input', adjudicationBody('选哪个方案'));
    expect(JSON.parse(latestReceiptRow('sess-1', 't-2').contextJson!).status).toBe('needs_input');
    expect(latestReceiptRow('sess-1', 't-2').body).toContain('选哪个方案');
    expect(countRows('sess-1', (r) => r.body.startsWith('【需裁决】'))).toBe(0);
  });

  it('旧回执行（无标记）按第 1 轮参与去重', () => {
    insertLegacyReceiptRow('sess-1', 't-3'); // sender=system、带流 id、无 context_json
    expect(hasReceiptRow('sess-1', 't-3', 1)).toBe(true);
    expect(hasReceiptRow('sess-1', 't-3', 2)).toBe(false);
  });

  it('真实落库的回执行进入后续回合的重建上下文', () => {
    registerChain({ taskId: 't-1', pmAssignmentId: 'pm-1', sessionId: 'sess-1' });
    settleViaReply('t-1', 'completed', '做完了');
    // 端到端（评审 I-1）：persistChainReceipt **真实写出的行**必须能作为用户轮
    // 被 rebuildSessionContext 重建——写侧（dispatch-receipt-row 本文件的行形状
    // 用例）与读侧（turn-reconstructor 手抄夹具用例）各自对齐不够，手抄夹具会
    // 漂移；唯有生产写路径直通读路径才锁得住 D18（回执行进主 agent 历史）。
    // 红证据：persistChainReceipt 临时带回流 id 时本用例红（行被整族丢弃）。
    const ctx = rebuildSessionContext('sess-1', { limitTurns: 20, excludeTrailingOwnerRow: false });
    expect(ctx.messages).toContainEqual({
      role: 'user',
      content: expect.stringContaining('做完了'),
    });
  });

  // ── Task 6 / AL-R16 落库侧：去重键从 (taskId, round) 升级为三元组 ──

  it('同一轮先 needs_input 后 cancelled：两行都在、状态各异（AL-R16 三元组查重）', () => {
    registerChain({ taskId: 't-ni', pmAssignmentId: 'pm-1', sessionId: 'sess-1' });
    settleViaReply('t-ni', 'needs_input', adjudicationBody('选哪个方案'));
    expect(JSON.parse(latestReceiptRow('sess-1', 't-ni').contextJson!).status).toBe('needs_input');
    // 用户在任务面板取消该链：needs_input 是 in_flight 特殊态，settleUserStop
    // 门禁放行——第二轮落定的回执状态不同，必须各落一行（按轮查重的旧口径会
    // 把取消回执行吞掉，历史里只剩需裁决行，主 agent 会误以为还在等它裁决）
    ensureSvc().settleChainForTaskUserAction('t-ni', 'cancelled');
    expect(JSON.parse(latestReceiptRow('sess-1', 't-ni').contextJson!).status).toBe('cancelled');
    expect(latestReceiptRow('sess-1', 't-ni').body).toContain('不要重新派发');
    // 两行都在、状态各异；状态查重不误吞（completed 未落行）
    expect(countReceiptRows('sess-1', 't-ni')).toBe(2);
    expect(hasReceiptRow('sess-1', 't-ni', 1, 'needs_input')).toBe(true);
    expect(hasReceiptRow('sess-1', 't-ni', 1, 'cancelled')).toBe(true);
    expect(hasReceiptRow('sess-1', 't-ni', 1, 'completed')).toBe(false);
  });

  it('同键同状态重复落定：仍只一行（行侧三元组查重——预置同键行 + 新注册链）', () => {
    // L11（Task 13）：旧形态「settle 两次」由 registry 幂等先挡——第二次
    // routeEvent 的 reply 对 done 链直接忽略（非 in_flight 门），根本走不到
    // persistChainReceipt，行侧 (taskId, round, status) 查重从未参与、删掉它
    // 零红。改为「预置同键同状态回执行 + 新注册链 + 真实落定」：registry 在途
    // 放行，行侧查重是唯一防线（persistChainReceipt 的 hasReceiptRow 幂等出口）
    registerChain({ taskId: 't-dup2', pmAssignmentId: 'pm-1', sessionId: 'sess-1' });
    // 预置同键同状态回执行（persistChainReceipt 的行形状——system + §8 标记 +
    // 回执标题前缀；模拟上游状态机缺陷：行已存在但 delivered / ack 状态丢失）
    insertMessage({
      sessionId: SESS,
      sender: 'system',
      eventType: 'm.room.message',
      body: '【dispatch 回执自动送达】任务链 t-dup2（第 1 轮）已完成（预置同键行）',
      taskId: 't-dup2',
      contextJson: buildReceiptMeta({ kind: 'receipt', taskId: 't-dup2', round: 1, status: 'completed' }),
    });
    // 真实落定（registry 在途 → applyRegistryReply 放行 → persistChainReceipt
    // 查重命中预置行 → 跳过落行）
    settleViaReply('t-dup2', 'completed', '做完了');
    // 可观察结果：恰一行（预置行），落定没有再落第二行——行侧守卫真实参与
    expect(countReceiptRows('sess-1', 't-dup2')).toBe(1);
    // F44：下面这条是前置自证不是锁（预置行仍在——守卫失效变异下预置行也
    // 在场，红的是上面那条恰一行）；真正咬合行侧守卫的是 :374
    expect(
      listMessagesBySession(SESS).filter((r) => r.body.includes('预置同键行')),
    ).toHaveLength(1);
  });

  it('旧回执行（无结构化标记）按状态查重不命中——升级边界（在途链跨升级再次落定可能多落一行，接受）', () => {
    insertLegacyReceiptRow('sess-1', 't-legacy');
    // 不带状态的既有口径不变：任意轮次命中即真
    expect(hasReceiptRow('sess-1', 't-legacy', 1)).toBe(true);
    // 带状态的新口径：旧行无 context_json 结构化标记 → json_extract 为 NULL，
    // 状态等值条件不命中——查重放行（宁可多落一行，不吞新回执）
    expect(hasReceiptRow('sess-1', 't-legacy', 1, 'completed')).toBe(false);
  });

  it('B7：坏 JSON 的 context_json 不让查重抛错——落库不吞行，回执行照常落下', () => {
    // B7（清单 L26 同源）：预置一行 context_json 为坏 JSON 的同链消息——
    // hasReceiptRow 的 json_extract 在 SQLite 层抛 malformed JSON，最初形态
    // persistChainReceipt 的外层 catch 把它当「落库失败」吞掉：该链的回执行
    // 永远落不下去（每次落定都撞同一坏行），投递照常而行缺——主 agent 历史
    // 永远看不到这条回执。最终修法（控制方裁定）在查询层：repo 侧 json_valid
    // 守卫，坏行不参与匹配、查询不抛——本用例锁行为面（落库不吞行、不抛）
    insertMessage({
      sessionId: SESS,
      sender: 'system',
      eventType: 'm.room.message',
      body: '历史坏行（人工改库 / 旧版本缺陷形态）',
      taskId: 't-b7',
      contextJson: '{not valid json',
    });
    // 修复环 Minor 1：只带 status 的形态同守卫——坏行不得命中 status 查重
    // （变异「status 条件去守卫（裸 json_extract）」下坏行参与求值、查询抛
    // malformed JSON，本断言即红；现有调用都同时传 round，无此句时该变异全绿）
    expect(hasReceiptRow(SESS, 't-b7', undefined, 'completed')).toBe(false);
    registerChain({ taskId: 't-b7', pmAssignmentId: 'pm-1', sessionId: 'sess-1' });
    settleViaReply('t-b7', 'completed', '做完了');
    // 落库不吞行：回执行照常落下（最初形态外层 catch 吞行——恰 0 行）
    expect(countReceiptRows('sess-1', 't-b7')).toBe(1);
  });

  it('B7（更正）：坏 JSON 行不参与查重——同一条回执落两次行不产生重复行（查询层守卫锁）', () => {
    // 控制方裁定（2026-11-28）：调用侧 try/catch 降级（判定写死为「无重复」）
    // 是「错误处理里硬编码吞状态」，改到查询层——hasReceiptRow 用 json_valid
    // 守卫，坏行不参与匹配、好行照常匹配（精确判定）。本用例分辨两种修法：
    //   调用侧降级（旧修法）：查重抛 → 降级不查重 → 两次落定各落一行 → 2 行（红）
    //   查询层守卫（新修法）：坏行不命中、第一次落的好行命中 → 第二次被查重
    //   拦住 → 1 行（绿）
    // 「落两次行」的夹具：坏行预置在先，第一次真实落定；重置注册表 + 重新
    // 注册（绕开 registry 幂等门——生产对应「重复触发的落定」形态，行侧
    // 三元组查重是唯一防线，L11 同款；第二次不重复插账本行）
    insertMessage({
      sessionId: SESS,
      sender: 'system',
      eventType: 'm.room.message',
      body: '历史坏行（人工改库 / 旧版本缺陷形态）',
      taskId: 't-b7b',
      contextJson: '{not valid json',
    });
    registerChain({ taskId: 't-b7b', pmAssignmentId: 'pm-1', sessionId: 'sess-1' });
    settleViaReply('t-b7b', 'completed', '做完了'); // 第一次落定
    __resetDispatchRegistryForTest();
    dispatchRegistry.register({
      taskId: 't-b7b',
      pmAssignmentId: 'pm-1',
      subAssignmentId: SUB,
      sessionId: SESS,
      isFollowupRound: false,
    });
    settleViaReply('t-b7b', 'completed', '做完了'); // 同一条回执第二次落定
    // 查重精确：坏行不参与、第一次落的好行命中 → 第二次跳过（旧修法降级下
    // 第二次同样落行 → 2 行，本断言红）
    expect(countReceiptRows('sess-1', 't-b7b')).toBe(1);
  });
});
