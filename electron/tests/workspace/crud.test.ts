// electron/tests/workspace/crud.test.ts
//
// 验证 workspace CRUD 的核心行为：
// - createWorkspace 同时落盘到文件系统 + git 仓库 + SQLite
// - v25（spec §4.4）：创建即建「团队会话」的行为退役——会话只由快速/协作
//   入口创建，createWorkspace 后 sessions 表为空
// - list/get/delete 各自能查到 / 找不到 / 删除记录

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { simpleGit } from 'simple-git';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createWorkspace, listWorkspaces, getWorkspace, deleteWorkspace, probeWorkspacePath } from '../../src/main/workspace/crud';
import { insertSession, insertSessionGroup, listSessionsByWorkspace } from '../../src/main/storage/sessions/repo';
import { insertMemory } from '../../src/main/storage/memories/repo';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';

const tmpRoot = path.join(os.tmpdir(), `ap-ws-test-${Date.now()}`);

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

describe('workspace/crud', () => {
  it('D7 probeWorkspacePath：相对路径 resolve 为绝对 + exists/hasGit 判定', () => {
    const probe = probeWorkspacePath(tmpRoot);
    expect(probe.exists).toBe(true);
    expect(probe.resolvedPath).toBe(path.resolve(tmpRoot));
    expect(probe.hasGit).toBe(false);
    const ghost = probeWorkspacePath(path.join(tmpRoot, 'ghost-' + Date.now()));
    expect(ghost.exists).toBe(false);
    expect(ghost.hasGit).toBe(false);
  });

  it('D7 目录已是 git 仓库 → 跳过 init 直接复用（不追加空提交/不覆写 user 配置）', async () => {
    // 先建一个已有提交的仓（用户既有项目形态）
    const existing = path.join(tmpRoot, 'existing-repo');
    fs.mkdirSync(existing, { recursive: true });
    const git = simpleGit(existing);
    await git.init();
    await git.addConfig('user.name', '用户本人');
    await git.addConfig('user.email', 'user@real');
    await git.commit('用户自己的首个提交', [], { '--allow-empty': null });

    const ws = await createWorkspace(
      { name: '复用既有仓', directoryPath: existing },
      '@o:test',
    );
    expect(ws.gitInitialized).toBe(true);
    // 用户配置与提交历史零污染
    expect((await git.getConfig('user.name')).value).toBe('用户本人');
    const log = await git.log();
    expect(log.all).toHaveLength(1);
    expect(log.all[0]!.message).toContain('用户自己的首个提交');
  });

  it('createWorkspace 创建目录 + git + SQLite 记录', async () => {
    const wsDir = path.join(tmpRoot, 'my-project');
    const ws = await createWorkspace(
      { name: '测试项目', directoryPath: wsDir },
      '@alice:localhost',
    );
    expect(ws.name).toBe('测试项目');
    expect(ws.directoryPath).toBe(wsDir);
    expect(fs.existsSync(wsDir)).toBe(true);
    expect(fs.existsSync(path.join(wsDir, '.git'))).toBe(true);
    expect(ws.gitInitialized).toBe(true);
  });

  it('createWorkspace 不自动创建任何会话（v25：团队会话概念退役，回归锁）', async () => {
    const ws = await createWorkspace(
      { name: '团队项目', directoryPath: path.join(tmpRoot, 'team-ws') },
      '@alice:localhost',
    );

    // 会话只能由快速/协作入口创建（spec §4.4）——建 ws 零会话残留
    expect(listSessionsByWorkspace(ws.id)).toHaveLength(0);
  });

  it('listWorkspaces 返回所有 workspace', async () => {
    await createWorkspace({ name: 'A', directoryPath: path.join(tmpRoot, 'a') }, '@alice:localhost');
    await createWorkspace({ name: 'B', directoryPath: path.join(tmpRoot, 'b') }, '@alice:localhost');
    const list = listWorkspaces();
    expect(list).toHaveLength(2);
    expect(list.map((w) => w.name)).toContain('A');
    expect(list.map((w) => w.name)).toContain('B');
  });

  it('getWorkspace 按 id 查询', async () => {
    const ws = await createWorkspace({ name: 'X', directoryPath: path.join(tmpRoot, 'x') }, '@alice:localhost');
    const found = getWorkspace(ws.id);
    expect(found?.name).toBe('X');
    expect(getWorkspace('nonexistent')).toBeNull();
  });

  it('deleteWorkspace 删除记录', async () => {
    const ws = await createWorkspace({ name: 'Y', directoryPath: path.join(tmpRoot, 'y') }, '@alice:localhost');
    deleteWorkspace(ws.id);
    expect(getWorkspace(ws.id)).toBeNull();
  });

  // ── 回归锁（2026-12-19）：FOREIGN KEY constraint failed ──────────────────
  // 根因：deleteWorkspace 此前只发一条 DELETE FROM workspaces 指望外键级联，而
  // session_groups.workspace_id 与 memories.workspace_id 两条外键没有 ON DELETE CASCADE——
  // 建过会话分组、或有过工作空间级记忆的工作空间删不掉。下面三条各差一个变量。

  it('deleteWorkspace：建过会话分组的工作空间可删（回归锁：FOREIGN KEY constraint failed）', async () => {
    const ws = await createWorkspace({ name: '有分组', directoryPath: path.join(tmpRoot, 'g') }, '@o');
    const s = insertSession({ workspaceId: ws.id, title: 'a' });
    const g = insertSessionGroup(ws.id, '分组A');
    getDb().prepare('UPDATE sessions SET group_id = ? WHERE id = ?').run(g.id, s.id);
    expect(() => deleteWorkspace(ws.id)).not.toThrow();
    expect(getWorkspace(ws.id)).toBeNull();
    // 删后无残留：分组与会话都不在了
    const db = getDb();
    expect(db.prepare('SELECT COUNT(*) AS n FROM session_groups WHERE workspace_id = ?').get(ws.id)).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE workspace_id = ?').get(ws.id)).toEqual({ n: 0 });
  });

  it('deleteWorkspace：有工作空间级记忆的工作空间可删，记忆索引同步清、全局记忆不动（按词断言）', async () => {
    const ws = await createWorkspace({ name: '有记忆', directoryPath: path.join(tmpRoot, 'm') }, '@o');
    insertMemory({ scope: 'workspace', workspaceId: ws.id, kind: 'knowledge', content: '空间知识 zzzwa', source: 'agent' });
    insertMemory({ scope: 'workspace', workspaceId: ws.id, kind: 'rule', content: '空间规则 zzzwb', source: 'user' });
    const globalMemory = insertMemory({ scope: 'global', kind: 'rule', content: '全局规则 zzzwc', source: 'user' });
    // 会话级记忆另记一条：它随 sessions 的级联走——先删会话行就会带走主表行而留下索引词
    const session = insertSession({ workspaceId: ws.id, title: '带会话级记忆' });
    insertMemory({ scope: 'session', workspaceId: ws.id, sessionId: session.id, kind: 'summary', content: '会话摘要 zzzwd', source: 'auto' });
    const match = (word: string) =>
      getDb().prepare('SELECT rowid FROM memories_fts WHERE memories_fts MATCH ? ORDER BY rowid').all(word) as Array<{ rowid: number }>;
    expect(match('zzzwa')).toHaveLength(1);

    expect(() => deleteWorkspace(ws.id)).not.toThrow();
    expect(getWorkspace(ws.id)).toBeNull();

    // 空间词 MATCH 为空（工作空间级两条 + 会话级一条）
    expect(match('zzzwa')).toEqual([]);
    expect(match('zzzwb')).toEqual([]);
    expect(match('zzzwd')).toEqual([]);
    // 全局词 MATCH 长度 1——命中的就是那条全局记忆的 rowid
    expect(match('zzzwc')).toEqual([{ rowid: globalMemory.rowid }]);
    // 影子表零漂移（缺主表行的索引项用行查询看不见）
    expect(
      getDb()
        .prepare('SELECT COUNT(*) AS n FROM memories_fts_docsize WHERE rowid NOT IN (SELECT rowid FROM memories)')
        .get(),
    ).toEqual({ n: 0 });
  });

  it('deleteWorkspace：目录已被手动删除的工作空间照常可删', async () => {
    const ws = await createWorkspace({ name: '目录已删', directoryPath: path.join(tmpRoot, 'gone') }, '@o');
    fs.rmSync(ws.directoryPath, { recursive: true, force: true });
    insertSessionGroup(ws.id, '分组B');
    expect(() => deleteWorkspace(ws.id)).not.toThrow();
    expect(getWorkspace(ws.id)).toBeNull();
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM session_groups WHERE workspace_id = ?').get(ws.id)).toEqual({ n: 0 });
  });
});
