// electron/tests/storage/memories/repo.test.ts
// repo CRUD + FTS 双写：主表与索引同事务，永不漂移（spec §6.1）。
// 文件末尾一节（记忆索引的删除与重建）用中文词锁 external content 表的删除与重建机制
// （设计 2026-12-19-workspace-delete-teardown 附录 C10）——英文词看不出那一类缺陷。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../../src/main/storage/db';
import {
  insertMemory, updateMemory, deleteMemory, getMemory, listMemories, touchMemoryUsed,
  deleteMemoriesByWorkspace, deleteMemoriesBySessions, rebuildMemoryIndex,
} from '../../../src/main/storage/memories/repo';
import { searchMemories } from '../../../src/main/storage/memories/search';
import { buildMatchExpr, tokenizeForIndex } from '../../../src/main/storage/memories/tokenize';
import * as tokenizeModule from '../../../src/main/storage/memories/tokenize';
import { installConcurrentWriter } from '../concurrent-writer-fixture';
import { logger } from '../../../src/main/logger';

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
  // 顺序保持「先删索引行、后删主表行」（成批删一律早于删会话行 / 删工作空间行）；索引行经 FTS5
  // 'delete' 命令带分词值删除，机制见本文件末尾一节。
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

// ─── 记忆索引的删除与重建（中文词）────────────────────────────────────────────
//
// `memories_fts` 是 FTS5 external content 表（content='memories'，tokenize='unicode61'）：应用写进
// 索引的是 jieba 分词后的空格串，主表存原文。对它做普通 `DELETE` 或 FTS5 `'rebuild'`，FTS5 都按
// **原文**用 unicode61 重新分词（中文整句成一个词）——前者删不掉 jieba 词项（主表行没了旧词仍命中；
// 行号被新记忆复用后，旧词命中新记忆），后者让中文按词检索全部落空。英文词看不出这两类缺陷
// （unicode61 对英文的分词与 jieba 一致），所以这一节一律用中文词、按词 MATCH 断言
// （设计 2026-12-19-workspace-delete-teardown 附录 C10；只读评审实验 2026-12-20）。
describe('记忆索引的删除与重建（中文词，附录 C10）', () => {
  const BLUE_GREEN = '部署采用蓝绿发布流程';
  const CANARY = '今天天气不错适合散步';
  const GRAY = '改成灰度发布再回滚';
  const OTHER = '后端服务使用缓存';
  const OTHER2 = '前端项目采用组件库';

  /** 按词检索记忆索引，返回命中的 rowid（升序） */
  function matchWord(word: string): number[] {
    const rows = getDb()
      .prepare('SELECT rowid FROM memories_fts WHERE memories_fts MATCH ? ORDER BY rowid')
      .all(`"${word}"`) as Array<{ rowid: number }>;
    return rows.map((r) => r.rowid);
  }

  /** 索引漂移：影子表里有、主表里没有的 rowid 数（缺主表行的索引项用行查询看不见） */
  function indexDrift(): number {
    return (
      getDb()
        .prepare('SELECT COUNT(*) AS n FROM memories_fts_docsize WHERE rowid NOT IN (SELECT rowid FROM memories)')
        .get() as { n: number }
    ).n;
  }

  /** 这一行在索引里有没有条目（docsize 影子表按 rowid 查） */
  function isIndexed(rowid: number): boolean {
    return getDb().prepare('SELECT 1 FROM memories_fts_docsize WHERE rowid = ?').get(rowid) !== undefined;
  }

  /** 绕过仓库直接写主表（不写索引）——「主表有、索引没有」的漂移形态 */
  function insertRawMemory(id: string, content: string): number {
    getDb()
      .prepare(
        `INSERT INTO memories (id, scope, kind, content, tags, source, confidence, created_at, updated_at)
         VALUES (?, 'global', 'knowledge', ?, '[]', 'user', 1, 1, 1)`,
      )
      .run(id, content);
    return (getDb().prepare('SELECT rowid FROM memories WHERE id = ?').get(id) as { rowid: number }).rowid;
  }

  /**
   * 把一行的索引条目换成原文整串——FTS5 'rebuild' 之后的形态（按原文用 unicode61 重新分词），
   * 造「索引里的值与主表对不上」的漂移。做法：先按分词值发 'delete' 命令清掉正确的那份，再写原文。
   */
  function rewriteIndexWithRawText(rowid: number, content: string, tags: readonly string[]): void {
    const db = getDb();
    db.prepare(`INSERT INTO memories_fts (memories_fts, rowid, content, tags) VALUES ('delete', ?, ?, ?)`).run(
      rowid,
      tokenizeForIndex(content),
      tags.join(' '),
    );
    db.prepare('INSERT INTO memories_fts (rowid, content, tags) VALUES (?, ?, ?)').run(rowid, content, tags.join(' '));
  }

  /** FTS5 自检的实际结果：通过返回「通过」，抛错返回错误名 / code / 文案——只用于记录到用例输出，不是产品断言 */
  function integrityCheckOutcome(): string {
    try {
      getDb().prepare(`INSERT INTO memories_fts (memories_fts) VALUES ('integrity-check')`).run();
      return '通过';
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
      return `抛错：${err instanceof Error ? err.name : typeof err} / ${code} / ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 夹具自检：断言用的中文词必须是 jieba 切出的单个 token，按词 MATCH 的断言才有牙；
  // 原文整串不是索引里的 token——unicode61 才会把中文整句当成一个词
  it('夹具自检：断言用的中文词都是 jieba 分词后的单个 token，原文整串不是', () => {
    expect(tokenizeForIndex(BLUE_GREEN).split(' ')).toEqual(expect.arrayContaining(['部署', '蓝绿', '发布', '流程']));
    expect(tokenizeForIndex(GRAY).split(' ')).toEqual(expect.arrayContaining(['灰度', '回滚']));
    expect(tokenizeForIndex(CANARY).split(' ')).toContain('散步');
    expect(tokenizeForIndex(BLUE_GREEN).split(' ')).not.toContain(BLUE_GREEN);
    expect(buildMatchExpr('蓝绿')).toBe('"蓝绿"');
    expect(tokenizeForIndex(OTHER).split(' ')).toEqual(expect.arrayContaining(['服务', '缓存']));
    expect(tokenizeForIndex(OTHER2).split(' ')).toEqual(expect.arrayContaining(['前端', '项目']));
  });

  it('deleteMemory：索引行用 FTS5 delete 命令删除——中文记忆删后旧词不再命中，行号被新记忆复用也不命中', () => {
    const a = insertMemory({
      scope: 'workspace', workspaceId: 'ws1', kind: 'knowledge', content: BLUE_GREEN, tags: ['发布策略'], source: 'user',
    });
    expect(matchWord('蓝绿')).toEqual([a.rowid]);
    expect(matchWord('发布策略')).toEqual([a.rowid]);

    deleteMemory(a.id);

    expect(getMemory(a.id)).toBeNull();
    // 内容词与标签词都从索引里拿掉（普通 DELETE 按原文重分词，拿不掉「蓝绿」这个 jieba 词项）
    expect(matchWord('蓝绿')).toEqual([]);
    expect(matchWord('发布策略')).toEqual([]);
    expect(indexDrift()).toBe(0);
    // 行号复用：库里已无记忆，新插入拿回同一个 rowid——旧词不许命中新记忆
    const b = insertMemory({ scope: 'workspace', workspaceId: 'ws1', kind: 'knowledge', content: CANARY, source: 'user' });
    expect(b.rowid).toBe(a.rowid);
    expect(matchWord('蓝绿')).toEqual([]);
    expect(matchWord('散步')).toEqual([b.rowid]);
    // 生产检索面（JOIN 主表 + bm25）同样只认新词
    expect(searchMemories('蓝绿', { workspaceId: 'ws1', sessionId: null })).toEqual([]);
    expect(searchMemories('散步', { workspaceId: 'ws1', sessionId: null }).map((e) => e.id)).toEqual([b.id]);
  });

  it('updateMemory：旧值的词从索引里拿掉——改成灰度发布后「蓝绿」不再命中、「灰度」命中；行号复用后旧词也不命中', () => {
    const a = insertMemory({ scope: 'global', kind: 'rule', content: BLUE_GREEN, tags: ['蓝绿发布'], source: 'user' });
    expect(matchWord('蓝绿')).toEqual([a.rowid]);
    expect(matchWord('蓝绿发布')).toEqual([a.rowid]);

    updateMemory(a.id, { content: GRAY, tags: ['灰度'] });

    expect(getMemory(a.id)?.content).toBe(GRAY);
    expect(matchWord('蓝绿')).toEqual([]);
    expect(matchWord('蓝绿发布')).toEqual([]);
    expect(matchWord('灰度')).toEqual([a.rowid]);
    expect(matchWord('回滚')).toEqual([a.rowid]);
    expect(searchMemories('蓝绿', { workspaceId: 'ws1', sessionId: null })).toEqual([]);
    expect(searchMemories('灰度', { workspaceId: 'ws1', sessionId: null }).map((e) => e.id)).toEqual([a.id]);

    // 删掉再插一条无关的：复用同一行号，旧词「蓝绿」仍不许命中
    deleteMemory(a.id);
    const b = insertMemory({ scope: 'global', kind: 'knowledge', content: CANARY, source: 'user' });
    expect(b.rowid).toBe(a.rowid);
    expect(matchWord('蓝绿')).toEqual([]);
    expect(matchWord('灰度')).toEqual([]);
    expect(matchWord('散步')).toEqual([b.rowid]);
  });

  it('deleteMemoriesByWorkspace / deleteMemoriesBySessions：成批删的中文记忆旧词不再命中，行号被新记忆复用也不命中', () => {
    const wsMemory = insertMemory({ scope: 'workspace', workspaceId: 'ws1', kind: 'rule', content: BLUE_GREEN, source: 'user' });
    const sessionMemory = insertMemory({
      scope: 'session', workspaceId: 'ws1', sessionId: 's1', kind: 'summary', content: '会话摘要：灰度回滚方案已定', source: 'auto',
    });
    expect(matchWord('蓝绿')).toEqual([wsMemory.rowid]);
    expect(matchWord('灰度')).toEqual([sessionMemory.rowid]);

    expect(deleteMemoriesByWorkspace('ws1')).toBe(2);
    expect(matchWord('蓝绿')).toEqual([]);
    expect(matchWord('灰度')).toEqual([]);
    expect(matchWord('回滚')).toEqual([]);
    expect(indexDrift()).toBe(0);

    // 两个行号都被复用：新插入的两条无关记忆拿回 1、2
    const c = insertMemory({ scope: 'global', kind: 'knowledge', content: CANARY, source: 'user' });
    const d = insertMemory({ scope: 'global', kind: 'knowledge', content: '全局知识：用 pnpm 安装依赖', source: 'user' });
    expect([c.rowid, d.rowid].sort((x, y) => x - y)).toEqual([wsMemory.rowid, sessionMemory.rowid].sort((x, y) => x - y));
    expect(matchWord('蓝绿')).toEqual([]);
    expect(matchWord('灰度')).toEqual([]);
    expect(matchWord('散步')).toEqual([c.rowid]);

    // 按会话删：会话级的中文记忆同理，别的记忆不受影响
    const e = insertMemory({
      scope: 'session', workspaceId: 'ws1', sessionId: 's1', kind: 'summary', content: '甲会话纪要：部署采用蓝绿发布流程', source: 'auto',
    });
    expect(matchWord('蓝绿')).toEqual([e.rowid]);
    expect(deleteMemoriesBySessions(['s1'])).toBe(1);
    expect(matchWord('蓝绿')).toEqual([]);
    expect(matchWord('散步')).toEqual([c.rowid]);
    expect(searchMemories('蓝绿', { workspaceId: 'ws1', sessionId: 's1' })).toEqual([]);
  });

  // 漂移形态一：主表行从未进索引（FTS5 'delete' 命令对索引里没有的行会抛 SQLITE_CORRUPT_VTAB——
  // 只读评审实验 2026-12-20 实测；仓库先核对再发命令）。漂移不许挡住用户删 / 改记忆，也不该留一条
  // 「索引不一致」的假警报——核对过了就没有命令、没有 warn（变异证明：去掉核对时这条红）。
  it('主表行从未进索引（绕过仓库写入的漂移行）：删除 / 更新照常不抛错、不留 warn，更新后按词可检索', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const rawDelete = insertRawMemory('raw-delete', BLUE_GREEN);
    expect(isIndexed(rawDelete)).toBe(false);
    expect(() => deleteMemory('raw-delete')).not.toThrow();
    expect(getMemory('raw-delete')).toBeNull();

    const rawUpdate = insertRawMemory('raw-update', BLUE_GREEN);
    expect(() => updateMemory('raw-update', { content: GRAY })).not.toThrow();
    expect(getMemory('raw-update')?.content).toBe(GRAY);
    expect(matchWord('灰度')).toEqual([rawUpdate]);
    expect(isIndexed(rawUpdate)).toBe(true);
    expect(getDb().inTransaction).toBe(false);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  // 漂移形态二：索引里的值与主表对不上（按原文重建过的旧索引）。'delete' 命令要求给出的值与索引里
  // 写入时一致，对不上同样抛 SQLITE_CORRUPT_VTAB。索引是派生物——漂移不许挡住删 / 改；拿不掉的词项
  // 留一条 warn，交给启动清扫的无条件重建（rebuildMemoryIndex）清掉。
  it('索引里的值与主表对不上（按原文重建过的旧索引）：删除 / 更新不被阻塞、各留一条 warn，残留词项由 rebuildMemoryIndex 清掉', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const a = insertMemory({ scope: 'global', kind: 'knowledge', content: BLUE_GREEN, source: 'user' });
    rewriteIndexWithRawText(a.rowid, BLUE_GREEN, []);
    expect(matchWord(BLUE_GREEN)).toEqual([a.rowid]); // 整串命中 = 索引里是原文
    expect(matchWord('蓝绿')).toEqual([]);

    expect(() => deleteMemory(a.id)).not.toThrow();
    expect(getMemory(a.id)).toBeNull();
    // 拿不掉的原文词项成了缺主表行的索引项（影子表对照看得见）；warn 点名记忆索引
    expect(matchWord(BLUE_GREEN)).toEqual([a.rowid]);
    expect(indexDrift()).toBe(1);
    expect(warnSpy.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('记忆索引'))).toHaveLength(1);
    rebuildMemoryIndex();
    expect(matchWord(BLUE_GREEN)).toEqual([]);
    expect(indexDrift()).toBe(0);

    // 更新：同样的漂移——不被阻塞；新词按分词命中，残留的原文词项留给启动重建
    const b = insertMemory({ scope: 'global', kind: 'knowledge', content: BLUE_GREEN, source: 'user' });
    rewriteIndexWithRawText(b.rowid, BLUE_GREEN, []);
    warnSpy.mockClear();
    expect(() => updateMemory(b.id, { content: GRAY })).not.toThrow();
    expect(getMemory(b.id)?.content).toBe(GRAY);
    expect(matchWord('灰度')).toEqual([b.rowid]);
    expect(matchWord(BLUE_GREEN)).toEqual([b.rowid]);
    expect(warnSpy.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('记忆索引'))).toHaveLength(1);
    rebuildMemoryIndex();
    expect(matchWord(BLUE_GREEN)).toEqual([]);
    expect(matchWord('灰度')).toEqual([b.rowid]);
    // 索引结构完好（重建之后 FTS5 自检通过）
    expect(() => getDb().prepare(`INSERT INTO memories_fts (memories_fts) VALUES ('integrity-check')`).run()).not.toThrow();
    expect(getDb().inTransaction).toBe(false);
  });

  // ── 漂移被接住之后、下一次启动重建之前（定点复审 ⚠️1，2026-12-20）────────────────
  // 问的是：deleteIndexRow 接住 SQLITE_CORRUPT_VTAB 之后，残留会不会在别的记忆写入上冒出来。
  // 结论（实测）：不抛、结果正确——无关的行一条 warn 都不多；漂移过的行号被新记忆复用后，同一行号上的
  // 更新 / 删除也不抛、旧词拿得掉、新词命中（每次可能多一条「旧词项拿不掉」的 warn），应用的按词检索
  // 碰不到残留（残留只是「原文整串」一个词项）；FTS5 自检对这种残留的实际表现见用例输出。
  it('漂移被接住之后、下次启动重建之前（接住的形态）：后续写入与检索不抛、结果正确，残留只在漂移过的那个行号上', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const a = insertMemory({ scope: 'global', kind: 'knowledge', content: BLUE_GREEN, source: 'user' });
    rewriteIndexWithRawText(a.rowid, BLUE_GREEN, []);
    expect(() => deleteMemory(a.id)).not.toThrow();
    expect(getMemory(a.id)).toBeNull();
    expect(matchWord(BLUE_GREEN)).toEqual([a.rowid]);
    expect(indexDrift()).toBe(1);
    const indexWarns = (): number => warnSpy.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('记忆索引')).length;
    expect(indexWarns()).toBe(1);

    // ① a 是库里唯一一行：新插入拿回漂移过的行号——不抛，新词按词命中，不多留 warn
    const c = insertMemory({ scope: 'workspace', workspaceId: 'ws1', kind: 'knowledge', content: CANARY, source: 'user' });
    expect(c.rowid).toBe(a.rowid);
    expect(matchWord('散步')).toEqual([c.rowid]);
    expect(indexWarns()).toBe(1);

    // ② 无关的一行：插入 / 更新 / 删除 / 检索照常，一条 warn 都不多
    const d = insertMemory({ scope: 'global', kind: 'knowledge', content: OTHER, source: 'user' });
    expect(d.rowid).toBe(c.rowid + 1);
    expect(matchWord('缓存')).toEqual([d.rowid]);
    expect(() => updateMemory(d.id, { content: OTHER2 })).not.toThrow();
    expect(matchWord('缓存')).toEqual([]);
    expect(matchWord('前端')).toEqual([d.rowid]);
    expect(searchMemories('前端', { workspaceId: 'ws1', sessionId: null }).map((e) => e.id)).toEqual([d.id]);
    expect(() => deleteMemory(d.id)).not.toThrow();
    expect(matchWord('前端')).toEqual([]);
    expect(searchMemories('散步', { workspaceId: 'ws1', sessionId: null }).map((e) => e.id)).toEqual([c.id]);
    // 应用的检索面（jieba 分词后的按词 MATCH）碰不到残留的原文整串
    expect(searchMemories('蓝绿', { workspaceId: 'ws1', sessionId: null })).toEqual([]);
    expect(searchMemories(BLUE_GREEN, { workspaceId: 'ws1', sessionId: null })).toEqual([]);
    expect(indexWarns()).toBe(1);
    expect(getDb().inTransaction).toBe(false);

    // ③ 同一个行号上的更新 / 删除：不抛；旧词拿掉、新词命中；检索正确
    expect(() => updateMemory(c.id, { content: GRAY })).not.toThrow();
    expect(matchWord('散步')).toEqual([]);
    expect(matchWord('灰度')).toEqual([c.rowid]);
    expect(searchMemories('散步', { workspaceId: 'ws1', sessionId: null })).toEqual([]);
    expect(searchMemories('灰度', { workspaceId: 'ws1', sessionId: null }).map((e) => e.id)).toEqual([c.id]);
    expect(() => deleteMemory(c.id)).not.toThrow();
    expect(matchWord('灰度')).toEqual([]);
    // 残留只剩那一个原文整串的词项（重建之前一直在）
    expect(matchWord(BLUE_GREEN)).toEqual([a.rowid]);
    expect(getDb().inTransaction).toBe(false);

    // ④ FTS5 自检：实际表现只记录、不断言（索引是派生物——重建之前它报不报错都不是产品断言）；之后连接照常可用
    console.info(`[FTS5 integrity-check · 接住的形态 · 重建前] ${integrityCheckOutcome()}`);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM memories').get()).toEqual({ n: 0 });

    // ⑤ 下一次启动的无条件重建：残留清掉，自检通过
    rebuildMemoryIndex();
    expect(integrityCheckOutcome()).toBe('通过');
    expect(matchWord(BLUE_GREEN)).toEqual([]);
    expect(indexDrift()).toBe(0);
  });

  // 同一种漂移在库里还有别的记忆时，FTS5 的 'delete' 命令不抛 SQLITE_CORRUPT_VTAB——docsize 行被删掉、
  // 原文整串的词项照样留在索引里：影子表对照看不见、也不留 warn（实测 2026-12-20）。所以「接没接住」
  // 不是残留有没有的判据，兜底的是每次启动的无条件重建。这里只断言产品相关的部分：不抛、结果正确、重建后清掉。
  it('同一种漂移在库里还有别的记忆时（不抛、不留 warn 的形态）：无关的写入与检索照常，残留由重建清掉', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const a = insertMemory({ scope: 'global', kind: 'knowledge', content: BLUE_GREEN, source: 'user' });
    const c = insertMemory({ scope: 'global', kind: 'knowledge', content: CANARY, source: 'user' });
    rewriteIndexWithRawText(a.rowid, BLUE_GREEN, []);

    expect(() => deleteMemory(a.id)).not.toThrow();

    expect(getMemory(a.id)).toBeNull();
    expect(matchWord(BLUE_GREEN)).toEqual([a.rowid]); // 原文整串的词项还在
    console.info(
      `[漂移 · 另有别的记忆] indexDrift=${indexDrift()}；warn=${JSON.stringify(warnSpy.mock.calls.map((x) => String(x[0])))}；` +
        `[FTS5 integrity-check · 重建前] ${integrityCheckOutcome()}`,
    );

    // 无关的一行：更新 / 插入 / 删除 / 检索照常，结果正确
    expect(() => updateMemory(c.id, { content: GRAY })).not.toThrow();
    expect(matchWord('散步')).toEqual([]);
    expect(matchWord('灰度')).toEqual([c.rowid]);
    const d = insertMemory({ scope: 'global', kind: 'knowledge', content: OTHER, source: 'user' });
    expect(d.rowid).toBe(c.rowid + 1);
    expect(matchWord('缓存')).toEqual([d.rowid]);
    expect(() => deleteMemory(d.id)).not.toThrow();
    expect(matchWord('缓存')).toEqual([]);
    expect(searchMemories('灰度', { workspaceId: 'ws1', sessionId: null }).map((e) => e.id)).toEqual([c.id]);
    expect(searchMemories('蓝绿', { workspaceId: 'ws1', sessionId: null })).toEqual([]);
    expect(getDb().inTransaction).toBe(false);

    rebuildMemoryIndex();
    expect(matchWord(BLUE_GREEN)).toEqual([]);
    expect(matchWord('灰度')).toEqual([c.rowid]);
    expect(integrityCheckOutcome()).toBe('通过');
    expect(indexDrift()).toBe(0);
  });

  // ── 写锁在事务一开始就拿（定点回归验收 D1，2026-12-20）──────────────────────────
  // 真实缺陷：runtime 子进程里 memory_forget 作为回合内第一个记忆工具调用时报 database is locked——事务是
  // deferred，第一条语句是读（索引条目核对），随后 jieba 词典冷加载约 70ms，第一条写语句才发出；主进程按
  // 50ms 节奏批落盘本回合的流式事件、在这期间提交了 → 读快照过期，升级写锁被 SQLite 立刻拒绝
  // （SQLITE_BUSY_SNAPSHOT，忙等处理器不介入）。修复：BEGIN IMMEDIATE。夹具见 concurrent-writer-fixture.ts
  // （第二个真实连接在分词时提交一笔无关写入——修复前红：SqliteError: database is locked）。
  it('写锁在事务一开始就拿：deleteMemory 期间别的连接在分词时提交——不报 database is locked、主表行删掉、索引项不再命中，那笔写入没有被吞（定点回归验收 D1）', () => {
    const a = insertMemory({ scope: 'workspace', workspaceId: 'ws1', kind: 'knowledge', content: BLUE_GREEN, source: 'user' });
    expect(matchWord('蓝绿')).toEqual([a.rowid]);
    const writer = installConcurrentWriter();

    let error: unknown;
    try {
      deleteMemory(a.id);
    } catch (err) {
      error = err;
    }
    // 被写锁挡住的那笔写入在事务之后重试——它没有被吞
    writer.retry();
    const outcomes = [...writer.outcomes];
    const probe = writer.probeCount();
    writer.close();

    // 修复前这里是 SqliteError: database is locked
    expect(error).toBeUndefined();
    // 分词确实发生在事务里、其间第二个连接确实尝试过写入（否则下面的断言是空转）
    expect(outcomes.length).toBeGreaterThan(0);
    // 实际发生的：BEGIN IMMEDIATE 时写锁就被本事务拿住 → 第二个连接的写入被挡到事务结束（blocked），之后重试成功
    expect(outcomes).toEqual(outcomes.map(() => 'blocked'));
    expect(getMemory(a.id)).toBeNull();
    expect(matchWord('蓝绿')).toEqual([]);
    expect(indexDrift()).toBe(0);
    expect(getDb().inTransaction).toBe(false);
    expect(probe).toBe(1);
  });

  it('写锁在事务一开始就拿：updateMemory 同一形态——不报 database is locked、内容与索引都更新，别的连接的那笔写入没有被吞', () => {
    const a = insertMemory({ scope: 'global', kind: 'rule', content: BLUE_GREEN, tags: ['蓝绿发布'], source: 'user' });
    const writer = installConcurrentWriter();

    let error: unknown;
    try {
      updateMemory(a.id, { content: GRAY, tags: ['灰度'] });
    } catch (err) {
      error = err;
    }
    writer.retry();
    const outcomes = [...writer.outcomes];
    const probe = writer.probeCount();
    writer.close();

    // 修复前这里是 SqliteError: database is locked
    expect(error).toBeUndefined();
    // 两次分词（删旧索引项、写新索引项）都在事务里，第二个连接两次都被写锁挡住
    expect(outcomes).toEqual(['blocked', 'blocked']);
    expect(getMemory(a.id)?.content).toBe(GRAY);
    expect(matchWord('蓝绿')).toEqual([]);
    expect(matchWord('蓝绿发布')).toEqual([]);
    expect(matchWord('灰度')).toEqual([a.rowid]);
    expect(indexDrift()).toBe(0);
    expect(getDb().inTransaction).toBe(false);
    expect(probe).toBe(1);
  });

  // ── 分词器不可用（定点复审 Minor 1，2026-12-20）────────────────────────────────
  // main/index.ts 的启动冒烟明文设计成「jieba 失败、应用继续降级运行」。修复前删除记忆不需要分词器；
  // 修复后 deleteIndexRow 要算分词值——不兜底的话 deleteMemory 与成批删在 jieba 不可用时都抛，带记忆的
  // 解散会话 / 删除工作空间 / 清扫会跟着失败（后者发生在已经停完成员之后）。按漂移处理：跳过这一行的
  // 索引删除、主表行照常删、留 warn（成批删同一次调用合并成一条）；残留索引项由下一次成功启动的
  // 无条件重建清掉。夹具一律在装分词器替身之前写入——替身装上后 insertMemory 的索引写入也会抛。
  const JIEBA_DOWN = 'jieba 不可用（模拟 native binding 加载失败）';
  function breakTokenizer(): void {
    vi.spyOn(tokenizeModule, 'tokenizeForIndex').mockImplementation(() => {
      throw new Error(JIEBA_DOWN);
    });
  }

  it('分词器不可用：deleteMemory 照常删掉主表行、不抛、留一条 warn；索引项留给下一次成功启动的重建', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const a = insertMemory({ scope: 'workspace', workspaceId: 'ws1', kind: 'knowledge', content: BLUE_GREEN, source: 'user' });
    expect(matchWord('蓝绿')).toEqual([a.rowid]);
    breakTokenizer();

    expect(() => deleteMemory(a.id)).not.toThrow();

    expect(getMemory(a.id)).toBeNull();
    expect(getDb().inTransaction).toBe(false);
    // 索引项留下（缺主表行）——重建之前它还在；warn 点名记忆索引与分词器，只有一条
    expect(matchWord('蓝绿')).toEqual([a.rowid]);
    expect(indexDrift()).toBe(1);
    const warns = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('记忆索引');
    expect(warns[0]).toContain('分词器');

    // 分词器恢复后的第一次启动：无条件重建把残留清掉
    vi.restoreAllMocks();
    rebuildMemoryIndex();
    expect(matchWord('蓝绿')).toEqual([]);
    expect(matchWord('散步')).toEqual([]);
    expect(indexDrift()).toBe(0);
  });

  it('分词器不可用：成批删（按工作空间 / 按会话）照常删掉主表行、不抛，同一次调用合并成一条 warn', () => {
    let warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const a = insertMemory({ scope: 'workspace', workspaceId: 'ws1', kind: 'rule', content: BLUE_GREEN, source: 'user' });
    const b = insertMemory({
      scope: 'session', workspaceId: 'ws1', sessionId: 's1', kind: 'summary', content: '会话摘要：灰度回滚方案已定', source: 'auto',
    });
    const keep = insertMemory({ scope: 'global', kind: 'knowledge', content: CANARY, source: 'user' });
    breakTokenizer();

    let deleted = 0;
    expect(() => { deleted = deleteMemoriesByWorkspace('ws1'); }).not.toThrow();

    expect(deleted).toBe(2);
    expect([getMemory(a.id), getMemory(b.id)]).toEqual([null, null]);
    expect(getMemory(keep.id)?.id).toBe(keep.id);
    expect(getDb().inTransaction).toBe(false);
    // 两行的索引项都留下；两条跳过合并成一条 warn
    expect(matchWord('蓝绿')).toEqual([a.rowid]);
    expect(matchWord('灰度')).toEqual([b.rowid]);
    expect(matchWord('散步')).toEqual([keep.rowid]);
    expect(indexDrift()).toBe(2);
    let warns = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('记忆索引');
    expect(warns[0]).toContain('分词器');
    expect(warns[0]).toContain('成批');

    // 按会话删同理：分词器恢复期间写入的会话级记忆，分词器再次不可用时删
    vi.restoreAllMocks();
    warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const c = insertMemory({
      scope: 'session', workspaceId: 'ws1', sessionId: 's1', kind: 'summary', content: '甲会话纪要：部署采用蓝绿发布流程', source: 'auto',
    });
    breakTokenizer();
    expect(() => { deleted = deleteMemoriesBySessions(['s1']); }).not.toThrow();
    expect(deleted).toBe(1);
    expect(getMemory(c.id)).toBeNull();
    warns = warnSpy.mock.calls.map((c0) => String(c0[0]));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('成批');

    // 残留全部留给下一次成功启动的重建；全局记忆的索引项不动
    vi.restoreAllMocks();
    rebuildMemoryIndex();
    expect(matchWord('蓝绿')).toEqual([]);
    expect(matchWord('灰度')).toEqual([]);
    expect(matchWord('散步')).toEqual([keep.rowid]);
    expect(indexDrift()).toBe(0);
  });

  it('分词器不可用：updateMemory 仍整体失败并回滚、主表与索引都不变、不留 warn（写新索引项本来就要分词——既有行为，不是本分支的回归）', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const a = insertMemory({ scope: 'workspace', workspaceId: 'ws1', kind: 'knowledge', content: BLUE_GREEN, source: 'user' });
    breakTokenizer();

    expect(() => updateMemory(a.id, { content: GRAY })).toThrow(JIEBA_DOWN);

    expect(getMemory(a.id)?.content).toBe(BLUE_GREEN);
    expect(matchWord('蓝绿')).toEqual([a.rowid]);
    expect(matchWord('灰度')).toEqual([]);
    expect(indexDrift()).toBe(0);
    expect(getDb().inTransaction).toBe(false);
    // 失败的更新不留「索引项没有删」的 warn——事务整体回滚了，索引与主表仍然一致
    expect(warnSpy.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('记忆索引'))).toEqual([]);
  });

  it('rebuildMemoryIndex：按应用层分词整份重建——中文记忆仍按词命中、孤儿索引项清掉、没进索引的行补上、rowid 与建表语句不变', () => {
    const db = getDb();
    const ddlBefore = (
      db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'").get() as { sql: string }
    ).sql;
    const kept = insertMemory({ scope: 'global', kind: 'rule', content: BLUE_GREEN, tags: ['发布策略'], source: 'user' });
    const ghost = insertMemory({ scope: 'global', kind: 'knowledge', content: CANARY, source: 'agent' });
    // 只删主表行（历史库里级联先带走主表行就是这个形态）：留下缺主表行的孤儿索引项
    db.prepare('DELETE FROM memories WHERE id = ?').run(ghost.id);
    expect(indexDrift()).toBe(1);
    // 主表有、索引没有：绕过仓库写一行，它正好复用被删的行号——影子表对照又被掩盖
    const raw = insertRawMemory('raw-only', '会话摘要：灰度回滚方案已定');
    expect(raw).toBe(ghost.rowid);
    expect(indexDrift()).toBe(0);
    expect(matchWord('蓝绿')).toEqual([kept.rowid]);
    expect(matchWord('散步')).toEqual([ghost.rowid]); // 孤儿词项仍在
    expect(matchWord('灰度')).toEqual([]); // 没进索引的行搜不到

    rebuildMemoryIndex();

    // 中文记忆仍按词命中（FTS5 'rebuild' 会按原文重分词，这里就落空了）；标签词也在
    expect(matchWord('蓝绿')).toEqual([kept.rowid]);
    expect(matchWord('部署')).toEqual([kept.rowid]);
    expect(matchWord('发布策略')).toEqual([kept.rowid]);
    // 孤儿索引项清掉；没进索引的行补上（同样按分词——原文整串不在索引里，按词才命中）
    expect(matchWord('散步')).toEqual([]);
    expect(matchWord('灰度')).toEqual([raw]);
    expect(matchWord('回滚')).toEqual([raw]);
    expect(matchWord('灰度回滚方案已定')).toEqual([]);
    expect(indexDrift()).toBe(0);
    expect(searchMemories('蓝绿', { workspaceId: 'ws1', sessionId: null }).map((e) => e.id)).toEqual([kept.id]);
    // rowid 不变；建表语句原样（从 sqlite_master 读出来的 DDL 重新执行，schema 逐字不变）
    expect(getMemory(kept.id)?.rowid).toBe(kept.rowid);
    expect(getMemory('raw-only')?.rowid).toBe(raw);
    expect(
      (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'").get() as { sql: string }).sql,
    ).toBe(ddlBefore);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.inTransaction).toBe(false);
  });

  it('rebuildMemoryIndex：memories_fts 不在 → 抛中文错误（调用方据此降级为 warn）；没有事务悬着', () => {
    getDb().exec('DROP TABLE memories_fts');
    expect(() => rebuildMemoryIndex()).toThrow(/memories_fts/);
    expect(getDb().inTransaction).toBe(false);
  });

  it('rebuildMemoryIndex 不开事务：放进调用方事务时随调用方回滚，调用方提交才生效', () => {
    const db = getDb();
    const kept = insertMemory({ scope: 'global', kind: 'rule', content: BLUE_GREEN, source: 'user' });
    const ghost = insertMemory({ scope: 'global', kind: 'knowledge', content: CANARY, source: 'agent' });
    db.prepare('DELETE FROM memories WHERE id = ?').run(ghost.id);
    expect(matchWord('散步')).toEqual([ghost.rowid]);

    // 调用方回滚：重建（含 DROP / CREATE）一起回滚，索引与重建前相同
    expect(() =>
      db.transaction(() => {
        rebuildMemoryIndex();
        expect(matchWord('散步')).toEqual([]);
        throw new Error('调用方回滚');
      })(),
    ).toThrow('调用方回滚');
    expect(db.inTransaction).toBe(false);
    expect(matchWord('散步')).toEqual([ghost.rowid]);
    expect(matchWord('蓝绿')).toEqual([kept.rowid]);

    // 调用方提交：重建生效
    db.transaction(() => rebuildMemoryIndex())();
    expect(matchWord('散步')).toEqual([]);
    expect(matchWord('蓝绿')).toEqual([kept.rowid]);
    expect(db.inTransaction).toBe(false);
  });
});
