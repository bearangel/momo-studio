// electron/tests/storage/messages/insert-message-remote.test.ts
//
// 远端会话镜像（步 1 任务 2）行为锁：
//   - insertMessage 认显式 createdAt（写 created_at 与 updated_at 两列）；不传时零变化
//   - MessageRow.source 扩并集含 'hub'
//   - 插入后挂钩 setInsertMessageSink：收到同一行、抛错不影响返回、置 null 后不再调用
//   - sweepStaleStreaming 跳过 source='hub' 的镜像行（本地行照常收尾）
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// 只静音日志（控制台 / 日志文件）——迁移链、库、被测 SQL 全部真实。
vi.mock('../../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { runMigrations, closeDb } from '../../../src/main/storage/db';
import { createWorkspace } from '../../../src/main/workspace/crud';
import { insertSession } from '../../../src/main/storage/sessions/repo';
import {
  insertMessage,
  setInsertMessageSink,
  getMessage,
  maxMessageCreatedAt,
  maxReplicatedMessageCreatedAt,
  hasSystemRowEndingWith,
  type MessageRow,
} from '../../../src/main/storage/messages/repo';
import {
  insertEvent,
  listEventsByMessage,
  lastRemoteSeqOf,
} from '../../../src/main/storage/messages/events-repo';
import { sweepStaleStreaming, STALE_STREAM_ERROR } from '../../../src/main/task/resume';
import { __resetEventBufferForTest } from '../../../src/main/agent/stream-relay';

const tmpRoot = path.join(os.tmpdir(), `ap-msg-remote-${Date.now()}-${process.pid}`);
let sessionId = '';
let wsId = '';

beforeEach(async () => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const ws = await createWorkspace({ name: 'WS', directoryPath: path.join(tmpRoot, 'ws') }, 'owner');
  wsId = ws.id;
  sessionId = insertSession({ workspaceId: wsId, title: 't' }).id;
  setInsertMessageSink(null);
  __resetEventBufferForTest();
});

afterEach(() => {
  setInsertMessageSink(null);
  __resetEventBufferForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

function insertBase(extra: Partial<Parameters<typeof insertMessage>[0]> = {}): MessageRow {
  return insertMessage({
    sessionId,
    sender: 'owner',
    eventType: 'm.room.message',
    body: 'hello',
    ...extra,
  });
}

describe('insertMessage 显式 createdAt', () => {
  it('传 createdAt 时读回 createdAt 与 updatedAt 均为该值', () => {
    const row = insertBase({ createdAt: 1700000000000 });
    expect(row.createdAt).toBe(1700000000000);
    expect(row.updatedAt).toBe(1700000000000);
    const got = getMessage(row.id)!;
    expect(got.createdAt).toBe(1700000000000);
    expect(got.updatedAt).toBe(1700000000000);
  });

  it('不传 createdAt 时落在调用前后 Date.now() 之间', () => {
    const before = Date.now();
    const row = insertBase();
    const after = Date.now();
    expect(row.createdAt).toBeGreaterThanOrEqual(before);
    expect(row.createdAt).toBeLessThanOrEqual(after);
    expect(row.updatedAt).toBe(row.createdAt);
  });
});

describe('insertMessage source 扩并集', () => {
  it("source: 'hub' 读回 source === 'hub'", () => {
    const row = insertBase({ source: 'hub' });
    expect(row.source).toBe('hub');
    expect(getMessage(row.id)!.source).toBe('hub');
  });
});

describe('setInsertMessageSink 插入后挂钩', () => {
  it('插入一行后钩子收到该行（id 相同）', () => {
    const received: MessageRow[] = [];
    setInsertMessageSink((m) => received.push(m));
    const row = insertBase();
    expect(received).toHaveLength(1);
    expect(received[0]!.id).toBe(row.id);
    expect(received[0]!.body).toBe('hello');
  });

  it('钩子抛错时 insertMessage 仍返回该行、不抛', () => {
    setInsertMessageSink(() => {
      throw new Error('sink boom');
    });
    const row = insertBase();
    expect(row.id).toBeTruthy();
    expect(getMessage(row.id)!.body).toBe('hello');
  });

  it('setInsertMessageSink(null) 后不再调用', () => {
    const received: MessageRow[] = [];
    setInsertMessageSink((m) => received.push(m));
    insertBase();
    expect(received).toHaveLength(1);
    setInsertMessageSink(null);
    insertBase();
    expect(received).toHaveLength(1);
  });
});

describe('sweepStaleStreaming 跳过镜像行', () => {
  it("本地 streaming 行照常收尾，source='hub' 的镜像行保持 streaming、事件数不变", () => {
    const local = insertBase({ status: 'streaming', body: '', createdAt: 1700000000000 });
    const mirror = insertBase({ status: 'streaming', body: '', source: 'hub', createdAt: 1700000000001 });
    insertEvent({ messageId: local.id, seq: 0, eventType: 'text_delta', payload: { delta: '本地' } });
    insertEvent({ messageId: mirror.id, seq: 0, eventType: 'text_delta', payload: { delta: '镜像' } });

    const n = sweepStaleStreaming();
    expect(n).toBe(1);

    const localAfter = getMessage(local.id)!;
    expect(localAfter.status).toBe('failed');
    const localEvents = listEventsByMessage(local.id);
    expect(localEvents).toHaveLength(2);
    expect(localEvents[1]!.eventType).toBe('final');
    expect(localEvents[1]!.payload).toEqual({ status: 'failed', error: STALE_STREAM_ERROR });

    const mirrorAfter = getMessage(mirror.id)!;
    expect(mirrorAfter.status).toBe('streaming');
    expect(listEventsByMessage(mirror.id)).toHaveLength(1);
  });
});

describe('lastRemoteSeqOf（镜像事件 payload 里的 remoteSeq 最大值）', () => {
  it('多条带 remoteSeq 的事件取最大；无事件 / 无 remoteSeq → null', () => {
    const row = insertBase({ source: 'hub' });
    expect(lastRemoteSeqOf(row.id)).toBeNull();

    insertEvent({ messageId: row.id, seq: 0, eventType: 'text_delta', payload: { delta: 'a', remoteSeq: 3 } });
    insertEvent({ messageId: row.id, seq: 1, eventType: 'text_delta', payload: { delta: 'b', remoteSeq: 7 } });
    // 不带 remoteSeq 的事件不参与取最大
    insertEvent({ messageId: row.id, seq: 2, eventType: 'text_delta', payload: { delta: 'c' } });
    expect(lastRemoteSeqOf(row.id)).toBe(7);

    const plain = insertBase();
    insertEvent({ messageId: plain.id, seq: 0, eventType: 'text_delta', payload: { delta: 'x' } });
    expect(lastRemoteSeqOf(plain.id)).toBeNull();
  });

  it('只认本消息的事件（别的消息的 remoteSeq 不串）', () => {
    const a = insertBase();
    const b = insertBase();
    insertEvent({ messageId: a.id, seq: 0, eventType: 'text_delta', payload: { remoteSeq: 2 } });
    insertEvent({ messageId: b.id, seq: 0, eventType: 'text_delta', payload: { remoteSeq: 9 } });
    expect(lastRemoteSeqOf(a.id)).toBe(2);
  });
});

describe('maxMessageCreatedAt（会话内最大 created_at）', () => {
  it('多条消息取最大；空会话 → null；别的会话不串', () => {
    expect(maxMessageCreatedAt(sessionId)).toBeNull();
    insertBase({ createdAt: 1000 });
    insertBase({ createdAt: 3000 });
    insertBase({ createdAt: 2000 });
    const other = insertSession({ workspaceId: wsId, title: 'other' });
    insertMessage({
      sessionId: other.id,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '别的会话',
      createdAt: 9000,
    });
    expect(maxMessageCreatedAt(sessionId)).toBe(3000);
    expect(maxMessageCreatedAt(other.id)).toBe(9000);
  });
});

describe("maxReplicatedMessageCreatedAt（镜像行游标：只看 source='hub' 的行）", () => {
  it('hub 行与本地行并存 → 取 hub 行最大；只有本地行 → null', () => {
    expect(maxReplicatedMessageCreatedAt(sessionId)).toBeNull();
    insertBase({ createdAt: 3000, source: 'hub' });
    insertBase({ createdAt: 9000 });
    expect(maxReplicatedMessageCreatedAt(sessionId)).toBe(3000);
    // 对照：全会话最大值仍看本地行——两个游标的口径差就是这条函数存在的理由
    expect(maxMessageCreatedAt(sessionId)).toBe(9000);

    const onlyLocal = insertSession({ workspaceId: wsId, title: 'local-only' });
    insertMessage({
      sessionId: onlyLocal.id,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '只有本地',
      createdAt: 5000,
    });
    expect(maxReplicatedMessageCreatedAt(onlyLocal.id)).toBeNull();
  });
});

describe('hasSystemRowEndingWith（system 行正文以 suffix 结尾）', () => {
  it('命中结尾的 system 行；正文只是包含 / 发送者不是 system / 别的会话 / 通配符字符都不误判', () => {
    insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'm.room.message',
      body: '【发起方指令】先别动',
    });
    expect(hasSystemRowEndingWith(sessionId, '【发起方指令】先别动')).toBe(true);
    expect(hasSystemRowEndingWith(sessionId, '先别动')).toBe(true);
    expect(hasSystemRowEndingWith(sessionId, '【发起方指令】别动')).toBe(false);

    // 不是 system 发送者不算
    insertMessage({
      sessionId,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '【发起方指令】别的',
    });
    expect(hasSystemRowEndingWith(sessionId, '【发起方指令】别的')).toBe(false);

    // 别的会话不串
    const other = insertSession({ workspaceId: wsId, title: 'other' });
    expect(hasSystemRowEndingWith(other.id, '先别动')).toBe(false);

    // 通配符按字面比较（不能被 LIKE 的 % 当通配）
    insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'm.room.message',
      body: '100%',
    });
    expect(hasSystemRowEndingWith(sessionId, '%')).toBe(true);
    expect(hasSystemRowEndingWith(sessionId, '0%')).toBe(true);
    expect(hasSystemRowEndingWith(sessionId, '1_0')).toBe(false);
  });
});
