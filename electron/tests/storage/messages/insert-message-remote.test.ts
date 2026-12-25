// electron/tests/storage/messages/insert-message-remote.test.ts
//
// 远端会话镜像（步 1 任务 2）行为锁：
//   - insertMessage 认显式 createdAt（写 created_at 与 updated_at 两列）；不传时零变化
//   - MessageRow.source 扩并集含 'hub'
//   - 插入后挂钩 setInsertMessageSink：收到同一行、抛错不影响返回、置 null 后不再调用
//   - deleteEventsByMessage 返回删掉的行数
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
  type MessageRow,
} from '../../../src/main/storage/messages/repo';
import {
  insertEvent,
  listEventsByMessage,
  deleteEventsByMessage,
} from '../../../src/main/storage/messages/events-repo';
import { sweepStaleStreaming, STALE_STREAM_ERROR } from '../../../src/main/task/resume';
import { __resetEventBufferForTest } from '../../../src/main/agent/stream-relay';

const tmpRoot = path.join(os.tmpdir(), `ap-msg-remote-${Date.now()}-${process.pid}`);
let sessionId = '';

beforeEach(async () => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const ws = await createWorkspace({ name: 'WS', directoryPath: path.join(tmpRoot, 'ws') }, 'owner');
  sessionId = insertSession({ workspaceId: ws.id, title: 't' }).id;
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

describe('deleteEventsByMessage', () => {
  it('返回删掉的行数，删后 listEventsByMessage 为空', () => {
    const row = insertBase();
    insertEvent({ messageId: row.id, seq: 0, eventType: 'text_delta', payload: { delta: 'a' } });
    insertEvent({ messageId: row.id, seq: 1, eventType: 'text_delta', payload: { delta: 'b' } });
    insertEvent({ messageId: row.id, seq: 2, eventType: 'text_delta', payload: { delta: 'c' } });
    expect(deleteEventsByMessage(row.id)).toBe(3);
    expect(listEventsByMessage(row.id)).toEqual([]);
    // 幂等：再删一次返回 0
    expect(deleteEventsByMessage(row.id)).toBe(0);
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
