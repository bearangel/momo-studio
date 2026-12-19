// electron/tests/storage/memories/repo.test.ts
// repo CRUD + FTS 双写：主表与索引同事务，永不漂移（spec §6.1）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../../src/main/storage/db';
import {
  insertMemory, updateMemory, deleteMemory, getMemory, listMemories, touchMemoryUsed,
  deleteMemoriesByWorkspace, deleteMemoriesBySessions,
} from '../../../src/main/storage/memories/repo';
import { buildMatchExpr } from '../../../src/main/storage/memories/tokenize';

const tmpRoot = path.join(os.tmpdir(), `ap-memrepo-${Date.now()}-${Math.random().toString(36).slice(2)}`);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb().prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws1', 'WS', '/tmp', '@owner:home')`,
  ).run();
  getDb().prepare(
    `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at)
     VALUES ('s1', 'ws1', 't', 0, 'chat', 1, 1)`,
  ).run();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('memories repo', () => {
  it('insert：默认 pinned 按 kind 推导（rule/preference=1），FTS 行同步写入', () => {
    const rule = insertMemory({ scope: 'workspace', workspaceId: 'ws1', kind: 'rule', content: '使用 pnpm 研发规范', source: 'user' });
    expect(rule.pinned).toBe(true);
    expect(rule.tags).toEqual([]);
    const fts = getDb().prepare("SELECT content FROM memories_fts WHERE rowid = ?").get(rule.rowid) as { content: string };
    // FTS 存的是 jieba 分词后的空格串（同源）
    expect(fts.content).toContain('研发规范');
    expect(fts.content).toContain('pnpm');
  });

  it('insert：非法 scope 组合被 CHECK 拒绝（global 带 workspaceId）', () => {
    expect(() =>
      insertMemory({ scope: 'global', workspaceId: 'ws1', kind: 'rule', content: 'x', source: 'user' }),
    ).toThrow();
  });

  it('update：content/tags/pinned 更新后 FTS 行同步（旧词不再命中）', () => {
    const m = insertMemory({ scope: 'global', kind: 'knowledge', content: '旧内容 alpha', source: 'user' });
    updateMemory(m.id, { content: '新内容 beta', tags: ['deploy'] });
    const updated = getMemory(m.id)!;
    expect(updated.content).toBe('新内容 beta');
    expect(updated.tags).toEqual(['deploy']);
    const oldHit = getDb().prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'alpha'").all();
    const newHit = getDb().prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'beta'").all();
    expect(oldHit.length).toBe(0);
    expect(newHit.length).toBe(1);
  });

  it('delete：主表与 FTS 行同删', () => {
    const m = insertMemory({ scope: 'global', kind: 'knowledge', content: 'to be deleted gamma', source: 'user' });
    deleteMemory(m.id);
    expect(getMemory(m.id)).toBeNull();
    const hit = getDb().prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'gamma'").all();
    expect(hit.length).toBe(0);
  });

  it('list：按 scope 过滤 + filter（pinned/kind）', () => {
    insertMemory({ scope: 'global', kind: 'preference', content: '偏好简洁', source: 'user' });
    insertMemory({ scope: 'global', kind: 'knowledge', content: '知识条目', source: 'user' });
    insertMemory({ scope: 'workspace', workspaceId: 'ws1', kind: 'rule', content: 'ws 规范', source: 'user' });
    expect(listMemories({ kind: 'global' })).toHaveLength(2);
    expect(listMemories({ kind: 'global' }, { pinned: true })).toHaveLength(1); // 仅 preference 默认 pinned
    expect(listMemories({ kind: 'workspace', workspaceId: 'ws1' })).toHaveLength(1);
    expect(listMemories({ kind: 'session', sessionId: 's1' })).toHaveLength(0);
  });

  // Task 1 评审遗留覆盖：punct-merge 形态经插入 + FTS MATCH 端到端可检索
  it('标点合并形态经 FTS 端到端可检索（Task1 评审遗留覆盖）', () => {
    const m = insertMemory({ scope: 'global', kind: 'knowledge', content: '用户，偏好简洁', source: 'user' });
    // unicode61 在标点处重切：单词「用户」单独命中；全角标点短语走 buildMatchExpr 真实消费路径
    // （raw 短语是 unicode61 固有不可达路径；spec §5.3 查询侧与索引侧共用同一 jieba 分词）
    const hitWord = getDb().prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH '\"用户\"'").all();
    const expr = buildMatchExpr('用户，偏好简洁');
    const hitPhrase = getDb().prepare('SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?').all(expr);
    expect(hitWord.some((r) => (r as { rowid: number }).rowid === m.rowid)).toBe(true);
    expect(hitPhrase.some((r) => (r as { rowid: number }).rowid === m.rowid)).toBe(true);
  });

  // Fix round 2 评审补全：错误路径——update/delete 不存在 id 必须抛错（契约：记忆不存在）
  it('错误路径：update/delete 不存在的 id 抛错（契约：记忆不存在）', () => {
    expect(() => updateMemory('no-such-id', { content: 'x' })).toThrow(/记忆不存在/);
    expect(() => deleteMemory('no-such-id')).toThrow(/记忆不存在/);
  });

  // Fix round 2 评审补全：touchMemoryUsed 计数与时间戳维护（spec §5.1）
  it('touchMemoryUsed：批量递增 use_count + last_used_at；空数组为 no-op', () => {
    const a = insertMemory({ scope: 'global', kind: 'knowledge', content: '计数甲 alpha', source: 'user' });
    const b = insertMemory({ scope: 'global', kind: 'knowledge', content: '计数乙 beta', source: 'user' });
    touchMemoryUsed([]);  // 空数组不抛错
    touchMemoryUsed([a.id, b.id, a.id]); // 同一 id 两次 → use_count=2
    const rows = getDb().prepare('SELECT id, use_count, last_used_at FROM memories').all() as Array<{ id: string; use_count: number; last_used_at: number }>;
    const ra = rows.find((r) => r.id === a.id)!;
    const rb = rows.find((r) => r.id === b.id)!;
    expect(ra.use_count).toBe(2);
    expect(rb.use_count).toBe(1);
    expect(ra.last_used_at).toBeGreaterThan(0);
  });

  // v2.2 P3 Task 3：content 长度 enforcement——普通 kind 上限 2000、rule 上限 4000（spec §6.6）
  // 边界语义：上限值本身合法（<=），超限抛错且错误信息含上限数字（UI 直接呈现给用户）
  describe('content 长度上限 enforcement', () => {
    const make = (len: number): string => 'x'.repeat(len);

    it('普通 kind：1999 / 2000 字合法入库，2001 字抛错含上限', () => {
      expect(insertMemory({ scope: 'global', kind: 'knowledge', content: make(1999), source: 'user' }).content).toHaveLength(1999);
      expect(insertMemory({ scope: 'global', kind: 'knowledge', content: make(2000), source: 'user' }).content).toHaveLength(2000);
      expect(() =>
        insertMemory({ scope: 'global', kind: 'knowledge', content: make(2001), source: 'user' }),
      ).toThrow(/2000/);
    });

    it('rule kind：4000 字合法、4001 字抛错含上限 4000', () => {
      expect(insertMemory({ scope: 'global', kind: 'rule', content: make(4000), source: 'user' }).content).toHaveLength(4000);
      expect(() =>
        insertMemory({ scope: 'global', kind: 'rule', content: make(4001), source: 'user' }),
      ).toThrow(/4000/);
    });

    it('update：超限 patch 抛错；上限值本身合法；上限内 patch 正常更新', () => {
      const m = insertMemory({ scope: 'global', kind: 'knowledge', content: '短内容', source: 'user' });
      expect(() => updateMemory(m.id, { content: make(2001) })).toThrow(/2000/);
      expect(() => updateMemory(m.id, { content: make(2000) })).not.toThrow();
      // rule 条目 update 沿用既有 kind 的 4000 上限（kind 不可 patch）
      const r = insertMemory({ scope: 'global', kind: 'rule', content: '短规则', source: 'user' });
      expect(() => updateMemory(r.id, { content: make(4001) })).toThrow(/4000/);
      expect(() => updateMemory(r.id, { content: make(4000) })).not.toThrow();
      expect(getMemory(m.id)!.content).toHaveLength(2000);
    });

    it('insert 超限时主表不留半行（校验先于事务）', () => {
      expect(() =>
        insertMemory({ scope: 'global', kind: 'knowledge', content: make(2001), source: 'user' }),
      ).toThrow();
      const count = getDb().prepare('SELECT COUNT(*) AS c FROM memories').get() as { c: number };
      expect(count.c).toBe(0);
    });
  });

  // 终审修复（F2，spec §11.1 缺口）：FTS 失败回滚——insertMemory 主表与 FTS 同事务，
  // FTS 侧失败时主表不得留半行（同事务回滚）。beforeEach 每用例新库，DROP 后无需恢复。
  it('FTS 失败时同事务回滚：insertMemory 抛错且主表不留半行', () => {
    getDb().exec('DROP TABLE memories_fts');
    expect(() =>
      insertMemory({ scope: 'global', kind: 'rule', content: '回滚验证内容', source: 'user' }),
    ).toThrow();
    const count = getDb().prepare('SELECT COUNT(*) AS c FROM memories').get() as { c: number };
    expect(count.c).toBe(0);
  });

  // P3 Task 4：kind/source CHECK 负路径——repo 层无枚举运行时校验（TS 类型仅编译期），
  // schema CHECK 是最后防线；非法枚举经类型断言透传到 SQL 层验证约束拒绝
  describe('CHECK 约束负路径（kind/source 合法集之外）', () => {
    const asInput = (v: unknown) => v as Parameters<typeof insertMemory>[0];

    it('insert：非法 kind 被表 CHECK 拒绝', () => {
      expect(() =>
        insertMemory(asInput({ scope: 'global', kind: 'bogus', content: 'x', source: 'user' })),
      ).toThrow(/CHECK constraint failed/);
    });

    it('insert：非法 source 被表 CHECK 拒绝', () => {
      expect(() =>
        insertMemory(asInput({ scope: 'global', kind: 'rule', content: 'x', source: 'alien' })),
      ).toThrow(/CHECK constraint failed/);
    });
  });

  // 工作空间删除收尾 Task 1：按工作空间 / 按会话成批删记忆——供拆除模块在事务内调用。
  // memories_fts 是 external content 表：必须先删索引行、后删主表行（主表行没了索引里的词删不掉）。
  it('deleteMemoriesByWorkspace：工作空间级 + 会话级记忆连同索引一起删，全局记忆不动（按词断言）', () => {
    insertMemory({ scope: 'workspace', workspaceId: 'ws1', kind: 'knowledge', content: '空间知识 zzzqa', source: 'agent' });
    insertMemory({ scope: 'session', workspaceId: 'ws1', sessionId: 's1', kind: 'summary', content: '会话摘要 zzzqb', source: 'auto' });
    insertMemory({ scope: 'global', kind: 'rule', content: '全局规则 zzzqc', source: 'user' });
    const db = getDb();
    expect(deleteMemoriesByWorkspace('ws1')).toBe(2);
    expect(db.prepare("SELECT COUNT(*) n FROM memories WHERE workspace_id = 'ws1'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'zzzqa'").all()).toEqual([]);
    expect(db.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'zzzqb'").all()).toEqual([]);
    expect(db.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'zzzqc'").all()).toHaveLength(1);
    // 索引与主表零漂移（影子表对照——缺主表行的索引项用行查询看不见）
    expect(db.prepare('SELECT COUNT(*) n FROM memories_fts_docsize WHERE rowid NOT IN (SELECT rowid FROM memories)').get()).toEqual({ n: 0 });
  });

  it('deleteMemoriesBySessions：只删指定会话的记忆与索引行', () => {
    insertMemory({ scope: 'session', workspaceId: 'ws1', sessionId: 's1', kind: 'summary', content: '甲 zzzqd', source: 'auto' });
    insertMemory({ scope: 'workspace', workspaceId: 'ws1', kind: 'rule', content: '乙 zzzqe', source: 'user' });
    expect(deleteMemoriesBySessions(['s1'])).toBe(1);
    expect(getDb().prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'zzzqd'").all()).toEqual([]);
    expect(getDb().prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'zzzqe'").all()).toHaveLength(1);
    expect(deleteMemoriesBySessions([])).toBe(0);
  });

  // 边界：会话 id 超过一批（500）时跨批删干净——锁分批循环，上一条用例只有 1 个 id 锁不到
  it('deleteMemoriesBySessions：会话 id 超过 500 按 500 一批，跨批全删且索引不漂移', () => {
    const db = getDb();
    const ids = Array.from({ length: 501 }, (_, i) => `bulk${i}`);
    db.transaction(() => {
      const insertSession = db.prepare(
        `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at)
         VALUES (?, 'ws1', 't', 0, 'chat', 1, 1)`,
      );
      for (const id of ids) insertSession.run(id);
      for (const id of ids) {
        insertMemory({ scope: 'session', workspaceId: 'ws1', sessionId: id, kind: 'summary', content: `批量 zzzqf`, source: 'auto' });
      }
    })();
    // 不在名单里的会话记忆必须留下
    insertMemory({ scope: 'session', workspaceId: 'ws1', sessionId: 's1', kind: 'summary', content: '留下 zzzqg', source: 'auto' });
    expect(deleteMemoriesBySessions(ids)).toBe(501);
    expect(db.prepare('SELECT COUNT(*) n FROM memories').get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'zzzqf'").all()).toEqual([]);
    expect(db.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'zzzqg'").all()).toHaveLength(1);
    expect(db.prepare('SELECT COUNT(*) n FROM memories_fts_docsize WHERE rowid NOT IN (SELECT rowid FROM memories)').get()).toEqual({ n: 0 });
  });
});
