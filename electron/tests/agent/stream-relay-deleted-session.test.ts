// electron/tests/agent/stream-relay-deleted-session.test.ts
//
// 流中继入口的会话墓碑——删除工作空间 / 解散会话的第一层常驻防护
// （设计 2026-12-19-workspace-delete-teardown 附录 B · R1、附录 C1）。
//
// 背景：MessageEventBuffer 是全应用单例，一次落盘是整批一个事务。会话的消息行被删之后，
// 只要还有属于它的事件留在缓冲里（或迟到的事件进来），外键失败就让整批回滚并在每个
// 窗口重试——此后所有会话的事件都落不了盘。墓碑让已删会话的流 chunk 在
// routeChunkToBuffer 入口被丢弃：不插消息行、不进缓冲。
//
// 入口判定：start 取 chunk.sessionId；其余 chunk 只带流 id，取中继维护的
// 「流 id → 会话 id」归属映射（start 的两个分支与「流 id → 消息 id」缓存同处写入，
// end / 崩溃收尾同处清除）；归属未知（未经 start）不拦，照旧走既有的数据库回落。
// 墓碑之后才到达的 start 在入口被丢弃、不写归属——那条流后续的 chunk 归属未知，
// 靠「查不到消息行就不写」收口。
//
// 夹具：真实迁移库（照 stream-relay.test.ts）。消息行直接走 SQL 删掉，模拟解散会话 /
// 删除工作空间的事务已提交（message_events 随外键级联）。第二层防护（缓冲区落盘遇外键
// 失败的自愈）另有 tests/storage/event-buffer-fk-selfheal.test.ts。
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import {
  __routeChunkToBufferForTest,
  __resetEventBufferForTest,
  __flushEventBufferForTest,
  __resetDeletedSessionsForTest,
  markSessionsDeleted,
  isSessionDeleted,
  flushEventBuffer,
  dropPendingEventsForMessages,
  getEventBuffer,
  setFinalListener,
} from '../../src/main/agent/stream-relay';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  getMessageByStreamSessionId,
  listMessagesBySession,
  insertMessage,
} from '../../src/main/storage/messages/repo';
import { listEventsByMessage } from '../../src/main/storage/messages/events-repo';
import { logger } from '../../src/main/logger';
import type { StreamChunk } from '../../src/main/agent/stream-chunk';

// === DB 测试夹具（照 stream-relay.test.ts 既有模式） ===

const tmpRoot = path.join(os.tmpdir(), `ap-relay-tombstone-${Date.now()}`);

/** 每条用例一个 debug spy：既静音真实 logger 的 debug 输出，也供日志用例断言 */
let debugSpy: MockInstance<typeof logger.debug>;

function setupDb(): void {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
}

function teardownDb(): void {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
}

function route(chunk: StreamChunk): void {
  __routeChunkToBufferForTest(chunk);
}

function startStream(sessionId: string, streamSessionId: string): void {
  route({ type: 'start', streamSessionId, sessionId, senderAgentId: 'agent-tombstone' });
}

function countRows(table: 'messages' | 'message_events'): number {
  const row = getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  return row.n;
}

/** 模拟解散会话 / 删除工作空间的事务已提交：消息行没了，事件随外键级联 */
function purgeSessionMessages(sessionId: string): void {
  getDb().prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
}

describe('routeChunkToBuffer 会话墓碑：已删会话的流 chunk 在入口丢弃', () => {
  beforeEach(() => {
    // 静音真实 logger（迁移日志每次建库约 97 行 info；入口丢弃的 debug 留痕）——
    // 本文件的断言读库，日志只在「丢弃只留一条 debug 日志」用例里看
    debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    vi.spyOn(logger, 'info').mockImplementation(() => {});
    setupDb();
    __resetEventBufferForTest();
    __resetDeletedSessionsForTest();
  });

  afterEach(() => {
    __resetEventBufferForTest();
    __resetDeletedSessionsForTest();
    setFinalListener(null);
    teardownDb();
    vi.restoreAllMocks();
  });

  it('打了墓碑的会话：迟到的 text / end chunk 被丢弃——不插消息行、不进缓冲', () => {
    const sessionId = 'sess-deleted-late';
    startStream(sessionId, 'ss-late');
    __flushEventBufferForTest();
    expect(countRows('message_events')).toBe(1);

    // 解散 / 删除事务已提交：消息行连同事件一起没了。中继里这条流的缓存条目还在——
    // 没有墓碑的话，迟到的 text 会按缓存里的消息 id 进缓冲（外键失败由此开始）
    purgeSessionMessages(sessionId);
    expect(countRows('message_events')).toBe(0);
    const messagesBefore = countRows('messages');

    expect(isSessionDeleted(sessionId)).toBe(false);
    markSessionsDeleted([sessionId]);
    expect(isSessionDeleted(sessionId)).toBe(true);

    // 迟到的 text：入口丢弃——此刻缓冲里必须什么都没有（不等落盘、不经自愈）
    route({ type: 'text', streamSessionId: 'ss-late', delta: '迟到的正文' });
    expect(getEventBuffer().pendingCount()).toBe(0);

    // 迟到的 end：同样丢弃，收尾副作用（final 监听 / 快照 / 终态回写）都不发生
    const onFinal = vi.fn();
    setFinalListener(onFinal);
    route({ type: 'end', streamSessionId: 'ss-late', finishReason: 'stop' });

    expect(getEventBuffer().pendingCount()).toBe(0);
    expect(onFinal).not.toHaveBeenCalled();
    expect(countRows('messages')).toBe(messagesBefore);
    __flushEventBufferForTest();
    expect(countRows('message_events')).toBe(0);
    expect(getEventBuffer().pendingCount()).toBe(0);
  });

  it('墓碑之后新的 start chunk 也被丢弃（不给已删会话开新流）', () => {
    const sessionId = 'sess-deleted-new';
    markSessionsDeleted([sessionId]);
    const messagesBefore = countRows('messages');

    startStream(sessionId, 'ss-after-tombstone');
    expect(countRows('messages')).toBe(messagesBefore);
    expect(getMessageByStreamSessionId('ss-after-tombstone')).toBeNull();
    expect(getEventBuffer().pendingCount()).toBe(0);
    // 开不了流：这条流后续的 chunk 查不到消息行，同样什么都不写
    route({ type: 'text', streamSessionId: 'ss-after-tombstone', delta: '无人认领' });
    __flushEventBufferForTest();
    expect(countRows('message_events')).toBe(0);
    expect(getEventBuffer().pendingCount()).toBe(0);

    // 续流分支同样到不了：墓碑之前已建行的流（删除事务失败后墓碑仍在、行没删），
    // resume 重发的 start 不再给它补 status_change
    const resumed = 'sess-deleted-resume';
    startStream(resumed, 'ss-resume');
    __flushEventBufferForTest();
    const existingId = getMessageByStreamSessionId('ss-resume')!.id;

    markSessionsDeleted([resumed]);
    startStream(resumed, 'ss-resume');
    expect(getEventBuffer().pendingCount()).toBe(0);
    __flushEventBufferForTest();
    expect(listEventsByMessage(existingId).map((e) => e.eventType)).toEqual(['status_change']);
    expect(listMessagesBySession(resumed)).toHaveLength(1);
  });

  it('别的会话照常：墓碑不影响未删除的会话', () => {
    const deleted = 'sess-deleted-other';
    const live = 'sess-live-other';
    startStream(deleted, 'ss-deleted');
    markSessionsDeleted([deleted]);
    purgeSessionMessages(deleted);

    // 已删会话的迟到 chunk 与别的会话的 chunk 交错到达
    route({ type: 'text', streamSessionId: 'ss-deleted', delta: '迟到' });
    startStream(live, 'ss-live');
    route({ type: 'text', streamSessionId: 'ss-live', delta: '别的会话正文' });
    route({ type: 'end', streamSessionId: 'ss-deleted', finishReason: 'stop' });
    route({ type: 'end', streamSessionId: 'ss-live', finishReason: 'stop' });

    // 缓冲没被堵：别的会话的事件照常落盘
    const liveMsg = getMessageByStreamSessionId('ss-live')!;
    expect(liveMsg.status).toBe('done');
    expect(liveMsg.body).toBe('别的会话正文');
    expect(listEventsByMessage(liveMsg.id).map((e) => e.eventType)).toEqual([
      'status_change',
      'text_delta',
      'final',
    ]);
    expect(listMessagesBySession(deleted)).toHaveLength(0);
    expect(flushEventBuffer()).toBe(true);
    expect(getEventBuffer().pendingCount()).toBe(0);
  });

  it('流→会话归属映射与流→消息缓存同生共灭：start 被处理过的流才知道归属', () => {
    // 未经 start 的流：归属映射里没有它——不因墓碑被误伤，照旧走既有的数据库回落
    //（查得到消息行就落事件，查不到就不写）。这条流的消息行不是经中继建的
    const live = 'sess-live-nostart';
    const row = insertMessage({
      sessionId: live,
      sender: 'agent-tombstone',
      eventType: 'm.room.message',
      body: '',
      streamSessionId: 'ss-no-start',
      status: 'streaming',
    });
    markSessionsDeleted(['sess-deleted-nostart']);

    route({ type: 'text', streamSessionId: 'ss-no-start', delta: '未经 start' });
    route({ type: 'text', streamSessionId: 'ss-no-row', delta: '没有消息行' });
    __flushEventBufferForTest();

    expect(listEventsByMessage(row.id).map((e) => e.payload.delta)).toEqual(['未经 start']);
    expect(getMessageByStreamSessionId('ss-no-row')).toBeNull();
    expect(countRows('message_events')).toBe(1);
    expect(getEventBuffer().pendingCount()).toBe(0);

    // 同生共灭的另一半：流正常 end 之后，归属随「流 → 消息 id」缓存一起清掉——此后才
    // 打的墓碑拦不住这条流的迟到 chunk（归属未知，照旧走数据库回落）。本例消息行还在
    //（删除事务失败后墓碑不撤的形态），回落查得到行就落事件
    const ended = 'sess-deleted-ended';
    startStream(ended, 'ss-ended');
    route({ type: 'end', streamSessionId: 'ss-ended', finishReason: 'stop' });
    const endedId = getMessageByStreamSessionId('ss-ended')!.id;
    const eventsBefore = listEventsByMessage(endedId).length;

    markSessionsDeleted([ended]);
    route({ type: 'text', streamSessionId: 'ss-ended', delta: '结束后迟到' });
    __flushEventBufferForTest();

    const after = listEventsByMessage(endedId);
    expect(after).toHaveLength(eventsBefore + 1);
    expect(after[after.length - 1]!.payload.delta).toBe('结束后迟到');
  });

  it('丢弃只留一条 debug 日志：按流 id 首次命中去重（迟到 chunk 逐个记会刷屏）', () => {
    const deleted = 'sess-deleted-log';
    // 墓碑之前 start 已被处理过的流才知道归属——它迟到的非 start chunk 才会在入口被
    // 丢弃（墓碑之后才 start 的流，后续 chunk 归属未知、走数据库回落，到不了这里）
    startStream(deleted, 'ss-log-1');
    startStream(deleted, 'ss-log-2');
    markSessionsDeleted([deleted]);

    route({ type: 'text', streamSessionId: 'ss-log-1', delta: 'a' });
    route({ type: 'text', streamSessionId: 'ss-log-1', delta: 'b' });
    route({ type: 'end', streamSessionId: 'ss-log-1', finishReason: 'stop' });
    route({ type: 'end', streamSessionId: 'ss-log-2', finishReason: 'stop' });

    const drops = debugSpy.mock.calls.filter(
      (call) => call[0] === 'routeChunkToBuffer 丢弃已删会话的流事件',
    );
    // ss-log-1 的三个 chunk 只记第一条；另一条流再记一条
    expect(drops.map((call) => (call[1] as { streamSessionId: string }).streamSessionId)).toEqual([
      'ss-log-1',
      'ss-log-2',
    ]);
    expect(drops[0]![1] as { sessionId: string; chunkType: string }).toMatchObject({
      sessionId: deleted,
      chunkType: 'text',
    });
  });

  it('整理入口：flushEventBuffer / dropPendingEventsForMessages 委托单例缓冲', () => {
    const live = 'sess-live-tidy';
    startStream(live, 'ss-tidy-a');
    startStream(live, 'ss-tidy-b');
    const a = getMessageByStreamSessionId('ss-tidy-a')!;
    const b = getMessageByStreamSessionId('ss-tidy-b')!;
    expect(getEventBuffer().pendingCount()).toBe(2);

    // 只丢指定消息的事件，返回丢弃条数；空入参与无命中都是 0
    expect(dropPendingEventsForMessages([])).toBe(0);
    expect(dropPendingEventsForMessages(['m-not-pending'])).toBe(0);
    expect(dropPendingEventsForMessages([a.id, 'm-not-pending'])).toBe(1);
    expect(getEventBuffer().pendingCount()).toBe(1);

    expect(flushEventBuffer()).toBe(true);
    expect(getEventBuffer().pendingCount()).toBe(0);
    expect(listEventsByMessage(a.id)).toEqual([]);
    expect(listEventsByMessage(b.id)).toHaveLength(1);
  });
});
