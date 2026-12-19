// electron/tests/agent/session-context-reconstructor.test.ts
//
// rebuildSessionContext 回归矩阵（spec 2026-09-14 §4.5）。
// fixture 保真度：真实 db（tmp + AP_USER_DATA_DIR + runMigrations）+ 生产落库链
// __routeChunkToBufferForTest（start/tool_call/tool_result/end chunk）；行时序用
// 显式 UPDATE created_at 保证确定性（同毫秒插入会使时间窗判定不稳定）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

import {
  __routeChunkToBufferForTest,
  __resetEventBufferForTest,
  __flushEventBufferForTest,
} from '../../src/main/agent/stream-relay';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertMessage } from '../../src/main/storage/messages/repo';
import { insertEvent } from '../../src/main/storage/messages/events-repo';
import { buildReceiptMeta, buildHandoffMeta } from '../../src/main/agent/receipt-meta';
import { insertCycleSummary } from '../../src/main/agent/cycle-summary';
import { insertCycleAnchor } from '../../src/main/agent/cycle-state';
import {
  rebuildSessionContext,
  rebuildTurn,
  applyRecentImageReplay,
  INTERRUPTED_TOOL_RESULT,
} from '../../src/main/agent/turn-reconstructor';
import { TOOL_RESULT_MAX_LEN, TRUNCATED_MARKER } from '../../src/main/compaction/serialize';

const tmpRoot = path.join(os.tmpdir(), `ap-session-ctx-${Date.now()}`);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  __resetEventBufferForTest();
});

afterEach(() => {
  __resetEventBufferForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

const SESSION_ID = 'sess-ctx-1';
const AGENT_SENDER = 'agent-coder-a1b2c3';

/** owner 行（字段照抄 session-service.sendUserMessage）+ 显式时序 */
function ownerRow(body: string, ts: number): void {
  const row = insertMessage({ sessionId: SESSION_ID, sender: 'owner', eventType: 'm.room.message', body });
  getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(ts, row.id);
}

/** start chunk 落库后改写流行 created_at（族首行时序锚点） */
function startStream(ssi: string, ts: number): void {
  __routeChunkToBufferForTest({
    type: 'start', streamSessionId: ssi, sessionId: SESSION_ID, senderAgentId: AGENT_SENDER,
  });
  __flushEventBufferForTest();
  getDb().prepare('UPDATE messages SET created_at = ? WHERE stream_session_id = ?').run(ts, ssi);
}

function toolCall(ssi: string, callId: string, name: string, args: Record<string, unknown>): void {
  __routeChunkToBufferForTest({
    type: 'tool_call', streamSessionId: ssi, callId, toolName: name, args,
  });
  __flushEventBufferForTest();
}

function toolResult(ssi: string, callId: string, name: string, result: string): void {
  __routeChunkToBufferForTest({
    type: 'tool_result', streamSessionId: ssi, callId, toolName: name, result, success: true,
  });
  __flushEventBufferForTest();
}

function endStream(ssi: string, finishReason: 'stop' | 'interrupted' | 'error' | 'budget_exhausted'): void {
  __routeChunkToBufferForTest({ type: 'end', streamSessionId: ssi, finishReason });
  __flushEventBufferForTest();
}

/** 事件时刻整体平移（窗口测试需要事件晚于指定行时刻） */
function bumpStreamEventTs(ssi: string, floorTs: number): void {
  getDb().prepare(
    `UPDATE message_events SET created_at = ? WHERE created_at < ? AND message_id IN
       (SELECT id FROM messages WHERE stream_session_id = ? OR stream_session_id LIKE ? || '#%')`,
  ).run(floorTs, floorTs, ssi, ssi);
}

/** 用户插话被读到后的 steer 事件——走 R5 起的真实落库链（stream-relay 的 steer
 *  分支：带 respond 才落库，payload = { body, respond: true }），不手插行 */
function steerEvent(ssi: string, body: string): void {
  __routeChunkToBufferForTest({ type: 'steer', streamSessionId: ssi, body, respond: true });
  __flushEventBufferForTest();
}

/** 回执注入事件（同一落库链的另一类：带 receipt 才落库，payload = { body, receipt }） */
function receiptSteerEvent(
  ssi: string,
  body: string,
  receipt: { taskId: string; round: number; status: 'completed' },
): void {
  __routeChunkToBufferForTest({ type: 'steer', streamSessionId: ssi, body, receipt });
  __flushEventBufferForTest();
}

/** 族事件时刻整体锚定（exact set 含 final 事件；族 endTs 断言确定性用——
 *  bump 只抬不压，final 事件真实时刻漂移会使 endTs 不可断言） */
function setStreamEventTs(ssi: string, ts: number): void {
  getDb().prepare(
    `UPDATE message_events SET created_at = ? WHERE message_id IN
       (SELECT id FROM messages WHERE stream_session_id = ? OR stream_session_id LIKE ? || '#%')`,
  ).run(ts, ssi, ssi);
}

describe('rebuildSessionContext（spec 2026-09-14 §4.5 回归矩阵）', () => {
  it('T1 案例回归锁：中断轮的工具对完整进入下一轮上下文，当前指令行被剔除', () => {
    const T0 = Date.now();
    ownerRow('帮我使用bash访问一下bing', T0 + 100);
    startStream('s1', T0 + 200);
    toolCall('s1', 'c1', 'bash', { command: 'curl https://www.bing.com' });
    toolResult('s1', 'c1', 'bash', 'HTTP状态码: 200');
    bumpStreamEventTs('s1', T0 + 250);
    endStream('s1', 'interrupted');
    // I1 契约：族时间戳 = endTs（族末事件时刻 ≥ 全部族行 created_at）——压缩
    // coveredUntil 落在族上时下一轮 afterTs 整族出局。事件锚定用 exact set
    //（含 final 事件）保证 endTs 可精确断言
    setStreamEventTs('s1', T0 + 280);
    ownerRow('访问百度', T0 + 300);

    const ctx = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true });
    expect(ctx.messages).toHaveLength(3);
    expect(ctx.messages[0]).toEqual({ role: 'user', content: '帮我使用bash访问一下bing' });
    expect(ctx.messages[1]).toMatchObject({
      role: 'assistant',
      toolCalls: [{ id: 'c1', name: 'bash' }],
    });
    expect(ctx.messages[2]).toMatchObject({ role: 'tool', toolCallId: 'c1', content: 'HTTP状态码: 200' });
    expect(ctx.timestamps).toEqual([T0 + 100, T0 + 280, T0 + 280]);
  });

  it('T2 孤儿 tool_call：中断无 result 时合成 INTERRUPTED_TOOL_RESULT', () => {
    const T0 = Date.now();
    ownerRow('跑个任务', T0 + 100);
    startStream('s2', T0 + 200);
    toolCall('s2', 'c2', 'bash', { command: 'sleep 100' });
    bumpStreamEventTs('s2', T0 + 250);
    endStream('s2', 'interrupted');
    ownerRow('继续', T0 + 300);

    const ctx = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true });
    const tool = ctx.messages.find((m) => m.role === 'tool')!;
    expect(tool.content).toBe(INTERRUPTED_TOOL_RESULT);
    expect(tool.toolCallId).toBe('c2');
  });

  it('T3a 已 drain steer：族时间窗内 owner 行去重，事件渲染为 [用户中途补充]', () => {
    const T0 = Date.now();
    ownerRow('查点资料', T0 + 100);
    startStream('s3', T0 + 200);
    // 输出一段文本（事件时刻抬到 T0+220）
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's3', delta: '正在查询' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s3', T0 + 220);
    // steer：owner 行先落（T0+240），子进程 drain 后 steer 事件（抬到 T0+260）
    ownerRow('顺便也看看百度', T0 + 240);
    const streamRowId = getDb()
      .prepare('SELECT id FROM messages WHERE stream_session_id = ?')
      .get('s3') as { id: string };
    insertEvent({
      messageId: streamRowId.id, seq: 99, eventType: 'steer', payload: { body: '顺便也看看百度' },
    });
    bumpStreamEventTs('s3', T0 + 260);
    endStream('s3', 'stop');

    const ctx = rebuildSessionContext(SESSION_ID);
    const bodies = ctx.messages.map((m) => m.content);
    // owner steer 行被跳过，只有事件渲染的那一条补充消息
    expect(bodies.filter((b) => b === '顺便也看看百度')).toHaveLength(0);
    expect(bodies.filter((b) => b === '[用户中途补充] 顺便也看看百度')).toHaveLength(1);
  });

  it('AL-R23 收尾交接行：与流族末事件同一毫秒落库也恰一次进上下文（窗内 steer 去重豁免）', () => {
    const T0 = Date.now();
    ownerRow('查点资料', T0 + 100);
    startStream('s-handoff', T0 + 200);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-handoff', delta: '阶段性回应' });
    __flushEventBufferForTest();
    endStream('s-handoff', 'stop');
    setStreamEventTs('s-handoff', T0 + 220); // 族末事件时刻
    // 收尾交接行（writeHandoffRows 的落库形态）：sender='system'、无流 id、
    // context_json 带 handoff 标记——落库时刻**与族末事件同一毫秒**（收尾调用
    // 链同步写库的真实边界）。无豁免时窗内判定会把它误当 steer 行跳过。
    // 形态取现役的 waiting_leader 交接行（「【待验收】」行已随交回即完成退役）
    const ho = insertMessage({
      sessionId: SESSION_ID,
      sender: 'system',
      eventType: 'm.room.message',
      body: '【需裁决】子 agent 在等一个裁决，主 agent 结束时未处理，该链已随周期结束中止。你可以告诉主 agent 如何决定，或重新派发。',
      taskId: 'T-ho',
      contextJson: buildHandoffMeta({ kind: 'handoff', taskId: 'T-ho', state: 'waiting_leader' }),
    });
    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(T0 + 220, ho.id);

    const ctx = rebuildSessionContext(SESSION_ID);
    const bodies = ctx.messages.map((m) => m.content);
    const handoffRows = bodies.filter(
      (b) => typeof b === 'string' && b.includes('【需裁决】子 agent 在等一个裁决'),
    );
    expect(handoffRows).toHaveLength(1); // 恰一次（变异：去掉豁免 → 0，红）
    // 它是用户轮形态（主 agent 后续回合的上下文来源）
    const handoffMsg = ctx.messages.find(
      (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('【需裁决】子 agent 在等一个裁决'),
    );
    expect(handoffMsg).toBeDefined();
  });

  it('AL-R23 对照：窗内无标记的 system 行仍按既有 steer 去重跳过（豁免只认 handoff 标记）', () => {
    const T0 = Date.now();
    ownerRow('查点资料', T0 + 100);
    startStream('s-plain', T0 + 200);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-plain', delta: '回应' });
    __flushEventBufferForTest();
    endStream('s-plain', 'stop');
    setStreamEventTs('s-plain', T0 + 220);
    // 无标记的窗内 system 行（旧形态 / steer 消息行）——既有去重不变
    const plain = insertMessage({
      sessionId: SESSION_ID,
      sender: 'system',
      eventType: 'm.room.message',
      body: '【需裁决】任务链 T-x（第 1 轮）：二选一',
      taskId: 'T-x',
    });
    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(T0 + 220, plain.id);

    const bodies = rebuildSessionContext(SESSION_ID).messages.map((m) => m.content);
    expect(bodies.filter((b) => typeof b === 'string' && b.includes('【需裁决】任务链 T-x'))).toHaveLength(0);
  });

  it('T3b 未 drain steer（无事件）：owner 行是唯一记录，渲染为 user 消息', () => {
    const T0 = Date.now();
    ownerRow('查点资料', T0 + 100);
    startStream('s3b', T0 + 200);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's3b', delta: '正在查询' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s3b', T0 + 220);
    endStream('s3b', 'interrupted');
    // 进程死前未 drain：只有 owner 行（时刻在全部事件之后 → 族窗外）
    ownerRow('怎么不理我了', T0 + 300);

    const ctx = rebuildSessionContext(SESSION_ID);
    const bodies = ctx.messages.map((m) => m.content);
    expect(bodies).toContain('怎么不理我了');
    expect(bodies.some((b) => b.startsWith('[用户中途补充]'))).toBe(false);
  });

  it('T4 子流行 / #seg 快照 / #roll 换行：前两者跳过，roll 并族', () => {
    const T0 = Date.now();
    ownerRow('多步任务', T0 + 100);
    startStream('s4', T0 + 200);
    toolCall('s4', 'c4', 'bash', { command: 'ls' });
    toolResult('s4', 'c4', 'bash', 'a.ts b.ts');
    bumpStreamEventTs('s4', T0 + 250);
    // 分段快照行（#seg）
    __routeChunkToBufferForTest({
      type: 'segment_boundary', streamSessionId: 's4', segmentStreamSessionId: 's4#seg0',
      segmentBody: '第一段完成', segmentIndex: 0,
    });
    __flushEventBufferForTest();
    // 换行（#roll1）：事件落新行
    __routeChunkToBufferForTest({ type: 'message_roll', streamSessionId: 's4' });
    __flushEventBufferForTest();
    // #seg/#roll 行真实落库时刻（≈T0+ε）早于 base 行锚点（T0+200），族内行序被
    // created_at ASC 颠倒（collectStreamEvents 先取 roll 行事件 → c5 反超 c4）。
    // 生产不可能出现（roll 行必晚于 base 行）——按本文件确定性时序原则显式归位。
    getDb().prepare(
      `UPDATE messages SET created_at = ? WHERE stream_session_id LIKE ? || '#%'`,
    ).run(T0 + 250, 's4');
    toolCall('s4', 'c5', 'read_file', { path: '/tmp/a.ts' });
    toolResult('s4', 'c5', 'read_file', 'file-content');
    bumpStreamEventTs('s4', T0 + 300);
    endStream('s4', 'stop');
    // 子 agent 流行（parent 指向 s4）
    const sub = insertMessage({
      sessionId: SESSION_ID, sender: 'agent-pm-x1', eventType: 'm.room.message', body: '子agent回复',
      streamSessionId: 'sub-1', parentStreamSessionId: 's4', status: 'done',
    });
    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(T0 + 280, sub.id);

    const ctx = rebuildSessionContext(SESSION_ID);
    const toolIds = ctx.messages.filter((m) => m.role === 'tool').map((m) => m.toolCallId);
    expect(toolIds).toEqual(['c4', 'c5']); // roll 后事件并进同一族
    expect(ctx.messages.some((m) => m.content === '子agent回复')).toBe(false); // 子流行跳过
    expect(ctx.messages.some((m) => m.content === '第一段完成')).toBe(false); // seg 快照跳过
  });

  it('T5 compaction 游标 + 摘要头 + 旧轮超长工具结果截断', () => {
    const T0 = Date.now();
    getDb().prepare(
      `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
       VALUES ('ws-ctx', 'WS', '', '/tmp', 0, '@owner:s', 'x')`,
    ).run();
    getDb().prepare(
      `INSERT INTO sessions (id, workspace_id, title, kind, created_at, updated_at)
       VALUES (?, 'ws-ctx', 't', 'chat', 1000, 1000)`,
    ).run(SESSION_ID);
    // 旧轮：超长工具结果
    ownerRow('旧任务', T0 + 100);
    startStream('s5', T0 + 200);
    toolCall('s5', 'c6', 'bash', { command: 'cat big.log' });
    toolResult('s5', 'c6', 'bash', 'x'.repeat(TOOL_RESULT_MAX_LEN + 100));
    bumpStreamEventTs('s5', T0 + 250);
    endStream('s5', 'stop');
    // 游标落在旧轮之后
    getDb().prepare(
      `INSERT INTO session_compactions (session_id, summary, covered_until, updated_at)
       VALUES (?, '旧对话已压缩', ?, ?)`,
    ).run(SESSION_ID, T0 + 260, T0 + 260);
    // 新轮（游标后）
    ownerRow('新任务', T0 + 300);
    startStream('s6', T0 + 400);
    toolCall('s6', 'c7', 'bash', { command: 'echo hi' });
    toolResult('s6', 'c7', 'bash', 'hi');
    bumpStreamEventTs('s6', T0 + 450);
    endStream('s6', 'stop');
    ownerRow('当前指令', T0 + 500);

    const ctx = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true });
    // 摘要头条
    expect(ctx.messages[0]!.role).toBe('user');
    expect(ctx.messages[0]!.content).toContain('旧对话已压缩');
    // 游标前旧轮不出现（c6 不在）
    expect(ctx.messages.some((m) => m.toolCallId === 'c6')).toBe(false);
    // 游标后新轮完整
    expect(ctx.messages.some((m) => m.toolCallId === 'c7')).toBe(true);
    // 旧轮若未被游标覆盖时也应截断——单独验证：无 compaction 时超长结果被截断
    getDb().prepare('DELETE FROM session_compactions WHERE session_id = ?').run(SESSION_ID);
    const ctx2 = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true });
    const big = ctx2.messages.find((m) => m.toolCallId === 'c6')!;
    expect(big.content.length).toBeLessThanOrEqual(TOOL_RESULT_MAX_LEN + TRUNCATED_MARKER.length + 1);
    expect(big.content).toContain(TRUNCATED_MARKER);
    // 正向断言：cutoff 之后的工具结果不截断（最后一条 user「新任务」之后的 c7 原样保留）
    const c7 = ctx2.messages.find((m) => m.toolCallId === 'c7')!;
    expect(c7.content).toBe('hi');
  });

  it('T6 空轮流：零输出事件的族不产生空 assistant 消息', () => {
    const T0 = Date.now();
    ownerRow('指令一', T0 + 100);
    startStream('s7', T0 + 200); // 直接中断，零输出事件
    endStream('s7', 'interrupted');
    ownerRow('指令二', T0 + 300);

    const ctx = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true });
    expect(ctx.messages).toEqual([{ role: 'user', content: '指令一' }]);
    expect(ctx.messages.some((m) => m.role === 'assistant' && m.content === '')).toBe(false);
  });

  it('T7 默认不剔除末尾 owner 行（excludeTrailingOwnerRow 缺省）', () => {
    const T0 = Date.now();
    ownerRow('指令一', T0 + 100);
    startStream('s8', T0 + 200);
    toolCall('s8', 'c8', 'bash', { command: 'pwd' });
    toolResult('s8', 'c8', 'bash', '/tmp');
    bumpStreamEventTs('s8', T0 + 250);
    endStream('s8', 'stop');
    ownerRow('当前指令', T0 + 300);

    const ctx = rebuildSessionContext(SESSION_ID);
    expect(ctx.messages[ctx.messages.length - 1]).toEqual({ role: 'user', content: '当前指令' });
  });

  it('T8 单族降级：损坏族（payload 非法 JSON）跳过该族，正常族完整，整体不降级为空', () => {
    const T0 = Date.now();
    ownerRow('第一问', T0 + 100);
    startStream('s-broken', T0 + 200);
    toolCall('s-broken', 'c9', 'bash', { command: 'ls' });
    toolResult('s-broken', 'c9', 'bash', 'ok');
    bumpStreamEventTs('s-broken', T0 + 250);
    endStream('s-broken', 'stop');
    // 损坏族触发：裸 SQL 往流行手插一行 payload_json 非法 JSON 的事件（列形状照抄
    // events-repo.insertEvent）——events-repo rowToCamel 的 JSON.parse 抛 →
    // collectStreamEvents 抛 → 单族降级路径命中（真实运行时语义，非 monkeypatch）
    const brokenRowId = getDb()
      .prepare('SELECT id FROM messages WHERE stream_session_id = ?')
      .get('s-broken') as { id: string };
    getDb().prepare(
      `INSERT INTO message_events (id, message_id, seq, event_type, payload_json, created_at)
       VALUES (?, ?, 50, 'text_delta', ?, ?)`,
    ).run(randomUUID(), brokenRowId.id, '{这不是合法JSON', T0 + 260);
    ownerRow('第二问', T0 + 300);
    startStream('s-ok', T0 + 400);
    toolCall('s-ok', 'c10', 'bash', { command: 'pwd' });
    toolResult('s-ok', 'c10', 'bash', '/tmp');
    bumpStreamEventTs('s-ok', T0 + 450);
    endStream('s-ok', 'stop');

    const ctx = rebuildSessionContext(SESSION_ID);
    // 未触发整体降级（若整体 catch 命中则 messages=[]，下列正向断言全红）
    expect(ctx.messages.some((m) => m.role === 'user' && m.content === '第一问')).toBe(true);
    expect(ctx.messages.some((m) => m.role === 'user' && m.content === '第二问')).toBe(true);
    expect(ctx.messages.some((m) => m.toolCallId === 'c10')).toBe(true); // 正常族完整
    expect(ctx.messages.some((m) => m.toolCallId === 'c9')).toBe(false); // 损坏族缺席
  });

  it('T9a owner 行带 parentStreamSessionId（dispatch_followup 追问行）→ 保留为 user 单位', () => {
    const T0 = Date.now();
    ownerRow('原始指令', T0 + 100);
    startStream('s9', T0 + 200);
    toolCall('s9', 'c11', 'dispatch:coder', { task: '干活' });
    bumpStreamEventTs('s9', T0 + 250);
    endStream('s9', 'interrupted');
    // 带父流的 user 轮行 → 保留为 user 单位。夹具用 sender='owner' +
    // parentStreamSessionId（PM 当前流 id），streamSessionId 缺省 null——写于
    // 2026-09-14，当时 chain-writer.appendFollowupQuestionRow 确是这个形态；
    // 2026-10-13（fee0aa36）起追问行改落 sender='system'，那个生产形态由
    // turn-reconstructor.test.ts 的 17b 锁。这里保留 owner 形态锁的是步骤① 对
    // 「带 parent 且映射为 user 角色的行」的放行判定在 owner 分支上同样成立
    //（与子 agent 流行带 parent 被跳过相对照）——生产里目前没有 owner + parent
    // 的写入方，属边界防御，不是在模拟现役的追问行
    const followup = insertMessage({
      sessionId: SESSION_ID, sender: 'owner', eventType: 'm.room.message', body: '追问：进度如何',
      taskId: 'task-1', parentStreamSessionId: 's9',
    });
    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(T0 + 300, followup.id);

    const ctx = rebuildSessionContext(SESSION_ID);
    expect(ctx.messages.some((m) => m.role === 'user' && m.content === '追问：进度如何')).toBe(true);
  });

  it('T9b 空会话（bogus id）→ 空上下文（fresh-session 形态）', () => {
    const ctx = rebuildSessionContext('sess-not-exist');
    expect(ctx.messages).toEqual([]);
    expect(ctx.timestamps).toEqual([]);
  });

  it('T9c limitTurns=0 退化防护：窗口下限 1，不退化为全量', () => {
    const T0 = Date.now();
    ownerRow('指令一', T0 + 100);
    startStream('s10', T0 + 200);
    toolCall('s10', 'c12', 'bash', { command: 'echo a' });
    toolResult('s10', 'c12', 'bash', 'a');
    bumpStreamEventTs('s10', T0 + 250);
    endStream('s10', 'stop');
    ownerRow('当前指令', T0 + 300);

    // 无防护时 slice(-0) === slice(0) 返回全部单位；下限 1 后只保留最后 1 个单位
    const ctx = rebuildSessionContext(SESSION_ID, { limitTurns: 0 });
    expect(ctx.messages).toEqual([{ role: 'user', content: '当前指令' }]);
  });

  it('C1 excludeFamilySsi：断点族不展开、#roll 行不复活、族窗内 steer 行仍去重、原指令行由 trailing 剔除', () => {
    const T0 = Date.now();
    ownerRow('原始指令', T0 + 100);
    startStream('sx', T0 + 200);
    toolCall('sx', 'cx1', 'bash', { command: 'ls' });
    toolResult('sx', 'cx1', 'bash', 'a.ts');
    bumpStreamEventTs('sx', T0 + 250);
    // 族窗内 steer 行（已 drain = 有 steer 事件）：内容应随 resumeTurn 呈现，
    // convCtx 的 owner 行不得再渲染（防 steer 双份）
    ownerRow('中途补充', T0 + 240);
    const streamRowId = getDb()
      .prepare('SELECT id FROM messages WHERE stream_session_id = ?')
      .get('sx') as { id: string };
    insertEvent({
      messageId: streamRowId.id, seq: 99, eventType: 'steer', payload: { body: '中途补充' },
    });
    bumpStreamEventTs('sx', T0 + 260);
    endStream('sx', 'interrupted');
    bumpStreamEventTs('sx', T0 + 280);

    // resume 路径形态：excludeTrailingOwnerRow + excludeFamilySsi（= 断点 base id）
    const ctx = rebuildSessionContext(SESSION_ID, {
      excludeTrailingOwnerRow: true,
      excludeFamilySsi: 'sx',
    });
    // 断点族整族缺席（零消息族单位经步骤② 剔除）
    expect(ctx.messages.some((m) => m.toolCallId === 'cx1')).toBe(false);
    expect(ctx.messages.some((m) => m.role === 'assistant')).toBe(false);
    // 原指令行被 excludeTrailingOwnerRow 剔除（其内容由 resumeTurn 首条 user 携带）
    expect(ctx.messages.some((m) => m.content === '原始指令')).toBe(false);
    // 族窗内 steer 行去重（内容已随 resumeTurn 的 drain 渲染 / steers[] 重放）
    expect(ctx.messages.some((m) => m.content === '中途补充')).toBe(false);
    expect(ctx.messages.some((m) => m.content.startsWith('[用户中途补充]'))).toBe(false);
    // 净效果：空上下文（本会话唯一回合即断点族）
    expect(ctx.messages).toEqual([]);
    expect(ctx.timestamps).toEqual([]);
  });

  // === 窗内用户行去重改证据式（设计 2026-12-16 用户插话回应义务 R8）===
  //
  // 生产实录：steer 事件自 9 月起从未落库，而窗内去重只认时间窗——用户在回合进行中
  // 插的话只有 owner 行、族内没有任何事件，却被当成「已由事件渲染」跳过，又没有
  // 东西替它渲染，从之后每个回合的模型上下文里消失。新规则：sender='owner' 的行，
  // 只有在某个「时间窗包含它」的流族里确有 steer 事件正文与它相等、或事件正文是
  // 完整合批体且行正文还原为其中一段时才跳过（2026-12-19 由「包含」收紧，证据
  // 判定单点 steer-evidence.ts；见下方 R8-17 / R8-18）。
  // 既有对照：T3a（同文事件 → 跳过）、AL-R23 两条（system 行规则不变）、C1
  //（excludeFamilySsi 下同规则——断点族的事件清单随零消息族单位照常透传）。

  it('R8-1 窗内 owner 行 + 族内无 steer 事件 → 仍渲染为 user 正文（主锁）', () => {
    const T0 = Date.now();
    ownerRow('查点资料', T0 + 100);
    startStream('s-r8-1', T0 + 200);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-r8-1', delta: '正在查询' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s-r8-1', T0 + 220);
    // 回合进行中的插话：owner 行先落（T0+240）。没被读到（预算耗尽 / 循环检测
    // 终止 / 进程崩溃这些出口不产生 steer 事件）——族内没有事件替它渲染
    ownerRow('目前系统是否已经启动一些服务？', T0 + 240);
    // 族内其后仍有输出 → 行落在族窗 [族首行 T0+200, 族末事件 T0+280] 之内
    toolCall('s-r8-1', 'c-r8-1', 'bash', { command: 'ls' });
    toolResult('s-r8-1', 'c-r8-1', 'bash', 'a.ts b.ts');
    bumpStreamEventTs('s-r8-1', T0 + 260);
    endStream('s-r8-1', 'stop');
    setStreamEventTs('s-r8-1', T0 + 280);
    // 之后的回合：用户又发了一条（生产调用形态——当前轮输入由 trailing 剔除）
    ownerRow('继续', T0 + 300);

    const bodies = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true })
      .messages.map((m) => m.content);
    // 旧规则：窗内即跳过 → 0 次（插话从后续回合的上下文里消失）
    expect(bodies.filter((b) => b === '目前系统是否已经启动一些服务？')).toHaveLength(1);
    // 没有事件替它渲染：不以 [用户中途补充] 形态出现；当前轮输入照常剔除
    expect(bodies.some((b) => b.startsWith('[用户中途补充]'))).toBe(false);
    expect(bodies).not.toContain('继续');
  });

  it('R8-3 族内事件正文是合批拼接（[用户补充 i/n] 原文）→ 按段还原匹配：跳过且 [用户中途补充] 恰 1 条', () => {
    const T0 = Date.now();
    ownerRow('查点资料', T0 + 100);
    startStream('s-r8-3', T0 + 200);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-r8-3', delta: '正在查询' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s-r8-3', T0 + 220);
    // 周期 8 秒合批窗口内来了两条插话：两条 owner 行先落库
    const SECOND = '顺便看看服务起了没';
    ownerRow('先查资料', T0 + 240);
    ownerRow(SECOND, T0 + 245);
    // 合批注入后被读到：一条 steer 事件，正文照抄 router-service.mergedInjectBody
    // 的形状（单条原文；多条按窗口内顺序合成带序号）——两条原行各还原为其中一段
    steerEvent('s-r8-3', `[用户补充 1/2] 先查资料\n\n[用户补充 2/2] ${SECOND}`);
    // 其后有输出 = 已 drain（事件位渲染）
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-r8-3', delta: '收到' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s-r8-3', T0 + 260);
    endStream('s-r8-3', 'stop');
    ownerRow('继续', T0 + 300);

    const bodies = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true })
      .messages.map((m) => m.content);
    // 两条原行都不再渲染（按「相等」匹配会把原行再渲染一遍；按「包含」匹配会把
    // 恰是子串的未读短插话一并跳过——见 R8-17）
    expect(bodies.filter((b) => b === '先查资料')).toHaveLength(0);
    expect(bodies.filter((b) => b === SECOND)).toHaveLength(0);
    // 事件渲染的那一条补充消息恰 1 条
    expect(bodies.filter((b) => b.startsWith('[用户中途补充]'))).toHaveLength(1);
    expect(bodies).toContain(`[用户中途补充] [用户补充 1/2] 先查资料\n\n[用户补充 2/2] ${SECOND}`);
  });

  it('R8-4a 空正文：owner 行 body 为空 + 族内有空正文的 steer 事件 → 按相等判定，跳过', () => {
    const T0 = Date.now();
    ownerRow('查点资料', T0 + 100);
    startStream('s-r8-4a', T0 + 200);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-r8-4a', delta: '正在查询' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s-r8-4a', T0 + 220);
    // 只带引用、无文字的插话：owner 行正文为空
    ownerRow('', T0 + 240);
    steerEvent('s-r8-4a', '');
    bumpStreamEventTs('s-r8-4a', T0 + 260);
    endStream('s-r8-4a', 'stop');
    ownerRow('继续', T0 + 300);

    const bodies = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true })
      .messages.map((m) => m.content);
    // 空正文按相等判定：族内恰有空正文事件才算已被渲染
    expect(bodies.filter((b) => b === '')).toHaveLength(0);
    expect(bodies.filter((b) => b === '[用户中途补充] ')).toHaveLength(1);
  });

  it('R8-4b 空正文：族内只有非空 steer 事件 → 空正文行不算已被渲染，照常渲染', () => {
    const T0 = Date.now();
    ownerRow('查点资料', T0 + 100);
    startStream('s-r8-4b', T0 + 200);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-r8-4b', delta: '正在查询' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s-r8-4b', T0 + 220);
    ownerRow('', T0 + 240);
    steerEvent('s-r8-4b', '别的补充');
    bumpStreamEventTs('s-r8-4b', T0 + 260);
    endStream('s-r8-4b', 'stop');
    ownerRow('继续', T0 + 300);

    const bodies = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true })
      .messages.map((m) => m.content);
    // 空串是任何字符串的子串——若空正文也按包含判定，这条行会被「别的补充」
    // 那条事件误判成已渲染；旧规则下窗内即跳过，同样 0 次
    expect(bodies.filter((b) => b === '')).toHaveLength(1);
    expect(bodies.filter((b) => b === '[用户中途补充] 别的补充')).toHaveLength(1);
  });

  it('R8-5 两个流族：行只落在甲族窗口内、同文 steer 事件在乙族 → 只认窗内的族，甲族的行照常渲染', () => {
    const T0 = Date.now();
    ownerRow('第一问', T0 + 100);
    startStream('s-r8-5a', T0 + 200); // 甲族窗 [T0+200, T0+280]
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-r8-5a', delta: '第一段回应' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s-r8-5a', T0 + 220);
    // 甲族进行中的插话：没被读到，甲族没有 steer 事件
    ownerRow('服务起了吗', T0 + 240);
    bumpStreamEventTs('s-r8-5a', T0 + 260);
    endStream('s-r8-5a', 'stop');
    setStreamEventTs('s-r8-5a', T0 + 280);
    // 乙族：用户下一轮又问了同一句，这次被读到——同文的事件落在乙族
    ownerRow('第二问', T0 + 300);
    startStream('s-r8-5b', T0 + 400); // 乙族窗 [T0+400, T0+480]
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-r8-5b', delta: '第二段回应' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s-r8-5b', T0 + 420);
    ownerRow('服务起了吗', T0 + 440);
    // 其后没有输出事件 = 未 drain（会话重建模式下仍渲染为 [用户中途补充]）
    steerEvent('s-r8-5b', '服务起了吗');
    bumpStreamEventTs('s-r8-5b', T0 + 460);
    endStream('s-r8-5b', 'stop');
    setStreamEventTs('s-r8-5b', T0 + 480);

    const bodies = rebuildSessionContext(SESSION_ID).messages.map((m) => m.content);
    // 甲族的那条行：窗内（甲族）没有事件 → 渲染（旧规则：窗内即跳过 → 0 次；
    // 若不认时间窗、拿全部族当证据 → 乙族的事件误判它已渲染，同样 0 次）
    expect(bodies.filter((b) => b === '服务起了吗')).toHaveLength(1);
    // 乙族的那条行：乙族窗内有同文事件 → 跳过，只留事件渲染的那一条
    expect(bodies.filter((b) => b === '[用户中途补充] 服务起了吗')).toHaveLength(1);
  });

  // === 证据式去重保留下来的窗内行（「救回」= 窗内、无事件而被保留的 owner 行）
  // 的两处收口（评审前裁定 2 / 3）+ 当前轮输入的剔除（修复环第 1 轮）===
  //
  // 注意「窗内、无事件」分不出没被读到的插话和当前轮输入：事件的 created_at 是
  // 批量落盘时刻，回合进行中插入的用户行时刻必然早于其后的落盘——当前轮输入行
  // 也会落在上一族的窗内。所以 ③ 步不能靠位置或标记区分，只分两种形态：普通
  // 形态照基线剔时序最后的 owner 单位；续跑形态剔的是紧邻被排除族的 owner 行（原
  // 指令，只认 sender='owner'）；救回行排在族之后，不受影响。

  /** 救回行夹具：族 [T0+200, T0+280] 输出一段，窗内插话行（T0+240）没有 steer 事件 */
  function rescuedRowFixture(ssi: string, T0: number, finish: 'stop' | 'interrupted'): void {
    ownerRow('原始指令', T0 + 100);
    startStream(ssi, T0 + 200);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: ssi, delta: '第一段' });
    __flushEventBufferForTest();
    bumpStreamEventTs(ssi, T0 + 220);
    ownerRow('中途插话', T0 + 240);
    bumpStreamEventTs(ssi, T0 + 260);
    endStream(ssi, finish);
    setStreamEventTs(ssi, T0 + 280);
  }

  it('R8-6 续跑形态：被证据式救回的插话行不被 trailing 剔除，原指令行照常剔除', () => {
    const T0 = Date.now();
    rescuedRowFixture('s-r8-6', T0, 'interrupted');

    // resume 路径形态：原指令由 resumeTurn 首条 user 携带（只认 sender='owner'），
    // convCtx 再渲染即双拼
    const bodies = rebuildSessionContext(SESSION_ID, {
      excludeTrailingOwnerRow: true,
      excludeFamilySsi: 's-r8-6',
    }).messages.map((m) => m.content);
    // 救回行不是当前轮输入（当前轮输入永远是新发的行）——不得被 ③ 步剔掉
    expect(bodies.filter((b) => b === '中途插话')).toHaveLength(1);
    // 被剔的仍是原指令行（否则它与 resumeTurn.messages[0] 双拼）
    expect(bodies).not.toContain('原始指令');
  });

  it('R8-7 普通形态对照：救回行之后还有一条新发的当前输入 → 当前输入被剔、救回行保留', () => {
    const T0 = Date.now();
    rescuedRowFixture('s-r8-7', T0, 'stop');
    ownerRow('继续', T0 + 300);

    const bodies = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true })
      .messages.map((m) => m.content);
    expect(bodies).not.toContain('继续');
    expect(bodies).toContain('原始指令');
    expect(bodies.filter((b) => b === '中途插话')).toHaveLength(1);
  });

  it('R8-8 平行时间戳单调：救回行紧跟族之后 → 它的时刻钳到该族 endTs，序列不减', () => {
    const T0 = Date.now();
    rescuedRowFixture('s-r8-8', T0, 'stop');
    ownerRow('继续', T0 + 300);

    const ctx = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true });
    expect(ctx.messages.map((m) => m.content)).toEqual(['原始指令', '第一段', '中途插话']);
    // 救回行的 createdAt 是 T0+240，但它排在族（endTs = T0+280）之后——不钳制
    // 则时间戳序列出现 [280, 240] 的回落，压缩游标会落进族窗内
    expect(ctx.timestamps).toEqual([T0 + 100, T0 + 280, T0 + 280]);
    for (let i = 1; i < ctx.timestamps.length; i++) {
      expect(ctx.timestamps[i]).toBeGreaterThanOrEqual(ctx.timestamps[i - 1]!);
    }
  });

  it('R8-9 压缩切点落在救回行之后 → 下一轮已摘要族不经 #roll 行复活（I1 口径）', () => {
    // session_compactions 有 FK → sessions（照 T5 前置 seed）
    getDb().prepare(
      `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
       VALUES ('ws-ctx', 'WS', '', '/tmp', 0, '@owner:s', 'x')`,
    ).run();
    getDb().prepare(
      `INSERT INTO sessions (id, workspace_id, title, kind, created_at, updated_at)
       VALUES (?, 'ws-ctx', 't', 'chat', 1000, 1000)`,
    ).run(SESSION_ID);

    const T0 = Date.now();
    ownerRow('原始指令', T0 + 100);
    startStream('s-r8-9', T0 + 200);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-r8-9', delta: '第一段' });
    __flushEventBufferForTest();
    // 换行：其后事件落 #roll 行（行时刻 T0+250——晚于救回行的 T0+240）
    __routeChunkToBufferForTest({ type: 'message_roll', streamSessionId: 's-r8-9' });
    __flushEventBufferForTest();
    getDb().prepare(
      `UPDATE messages SET created_at = ? WHERE stream_session_id LIKE 's-r8-9#%'`,
    ).run(T0 + 250);
    ownerRow('中途插话', T0 + 240); // 救回行：无事件
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-r8-9', delta: '第二段' });
    __flushEventBufferForTest();
    endStream('s-r8-9', 'stop');
    setStreamEventTs('s-r8-9', T0 + 280);
    ownerRow('继续', T0 + 300);

    // 本轮 convCtx；模拟 runCompaction：尾部只有当前指令、切点落在「中途插话」
    // 之后 → coveredUntil = head 末条真实消息（救回行）的已知时刻
    const ctx1 = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true });
    const coveredUntil = ctx1.timestamps[ctx1.timestamps.length - 1]!;
    expect(coveredUntil).toBe(T0 + 280);
    getDb().prepare(
      `INSERT INTO session_compactions (session_id, summary, covered_until, updated_at)
       VALUES (?, '已压缩', ?, ?)`,
    ).run(SESSION_ID, coveredUntil, coveredUntil);

    // 下一轮：救回行的时刻若仍是 T0+240，游标早于 #roll 行（T0+250）→ walk 复活
    // 整族，与摘要头双内容（I1 那个洞）
    const ctx2 = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true });
    expect(ctx2.messages).toEqual([{ role: 'user', content: '[此前对话压缩摘要]\n已压缩' }]);
  });

  it('R8-10 回执注入事件的正文不计证据：窗内 owner 行是回执正文的子串 → 仍渲染', () => {
    const T0 = Date.now();
    ownerRow('查点资料', T0 + 100);
    startStream('s-r8-10', T0 + 200);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-r8-10', delta: '正在查询' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s-r8-10', T0 + 220);
    // 一句很短的插话（没被读到：没有它自己的 steer 事件）
    ownerRow('继续', T0 + 240);
    // 同族一条回执注入事件：正文内嵌的子 agent 输出里恰好有「继续」二字
    receiptSteerEvent(
      's-r8-10',
      '【dispatch 回执自动送达】任务链 T-r（第 1 轮）已完成。\n--- 回执正文 ---\n已按计划继续推进\n--- 回执结束 ---\n',
      { taskId: 'T-r', round: 1, status: 'completed' },
    );
    bumpStreamEventTs('s-r8-10', T0 + 260);
    endStream('s-r8-10', 'stop');
    ownerRow('下一句', T0 + 300);

    const bodies = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true })
      .messages.map((m) => m.content);
    // 回执事件渲染成回执标签，替不了用户行——「继续」不算已被渲染
    expect(bodies.filter((b) => b === '继续')).toHaveLength(1);
    expect(bodies.filter((b) => b.startsWith('[子 agent 已返回]'))).toHaveLength(1);
    expect(bodies.some((b) => b.startsWith('[用户中途补充]'))).toBe(false);
  });

  it('R8-11 普通形态：当前轮输入行落在上一族窗内（事件批量落盘使然）→ 照基线被剔', () => {
    const T0 = Date.now();
    ownerRow('上一轮指令', T0 + 100);
    startStream('sx', T0 + 200);
    // 周期注入回落形态：上一回合还在跑时用户发来跟进，行先落库（T0+240）；
    // 其后族事件才批量落盘（时刻抬到 T0+280）→ 这一行落在族窗内，且没有
    // steer 事件（回合已结束，没被读到）——与没被读到的插话形状完全一样
    ownerRow('跟进：也查一下 Y', T0 + 240);
    bumpStreamEventTs('sx', T0 + 280);
    endStream('sx', 'stop');

    const bodies = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true })
      .messages.map((m) => m.content);
    // 8 秒合批到期、车道已空 → 用这条输入派发新回合：它是本回合的输入
    //（turnMessages 已含）——窗内、无证据也照样剔，否则当前指令双拼
    expect(bodies).not.toContain('跟进：也查一下 Y');
    expect(bodies).toContain('上一轮指令');
  });

  /** 评审点名的 (c)：经回落起的回合中断后续跑——夹具（s0 窗 [T0+200, T0+280]） */
  function fallbackTurnThenInterrupt(T0: number): void {
    ownerRow('上一轮指令', T0 + 100);
    startStream('s0', T0 + 200);
    // 回合还在跑时用户发来一条；8 秒合批到期时车道已空 → 用它派发新回合 sx
    ownerRow('回落起的指令', T0 + 240);
    bumpStreamEventTs('s0', T0 + 280);
    endStream('s0', 'stop');
    startStream('sx', T0 + 300);
    bumpStreamEventTs('sx', T0 + 320);
    endStream('sx', 'interrupted');
  }

  it('R8-12 续跑形态：经回落起的回合中断后续跑 → 剔的是紧邻被排除族的输入行，不是更早的行', async () => {
    const T0 = Date.now();
    fallbackTurnThenInterrupt(T0);

    // resumeTurn 首条 user 携带的正是「回落起的指令」（族基行之前最近的一条
    // owner 行）——convCtx 里要剔的就是它
    const turn = await rebuildTurn('sx');
    expect(turn.messages[0]).toEqual({ role: 'user', content: '回落起的指令' });

    const bodies = rebuildSessionContext(SESSION_ID, {
      excludeTrailingOwnerRow: true,
      excludeFamilySsi: 'sx',
    }).messages.map((m) => m.content);
    expect(bodies).not.toContain('回落起的指令');
    expect(bodies).toContain('上一轮指令');
  });

  it('R8-13 续跑形态：被排除族之后还有更晚的用户行 → 仍剔紧邻该族的输入行，更晚的行保留', async () => {
    const T0 = Date.now();
    fallbackTurnThenInterrupt(T0);
    ownerRow('中断后又发的一条', T0 + 400);

    const turn = await rebuildTurn('sx');
    expect(turn.messages[0]).toEqual({ role: 'user', content: '回落起的指令' });

    const bodies = rebuildSessionContext(SESSION_ID, {
      excludeTrailingOwnerRow: true,
      excludeFamilySsi: 'sx',
    }).messages.map((m) => m.content);
    // 全局最后一个 owner 单位是「中断后又发的一条」——剔它就错了：输入行留在
    // convCtx 里与 resumeTurn.messages[0] 双拼，用户后发的那条反而被丢掉
    expect(bodies).not.toContain('回落起的指令');
    expect(bodies).toContain('上一轮指令');
    expect(bodies.filter((b) => b === '中断后又发的一条')).toHaveLength(1);
  });

  it('R8-14 续跑形态：人工答复起的回合（族基行之前紧邻的是 human_answer 系统行）→ 剔的是 resumeTurn 携带的那条 owner 行，答复行保留', async () => {
    const T0 = Date.now();
    ownerRow('原始指令', T0 + 100);
    startStream('s0', T0 + 200);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's0', delta: '请选择方案' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s0', T0 + 220);
    endStream('s0', 'stop');
    setStreamEventTs('s0', T0 + 280);
    // 人工答复（deliverHumanAnswer 落库形态）：sender='system' + human_answer +
    // 自带 streamSessionId。队长闲 → routeHumanAnswer 直接派发，答复回合的流 id
    // 就是它（与 agent 流行同 ssi 共存）；随后回合中断、任务被续跑
    const answer = insertMessage({
      sessionId: SESSION_ID,
      sender: 'system',
      eventType: 'human_answer',
      body: '答复：选方案 A',
      streamSessionId: 'sx',
    });
    startStream('sx', T0 + 350);
    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(T0 + 300, answer.id);
    bumpStreamEventTs('sx', T0 + 370);
    endStream('sx', 'interrupted');

    // resumeTurn 首条 user 携带的不是答复行（findTurnUserRow 只认 sender='owner'），
    // 是更早的「原始指令」——convCtx 里要剔的只能是它
    const turn = await rebuildTurn('sx');
    expect(turn.messages[0]).toEqual({ role: 'user', content: '原始指令' });

    const bodies = rebuildSessionContext(SESSION_ID, {
      excludeTrailingOwnerRow: true,
      excludeFamilySsi: 'sx',
    }).messages.map((m) => m.content);
    // 只按「紧邻该族的第一个 owner 单位」找，剔掉的是答复行：原指令与
    // resumeTurn.messages[0] 双拼，用户刚给的答复反而从续跑上下文里消失
    expect(bodies).not.toContain('原始指令');
    expect(bodies.filter((b) => b === '答复：选方案 A')).toHaveLength(1);
  });

  it('R8-15 续跑形态：被排除族之前没有可剔的 owner 单位（原指令已被压缩游标滤掉）→ 什么都不剔', () => {
    // session_compactions 有 FK → sessions（照 T5 前置 seed）
    getDb().prepare(
      `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
       VALUES ('ws-ctx', 'WS', '', '/tmp', 0, '@owner:s', 'x')`,
    ).run();
    getDb().prepare(
      `INSERT INTO sessions (id, workspace_id, title, kind, created_at, updated_at)
       VALUES (?, 'ws-ctx', 't', 'chat', 1000, 1000)`,
    ).run(SESSION_ID);

    const T0 = Date.now();
    ownerRow('原始指令', T0 + 100);
    startStream('sx', T0 + 200);
    bumpStreamEventTs('sx', T0 + 220);
    endStream('sx', 'interrupted');
    setStreamEventTs('sx', T0 + 280);
    ownerRow('中断后又发的一条', T0 + 300);
    // 压缩游标落在原指令之后、被中断族之前：下一轮拉到的行里，被排除族是第一个
    // 单位——它前面没有可剔的 owner 单位
    getDb().prepare(
      `INSERT INTO session_compactions (session_id, summary, covered_until, updated_at)
       VALUES (?, '已压缩', ?, ?)`,
    ).run(SESSION_ID, T0 + 150, T0 + 150);

    // 什么都不剔：不回退去剔「时序最后的 owner 单位」（那是用户中断后发的消息）
    const bodies = rebuildSessionContext(SESSION_ID, {
      excludeTrailingOwnerRow: true,
      excludeFamilySsi: 'sx',
    }).messages.map((m) => m.content);
    expect(bodies).toEqual(['[此前对话压缩摘要]\n已压缩', '中断后又发的一条']);
  });

  // === 续跑形态晚锚加固（整分支终审修复波，2026-12-19）===
  //
  // 族基行被 200 行拉取窗口滤掉时，被排除的族单位锚在族内更晚的行（#roll）上——
  // ③ 步从它往前找到的第一条 owner 行可能是族基行**之后**的未读插话，被当成当前轮
  // 输入剔掉。resumeTurn 首条 user 携带的输入行由 findTurnUserRow 选：只认
  // created_at <= 族基行时刻的 owner 行——晚于基行的行不可能是它选中的那条。
  // 触发源不止一种，本例只是用 200 行拉取窗口造出这个形态：压缩游标同样可能把
  // 基行滤掉而族内更晚的 #roll 行幸存（复审读码：kickoff 与族基行同毫秒写入、
  // 切点恰在 kickoff 之后；同一会话两条并发顶层流）。加固不依赖基行是被什么
  // 滤掉的——只比候选行与族基行的时刻。

  /** 基行被滤掉之后的共同尾巴：未读插话（无事件）→ 换行（族单位锚到 #roll1）→ 中断 */
  function lateAnchorTail(T0: number): void {
    ownerRow('未读插话', T0 + 240);
    __routeChunkToBufferForTest({ type: 'message_roll', streamSessionId: 'sx' });
    __flushEventBufferForTest();
    getDb()
      .prepare(`UPDATE messages SET created_at = ? WHERE stream_session_id = 'sx#roll1'`)
      .run(T0 + 250);
    endStream('sx', 'interrupted');
    setStreamEventTs('sx', T0 + 280);
  }

  it('R8-16 续跑形态：族基行被 200 行窗口滤掉、族单位锚在 #roll 行 → 不把基行之后的未读插话当输入行剔掉', async () => {
    const T0 = Date.now();
    ownerRow('原始指令', T0 + 100);
    startStream('sx', T0 + 200);
    // 200 行 #seg 快照行占满 200 行的拉取窗口：族基行与原指令行被滤出 rows，
    // 被排除的族单位改锚在族内更晚的 #roll1 行上（快照行步骤① 跳过、不占单位）
    for (let i = 0; i < 200; i++) {
      __routeChunkToBufferForTest({
        type: 'segment_boundary',
        streamSessionId: 'sx',
        segmentStreamSessionId: `sx#seg${i}`,
        segmentBody: '快照',
        segmentIndex: i,
      });
    }
    getDb()
      .prepare(`UPDATE messages SET created_at = ? WHERE stream_session_id LIKE 'sx#seg%'`)
      .run(T0 + 210);
    lateAnchorTail(T0);

    // resumeTurn 首条 user 携带的是原指令（findTurnUserRow 只认族基行时刻之前的
    // owner 行）——晚于基行的「未读插话」不是它
    const turn = await rebuildTurn('sx');
    expect(turn.messages[0]).toEqual({ role: 'user', content: '原始指令' });

    // convCtx 的 rows 里没有原指令行（被窗口滤掉）→ 什么都不该剔：未读插话照常渲染
    //（加固前：从锚在 #roll1 的族单位往前找到的第一条 owner 行就是它，被剔掉 → 空）
    const ctx = rebuildSessionContext(SESSION_ID, {
      excludeTrailingOwnerRow: true,
      excludeFamilySsi: 'sx',
    });
    expect(ctx.messages).toEqual([{ role: 'user', content: '未读插话' }]);
  });

  // === R8 匹配收紧（整分支终审修复波，2026-12-19）===
  //
  // 证据判定此前用「族内 steer 事件正文包含行正文」：没被读到的短插话（「继续」
  // 「好的」「停」）只要恰是同族另一条事件正文的子串，就被当成已渲染而跳过——与
  // 本分支修的生产问题（插话从后续回合的上下文里消失）同一类。实际链路里行正文
  // 与事件正文只有两种关系：相等（写行与 steer 用同一个字符串），或事件正文是周期
  // 合批体（router-service.mergedInjectBody：`[用户补充 i/n] 原文` 按 `\n\n` 拼接）。
  // 收紧为：相等，或行正文还原为合批体的某一段。判定单点 steer-evidence.ts。

  it('R8-17 匹配收紧：短插话是同族另一条 steer 事件正文的子串（非合批体）→ 不算证据，该行仍渲染', () => {
    const T0 = Date.now();
    ownerRow('查点资料', T0 + 100);
    startStream('s-r8-17', T0 + 200);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-r8-17', delta: '正在查询' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s-r8-17', T0 + 220);
    // 被读到的一条插话：owner 行 + 同文 steer 事件
    const READ = '请继续推进，不用等我确认';
    ownerRow(READ, T0 + 235);
    steerEvent('s-r8-17', READ);
    // 没被读到的短插话（预算耗尽 / 循环检测终止 / 进程崩溃——不产生事件）：
    // 正文恰是上一条的正文的子串
    ownerRow('继续', T0 + 240);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-r8-17', delta: '收到' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s-r8-17', T0 + 260);
    endStream('s-r8-17', 'stop');
    ownerRow('下一句', T0 + 300);

    const bodies = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true })
      .messages.map((m) => m.content);
    // 「继续」没有被读到、也没有东西替它渲染——必须留在上下文里
    //（改前：「继续」是 READ 的子串 → 被判已渲染 → 0 次）
    expect(bodies.filter((b) => b === '继续')).toHaveLength(1);
    // 被读到的那条照旧：行跳过、事件渲染恰 1 条
    expect(bodies.filter((b) => b === READ)).toHaveLength(0);
    expect(bodies.filter((b) => b === `[用户中途补充] ${READ}`)).toHaveLength(1);
  });

  it('R8-18 合批体含跨空行的多段原文 → 两条原行都按段还原认出、都跳过，事件渲染恰 1 条', () => {
    const T0 = Date.now();
    ownerRow('查点资料', T0 + 100);
    startStream('s-r8-18', T0 + 200);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-r8-18', delta: '正在查询' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s-r8-18', T0 + 220);
    // 周期 8 秒合批窗口内两条插话：第一条原文自带空行（多段），第二条是短句
    const FIRST = '第一段说明\n\n第二段说明';
    ownerRow(FIRST, T0 + 240);
    ownerRow('继续', T0 + 245);
    // 合批注入被读到：正文是 router-service.mergedInjectBody 的形状——原文里的
    // `\n\n` 与段间的 `\n\n` 同字符，还原必须按段首 `[用户补充 i/n] ` 切
    steerEvent('s-r8-18', `[用户补充 1/2] ${FIRST}\n\n[用户补充 2/2] 继续`);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-r8-18', delta: '收到' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s-r8-18', T0 + 260);
    endStream('s-r8-18', 'stop');
    ownerRow('下一句', T0 + 300);

    const bodies = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true })
      .messages.map((m) => m.content);
    expect(bodies.filter((b) => b === FIRST)).toHaveLength(0);
    expect(bodies.filter((b) => b === '继续')).toHaveLength(0);
    expect(bodies.filter((b) => b.startsWith('[用户中途补充]'))).toHaveLength(1);
    expect(bodies).toContain(`[用户中途补充] [用户补充 1/2] ${FIRST}\n\n[用户补充 2/2] 继续`);
  });

  // === 验收缺陷 D1：周期闭合后的回落派发（隔离实例验收，2026-12-19 修复波）===
  //
  // 冒烟证据（.omo/qa-reports/2026-12-16-user-interjection-response/evidence/
  // 429-s6-rows-timeline.txt）的行序：队长族收尾（族末事件 13:35:10.640）→ 用户行 M
  //（13:35:03.406，落在族窗内、没有 steer 事件——入队后 8 秒合批没赶上）→ 周期汇总
  // 行 S（13:35:10.677，空闲边沿闭合产卡）→ 回落派发的新回合（13:35:10.682）。
  // 普通形态此前只剔 rendered 里时序最后的 owner 单位：system 行同样映射为 user
  // 轮，被剔的是 S；M 是「窗内、无证据」的救回行（R8），留在 rendered 末尾，与新
  // 回合的正文（turnMessages）双拼。基线里 M 被只认时间窗的去重跳掉——双拼看出来
  // 是 R8 改证据式的副作用，不是回落派发本身的问题（R8-11 那种没有汇总行的回落
  // 形态一直是对的）。

  const D1_ORIGINAL = '再派应龙看一眼目录，等它交回再汇报。';
  const D1_FINAL = 'S6 收尾：子任务已交回。';
  const D1_INPUT = 'S6：刚才我连着插的两次话，你都看得到吗？';

  /** 队长族收尾：原指令 + 一段文本；族事件时刻整体锚定（族末事件时刻 = endTs） */
  function closedCycleFamily(T0: number, ssi: string): void {
    ownerRow(D1_ORIGINAL, T0 + 100);
    startStream(ssi, T0 + 200);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: ssi, delta: D1_FINAL });
    __flushEventBufferForTest();
    endStream(ssi, 'stop');
    setStreamEventTs(ssi, T0 + 280);
  }

  /** 周期汇总行——走真实写入方（cycle-summary.ts insertCycleSummary：sender='system'、
   *  event_type='cycle_summary'、无流 id）+ 显式时序；返回行正文 */
  function cycleSummaryRow(cycleNo: number, ts: number): string {
    const out = insertCycleSummary(SESSION_ID, cycleNo, [{ taskId: 'T-s6', outcome: 'accepted', note: '已返回' }], 'normal');
    expect(out.status).toBe('inserted');
    const row = getDb()
      .prepare(`SELECT id, body FROM messages WHERE session_id = ? AND event_type = 'cycle_summary'`)
      .get(SESSION_ID) as { id: string; body: string };
    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(ts, row.id);
    return row.body;
  }

  /** 普通形态（非叫起回合的 rebuildSessionContext 调用）下的上下文正文序列 */
  function normalFormBodies(): string[] {
    return rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true }).messages.map((m) => m.content);
  }

  it('R8-19 周期闭合后的回落派发：汇总行紧邻之前、落在上一族窗内的当前轮输入行随汇总行一并剔掉', () => {
    const T0 = Date.now();
    closedCycleFamily(T0, 's-r8-19');
    // 回合收尾期间用户插话：行落在族窗内 [T0+200, T0+280]，没有 steer 事件
    ownerRow(D1_INPUT, T0 + 240);
    // 空闲边沿闭合产卡；随后待注入的用户消息回流派发新回合——即本次重建所在的回合
    cycleSummaryRow(3, T0 + 300);

    const ctx = rebuildSessionContext(SESSION_ID, { excludeTrailingOwnerRow: true });
    // 历史到族末为止：M 只由本轮正文（turnMessages）携带，汇总行不进——与基线一致
    expect(ctx.messages).toEqual([
      { role: 'user', content: D1_ORIGINAL },
      { role: 'assistant', content: D1_FINAL },
    ]);
    expect(ctx.timestamps).toEqual([T0 + 100, T0 + 280]);
  });

  it('R8-20 汇总行之后另有用户行 → 只剔时序最后的那一条，汇总行照常进上下文', () => {
    const T0 = Date.now();
    closedCycleFamily(T0, 's-r8-20');
    const summaryBody = cycleSummaryRow(3, T0 + 300);
    ownerRow('闭合后另发的一句', T0 + 340);

    expect(normalFormBodies()).toEqual([D1_ORIGINAL, D1_FINAL, summaryBody]);
  });

  it('R8-21 只认紧邻：汇总行与更早的用户行之间隔着族 → 只剔汇总行，已被回答过的旧指令不动', () => {
    const T0 = Date.now();
    closedCycleFamily(T0, 's-r8-21a');
    // 硬超时闭合时队长闲 → 汇总行落在全部族窗之外；随后超时收尾叫起一个回合
    cycleSummaryRow(2, T0 + 300);
    startStream('s-r8-21b', T0 + 340);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-r8-21b', delta: '收尾：周期到时，已有结果如上。' });
    __flushEventBufferForTest();
    // 叫起回合在跑时用户在面板答复一张仍未决的卡：答复行落在该回合窗内
    //（deliverHumanAnswer 落库形态）——非 owner 的 system 行窗内即被去重，不在
    // rendered 里
    const answer = insertMessage({
      sessionId: SESSION_ID,
      sender: 'system',
      eventType: 'human_answer',
      body: '答复：按方案 A 处理',
      streamSessionId: 'ha-r8-21',
    });
    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(T0 + 360, answer.id);
    endStream('s-r8-21b', 'stop');
    setStreamEventTs('s-r8-21b', T0 + 400);

    // 该回合结束 → 空闲边沿叫起人工答复回合（routeUserChat，普通形态）：它的输入
    // 是答复正文（turnMessages），不是汇总行之前那条更早的用户行——跳过族往前找
    // 会把已被回答过的旧指令当成输入剔掉
    expect(normalFormBodies()).toEqual([D1_ORIGINAL, D1_FINAL, '收尾：周期到时，已有结果如上。']);
  });

  /** 交接行形状夹具（照抄 router-service.writeHandoffRows 落库形态：system + 无流
   *  id + taskId + handoff 标记）；返回行正文 */
  function waitingUserHandoffRow(ts: number): string {
    const body =
      '【需裁决】子 agent 在等用户答复，主 agent 结束时没有登记问题包，该链已随周期结束中止。你可以告诉主 agent 如何处理，或重新派发。';
    const row = insertMessage({
      sessionId: SESSION_ID,
      sender: 'system',
      eventType: 'm.room.message',
      body,
      taskId: 'T-ho-d1',
      contextJson: buildHandoffMeta({ kind: 'handoff', taskId: 'T-ho-d1', state: 'waiting_user' }),
    });
    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(ts, row.id);
    return body;
  }

  it('R8-22 边界（不越过系统行）：交接行夹在输入行与汇总行之间 → 只剔汇总行', () => {
    const T0 = Date.now();
    closedCycleFamily(T0, 's-r8-22');
    ownerRow(D1_INPUT, T0 + 240);
    // 空闲边沿闭合 d 步（本周期已提醒过）：先落交接行、再闭合
    const handoffBody = waitingUserHandoffRow(T0 + 290);
    cycleSummaryRow(3, T0 + 300);

    // 汇总行剔掉、交接行照常进上下文；输入行留在历史里（回落回合中与本轮正文
    // 双拼）——不越过系统行是控制者裁定的边界，本锁把它钉成有意识的取舍
    expect(normalFormBodies()).toEqual([D1_ORIGINAL, D1_FINAL, D1_INPUT, handoffBody]);
  });

  it('R8-23 周期锚点行（派发时落在族窗内）不挡在汇总行与输入行之间：窗内即被去重，输入行照剔', () => {
    const T0 = Date.now();
    closedCycleFamily(T0, 's-r8-23');
    ownerRow(D1_INPUT, T0 + 240);
    // 用户行之后队长在回合里又派了一次：锚点行由派发时的 maintainCycleAnchor 落库
    //（cycle-state.ts insertCycleAnchor），时刻在族窗内
    insertCycleAnchor(SESSION_ID, ['T-anchor']);
    getDb()
      .prepare(`UPDATE messages SET created_at = ? WHERE session_id = ? AND event_type = 'cycle_anchor'`)
      .run(T0 + 250, SESSION_ID);
    cycleSummaryRow(3, T0 + 300);

    expect(normalFormBodies()).toEqual([D1_ORIGINAL, D1_FINAL]);
  });

  it('R8-24 输入行落在族窗之外、紧邻汇总行（队长闲着等未决链时发来、硬超时在合批窗口内闭合）→ 同样随汇总行剔掉', () => {
    const T0 = Date.now();
    closedCycleFamily(T0, 's-r8-24');
    // 用户行落在全部族窗之外（族在 T0+280 收尾）。这一形态要成立，消息得落在
    //「族末事件已落盘、回合尚未结束」的间隙：routeUserChat 的探活（车道条目 +
    // 活跃回合都在）为活，消息才进 8 秒合批窗口；队长真空闲时探活失败、消息立即
    // 派发成它自己的回合，不会留到闭合。其后硬超时在窗口内到点闭合
    //（endCycle('timeout')）→ 待注入的用户消息回流派发。判据是紧邻，不是窗内
    ownerRow(D1_INPUT, T0 + 300);
    cycleSummaryRow(2, T0 + 340);

    // 基线在这一形态下同样双拼（出窗的行不被只认时间窗的去重跳掉）——修的是
    //「当前轮输入与本轮正文双拼」本身
    expect(normalFormBodies()).toEqual([D1_ORIGINAL, D1_FINAL]);
  });

  it('I1 回归锁：带 #roll 的族被压缩后下一轮不再复活（族时间戳 = endTs，coveredUntil 按其派生）', () => {
    // session_compactions 有 FK → sessions（照 T5 前置 seed）
    getDb().prepare(
      `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
       VALUES ('ws-ctx', 'WS', '', '/tmp', 0, '@owner:s', 'x')`,
    ).run();
    getDb().prepare(
      `INSERT INTO sessions (id, workspace_id, title, kind, created_at, updated_at)
       VALUES (?, 'ws-ctx', 't', 'chat', 1000, 1000)`,
    ).run(SESSION_ID);

    const T0 = Date.now();
    ownerRow('跑多步任务', T0 + 100);
    startStream('sr', T0 + 200);
    toolCall('sr', 'cr1', 'bash', { command: 'step1' });
    toolResult('sr', 'cr1', 'bash', 'step1-ok');
    // #roll 换行：后续事件落新行（行时刻晚于 base 行——旧 bug 的复活载体：
    // afterTs 只排除 base 行时 roll 行幸存，walk 经其重建整族）
    __routeChunkToBufferForTest({ type: 'message_roll', streamSessionId: 'sr' });
    __flushEventBufferForTest();
    getDb().prepare(
      `UPDATE messages SET created_at = ? WHERE stream_session_id LIKE ? || '#%'`,
    ).run(T0 + 300, 'sr');
    toolCall('sr', 'cr2', 'bash', { command: 'step2' });
    toolResult('sr', 'cr2', 'bash', 'step2-ok');
    endStream('sr', 'stop');
    setStreamEventTs('sr', T0 + 320);

    // 第一轮（未压缩）：族完整可见。族消息 timestamps 是 runCompaction 经
    // convTimes 派生 coveredUntil 的生产数据源——旧代码取 startTs（T0+200，
    // 能排除 base 行但排除不了 roll 行），新代码取 endTs（≥ 全部族行时刻）
    const ctx1 = rebuildSessionContext(SESSION_ID);
    const cr1Idx = ctx1.messages.findIndex((m) => m.toolCallId === 'cr1');
    expect(cr1Idx).toBeGreaterThan(0);
    const familyTs = ctx1.timestamps[cr1Idx]!;
    expect(familyTs).toBeGreaterThanOrEqual(T0 + 300); // ≥ roll 行时刻（旧代码红）

    // 模拟压缩落库：covered_until = 族时间戳（生产链 runCompaction 的派生形状）
    getDb().prepare(
      `INSERT INTO session_compactions (session_id, summary, covered_until, updated_at)
       VALUES (?, '多步任务已压缩', ?, ?)`,
    ).run(SESSION_ID, familyTs, familyTs);

    // 下一轮：族整族缺席、只剩摘要头（旧代码红：roll 行 created_at > startTs
    // 幸存 afterTs → walk 复活整族，与摘要头双内容）
    const ctx2 = rebuildSessionContext(SESSION_ID);
    expect(ctx2.messages).toHaveLength(1);
    expect(ctx2.messages[0]!.content).toContain('多步任务已压缩');
    expect(ctx2.messages.some((m) => m.toolCallId === 'cr1' || m.toolCallId === 'cr2')).toBe(false);
  });
});

// === 多模态近 2 轮重发（Task 9，spec 2026-09-26-image-input-multimodal §9）===
//
// rebuildSessionContext 产 imageReplayTargets（owner 轮定位元数据，同步零 IO），
// applyRecentImageReplay 按 {vision, budget} 异步读取并附图（expander 复用：
// WorkspaceFS + 8MB cap + 失败剔除）。保真度：真实 workspace 目录 + 真实文件，
// 不 mock fs（momo-test-rules）。
describe('applyRecentImageReplay（近 2 轮图片重发窗口）', () => {
  const WS_ID = 'ws-img-replay';
  let wsDir: string;

  beforeEach(() => {
    wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-img-replay-'));
    getDb().prepare(
      `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, 'WS', ?, '@o')`,
    ).run(WS_ID, wsDir);
  });

  afterEach(() => {
    fs.rmSync(wsDir, { recursive: true, force: true });
  });

  /** 写一张「图片」文件（expander 按扩展名映射 mime，内容不校验） */
  function writeImage(name: string, byte: number): void {
    fs.writeFileSync(path.join(wsDir, name), Buffer.from([byte]));
  }

  /** 带 images context_json 的 owner 行（字段对齐 sendUserMessage 落库形态） */
  function ownerRowWithImages(body: string, ts: number, images: string[]): void {
    const row = insertMessage({
      sessionId: SESSION_ID,
      sender: 'owner',
      eventType: 'm.room.message',
      body,
      workspaceId: WS_ID,
      contextJson: JSON.stringify({
        skills: [],
        files: [],
        images: images.map((p) => ({ path: p, w: 100, h: 80 })),
      }),
    });
    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(ts, row.id);
  }

  it('近 2 轮带图 user 消息恢复 images，第 3 轮不恢复（窗口边界）', async () => {
    const T0 = Date.now();
    writeImage('old.png', 1);
    writeImage('mid.png', 2);
    writeImage('new.png', 3);
    ownerRowWithImages('第一轮', T0 + 100, ['old.png']);
    ownerRowWithImages('第二轮', T0 + 200, ['mid.png']);
    ownerRowWithImages('第三轮', T0 + 300, ['new.png']);

    const ctx = rebuildSessionContext(SESSION_ID);
    await applyRecentImageReplay(ctx, { vision: true, budget: 6 });

    const msgs = ctx.messages;
    expect(msgs).toHaveLength(3);
    // 最新两条 user 消息带图（新→旧：第三轮 / 第二轮）
    expect(msgs[2]!.images).toHaveLength(1);
    expect(msgs[2]!.images![0]).toMatchObject({ mime: 'image/png', w: 100, h: 80, path: 'new.png' });
    expect(msgs[2]!.images![0]!.base64).toBe(Buffer.from([3]).toString('base64'));
    expect(msgs[1]!.images).toHaveLength(1);
    expect(msgs[1]!.images![0]).toMatchObject({ path: 'mid.png' });
    // 第 3 轮（最旧）不恢复——正文锚点由 T7 序列化承载
    expect(msgs[0]!.images).toBeUndefined();
  });

  it('vision=false → 全部不恢复（非视觉模型不带图）', async () => {
    const T0 = Date.now();
    writeImage('a.png', 1);
    ownerRowWithImages('第一轮', T0 + 100, ['a.png']);
    ownerRowWithImages('第二轮', T0 + 200, ['a.png']);

    const ctx = rebuildSessionContext(SESSION_ID);
    await applyRecentImageReplay(ctx, { vision: false, budget: 6 });

    expect(ctx.messages.every((m) => m.images === undefined)).toBe(true);
  });

  it('预算上限：当前轮已占 2，窗口 3+2 → 只恢复 4 张，最旧的先丢', async () => {
    const T0 = Date.now();
    for (const [i, name] of ['w1.png', 'w2.png', 'n1.png', 'n2.png', 'n3.png'].entries()) {
      writeImage(name, i + 1);
    }
    ownerRowWithImages('上上轮', T0 + 100, ['w1.png', 'w2.png']);
    ownerRowWithImages('上一轮', T0 + 200, ['n1.png', 'n2.png', 'n3.png']);

    const ctx = rebuildSessionContext(SESSION_ID);
    // 当前轮（Task 8 注入）已带 2 张 → 重发窗口余量 6-2=4
    await applyRecentImageReplay(ctx, { vision: true, budget: 4 });

    // 最新窗口消息整份保留（3 张）
    expect(ctx.messages[1]!.images).toHaveLength(3);
    // 较旧窗口消息只余 1 张（其第 1 张），第 2 张被丢（oldest dropped）
    expect(ctx.messages[0]!.images).toHaveLength(1);
    expect(ctx.messages[0]!.images![0]).toMatchObject({ path: 'w1.png' });
    // 窗口累计恰为预算 4
    const total = ctx.messages.reduce((n, m) => n + (m.images?.length ?? 0), 0);
    expect(total).toBe(4);
  });

  it('budget=0（当前轮占满）→ 窗口不附图', async () => {
    const T0 = Date.now();
    writeImage('a.png', 1);
    ownerRowWithImages('第一轮', T0 + 100, ['a.png']);
    ownerRowWithImages('第二轮', T0 + 200, ['a.png']);

    const ctx = rebuildSessionContext(SESSION_ID);
    await applyRecentImageReplay(ctx, { vision: true, budget: 0 });

    expect(ctx.messages.every((m) => m.images === undefined)).toBe(true);
  });

  it('读取失败（文件被删）→ 该图剔除不阻塞，其余照常恢复', async () => {
    const T0 = Date.now();
    writeImage('ok.png', 1);
    // 'gone.png' 不写盘——rebuild 时读取失败 → 剔除 + warn
    ownerRowWithImages('第一轮', T0 + 100, ['gone.png']);
    ownerRowWithImages('第二轮', T0 + 200, ['ok.png']);

    const ctx = rebuildSessionContext(SESSION_ID);
    await applyRecentImageReplay(ctx, { vision: true, budget: 6 });

    // 失败轮：无 images 字段（不产空数组占位）
    expect(ctx.messages[0]!.images).toBeUndefined();
    // 健全轮：照常恢复
    expect(ctx.messages[1]!.images).toHaveLength(1);
    expect(ctx.messages[1]!.images![0]).toMatchObject({ path: 'ok.png' });
  });

  it('无图会话（imageReplayTargets 缺省 / 空）→ no-op 零变化', async () => {
    const T0 = Date.now();
    ownerRow('纯文本第一轮', T0 + 100);
    ownerRow('纯文本第二轮', T0 + 200);

    const ctx = rebuildSessionContext(SESSION_ID);
    const before = JSON.stringify(ctx.messages);
    await applyRecentImageReplay(ctx, { vision: true, budget: 6 });
    expect(JSON.stringify(ctx.messages)).toBe(before);
  });

  it('fix M1 组合：压缩摘要头在场 + 带图轮 → images 落 user 消息（unshift 下标修正不漂移）', async () => {
    // 摘要头 unshift 使 messages 整体 +1——若 msgIndex 修正缺失，图会错附到
    // 前一条 assistant 消息（部分平台 400）。组合锁：头 + 带图轮 + assistant 族。
    const T0 = Date.now();
    writeImage('h1.png', 1);
    writeImage('h2.png', 2);
    // 压缩摘要（生产形态：session_compactions 行 + sessions 前置）
    getDb().prepare(
      `INSERT INTO sessions (id, workspace_id, title, kind, created_at, updated_at)
       VALUES (?, 'ws-img-replay', 't', 'chat', 1000, 1000)`,
    ).run(SESSION_ID);
    getDb().prepare(
      `INSERT INTO session_compactions (session_id, summary, covered_until, updated_at)
       VALUES (?, '更早轮已压缩', ?, ?)`,
    ).run(SESSION_ID, T0 - 1, T0 - 1);
    ownerRowWithImages('第一轮', T0 + 100, ['h1.png']);
    // 带图轮后跟一个 assistant 族（错位受害者：无修正时 h1 会附到它头上）
    startStream('sf', T0 + 150);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'sf', delta: '答一' });
    __flushEventBufferForTest();
    bumpStreamEventTs('sf', T0 + 160);
    endStream('sf', 'stop');
    setStreamEventTs('sf', T0 + 170);
    ownerRowWithImages('第二轮', T0 + 200, ['h2.png']);

    const ctx = rebuildSessionContext(SESSION_ID);
    await applyRecentImageReplay(ctx, { vision: true, budget: 6 });

    // messages = [摘要头(user), 第一轮(user), assistant, 第二轮(user)]
    expect(ctx.messages).toHaveLength(4);
    expect(ctx.messages[0]!.content).toContain('更早轮已压缩');
    expect(ctx.messages[0]!.images).toBeUndefined();
    expect(ctx.messages[1]!.content).toBe('第一轮');
    expect(ctx.messages[1]!.images).toHaveLength(1);
    expect(ctx.messages[1]!.images![0]).toMatchObject({ path: 'h1.png' });
    expect(ctx.messages[2]).toMatchObject({ role: 'assistant', content: '答一' });
    expect(ctx.messages[2]!.images).toBeUndefined();
    expect(ctx.messages[3]!.content).toBe('第二轮');
    expect(ctx.messages[3]!.images).toHaveLength(1);
    expect(ctx.messages[3]!.images![0]).toMatchObject({ path: 'h2.png' });
  });

  /** 回执行行形状夹具（照抄 persistChainReceipt D18 后形态：system + 无流 id + 回执标记） */
  function receiptRow(taskId: string, ts: number): void {
    const row = insertMessage({
      sessionId: SESSION_ID,
      sender: 'system',
      eventType: 'm.room.message',
      body:
        `【dispatch 回执自动送达】任务链 ${taskId}（第 1 轮）已完成（工具调用 1 次）。\n` +
        '--- 回执正文 ---\n结果\n--- 回执结束 ---\n',
      taskId,
      contextJson: buildReceiptMeta({ kind: 'receipt', taskId, round: 1, status: 'completed' }),
    });
    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(ts, row.id);
  }

  /** 交接行形状夹具（照抄 writeHandoffRows 落库形态：system + 无流 id + handoff
   *  标记；写侧只产 waiting_leader / waiting_user 两态——「待验收」行已退役） */
  function handoffRow(taskId: string, state: 'waiting_leader' | 'waiting_user', ts: number): void {
    const row = insertMessage({
      sessionId: SESSION_ID,
      sender: 'system',
      eventType: 'm.room.message',
      body:
        state === 'waiting_leader'
          ? `【需裁决】子 agent 在等一个裁决，主 agent 结束时未处理，该链已随周期结束中止。你可以告诉主 agent 如何决定，或重新派发。`
          : `【需裁决】子 agent 在等用户答复，主 agent 结束时没有登记问题包，该链已随周期结束中止。你可以告诉主 agent 如何处理，或重新派发。`,
      taskId,
      contextJson: buildHandoffMeta({ kind: 'handoff', taskId, state }),
    });
    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(ts, row.id);
  }

  it('N-6 交接行不占图片重发窗口位：带图用户轮 + 交接行 + 无图新消息 → 窗口仍含该带图用户轮', async () => {
    const T0 = Date.now();
    writeImage('u1.png', 1);
    ownerRowWithImages('第一轮带图', T0 + 100, ['u1.png']);
    startStream('s-ho', T0 + 150);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-ho', delta: '答一' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s-ho', T0 + 160);
    endStream('s-ho', 'stop');
    setStreamEventTs('s-ho', T0 + 170);
    // 周期闭合：交接行落库（用户轮形态但不带 MessageContext；现役 waiting_leader
    // 形态——「待验收」行已退役）
    handoffRow('T-ho-1', 'waiting_leader', T0 + 200);
    // 闭合后用户发一条不带图的新消息——若无排除，交接行会挤占窗口位，
    // 「第一轮带图」被挤出「近 2 轮」不再重发
    ownerRow('闭合后追问', T0 + 300);

    const ctx = rebuildSessionContext(SESSION_ID);
    // 交接行不进 targets：窗口 = [第一轮带图, 闭合后追问]（变异：去掉排除 →
    // targets 变 3 个，slice(-2) 后带图轮出局）
    expect(ctx.imageReplayTargets).toHaveLength(2);
    expect(ctx.imageReplayTargets!.map((t) => t.contextJson)).toEqual([
      expect.stringContaining('u1.png'),
      null,
    ]);
    await applyRecentImageReplay(ctx, { vision: true, budget: 6 });
    expect(ctx.messages[0]!.images).toHaveLength(1);
    expect(ctx.messages[0]!.images![0]).toMatchObject({ path: 'u1.png' });
    // 交接行在上下文里（作为用户轮），但不带图
    const handoffMsg = ctx.messages.find(
      (m) => typeof m.content === 'string' && m.content.includes('【需裁决】子 agent 在等一个裁决'),
    );
    expect(handoffMsg).toBeDefined();
    expect(handoffMsg!.images).toBeUndefined();
  });

  it('回执行不占图片重发窗口位：带图用户轮 + 两条回执行 → 窗口仍含该用户轮（I-2）', async () => {
    const T0 = Date.now();
    writeImage('u1.png', 1);
    ownerRowWithImages('第一轮带图', T0 + 100, ['u1.png']);
    startStream('s-rr', T0 + 150);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-rr', delta: '派发完成' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s-rr', T0 + 160);
    endStream('s-rr', 'stop');
    setStreamEventTs('s-rr', T0 + 170);
    // 派发收工：两条回执行在空闲时落库（D11 即时落行的典型时序）
    receiptRow('T-rr-1', T0 + 200);
    receiptRow('T-rr-2', T0 + 300);

    const ctx = rebuildSessionContext(SESSION_ID);
    await applyRecentImageReplay(ctx, { vision: true, budget: 6 });

    // 修复前：targets = [用户轮, 回执行, 回执行]，slice(-2) 窗口后用户轮被挤出
    // ——汇总回合丢图。修复后：回执行不进 targets，窗口恰为该用户轮，图照常恢复
    expect(ctx.imageReplayTargets).toHaveLength(1);
    expect(ctx.imageReplayTargets![0]!.workspaceId).toBe(WS_ID);
    expect(ctx.imageReplayTargets![0]!.contextJson).toContain('u1.png');
    expect(ctx.messages[0]!.content).toBe('第一轮带图');
    expect(ctx.messages[0]!.images).toHaveLength(1);
    expect(ctx.messages[0]!.images![0]).toMatchObject({ path: 'u1.png' });
  });

  it('反向对照：两条带图用户轮间夹回执行 → 窗口仍是那两条用户轮（I-2）', async () => {
    const T0 = Date.now();
    writeImage('a.png', 1);
    writeImage('b.png', 2);
    ownerRowWithImages('第一轮', T0 + 100, ['a.png']);
    startStream('s-rr2a', T0 + 150);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-rr2a', delta: '答一' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s-rr2a', T0 + 160);
    endStream('s-rr2a', 'stop');
    setStreamEventTs('s-rr2a', T0 + 170);
    receiptRow('T-rc-1', T0 + 200);
    ownerRowWithImages('第二轮', T0 + 300, ['b.png']);
    startStream('s-rr2b', T0 + 350);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-rr2b', delta: '答二' });
    __flushEventBufferForTest();
    bumpStreamEventTs('s-rr2b', T0 + 360);
    endStream('s-rr2b', 'stop');
    setStreamEventTs('s-rr2b', T0 + 370);
    receiptRow('T-rc-2', T0 + 400);

    const ctx = rebuildSessionContext(SESSION_ID);

    // 窗口 = 最后 2 个「用户轮」目标：夹在中间的回执行不挤占——两轮带图消息
    // 都在窗口内（修复前 targets 被 2 条回执行顶掉，两条用户轮全部出局）
    expect(ctx.imageReplayTargets).toHaveLength(2);
    expect(ctx.imageReplayTargets![0]!.contextJson).toContain('a.png');
    expect(ctx.imageReplayTargets![1]!.contextJson).toContain('b.png');
  });
});
