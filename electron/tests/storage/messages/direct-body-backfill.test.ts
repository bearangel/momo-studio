// electron/tests/storage/messages/direct-body-backfill.test.ts
//
// 直落行补事件叶子（hub 1.15 Task 13，复验缺陷 D8 抽出）的行为锁：
//   - 按 sessionId 过滤：只补该会话里零事件的 owner / system 行；别的已登记会话不碰
//   - 不过滤：全部已登记会话（启动回填的口径——与改前 session-server-ports 里的查询同一条 SQL）
//   - 不补：未登记会话的行、agent 行、已有事件的行；跑两次不重复（幂等）
//   - 直写库：调用返回时事件行已在库里（不经事件缓冲、不需要 flush）——补出的事件不推给
//     本机渲染层（D3 之后出口本就滤掉 direct_body，叶子直写最干净）
//   - 单行失败不中断：该行进 failures、其余照补（日志由调用方决定）
//   - 叶子纪律（源码读取型）：静态依赖恰为 db 与 events-repo——它被 hub/delegation-ports.ts
//     （主进程大环成员）静态 import，多一条依赖就可能把环带进 storage 层
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
// 单行失败路径的夹具：只替身事件表写入边界 insertEvent（透传真实实现），其余真实
vi.mock('../../../src/main/storage/messages/events-repo', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/main/storage/messages/events-repo')>();
  return { ...actual, insertEvent: vi.fn(actual.insertEvent) };
});

import { closeDb, getDb, runMigrations } from '../../../src/main/storage/db';
import { setKeychainImpl, type KeychainImpl } from '../../../src/main/storage/keychain';
import { insertEvent } from '../../../src/main/storage/messages/events-repo';
import { insertMessage } from '../../../src/main/storage/messages/repo';
import { upsertRemoteOwner } from '../../../src/main/storage/sessions/remote-owners';
import { insertSession } from '../../../src/main/storage/sessions/repo';
import { backfillDirectBodyEvents } from '../../../src/main/storage/messages/direct-body-backfill';

let tmpRoot = '';
const memStore = new Map<string, string>();
const memKeychain: KeychainImpl = {
  async setSecret(k, v) { memStore.set(k, v); },
  async getSecret(k) { return memStore.get(k) ?? null; },
  async deleteSecret(k) { memStore.delete(k); },
};

function seedWorkspace(id: string): void {
  getDb()
    .prepare(
      `INSERT INTO workspaces
         (id, name, description, directory_path, git_initialized, owner_id, icon_emoji,
          default_agent_instance_id)
       VALUES (?, ?, '', ?, 0, '@owner:s', '📁', NULL)`,
    )
    .run(id, id, path.join(tmpRoot, id));
}

type EventSqlRow = { event_type: string; seq: number; payload_json: string };

function eventsOf(messageId: string): EventSqlRow[] {
  return getDb()
    .prepare('SELECT event_type, seq, payload_json FROM message_events WHERE message_id = ? ORDER BY seq ASC')
    .all(messageId) as EventSqlRow[];
}

function ownerRow(sessionId: string, body: string, sender: 'owner' | 'system' = 'owner'): string {
  return insertMessage({ sessionId, sender, eventType: 'm.room.message', body }).id;
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-direct-body-backfill-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  vi.mocked(insertEvent).mockClear();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  memStore.clear();
  delete process.env.AP_USER_DATA_DIR;
});

describe('backfillDirectBodyEvents · 按 sessionId 过滤', () => {
  it('只补该会话里零事件的 owner / system 行（seq 0、payload.body = 行正文）；别的已登记会话与未登记会话不碰', () => {
    seedWorkspace('ws-1');
    const target = insertSession({ workspaceId: 'ws-1', title: '被登记的执行会话' });
    const otherRegistered = insertSession({ workspaceId: 'ws-1', title: '另一个已登记会话' });
    const unregistered = insertSession({ workspaceId: 'ws-1', title: '未登记会话' });
    upsertRemoteOwner({ sessionId: otherRegistered.id, ownerNodeId: 'node-a', groupId: null });

    const taskBook = ownerRow(target.id, '【任务启动】#T-017 · 平行草稿');
    const systemRow = ownerRow(target.id, '【发起方指令】先别动', 'system');
    const otherRow = ownerRow(otherRegistered.id, '别的已登记会话的行');
    const unregisteredRow = ownerRow(unregistered.id, '未登记会话的行');

    // 登记（D8 的时序：行先落库、会话后登记）→ 只补这个会话
    upsertRemoteOwner({ sessionId: target.id, ownerNodeId: 'node-a', groupId: 'g-1' });
    const result = backfillDirectBodyEvents({ sessionId: target.id });

    expect(result).toEqual({ inserted: 2, failures: [] });
    expect(eventsOf(taskBook)).toEqual([
      { event_type: 'direct_body', seq: 0, payload_json: JSON.stringify({ body: '【任务启动】#T-017 · 平行草稿' }) },
    ]);
    expect(eventsOf(systemRow)).toEqual([
      { event_type: 'direct_body', seq: 0, payload_json: JSON.stringify({ body: '【发起方指令】先别动' }) },
    ]);
    expect(eventsOf(otherRow)).toEqual([]);
    expect(eventsOf(unregisteredRow)).toEqual([]);

    // 幂等：再跑一次不新增
    expect(backfillDirectBodyEvents({ sessionId: target.id })).toEqual({ inserted: 0, failures: [] });
    expect(eventsOf(taskBook)).toHaveLength(1);
  });
});

describe('backfillDirectBodyEvents · 不过滤（启动回填口径）', () => {
  it('全部已登记会话的零事件 owner / system 行各补一条；agent 行、已有事件的行、未登记会话不补', () => {
    seedWorkspace('ws-1');
    const registered = insertSession({ workspaceId: 'ws-1', title: '登记会话' });
    const unregistered = insertSession({ workspaceId: 'ws-1', title: '未登记会话' });
    upsertRemoteOwner({ sessionId: registered.id, ownerNodeId: 'node-1', groupId: null });

    const ownerMsg = ownerRow(registered.id, '存量用户直落行');
    const systemMsg = ownerRow(registered.id, '存量系统直落行', 'system');
    const agentMsg = insertMessage({
      sessionId: registered.id,
      sender: 'agent-coder',
      eventType: 'text_delta',
      body: '存量 agent 行',
    }).id;
    const unregisteredOwner = ownerRow(unregistered.id, '未登记会话存量行');
    // 已有事件的 owner 行不算「零事件」，不补
    const ownerWithEvent = ownerRow(registered.id, '已有事件的行');
    insertEvent({ messageId: ownerWithEvent, seq: 0, eventType: 'text_delta', payload: { delta: 'x' } });

    expect(backfillDirectBodyEvents()).toEqual({ inserted: 2, failures: [] });

    expect(eventsOf(ownerMsg)).toEqual([
      { event_type: 'direct_body', seq: 0, payload_json: JSON.stringify({ body: '存量用户直落行' }) },
    ]);
    expect(eventsOf(systemMsg)).toEqual([
      { event_type: 'direct_body', seq: 0, payload_json: JSON.stringify({ body: '存量系统直落行' }) },
    ]);
    expect(eventsOf(agentMsg)).toEqual([]);
    expect(eventsOf(unregisteredOwner)).toEqual([]);
    expect(eventsOf(ownerWithEvent).map((e) => e.event_type)).toEqual(['text_delta']);

    // 幂等：再跑一次不新增
    expect(backfillDirectBodyEvents()).toEqual({ inserted: 0, failures: [] });
    expect(eventsOf(ownerMsg)).toHaveLength(1);
  });

  it('空输入边界：没有任何已登记会话 / 没有零事件行 → inserted 0、failures 空、不抛', () => {
    seedWorkspace('ws-1');
    expect(backfillDirectBodyEvents()).toEqual({ inserted: 0, failures: [] });
    const registered = insertSession({ workspaceId: 'ws-1', title: '登记会话' });
    upsertRemoteOwner({ sessionId: registered.id, ownerNodeId: 'node-1', groupId: null });
    expect(backfillDirectBodyEvents({ sessionId: registered.id })).toEqual({ inserted: 0, failures: [] });
    // 按 sessionId 过滤时传未登记会话 → 也是 0（登记表 JOIN 不命中）
    const unregistered = insertSession({ workspaceId: 'ws-1', title: '未登记会话' });
    expect(backfillDirectBodyEvents({ sessionId: unregistered.id })).toEqual({ inserted: 0, failures: [] });
  });
});

describe('backfillDirectBodyEvents · 直写库与单行失败', () => {
  it('调用返回时事件行已在库里——不经事件缓冲、不需要 flush', () => {
    seedWorkspace('ws-1');
    const registered = insertSession({ workspaceId: 'ws-1', title: '登记会话' });
    upsertRemoteOwner({ sessionId: registered.id, ownerNodeId: 'node-1', groupId: null });
    const ownerMsg = ownerRow(registered.id, '任务书正文');

    backfillDirectBodyEvents({ sessionId: registered.id });

    // 同步断言：没有任何 flush 参与，事件行已经落库
    expect(eventsOf(ownerMsg)).toHaveLength(1);
  });

  it('单行写入失败 → 该行进 failures（带 message id 与原始错误）、其余行照补、不抛', () => {
    seedWorkspace('ws-1');
    const registered = insertSession({ workspaceId: 'ws-1', title: '登记会话' });
    upsertRemoteOwner({ sessionId: registered.id, ownerNodeId: 'node-1', groupId: null });
    const first = ownerRow(registered.id, '第一行（将写入失败）');
    const second = ownerRow(registered.id, '第二行（照常补上）');
    vi.mocked(insertEvent).mockImplementationOnce(() => {
      throw new Error('磁盘已满');
    });

    const result = backfillDirectBodyEvents({ sessionId: registered.id });

    expect(result.inserted).toBe(1);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]!.messageId).toBe(first);
    expect((result.failures[0]!.error as Error).message).toBe('磁盘已满');
    expect(eventsOf(first)).toEqual([]);
    expect(eventsOf(second)).toEqual([
      { event_type: 'direct_body', seq: 0, payload_json: JSON.stringify({ body: '第二行（照常补上）' }) },
    ]);
  });
});

describe('叶子纪律（源码读取型）', () => {
  it('direct-body-backfill.ts 的静态依赖恰为 db 与 events-repo（被 hub/delegation-ports 静态 import——多一条依赖就可能带入环）', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../../src/main/storage/messages/direct-body-backfill.ts'),
      'utf8',
    );
    const specs = [...src.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((m) => m[1]!);
    expect(specs.sort()).toEqual(['../db', './events-repo']);
    // 裸副作用导入（import 'x';，没有 from 子句——上面的 from 正则抓不到）同样不许：
    // 它也把被导入模块拉进静态图
    expect(src).not.toMatch(/^\s*import\s*['"]/m);
    // 不得有动态 import / require（叶子的依赖面必须是静态可见的）
    expect(src).not.toMatch(/\bimport\s*\(/);
    expect(src).not.toMatch(/\brequire\s*\(/);
  });
});
