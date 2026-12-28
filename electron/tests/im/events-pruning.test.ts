// electron/tests/im/events-pruning.test.ts
//
// session:getMessages 事件裁剪契约（工作空间切换卡顿修复 + C 方案压缩快照，
// 2026-09-25）：
// 根因——withEvents 对全部（≤1000 条）消息逐条拉全量事件（流式逐 token 落一行，
// 重会话 45 万事件）+ 每行 JSON.parse + 全量 IPC clone → 主进程事件循环阻塞 1-3s。
//
// 新契约（eventsByMessage 裁剪规则，两端同改——boundary-rules）：
//   1. 最近 fullRecentCount（缺省 30）条消息：全量事件（流式候选 + 即时上下文）
//   2. 单消息事件数 > perMessageCap（缺省 2000）或更早消息：压缩快照
//      （终态游程合并——连续 thinking/text delta 合一、结构事件保留；
//      交错顺序保真，thinking/正文/工具卡全量在场）
//   3. 零事件消息：key 省略（renderer 静态气泡渲染 body）
//
// 本文件对真实 SQLite 锁契约，并用 renderer aggregateEvents 做端到端消费断言
//（压缩事件的聚合等价性由 tests/storage/event-compaction.test.ts 契约锁覆盖）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  insertMessage,
  listMessagesBySession,
} from '../../src/main/storage/messages/repo';
import {
  insertEventBatch,
  listEventsByMessage,
} from '../../src/main/storage/messages/events-repo';
import {
  buildEventsByMessage,
  buildWireEventsAndSnapshots,
} from '../../src/main/im/events-pruning';
import { getCompactSnapshots, backfillCompactSnapshots } from '../../src/main/storage/messages/event-compaction';
import {
  aggregateEvents,
  createStreamAggregatorFromState,
} from '../../../renderer/src/lib/stream-aggregator';
import type { MessageEventRow } from '../../src/main/storage/messages/events-repo';

const tmpRoot = path.join(os.tmpdir(), `ap-pruning-${Date.now()}`);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 确定性时间戳：插入后显式 UPDATE created_at（insertMessage 用 Date.now()，
 *  同毫秒插入会让「最近 K 条」窗口判定不稳定） */
function backdateCreated(msgId: string, createdAt: number): void {
  getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(createdAt, msgId);
}

function ev(messageId: string, seq: number, eventType: MessageEventRow['eventType'], payload: Record<string, unknown>): Omit<MessageEventRow, 'id' | 'createdAt'> {
  return { messageId, seq, eventType, payload };
}

describe('buildEventsByMessage — 事件裁剪契约（压缩快照）', () => {
  it('最近窗口小消息全量；更早/巨型消息压缩快照（thinking/正文/工具全量保序）；零事件消息省略 key', async () => {
    // 旧消息：thinking + text 增量 + 工具调用 + final（交错执行流形态）
    const old = insertMessage({
      sessionId: 's1', sender: '@bot:home', eventType: 'm.room.message',
      body: '旧消息正文全文', streamSessionId: 'ss-old', status: 'done',
    });
    backdateCreated(old.id, 1000);
    insertEventBatch([
      ev(old.id, 0, 'thinking_delta', { delta: '思考' }),
      ev(old.id, 1, 'text_delta', { delta: '旧消息' }),
      ev(old.id, 2, 'text_delta', { delta: '正文全文' }),
      ev(old.id, 3, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: { cmd: 'ls' } }),
      ev(old.id, 4, 'tool_call_result', { callId: 'c1', result: 'a.txt', success: true }),
      ev(old.id, 5, 'final', { status: 'done' }),
    ]);

    // 巨型消息：52 delta（> 注入 cap=50），带 thinking——走压缩快照
    const giant = insertMessage({
      sessionId: 's1', sender: '@bot:home', eventType: 'm.room.message',
      body: '巨型消息正文', streamSessionId: 'ss-giant', status: 'done',
    });
    backdateCreated(giant.id, 2000);
    insertEventBatch([
      ev(giant.id, 0, 'thinking_delta', { delta: '巨型思考' }),
      ...Array.from({ length: 51 }, (_, i) => ev(giant.id, i + 1, 'text_delta', { delta: `块${i}` })),
      ev(giant.id, 52, 'final', { status: 'done' }),
    ]);

    // 最近消息：小体量，应拿全量
    const recent = insertMessage({
      sessionId: 's1', sender: '@bot:home', eventType: 'm.room.message',
      body: '最近消息', streamSessionId: 'ss-recent', status: 'done',
    });
    backdateCreated(recent.id, 3000);
    insertEventBatch([
      ev(recent.id, 0, 'text_delta', { delta: '最' }),
      ev(recent.id, 1, 'text_delta', { delta: '近消息' }),
      ev(recent.id, 2, 'final', { status: 'done' }),
    ]);

    // 零事件消息：key 省略
    const empty = insertMessage({
      sessionId: 's1', sender: 'owner', eventType: 'm.room.message',
      body: '纯文本', streamSessionId: null, status: 'done',
    });
    backdateCreated(empty.id, 500);

    const messages = listMessagesBySession('s1');
    expect(messages.map((m) => m.id)).toEqual([empty.id, old.id, giant.id, recent.id]);

    // fullRecentCount=1（仅最后一条全量）+ perMessageCap=50（giant 53 事件走快照）
    const eventsByMessage = await buildEventsByMessage(messages, { fullRecentCount: 1, perMessageCap: 50 });

    // 1) 最近小消息：全量（delta 原样）
    const recentEvents = eventsByMessage[recent.id] ?? [];
    expect(recentEvents.map((e) => e.eventType)).toEqual(['text_delta', 'text_delta', 'final']);

    // 2) 更早消息：压缩快照——thinking/正文/工具/final 全量在场且保序
    const oldEvents = eventsByMessage[old.id] ?? [];
    expect(oldEvents.map((e) => e.eventType)).toEqual([
      'thinking_delta', 'text_delta', 'tool_call_start', 'tool_call_result', 'final',
    ]);
    expect(oldEvents[1]!.payload.delta).toBe('旧消息正文全文'); // 连续 text 游程合一

    // 3) 巨型消息（最近窗口判定内但超 cap）：压缩快照（53 → 3）
    const giantEvents = eventsByMessage[giant.id] ?? [];
    expect(giantEvents.map((e) => e.eventType)).toEqual(['thinking_delta', 'text_delta', 'final']);
    expect(giantEvents[0]!.payload.delta).toBe('巨型思考');
    expect(giantEvents[1]!.payload.delta).toBe(
      Array.from({ length: 51 }, (_, i) => `块${i}`).join(''),
    );

    // 4) 零事件消息：key 省略
    expect(eventsByMessage[empty.id]).toBeUndefined();

    // 5) 端到端消费：压缩事件 → 交错时间线完整还原（不依赖 body 回退）
    const agg = aggregateEvents(oldEvents);
    expect(agg.status).toBe('done');
    expect(agg.thinking).toBe('思考');
    expect(agg.text).toBe('旧消息正文全文');
    expect(agg.toolCalls).toHaveLength(1);
    expect(agg.toolCalls[0]?.result).toBe('a.txt');
    // 交错顺序：thinking → text → tool（与流式时一致）
    expect(agg.segments.map((s) => s.kind)).toEqual(['thinking', 'text', 'tool_call']);

    // 6) 快照已落库（第二次调用走直读）
    expect(getCompactSnapshots([old.id, giant.id]).get(old.id)).toEqual(oldEvents);
  });

  it('fullRecentCount=0（loadOlder 语义）：全部消息走压缩快照', async () => {
    const m1 = insertMessage({
      sessionId: 's2', sender: '@bot:home', eventType: 'm.room.message',
      body: '历史', streamSessionId: 'ss-1', status: 'done',
    });
    insertEventBatch([
      ev(m1.id, 0, 'text_delta', { delta: '历' }),
      ev(m1.id, 1, 'text_delta', { delta: '史' }),
      ev(m1.id, 2, 'final', { status: 'done' }),
    ]);

    const eventsByMessage = await buildEventsByMessage(listMessagesBySession('s2'), { fullRecentCount: 0 });
    // 压缩快照：text 游程合一
    expect(eventsByMessage[m1.id]?.map((e) => e.eventType)).toEqual(['text_delta', 'final']);
    expect(eventsByMessage[m1.id]?.[0]?.payload.delta).toBe('历史');
  });

  it('空消息列表 → 空对象（防炸）', async () => {
    expect(await buildEventsByMessage([])).toEqual({});
  });

  it('消息事件数恰等于 cap：不降级（边界含）', async () => {
    const m = insertMessage({
      sessionId: 's3', sender: '@bot:home', eventType: 'm.room.message',
      body: 'x', streamSessionId: 'ss-3', status: 'done',
    });
    insertEventBatch([
      ...Array.from({ length: 50 }, (_, i) => ev(m.id, i, 'text_delta', { delta: 'x' })),
      ev(m.id, 50, 'final', { status: 'done' }),
    ]);
    // 51 事件 > cap=50 走快照；改 cap=51 恰好不降级（全量——delta 原样多条）
    const eventsByMessage = await buildEventsByMessage(listMessagesBySession('s3'), { fullRecentCount: 1, perMessageCap: 51 });
    expect(eventsByMessage[m.id]).toHaveLength(51);
  });
});

describe('流式巨消息不降级（2026-09-26 任务框丢失 P0）', () => {
  it('status=streaming 且超 cap → 全量事件直供 + 不落压缩快照（流中快照会把工具卡截死）', async () => {
    const live = insertMessage({
      sessionId: 's4', sender: '@bot:home', eventType: 'm.room.message',
      body: '', streamSessionId: 'ss-live', status: 'streaming',
    });
    const liveEvents = [
      ev(live.id, 0, 'thinking_delta', { delta: '思考' }),
      ...Array.from({ length: 60 }, (_, i) => ev(live.id, i + 1, 'text_delta', { delta: `t${i}` })),
      ev(live.id, 61, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: { cmd: 'ls' } }),
      ev(live.id, 62, 'tool_call_result', { callId: 'c1', result: 'ok', success: true }),
    ];
    insertEventBatch(liveEvents);

    const eventsByMessage = await buildEventsByMessage(listMessagesBySession('s4'), {
      fullRecentCount: 5,
      perMessageCap: 50,
    });

    // 全量直供：原始条数、无游程合并（63 条原样）
    expect(eventsByMessage[live.id]).toHaveLength(63);
    expect(eventsByMessage[live.id]?.filter((e) => e.eventType.startsWith('tool'))).toHaveLength(2);
    // 不为流式消息落快照——终态化由 finalize 钩子补写完整版
    expect(getCompactSnapshots([live.id]).has(live.id)).toBe(false);
  });

  it('同一消息终态化后（status=done）→ 恢复压缩快照降级（原语义回归保护）', async () => {
    const done = insertMessage({
      sessionId: 's5', sender: '@bot:home', eventType: 'm.room.message',
      body: '终态巨消息', streamSessionId: 'ss-done', status: 'done',
    });
    insertEventBatch([
      ev(done.id, 0, 'thinking_delta', { delta: '思考' }),
      ...Array.from({ length: 60 }, (_, i) => ev(done.id, i + 1, 'text_delta', { delta: `t${i}` })),
      ev(done.id, 61, 'final', { status: 'done' }),
    ]);
    const eventsByMessage = await buildEventsByMessage(listMessagesBySession('s5'), {
      fullRecentCount: 5,
      perMessageCap: 50,
    });
    // 压缩快照：text 游程合一（63 → 3）
    expect(eventsByMessage[done.id]?.map((e) => e.eventType)).toEqual(['thinking_delta', 'text_delta', 'final']);
  });
});

// === thinking wire 截断两端契约（2026-10-14 会话切换延迟修复 P0-2）===
// 真机剖析：spring-mcp 39.5 万事件 / 10.4MB，thinking 全文 ≈ 4.8MB 全量跨 IPC。
// 契约：历史加载（buildEventsByMessage）对终态消息截断 thinking 至预算 + marker；
// 展开侧（session:getMessageThinking，经 backfillCompactSnapshots 同源）回全量
// 游程——两侧同 seq，renderer expandThinking 按 seq 归并后聚合等价全量。
describe('thinking wire 截断两端契约（P0-2）', () => {
  it('终态巨 thinking → wire 截断 + marker；全量 runs 回填后聚合等价全量（round-trip）', async () => {
    const big = insertMessage({
      sessionId: 's6', sender: '@bot:home', eventType: 'm.room.message',
      body: '', streamSessionId: 'ss-big', status: 'done',
    });
    const fullThinking = '思'.repeat(8000);
    insertEventBatch([
      ev(big.id, 0, 'thinking_delta', { delta: fullThinking }),
      ev(big.id, 1, 'text_delta', { delta: '正文全文' }),
      ev(big.id, 2, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: {} }),
      ev(big.id, 3, 'tool_call_result', { callId: 'c1', result: 'ok', success: true }),
      ev(big.id, 4, 'final', { status: 'done' }),
    ]);

    const eventsByMessage = await buildEventsByMessage(listMessagesBySession('s6'));

    // 1) wire 侧：thinking 截至预算 + marker 携全量字符数；其余事件不受影响
    const wire = eventsByMessage[big.id]!;
    const wireThinking = wire
      .filter((e) => e.eventType === 'thinking_delta')
      .map((e) => (e.payload as { delta: string }).delta)
      .join('');
    expect(wireThinking.length).toBeLessThanOrEqual(2000);
    const marker = wire.find((e) => e.eventType === 'thinking_truncated');
    expect(marker?.payload.fullChars).toBe(8000);
    expect(wire.filter((e) => e.eventType === 'tool_call_start')).toHaveLength(1);

    // 2) renderer 聚合：截断标志置位、thinking 为预览、正文/工具不受截断影响
    const truncatedAgg = aggregateEvents(wire);
    expect(truncatedAgg.thinkingTruncated).toBe(true);
    expect(truncatedAgg.thinkingFullChars).toBe(8000);
    expect(truncatedAgg.thinking.length).toBeLessThanOrEqual(2000);
    expect(truncatedAgg.text).toBe('正文全文');
    expect(truncatedAgg.toolCalls).toHaveLength(1);

    // 3) 展开侧（getMessageThinking 同源：backfillCompactSnapshots 快照 →
    //    thinking 游程 runs，seq 与截断版同源）→ 聚合等价全量
    const snapshotEvents = backfillCompactSnapshots([big.id]).get(big.id) ?? [];
    const runs = snapshotEvents
      .filter((e) => e.eventType === 'thinking_delta')
      .map((e) => ({ seq: e.seq, delta: (e.payload as { delta: string }).delta }));
    expect(runs.reduce((n, r) => n + r.delta.length, 0)).toBe(8000);

    // renderer expandThinking 归并语义（seq 剔除替换后重聚合）
    const merged = [
      ...wire.filter((e) => e.eventType !== 'thinking_delta' && e.eventType !== 'thinking_truncated'),
      ...runs.map((r, i) => ({
        id: `full-${i}`, messageId: big.id, seq: r.seq,
        eventType: 'thinking_delta' as const, payload: { delta: r.delta },
        createdAt: 0,
      })),
    ].sort((a, b) => a.seq - b.seq);
    const fullAgg = aggregateEvents(merged);
    expect(fullAgg.thinkingTruncated).toBeUndefined();
    expect(fullAgg.thinking).toBe(fullThinking);
    expect(fullAgg.text).toBe('正文全文');
    expect(fullAgg.toolCalls).toHaveLength(1);
  });

  it('流式巨 thinking 不截断（实时路径保护——live 视图完整）', async () => {
    const live = insertMessage({
      sessionId: 's7', sender: '@bot:home', eventType: 'm.room.message',
      body: '', streamSessionId: 'ss-live2', status: 'streaming',
    });
    insertEventBatch([
      ev(live.id, 0, 'thinking_delta', { delta: '考'.repeat(8000) }),
      ev(live.id, 1, 'text_delta', { delta: '进行中' }),
    ]);
    const eventsByMessage = await buildEventsByMessage(listMessagesBySession('s7'));
    const agg = aggregateEvents(eventsByMessage[live.id]!);
    expect(agg.thinking).toHaveLength(8000);
    expect(agg.thinkingTruncated).toBeUndefined();
  });
});

// === tool_call_result wire 截断两端契约（第二刀 round-trip）===
describe('tool_call_result wire 截断两端契约', () => {
  it('终态巨结果 → wire 每条截至预算 + 内嵌标志；全量回填替换后聚合等价（round-trip）', async () => {
    const big = insertMessage({
      sessionId: 's8', sender: '@bot:home', eventType: 'm.room.message',
      body: '', streamSessionId: 'ss-tools', status: 'done',
    });
    const fullA = 'A'.repeat(5000);
    const fullB = 'B'.repeat(1200);
    insertEventBatch([
      ev(big.id, 0, 'tool_call_start', { callId: 'ca', toolName: 'bash', args: {} }),
      ev(big.id, 1, 'tool_call_result', { callId: 'ca', result: fullA, success: true }),
      ev(big.id, 2, 'thinking_delta', { delta: '思考' }),
      ev(big.id, 3, 'tool_call_start', { callId: 'cb', toolName: 'read_file', args: {} }),
      ev(big.id, 4, 'tool_call_result', { callId: 'cb', result: fullB, success: true }),
      ev(big.id, 5, 'final', { status: 'done' }),
    ]);

    const eventsByMessage = await buildEventsByMessage(listMessagesBySession('s8'));
    const wire = eventsByMessage[big.id]!;

    // 1) wire 侧：两条各自截至预算、标志内嵌、事件数不变
    const resA = wire.find((e) => e.eventType === 'tool_call_result' && e.payload.callId === 'ca')!;
    expect(resA.payload.result).toHaveLength(800);
    expect(resA.payload.truncated).toBe(true);
    expect(resA.payload.fullLength).toBe(5000);
    const resB = wire.find((e) => e.eventType === 'tool_call_result' && e.payload.callId === 'cb')!;
    expect(resB.payload.truncated).toBe(true);

    // 2) renderer 聚合：段级/平铺标志都在，正文思考不受影响
    const agg = aggregateEvents(wire);
    expect(agg.toolCalls.find((t) => t.callId === 'ca')?.resultTruncated).toBe(true);
    const seg = agg.segments.find((s) => s.kind === 'tool_call' && s.callId === 'ca');
    expect(seg && seg.kind === 'tool_call' ? seg.resultTruncated : undefined).toBe(true);
    expect(agg.thinking).toBe('思考');

    // 3) 展开侧（getMessageToolResults 同源）→ 按 seq 替换 → 聚合等价全量
    const snapshotEvents = backfillCompactSnapshots([big.id]).get(big.id) ?? [];
    const fetched = snapshotEvents
      .filter((e) => e.eventType === 'tool_call_result' && typeof e.payload.result === 'string' && typeof e.payload.callId === 'string')
      .map((e) => ({ seq: e.seq, callId: e.payload.callId as string, result: e.payload.result as string }));
    const bySeq = new Map(fetched.map((f) => [f.seq, f]));
    const merged = wire.map((e) => {
      const rep = bySeq.get(e.seq);
      if (!rep) return e;
      const { truncated: _t, fullLength: _f, ...rest } = e.payload;
      return { ...e, payload: { ...rest, callId: rep.callId, result: rep.result } };
    });
    const fullAgg = aggregateEvents(merged);
    const fullCall = fullAgg.toolCalls.find((t) => t.callId === 'ca');
    expect(fullCall?.result).toBe(fullA);
    expect(fullCall?.resultTruncated).toBeUndefined();
    expect(fullCall?.success).toBe(true); // 兄弟字段保留
  });

  it('流式消息的结果不截断（live 路径保护）', async () => {
    const live = insertMessage({
      sessionId: 's9', sender: '@bot:home', eventType: 'm.room.message',
      body: '', streamSessionId: 'ss-live3', status: 'streaming',
    });
    insertEventBatch([
      ev(live.id, 0, 'tool_call_result', { callId: 'c9', result: 'L'.repeat(3000) }),
    ]);
    const eventsByMessage = await buildEventsByMessage(listMessagesBySession('s9'));
    const res = eventsByMessage[live.id]!.find((e) => e.eventType === 'tool_call_result')!;
    expect((res.payload as { result: string }).result).toHaveLength(3000);
    expect(res.payload.truncated).toBeUndefined();
  });
});

// === 历史出口不推 direct_body（验收缺陷 D3，2026-12-27，步 1 回归）===
// 登记会话的 owner / system 行落库后带一条 direct_body 事件（只为远端通道服务：主节点经
// session.events 复制时靠它取行正文与序号位置）。历史拉取若把它带回，renderer
// hydrateFromEvents 的「空事件不建流」防御（P0-4）就被绕过——MessageBubble 见该消息
// 有流就走 AgentStreamBubble，任务书 / 发起方插话成了空气泡 +「处理中」。
// 契约：全量窗口与压缩快照两条历史路径都不带 direct_body；投影后为空的消息省略 key
//（与零事件消息同一出口——renderer 对缺失 key 走静态 body 气泡）；agent 行的事件不受
// 影响；DB 行与压缩快照不动（session.events 读它们）。
describe('历史出口不推 direct_body（验收缺陷 D3）', () => {
  /** 登记会话的典型形态：owner 行 + system 行各带一条 direct_body，agent 行带真实流式事件 */
  function seedDirectRows(sessionId: string): { owner: string; system: string; agent: string } {
    const owner = insertMessage({
      sessionId, sender: 'owner', eventType: 'm.room.message',
      body: '任务书正文', streamSessionId: null, status: 'done',
    });
    const system = insertMessage({
      sessionId, sender: 'system', eventType: 'm.room.message',
      body: '【发起方指令】先别动', streamSessionId: null, status: 'done',
    });
    const agent = insertMessage({
      sessionId, sender: '@bot:home', eventType: 'm.room.message',
      body: '最近消息', streamSessionId: 'ss-direct-agent', status: 'done',
    });
    insertEventBatch([
      ev(owner.id, 0, 'direct_body', { body: '任务书正文' }),
      ev(system.id, 0, 'direct_body', { body: '【发起方指令】先别动' }),
      ev(agent.id, 0, 'text_delta', { delta: '最近消息' }),
      ev(agent.id, 1, 'final', { status: 'done' }),
    ]);
    return { owner: owner.id, system: system.id, agent: agent.id };
  }

  const dbEventTypes = (messageId: string): string[] =>
    (getDb()
      .prepare('SELECT event_type FROM message_events WHERE message_id = ? ORDER BY seq ASC')
      .all(messageId) as Array<{ event_type: string }>).map((r) => r.event_type);

  it('全量窗口（最近消息）：owner / system 行的 direct_body 不上线、key 省略；agent 行事件不受影响；DB 行照旧', async () => {
    const ids = seedDirectRows('s10');

    const eventsByMessage = await buildEventsByMessage(listMessagesBySession('s10'));

    // 修复前：两行各带回一条 direct_body → toBeUndefined 红
    expect(eventsByMessage[ids.owner]).toBeUndefined();
    expect(eventsByMessage[ids.system]).toBeUndefined();
    expect(eventsByMessage[ids.agent]?.map((e) => e.eventType)).toEqual(['text_delta', 'final']);
    // 线上没有任何 direct_body
    expect(Object.values(eventsByMessage).flat().filter((e) => e.eventType === 'direct_body')).toEqual([]);
    // DB 行不动（session.events 的出口清洗不经这里，照常读它）
    expect(dbEventTypes(ids.owner)).toEqual(['direct_body']);
    expect(dbEventTypes(ids.system)).toEqual(['direct_body']);
  });

  it('压缩快照路径（更早的消息 / loadOlder 语义）：同样不带 direct_body、key 省略；快照本身保留它', async () => {
    const ids = seedDirectRows('s11');

    const eventsByMessage = await buildEventsByMessage(listMessagesBySession('s11'), { fullRecentCount: 0 });

    expect(eventsByMessage[ids.owner]).toBeUndefined();
    expect(eventsByMessage[ids.system]).toBeUndefined();
    expect(eventsByMessage[ids.agent]?.map((e) => e.eventType)).toEqual(['text_delta', 'final']);
    // 快照已落库且保留 direct_body（DB 侧不动，动的只是出口）
    expect(getCompactSnapshots([ids.owner, ids.system]).get(ids.owner)?.map((e) => e.eventType)).toEqual(['direct_body']);
    expect(getCompactSnapshots([ids.owner, ids.system]).get(ids.system)?.map((e) => e.eventType)).toEqual(['direct_body']);
    // 第二次调用走快照直读：结论不变
    const again = await buildEventsByMessage(listMessagesBySession('s11'), { fullRecentCount: 0 });
    expect(again[ids.owner]).toBeUndefined();
    expect(again[ids.system]).toBeUndefined();
    expect(again[ids.agent]?.map((e) => e.eventType)).toEqual(['text_delta', 'final']);
  });

  it('生产端聚合快照出口（buildWireEventsAndSnapshots——session:getMessages / loadOlder 实际走的路径）：全量窗口与压缩快照两条路径同样 key 省略', async () => {
    // 全量窗口（最近 N 条）
    const recent = seedDirectRows('s12');
    const recentRes = await buildWireEventsAndSnapshots(listMessagesBySession('s12'));
    expect(recentRes.eventsByMessage[recent.owner]).toBeUndefined();
    expect(recentRes.eventsByMessage[recent.system]).toBeUndefined();
    expect(recentRes.eventsByMessage[recent.agent]?.map((e) => e.eventType)).toEqual(['text_delta', 'final']);
    expect(Object.values(recentRes.eventsByMessage).flat().filter((e) => e.eventType === 'direct_body')).toEqual([]);
    // 没有巨型消息：快照表为空（直落行不会被当成快照消息）
    expect(recentRes.streamSnapshots).toEqual({});

    // 压缩快照路径（fullRecentCount: 0 = 全部走快照，loadOlder 翻页语义）
    const older = seedDirectRows('s13');
    const olderRes = await buildWireEventsAndSnapshots(listMessagesBySession('s13'), { fullRecentCount: 0 });
    expect(olderRes.eventsByMessage[older.owner]).toBeUndefined();
    expect(olderRes.eventsByMessage[older.system]).toBeUndefined();
    expect(olderRes.eventsByMessage[older.agent]?.map((e) => e.eventType)).toEqual(['text_delta', 'final']);
    expect(Object.values(olderRes.eventsByMessage).flat().filter((e) => e.eventType === 'direct_body')).toEqual([]);
    // 整分支终审修复波 S9：与上面 buildEventsByMessage 的同组用例对齐——快照路径的断言补对称的两项：
    // 没有巨型消息时快照表为空（直落行不会被当成快照消息）；压缩快照本身保留 direct_body
    //（动的只是出口，DB 侧不动——session.events 读它）
    expect(olderRes.streamSnapshots).toEqual({});
    const snapshots = getCompactSnapshots([older.owner, older.system]);
    expect(snapshots.get(older.owner)?.map((e) => e.eventType)).toEqual(['direct_body']);
    expect(snapshots.get(older.system)?.map((e) => e.eventType)).toEqual(['direct_body']);
  });
});

// === 生产端聚合快照（2026-12-27 第五批 Task 6，设计 §G.2.13）===
// 巨型消息（原始事件数 > perMessageCap，流式 / 终态一视同仁）不再进 eventsByMessage，
// 改由 streamSnapshots[messageId] 承载：主进程折出的原始聚合状态交给渲染层导入续推；
// coveredThroughSeq 是压缩前的原始最大真实 seq（不是压缩游程锚点）。两者互斥。
describe('buildWireEventsAndSnapshots — 生产端聚合快照', () => {
  /** 渲染消费字段口径（沿用 event-compaction 契约 4：不含压缩后为锚点序的 events 时间线） */
  function pickRenderFields(agg: ReturnType<typeof aggregateEvents>) {
    return {
      thinking: agg.thinking,
      text: agg.text,
      status: agg.status,
      error: agg.error,
      toolCalls: agg.toolCalls,
      dispatches: agg.dispatches,
      todos: agg.todos,
      segments: agg.segments,
      thinkingTruncated: agg.thinkingTruncated,
      thinkingFullChars: agg.thinkingFullChars,
      hasThinkingPlaceholder: agg.hasThinkingPlaceholder,
    };
  }

  it('终态巨型消息只出快照、不出 events；快照与旧 wire 事件聚合整对象相等', async () => {
    const m = insertMessage({
      sessionId: 's-snap1', sender: '@bot:home', eventType: 'm.room.message',
      body: '巨型正文', streamSessionId: 'ss-snap1', status: 'done',
    });
    insertEventBatch([
      ev(m.id, 0, 'thinking_delta', { delta: '思' }),
      ev(m.id, 1, 'thinking_delta', { delta: '考' }),
      ev(m.id, 2, 'text_delta', { delta: '正文' }),
      ev(m.id, 3, 'text_delta', { delta: '完整' }),
      ev(m.id, 4, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: { cmd: 'ls' } }),
      ev(m.id, 5, 'tool_call_result', { callId: 'c1', result: 'a.txt', success: true }),
      ev(m.id, 6, 'final', { status: 'done' }),
    ]);

    const messages = listMessagesBySession('s-snap1');
    const res = await buildWireEventsAndSnapshots(messages, { fullRecentCount: 1, perMessageCap: 5 });
    expect(res.eventsByMessage[m.id]).toBeUndefined();
    expect(Object.keys(res.eventsByMessage)).toEqual([]);
    const snap = res.streamSnapshots[m.id];
    expect(snap).toBeDefined();
    expect(Object.keys(res.streamSnapshots)).toEqual([m.id]);
    // 快照覆盖原始最大真实 seq（7 条事件：seq 0..6）；首事件 createdAt 对齐
    expect(snap!.coveredThroughSeq).toBe(6);
    expect(snap!.firstCreatedAt).toBe(listEventsByMessage(m.id)[0]!.createdAt);

    // 终态走同一压缩 + 截断管线：导入渲染层折叠后与旧 wire 事件整对象聚合相等（含 events）
    const legacy = await buildEventsByMessage(messages, { fullRecentCount: 1, perMessageCap: 5 });
    const legacyEvents = legacy[m.id]!;
    expect(legacyEvents.length).toBeGreaterThan(0);
    expect(createStreamAggregatorFromState(snap!.state).snapshot()).toEqual(aggregateEvents(legacyEvents));
  });

  it('末尾是 delta 游程：coveredThroughSeq 取原始最大真实 seq，不是游程锚点', async () => {
    const m = insertMessage({
      sessionId: 's-snap2', sender: '@bot:home', eventType: 'm.room.message',
      body: '', streamSessionId: 'ss-snap2', status: 'done',
    });
    insertEventBatch([
      ev(m.id, 0, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: { cmd: 'ls' } }),
      ev(m.id, 1, 'tool_call_result', { callId: 'c1', result: 'ok', success: true }),
      ev(m.id, 2, 'thinking_delta', { delta: '甲' }),
      ev(m.id, 3, 'thinking_delta', { delta: '乙' }),
      ev(m.id, 4, 'thinking_delta', { delta: '丙' }),
    ]);
    const rawEvents = listEventsByMessage(m.id);

    const res = await buildWireEventsAndSnapshots(listMessagesBySession('s-snap2'), {
      fullRecentCount: 1,
      perMessageCap: 3,
    });
    const snap = res.streamSnapshots[m.id];
    expect(snap).toBeDefined();
    expect(res.eventsByMessage[m.id]).toBeUndefined();
    // 压缩后 thinking 游程锚点是 seq 2（最后一条时间线条目），原始最大 seq 是 4
    expect(snap!.state.timeline[snap!.state.timeline.length - 1]?.seq).toBe(2);
    expect(snap!.state.processedCount).toBe(3);
    expect(snap!.coveredThroughSeq).toBe(4);
    expect(snap!.coveredThroughSeq).not.toBe(2);
    expect(snap!.firstCreatedAt).toBe(rawEvents[0]!.createdAt);
  });

  it('流式巨型消息：快照 + 压缩等价', async () => {
    const m = insertMessage({
      sessionId: 's-snap3', sender: '@bot:home', eventType: 'm.room.message',
      body: '', streamSessionId: 'ss-snap3', status: 'streaming',
    });
    insertEventBatch([
      ev(m.id, 0, 'thinking_delta', { delta: '思' }),
      ev(m.id, 1, 'thinking_delta', { delta: '考' }),
      ev(m.id, 2, 'text_delta', { delta: '正' }),
      ev(m.id, 3, 'text_delta', { delta: '文' }),
      ev(m.id, 4, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: { cmd: 'ls' } }),
      ev(m.id, 5, 'tool_call_result', { callId: 'c1', result: 'ok', success: true }),
      ev(m.id, 6, 'text_delta', { delta: '续写' }),
    ]);
    const rawEvents = listEventsByMessage(m.id);
    const messages = listMessagesBySession('s-snap3');

    const res = await buildWireEventsAndSnapshots(messages, { fullRecentCount: 1, perMessageCap: 5 });
    expect(res.eventsByMessage[m.id]).toBeUndefined();
    const snap = res.streamSnapshots[m.id];
    expect(snap).toBeDefined();
    // 流式快照：coveredThroughSeq 取压缩前原始最大真实 seq（7 条事件 seq 0..6）
    expect(snap!.coveredThroughSeq).toBe(6);
    expect(snap!.firstCreatedAt).toBe(rawEvents[0]!.createdAt);

    // 压缩等价：与旧 wire 事件（流式全量）在渲染消费字段上逐项相等
    const legacy = await buildEventsByMessage(messages, { fullRecentCount: 1, perMessageCap: 5 });
    const legacyWire = legacy[m.id]!;
    expect(legacyWire).toHaveLength(7);
    expect(
      pickRenderFields(createStreamAggregatorFromState(snap!.state).snapshot()),
    ).toStrictEqual(pickRenderFields(aggregateEvents(legacyWire)));
  });

  it('非巨型消息照旧走 eventsByMessage、不进快照；空输入返回两张空表；buildEventsByMessage 对巨型仍返回事件', async () => {
    const small = insertMessage({
      sessionId: 's-snap4', sender: '@bot:home', eventType: 'm.room.message',
      body: '小消息', streamSessionId: 'ss-snap4-small', status: 'done',
    });
    backdateCreated(small.id, 1000);
    insertEventBatch([
      ev(small.id, 0, 'text_delta', { delta: '小' }),
      ev(small.id, 1, 'text_delta', { delta: '消息' }),
      ev(small.id, 2, 'final', { status: 'done' }),
    ]);

    const big = insertMessage({
      sessionId: 's-snap4', sender: '@bot:home', eventType: 'm.room.message',
      body: '大消息', streamSessionId: 'ss-snap4-big', status: 'done',
    });
    backdateCreated(big.id, 2000);
    insertEventBatch([
      ev(big.id, 0, 'thinking_delta', { delta: '思' }),
      ...Array.from({ length: 8 }, (_, i) => ev(big.id, i + 1, 'text_delta', { delta: `片${i}` })),
      ev(big.id, 9, 'final', { status: 'done' }),
    ]);
    const messages = listMessagesBySession('s-snap4');
    expect(messages.map((m) => m.id)).toEqual([small.id, big.id]);

    const res = await buildWireEventsAndSnapshots(messages, { fullRecentCount: 1, perMessageCap: 5 });
    expect(Object.keys(res.eventsByMessage)).toEqual([small.id]);
    expect(Object.keys(res.streamSnapshots)).toEqual([big.id]);
    expect(res.eventsByMessage[big.id]).toBeUndefined();
    expect(res.streamSnapshots[small.id]).toBeUndefined();

    // 空输入 → 两张空表
    expect(await buildWireEventsAndSnapshots([])).toEqual({ eventsByMessage: {}, streamSnapshots: {} });

    // 旧 buildEventsByMessage 行为零改动：巨型仍返回压缩后的 wire 事件
    const legacy = await buildEventsByMessage(messages, { fullRecentCount: 1, perMessageCap: 5 });
    expect(legacy[big.id]?.map((e) => e.eventType)).toEqual(['thinking_delta', 'text_delta', 'final']);
    expect(legacy[big.id]?.[1]?.payload.delta).toBe(
      Array.from({ length: 8 }, (_, i) => `片${i}`).join(''),
    );
  });
});
