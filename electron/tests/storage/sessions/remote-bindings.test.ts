// electron/tests/storage/sessions/remote-bindings.test.ts
//
// 迁移 100 与两张远端会话表的仓库测试（远端会话 · 步 1 任务 1）。
// 覆盖：迁移建表与 human_requests 新列 / 绑定行默认值与读回 / 更新与 updated_at /
//       remote_session_id 唯一索引 / 会话删除级联清绑定与登记行 /
//       upsertRemoteOwner 覆盖语义与未知会话查询。
//
// DB 隔离沿用仓库既定模式：临时用户数据目录 + runMigrations() + closeDb()。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runMigrations, closeDb, getDb } from '../../../src/main/storage/db';
import { loadMigrations } from '../../../src/main/storage/migrations';
import { createWorkspace } from '../../../src/main/workspace/crud';
import { insertSession, deleteSession } from '../../../src/main/storage/sessions/repo';
import {
  insertRemoteBinding,
  getRemoteBinding,
  findRemoteBindingByRemoteSessionId,
  updateRemoteBinding,
  listRemoteBindings,
  isRemoteBoundSession,
} from '../../../src/main/storage/sessions/remote-bindings';
import {
  upsertRemoteOwner,
  getRemoteOwner,
  isRemoteOwnedSession,
} from '../../../src/main/storage/sessions/remote-owners';

let tmpRoot = '';

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-remote-bindings-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

async function seedSession(): Promise<string> {
  const ws = await createWorkspace(
    { name: '测试空间', directoryPath: path.join(tmpRoot, `ws-${randomUUID().slice(0, 8)}`) },
    'owner',
  );
  return insertSession({ workspaceId: ws.id, title: '测试会话' }).id;
}

function tableExists(name: string): boolean {
  return (
    getDb()
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
      .get(name) !== undefined
  );
}

function columnNames(table: string): string[] {
  return (getDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
}

describe('迁移 100 与远端会话仓库', () => {
  it('用例 E：100 注册为末位迁移', () => {
    const versions = loadMigrations().map((m) => m.version);
    expect(versions.at(-1)).toBe(100);
    // 版本唯一性（重复注册会让 runner 静默跳过第二条，属契约破坏）
    expect(new Set(versions).size).toBe(versions.length);
    // 版本有序（runner 依赖升序执行）
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
  });

  it('迁移后两张表存在，human_requests 有 remote_session_ref 列', () => {
    expect(tableExists('session_remote_bindings')).toBe(true);
    expect(tableExists('session_remote_owners')).toBe(true);
    expect(columnNames('human_requests')).toContain('remote_session_ref');
  });

  it('插入绑定行读出默认值，isRemoteBoundSession 命中', async () => {
    const sessionId = await seedSession();
    const row = insertRemoteBinding({
      sessionId,
      origin: 'delegation',
      nodeId: null,
      groupId: 'g1',
      workspaceName: '投标项目部',
    });
    expect(row.sessionId).toBe(sessionId);
    expect(row.origin).toBe('delegation');
    expect(row.nodeId).toBeNull();
    expect(row.groupId).toBe('g1');
    expect(row.workspaceName).toBe('投标项目部');
    expect(row.remoteSessionId).toBeNull();
    expect(row.agentsJson).toBeNull();
    expect(row.gone).toBe(false);
    expect(row.lastRemoteSeq).toBe(0);
    expect(row.historyExhausted).toBe(false);

    const read = getRemoteBinding(sessionId);
    expect(read).toEqual(row);
    expect(isRemoteBoundSession(sessionId)).toBe(true);
    expect(isRemoteBoundSession('不存在的会话')).toBe(false);
    expect(getRemoteBinding('不存在的会话')).toBeNull();
    expect(listRemoteBindings()).toHaveLength(1);
  });

  it('更新绑定行三值并 bump updated_at', async () => {
    const sessionId = await seedSession();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const created = insertRemoteBinding({
        sessionId,
        origin: 'direct',
        nodeId: 'node-1',
        groupId: 'g1',
        workspaceName: '投标项目部',
      });
      vi.setSystemTime(1_001_000);
      updateRemoteBinding(sessionId, { remoteSessionId: 'rs-1', lastRemoteSeq: 42, gone: true });
      const updated = getRemoteBinding(sessionId);
      expect(updated).not.toBeNull();
      expect(updated!.remoteSessionId).toBe('rs-1');
      expect(updated!.lastRemoteSeq).toBe(42);
      expect(updated!.gone).toBe(true);
      expect(updated!.updatedAt).toBeGreaterThan(created.updatedAt);
      expect(updated!.updatedAt).toBe(created.updatedAt + 1000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('remote_session_id 唯一索引：可按它命中，重复写入抛 UNIQUE 约束错误', async () => {
    const first = await seedSession();
    const second = await seedSession();
    const row = insertRemoteBinding({
      sessionId: first,
      origin: 'delegation',
      nodeId: null,
      groupId: 'g1',
      workspaceName: '投标项目部',
      remoteSessionId: 'rs-1',
    });
    expect(row.remoteSessionId).toBe('rs-1');
    const found = findRemoteBindingByRemoteSessionId('rs-1');
    expect(found?.sessionId).toBe(first);
    expect(findRemoteBindingByRemoteSessionId('rs-missing')).toBeNull();

    expect(() =>
      insertRemoteBinding({
        sessionId: second,
        origin: 'delegation',
        nodeId: null,
        groupId: 'g1',
        workspaceName: '投标项目部',
        remoteSessionId: 'rs-1',
      }),
    ).toThrow(/UNIQUE/i);

    insertRemoteBinding({
      sessionId: second,
      origin: 'delegation',
      nodeId: null,
      groupId: 'g1',
      workspaceName: '投标项目部',
    });
    expect(() => updateRemoteBinding(second, { remoteSessionId: 'rs-1' })).toThrow(/UNIQUE/i);
  });

  it('删除会话级联清除绑定行与远端登记行，upsertRemoteOwner 取后写值', async () => {
    const sessionId = await seedSession();
    insertRemoteBinding({
      sessionId,
      origin: 'delegation',
      nodeId: null,
      groupId: 'g1',
      workspaceName: '投标项目部',
    });
    upsertRemoteOwner({ sessionId, ownerNodeId: 'node-a', groupId: 'g1' });
    upsertRemoteOwner({ sessionId, ownerNodeId: 'node-b', groupId: null });

    const ownerRows = getDb()
      .prepare('SELECT * FROM session_remote_owners WHERE session_id = ?')
      .all(sessionId);
    expect(ownerRows).toHaveLength(1);
    expect(getRemoteOwner(sessionId)).toEqual({ ownerNodeId: 'node-b', groupId: null });
    expect(isRemoteOwnedSession(sessionId)).toBe(true);
    expect(getRemoteOwner('不存在的会话')).toBeNull();
    expect(isRemoteOwnedSession('不存在的会话')).toBe(false);

    deleteSession(sessionId);
    expect(getRemoteBinding(sessionId)).toBeNull();
    expect(isRemoteBoundSession(sessionId)).toBe(false);
    expect(getRemoteOwner(sessionId)).toBeNull();
    const remainingOwners = getDb()
      .prepare('SELECT * FROM session_remote_owners WHERE session_id = ?')
      .all(sessionId);
    expect(remainingOwners).toHaveLength(0);
  });
});
