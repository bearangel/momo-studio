// electron/tests/storage/event-buffer-fk-selfheal.test.ts
//
// 缓冲区自愈（设计 2026-12-19-workspace-delete-teardown 附录 B · R1）——删除工作空间 /
// 解散会话的第二层常驻防护。真实迁移库，库与仓储不 mock；唯一的 spy 是 logger.info
// （静音迁移日志，并断言自愈留痕）。
//
// MessageEventBuffer 是全应用单例，一次落盘是整批一个事务。消息行被删之后，只要 pending
// 里还有属于它的事件（打墓碑之前已在途的），外键就让整批回滚并在每个窗口重试——此后
// 所有会话的事件都落不了盘。自愈：落盘遇外键失败时核对 pending 的消息行、剪掉已不在
// 的、重试一轮。分支与边界的逐条锁在 event-buffer-failure.test.ts（mock 落库边界）。
//
// 夹具：消息行直接走 SQL 删掉（模拟解散 / 删除事务已提交，事件随外键级联）。缓冲区用
// flushMs=60_000 的独立实例、afterEach 统一 destroy——别让计时器在 closeDb() 之后开火。
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  insertMessage,
  listExistingMessageIds,
  type MessageRow,
} from '../../src/main/storage/messages/repo';
import {
  insertEvent,
  listEventsByMessage,
  type MessageEventRow,
} from '../../src/main/storage/messages/events-repo';
import { MessageEventBuffer } from '../../src/main/storage/messages/event-buffer';
import { logger } from '../../src/main/logger';

const tmpRoot = path.join(os.tmpdir(), `ap-buf-fk-${Date.now()}`);

/** 本条用例建过的缓冲区（afterEach 统一 destroy） */
let buffers: MessageEventBuffer[] = [];
let infoSpy: MockInstance<typeof logger.info>;

/** 同一会话下插一条 agent 流式消息行 */
function seedMessage(sessionId: string, streamSessionId: string): MessageRow {
  return insertMessage({
    sessionId,
    sender: 'agent-selfheal',
    eventType: 'm.room.message',
    body: '',
    streamSessionId,
    status: 'streaming',
  });
}

/** 模拟解散 / 删除事务已提交：消息行没了，事件随外键级联 */
function deleteMessageRow(messageId: string): void {
  getDb().prepare('DELETE FROM messages WHERE id = ?').run(messageId);
}

function newBuffer(onFlush?: (events: MessageEventRow[]) => void): MessageEventBuffer {
  const buf = new MessageEventBuffer({ flushMs: 60_000, onFlush });
  buffers.push(buf);
  return buf;
}

/** 跑 fn 并把它抛出的错误原样返回；没抛则让用例失败 */
function captureError(fn: () => void): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('预期抛错却没有抛');
}

beforeEach(() => {
  // 静音真实 logger 的 info（迁移日志每次建库约 97 行）——自愈留痕由 infoSpy 断言
  infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
  buffers = [];
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});

afterEach(() => {
  for (const buf of buffers) buf.destroy();
  buffers = [];
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  vi.restoreAllMocks();
});

describe('契约锁：真实库给已删消息插事件报外键错误', () => {
  it('形状 = Error 实例 + code SQLITE_CONSTRAINT_FOREIGNKEY + 文案 FOREIGN KEY constraint failed', () => {
    const gone = seedMessage('r-fk-shape', 'ss-fk-shape');
    deleteMessageRow(gone.id);

    const caught = captureError(() =>
      insertEvent({ messageId: gone.id, seq: 0, eventType: 'text_delta', payload: {} }),
    );

    // event-buffer 的 isForeignKeyError 按这两个特征识别；失败测试
    // （event-buffer-failure.test.ts）里手搭的错误对象照此形状
    expect(caught).toBeInstanceOf(Error);
    expect(caught).toMatchObject({
      code: 'SQLITE_CONSTRAINT_FOREIGNKEY',
      message: expect.stringContaining('FOREIGN KEY constraint failed'),
    });
  });
});

describe('MessageEventBuffer 外键自愈（真实库）', () => {
  it('pending 里混入已删消息的事件 → 落盘时被剪掉（info 留痕），其余照常落盘、seq 连续', () => {
    const live = seedMessage('r-fk', 'ss-live');
    const gone = seedMessage('r-fk', 'ss-gone');
    const onFlush = vi.fn<(events: MessageEventRow[]) => void>();
    const buf = newBuffer(onFlush);
    buf.append({ messageId: gone.id, eventType: 'text_delta', payload: { delta: 'x1' } });
    buf.append({ messageId: live.id, eventType: 'text_delta', payload: { delta: 'a' } });
    buf.append({ messageId: gone.id, eventType: 'text_delta', payload: { delta: 'x2' } });
    buf.append({ messageId: live.id, eventType: 'text_delta', payload: { delta: 'b' } });
    deleteMessageRow(gone.id);

    expect(buf.flush()).toBe(true);

    expect(buf.pendingCount()).toBe(0);
    expect(listEventsByMessage(live.id).map((e) => [e.seq, e.payload.delta])).toEqual([
      [0, 'a'],
      [1, 'b'],
    ]);
    expect(listEventsByMessage(gone.id)).toEqual([]);
    expect(infoSpy).toHaveBeenCalledWith('MessageEventBuffer 丢弃已删消息的事件', { dropped: 2 });
    // 推送收到的是重试那一轮真正落盘的行（与库里的行同源）
    expect(onFlush).toHaveBeenCalledOnce();
    const pushed = onFlush.mock.calls[0]![0];
    expect(pushed.map((e) => e.messageId)).toEqual([live.id, live.id]);
    const dbIds = new Set(listEventsByMessage(live.id).map((e) => e.id));
    expect(pushed.every((e) => dbIds.has(e.id))).toBe(true);
  });

  it('自愈之后缓冲不堵：下一批别的会话的事件照常落盘', () => {
    const gone = seedMessage('r-fk', 'ss-gone-2');
    const live = seedMessage('r-fk', 'ss-live-2');
    const buf = newBuffer();
    buf.append({ messageId: gone.id, eventType: 'final', payload: { status: 'done' } });
    buf.append({ messageId: live.id, eventType: 'text_delta', payload: { delta: '第一批' } });
    deleteMessageRow(gone.id);
    expect(buf.flush()).toBe(true);

    buf.append({ messageId: live.id, eventType: 'text_delta', payload: { delta: '第二批' } });
    expect(buf.flush()).toBe(true);

    expect(buf.pendingCount()).toBe(0);
    expect(listEventsByMessage(live.id).map((e) => e.payload.delta)).toEqual(['第一批', '第二批']);
    // 只在第一次落盘时剪过一次（infoSpy 是建库前装的，迁移日志也走它——只数自愈留痕）
    expect(
      infoSpy.mock.calls.filter((call) => call[0] === 'MessageEventBuffer 丢弃已删消息的事件'),
    ).toHaveLength(1);
  });

  it('pending 全是已删消息的事件 → 全部剪掉，flush 为 true、不落盘、onFlush 不触发', () => {
    const gone = seedMessage('r-fk', 'ss-gone-3');
    const onFlush = vi.fn<(events: MessageEventRow[]) => void>();
    const buf = newBuffer(onFlush);
    buf.append({ messageId: gone.id, eventType: 'text_delta', payload: { delta: 'x' } });
    buf.append({ messageId: gone.id, eventType: 'final', payload: { status: 'done' } });
    deleteMessageRow(gone.id);

    expect(buf.flush()).toBe(true);

    expect(buf.pendingCount()).toBe(0);
    expect(listEventsByMessage(gone.id)).toEqual([]);
    expect(onFlush).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith('MessageEventBuffer 丢弃已删消息的事件', { dropped: 2 });
  });

  it('dropPendingForMessages：只丢指定消息的事件并返回条数；空集 / 无命中返回 0；剩余事件随后照常落盘', () => {
    const m1 = seedMessage('r-fk', 'ss-drop-1').id;
    const m2 = seedMessage('r-fk', 'ss-drop-2').id;
    const buf = newBuffer();
    buf.append({ messageId: m1, eventType: 'text_delta', payload: { delta: 'a' } });
    buf.append({ messageId: m2, eventType: 'text_delta', payload: { delta: 'b' } });
    buf.append({ messageId: m1, eventType: 'text_delta', payload: { delta: 'c' } });

    expect(buf.dropPendingForMessages(new Set())).toBe(0);
    expect(buf.dropPendingForMessages(new Set(['m-not-pending']))).toBe(0);
    expect(buf.pendingCount()).toBe(3);
    expect(buf.dropPendingForMessages(new Set([m1, 'm-not-pending']))).toBe(2);
    expect(buf.pendingCount()).toBe(1);

    expect(buf.flush()).toBe(true);
    expect(listEventsByMessage(m1)).toEqual([]);
    expect(listEventsByMessage(m2).map((e) => e.payload.delta)).toEqual(['b']);
  });
});

describe('listExistingMessageIds（自愈与整理入口核对消息行用）', () => {
  it('只回还在的消息 id；空入参返回空集', () => {
    const m1 = seedMessage('r-fk', 'ss-exist-1').id;
    const m2 = seedMessage('r-fk', 'ss-exist-2').id;
    deleteMessageRow(m2);

    expect(listExistingMessageIds([])).toEqual(new Set());
    expect(listExistingMessageIds([m1, m2, 'm-never-existed'])).toEqual(new Set([m1]));
    expect(listExistingMessageIds(['m-never-existed'])).toEqual(new Set());
  });

  it('501 个 id 跨批（500 一批）全部查得到，不存在的 id 不混进来', () => {
    const ids: string[] = [];
    getDb().transaction(() => {
      for (let i = 0; i < 501; i++) ids.push(seedMessage('r-fk', `ss-batch-${i}`).id);
    })();

    const found = listExistingMessageIds([...ids.slice(0, 250), 'm-never-existed', ...ids.slice(250)]);

    expect(found).toEqual(new Set(ids));
    expect(found.has('m-never-existed')).toBe(false);
  });

  it('33000 个 id 超过 SQLite 变量上限（32766）：分批之后才查得动', () => {
    // 不分批（一条 IN 带全部参数）在真实库上抛 too many SQL variables（SQLITE_ERROR）。这个量级来自
    // listExistingMessageIds 的唯一消费方——缓冲区外键自愈核对 pending 的消息 id：外键失败反复重试期间
    // pending 越积越多，极端情况下越过了变量上限（整理入口 dropPendingEventsForMessages 拿到的大工作
    // 空间全部消息 id 只做内存过滤、不拼 IN，不走这条路）。造数用复用的预处理语句
    const ids = Array.from({ length: 33_000 }, (_, i) => `m-bulk-${i}`);
    const insert = getDb().prepare(
      `INSERT INTO messages (id, session_id, sender, event_type, created_at, updated_at)
       VALUES (?, 'r-fk', 'agent-selfheal', 'm.room.message', 0, 0)`,
    );
    getDb().transaction(() => {
      for (const id of ids) insert.run(id);
    })();

    const found = listExistingMessageIds(ids);

    expect(found.size).toBe(ids.length);
    expect(ids.every((id) => found.has(id))).toBe(true);
  });
});
