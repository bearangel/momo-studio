// electron/tests/im/session-get-messages-cycle-backfill.test.ts
//
// 验收 P0 回归锁：session:getMessages 首拉窗口补齐周期行。
// 根因：首拉只取最近 50 条（INITIAL_MESSAGES_RECENT），繁忙派发期早期锚点行
// 被新消息挤出窗口 → 重开会话也看不到锚点 → renderer cycleSession=false
// 退回 P3 泳道模式、运行面板空。
// 契约：窗口外周期行（cycle_anchor / cycle_summary，有界：每周期 2 行）必须
// 补入首拉结果，按 created_at 归位、id 去重；已在窗口内的周期行不重复。
//
// 保真度（momo-test-rules）：真实 SQLite + 真实 repo + 真实 events 裁剪链
// （buildEventsByMessage 全真），只 mock electron ipcMain 捕获 handler。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    },
  },
}));

vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { insertMessage } from '../../src/main/storage/messages/repo';
import { registerSessionIpcHandlers } from '../../src/main/im/session.ipc.handlers';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-getmessages-cycle-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let sessId = '';

/**
 * 真实时序仿真：insertMessage 落库时 created_at 全部同毫秒（测试内批量插入），
 * 与真实运行时（消息间至少间隔数毫秒）不符——直接 UPDATE 摊开时间线，
 * 按 rowid 顺序每行 +1ms（与插入序一致，rowid 是 repo 同毫秒 tiebreak 基准）。
 */
function spreadTimestampsByInsertOrder(): void {
  const rows = getDb()
    .prepare('SELECT id FROM messages WHERE session_id = ? ORDER BY rowid ASC')
    .all(sessId) as Array<{ id: string }>;
  const base = Date.now() - rows.length - 1;
  const update = getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?');
  rows.forEach((r, i) => update.run(base + i, r.id));
}

function insertAnchor(cycleNo: number): { id: string } {
  return insertMessage({
    sessionId: sessId,
    sender: 'system',
    eventType: 'cycle_anchor',
    body: JSON.stringify({ cycleNo, taskIds: [`T-${cycleNo}`], status: 'open' }),
  });
}

function insertSummary(cycleNo: number): { id: string } {
  return insertMessage({
    sessionId: sessId,
    sender: 'system',
    eventType: 'cycle_summary',
    body: JSON.stringify({ cycleNo, variant: 'auto', verdicts: [], conclusion: `周期 #${cycleNo} 结束` }),
  });
}

function insertNormal(): { id: string } {
  return insertMessage({
    sessionId: sessId,
    sender: '@user',
    eventType: 'm.room.message',
    body: '普通消息',
  });
}

beforeEach(() => {
  ipcHandlers.clear();
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  // workspaces 行是 sessions 外键依赖（与 cycle-state.test.ts 同款 fixture）
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws-backfill', 'T', '/tmp', '@o')`)
    .run();
  registerSessionIpcHandlers();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('session:getMessages 周期行窗口补齐（验收 P0）', () => {
  it('55 条普通消息 + 早期锚点行 → 首拉 51 条且含锚点行（按 created_at 归位、无重复）', async () => {
    sessId = insertSession({ workspaceId: 'ws-backfill', title: '补齐' }).id;
    const anchor = insertAnchor(1);
    const normalIds = Array.from({ length: 55 }, () => insertNormal().id);
    spreadTimestampsByInsertOrder();

    const res = (await ipcHandlers.get('session:getMessages')!({} as never, sessId)) as {
      messages: Array<{ id: string; eventType: string }>;
      eventsByMessage: Record<string, unknown>;
    };

    expect(res.messages).toHaveLength(51);
    const ids = res.messages.map((m) => m.id);
    expect(new Set(ids).size).toBe(51); // id 去重：锚点行不与窗口行重复
    expect(ids).toContain(anchor.id);
    expect(ids).not.toContain(normalIds[0]); // 最早普通消息被 50 窗口裁掉
    expect(res.messages[0]!.id).toBe(anchor.id); // 锚点行按 created_at 归位（最早）
    // 周期行零事件 → 裁剪规则 5 省略 key（renderer 静态气泡渲染 body）
    expect(res.eventsByMessage[anchor.id]).toBeUndefined();
  });

  it('cycle_summary 行同样补齐；已在窗口内的周期行不重复', async () => {
    sessId = insertSession({ workspaceId: 'ws-backfill', title: '补齐2' }).id;
    const anchor = insertAnchor(1); // 早期 → 窗口外
    const normalIds = Array.from({ length: 55 }, () => insertNormal().id);
    const summary = insertSummary(1); // 最新 → 窗口内
    spreadTimestampsByInsertOrder();

    const res = (await ipcHandlers.get('session:getMessages')!({} as never, sessId)) as {
      messages: Array<{ id: string; eventType: string }>;
    };

    // 50 窗口（含 summary）+ 窗口外 anchor = 51；summary 已在窗口内不重复
    expect(res.messages).toHaveLength(51);
    const ids = res.messages.map((m) => m.id);
    expect(ids.filter((id) => id === summary.id)).toHaveLength(1);
    expect(ids.filter((id) => id === anchor.id)).toHaveLength(1);
    expect(res.messages[res.messages.length - 1]!.id).toBe(summary.id); // 归位到时间线末尾
    expect(ids).not.toContain(normalIds[0]);
  });

  it('无周期行会话形状零变化：返回恰为窗口 50 条', async () => {
    sessId = insertSession({ workspaceId: 'ws-backfill', title: '无周期' }).id;
    Array.from({ length: 55 }, () => insertNormal());

    const res = (await ipcHandlers.get('session:getMessages')!({} as never, sessId)) as {
      messages: Array<{ id: string }>;
    };
    expect(res.messages).toHaveLength(50);
  });
});
