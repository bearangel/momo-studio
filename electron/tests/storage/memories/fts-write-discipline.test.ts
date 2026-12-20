// electron/tests/storage/memories/fts-write-discipline.test.ts
//
// 记忆索引写入纪律（源码读取型回归锁；设计 docs/specs/2026-12-19-workspace-delete-teardown-design.md
// 附录 C10；整分支评审 2026-12-20 的 Critical C1 / Important I1）。
//
// `memories_fts` 是 FTS5 external content 表（content='memories'，tokenize='unicode61'）：应用写进索引的
// 是 jieba 分词后的空格串，主表存原文。两条纪律：
//   1. 禁止 FTS5 'rebuild' 命令——它按**原文**用 unicode61 重新分词，中文整句成一个词，之后按词检索
//      全部落空。启动清扫曾用它做「无条件重建」，每次启动都把中文记忆检索清空（英文不受影响，
//      所以此前用英文词的验证与全部测试都没看出来）。
//   2. 禁止对索引表发普通 `DELETE FROM memories_fts`——external content 表的普通 DELETE 同样按原文
//      重新分词，删不掉 jieba 词项：主表行没了旧词仍命中，行号被新记忆复用后旧词命中新记忆。
// 索引行只经记忆仓库删除（FTS5 'delete' 命令 + 分词值），只经记忆仓库的两种写入形态创建
// （插入助手 / 整份重建）。行为锁在 repo.test.ts 与 workspace-teardown.test.ts 的中文词用例里
// （ASCII 词看不出这一类缺陷）；本锁只管「写法」——让下一次有人把被禁的写法抄回来时立即红。
//
// 扫描面：`src/main/storage/memories/**/*.ts` 与 `src/main/storage/workspace-teardown.ts`。只看代码、
// 不看注释（注释里恰恰要举例说明被禁的写法）。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC_MAIN = path.resolve(__dirname, '../../../src/main');
/** 扫描面：记忆仓库目录 + 工作空间拆除模块（启动清扫住在后者里） */
const SCAN_TARGETS: ReadonlyArray<{ rel: string; dir: boolean }> = [
  { rel: 'storage/memories', dir: true },
  { rel: 'storage/workspace-teardown.ts', dir: false },
];
/** 两种被允许的写入形态只许住在这一个文件里（私有助手） */
const REPO_FILE = 'storage/memories/repo.ts';

/**
 * 去掉注释，保留字符串字面量原样（字符串里的 `//`、`/*` 不是注释）。
 * 不处理正则字面量与模板字符串里 `${}` 的嵌套——扫描面内没有这两种形态；真出现了，
 * 后果是剥离器多留 / 少留几个字符，由下方的自检与逐文件的计数断言兜住。
 */
function stripComments(src: string): string {
  let out = '';
  let state: 'code' | 'line' | 'block' | 'single' | 'double' | 'template' = 'code';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i] ?? '';
    const next = src[i + 1] ?? '';
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line';
        i += 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        state = 'block';
        i += 1;
        continue;
      }
      if (ch === "'") state = 'single';
      else if (ch === '"') state = 'double';
      else if (ch === '`') state = 'template';
      out += ch;
    } else if (state === 'line') {
      if (ch === '\n') {
        state = 'code';
        out += ch;
      }
    } else if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code';
        i += 1;
      }
    } else {
      if (ch === '\\') {
        out += ch + next;
        i += 1;
        continue;
      }
      if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) {
        state = 'code';
      }
      out += ch;
    }
  }
  return out;
}

function listFiles(abs: string): string[] {
  const stat = fs.statSync(abs);
  if (!stat.isDirectory()) return [abs];
  const out: string[] = [];
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (entry.name.endsWith('.d.ts')) continue;
    out.push(...listFiles(path.join(abs, entry.name)));
  }
  return out.filter((file) => file.endsWith('.ts')).sort();
}

/** 扫描面内每个源文件的「去掉注释后的代码」，键 = 相对 src/main 的路径（正斜杠） */
function scannedSources(): Array<{ rel: string; code: string }> {
  const files = SCAN_TARGETS.flatMap(({ rel, dir }) =>
    listFiles(path.join(SRC_MAIN, ...rel.split('/'))).filter((file) => dir || file.endsWith(rel)),
  );
  return [...new Set(files)].map((file) => ({
    rel: path.relative(SRC_MAIN, file).split(path.sep).join('/'),
    code: stripComments(fs.readFileSync(file, 'utf8')),
  }));
}

/** FTS5 'rebuild' 命令的书写形态（空白容忍；表名与列名允许是模板插值 `${table}`——清扫当初就是那么写的） */
const FTS_REBUILD = /\bINSERT\s+INTO\s+([\w$.{}]+)\s*\(\s*\1\s*\)\s*VALUES\s*\(\s*'rebuild'\s*\)/i;
/** 字符串字面量 'rebuild'（单引号或双引号）——命令只可能是它，别的写法（拼变量）兜不住时至少这一种不漏 */
const FTS_REBUILD_LITERAL = /['"]rebuild['"]/;
/** 对索引表的普通 DELETE */
const FTS_PLAIN_DELETE = /\bDELETE\s+FROM\s+memories_fts\b/i;
/** 对索引表的任何 INSERT（命令或写入） */
const FTS_ANY_INSERT = /\bINSERT\s+INTO\s+memories_fts\b/gi;
/** 允许形态一：插入助手——三个占位符，值在应用层分词后传入 */
const FTS_INSERT_ROW = /\bINSERT\s+INTO\s+memories_fts\s*\(\s*rowid\s*,\s*content\s*,\s*tags\s*\)\s*VALUES\s*\(\s*\?\s*,\s*\?\s*,\s*\?\s*\)/gi;
/** 允许形态二：FTS5 'delete' 命令——同样三个占位符 */
const FTS_DELETE_COMMAND =
  /\bINSERT\s+INTO\s+memories_fts\s*\(\s*memories_fts\s*,\s*rowid\s*,\s*content\s*,\s*tags\s*\)\s*VALUES\s*\(\s*'delete'\s*,\s*\?\s*,\s*\?\s*,\s*\?\s*\)/gi;

const TWO_FACTS =
  '两个事实：① FTS5 rebuild 与 external content 表的普通 DELETE 都按原文用 unicode61 重新分词——' +
  'rebuild 之后索引里的中文词变成整句、按词检索全部落空；普通 DELETE 删不掉 jieba 词项、主表行没了旧词仍命中。' +
  '索引行只经记忆仓库删除（FTS5 delete 命令 + 分词值），只经记忆仓库的插入助手 / rebuildMemoryIndex 写入。';

function count(code: string, pattern: RegExp): number {
  return (code.match(pattern) ?? []).length;
}

describe('记忆索引写入纪律（源码读取型锁，附录 C10）', () => {
  it('注释剥离器自检：行注释 / 块注释不算代码，字符串里的 // 与 /* 原样保留，转义引号不截断字符串', () => {
    const sample = [
      "const a = 'x // y'; // DELETE FROM memories_fts",
      "/* INSERT INTO memories_fts (memories_fts) VALUES ('rebuild') */ const b = `z /* w */`;",
      "const c = 'it\\'s'; /* 块注 */ const d = 1; // 尾注",
    ].join('\n');
    const code = stripComments(sample);
    expect(code).toContain("const a = 'x // y';");
    expect(code).toContain('const b = `z /* w */`;');
    expect(code).toContain("const c = 'it\\'s';  const d = 1;");
    expect(code).not.toContain('DELETE FROM memories_fts');
    expect(code).not.toContain("'rebuild'");
    expect(code).not.toContain('尾注');
    expect(code).not.toContain('块注');
  });

  it('扫描面非空且含记忆仓库与拆除模块（扫描面写错时下面的否定断言会空转）', () => {
    const sources = scannedSources();
    const rels = sources.map(({ rel }) => rel);
    expect(rels).toContain(REPO_FILE);
    expect(rels).toContain('storage/memories/search.ts');
    expect(rels).toContain('storage/memories/tokenize.ts');
    expect(rels).toContain('storage/workspace-teardown.ts');
    // 去掉注释后仍看得到索引表名（证明读的是真源码、不是空文件）
    expect(sources.find(({ rel }) => rel === REPO_FILE)?.code).toContain('memories_fts');
    expect(sources.find(({ rel }) => rel === 'storage/workspace-teardown.ts')?.code).toContain('memories_fts');
  });

  it('锁的模式自检：抓得住当初生产里的写法（模板插值的 rebuild、裸 DELETE），放得过两种允许形态', () => {
    // 清扫当初的写法是模板插值——只认字面表名的模式漏掉了它（本锁第一版就是这样空转的）
    expect("db.prepare(`INSERT INTO ${table} (${table}) VALUES ('rebuild')`).run();").toMatch(FTS_REBUILD);
    expect(`db.prepare("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')").run();`).toMatch(FTS_REBUILD);
    expect("const cmd = 'rebuild';").toMatch(FTS_REBUILD_LITERAL);
    expect("db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(existing.rowid);").toMatch(FTS_PLAIN_DELETE);
    expect(
      "db.prepare(`DELETE FROM memories_fts WHERE rowid IN (SELECT rowid FROM memories WHERE ${where})`).run(...params);",
    ).toMatch(FTS_PLAIN_DELETE);
    const allowed = [
      'INSERT INTO memories_fts (rowid, content, tags) VALUES (?, ?, ?)',
      "INSERT INTO memories_fts (memories_fts, rowid, content, tags) VALUES ('delete', ?, ?, ?)",
    ];
    for (const sql of allowed) {
      expect(sql).not.toMatch(FTS_REBUILD);
      expect(sql).not.toMatch(FTS_REBUILD_LITERAL);
      expect(sql).not.toMatch(FTS_PLAIN_DELETE);
      expect(count(sql, FTS_ANY_INSERT)).toBe(1);
    }
    expect(count(allowed[0]!, FTS_INSERT_ROW)).toBe(1);
    expect(count(allowed[0]!, FTS_DELETE_COMMAND)).toBe(0);
    expect(count(allowed[1]!, FTS_INSERT_ROW)).toBe(0);
    expect(count(allowed[1]!, FTS_DELETE_COMMAND)).toBe(1);
    // 写原文 / 写别的命令：不被允许形态抓住（下面的计数断言据此变红）
    expect(count("INSERT INTO memories_fts (rowid, content, tags) VALUES (?, ?, 'x')", FTS_INSERT_ROW)).toBe(0);
    expect(count("INSERT INTO memories_fts (memories_fts) VALUES ('integrity-check')", FTS_INSERT_ROW)).toBe(0);
  });

  it('禁止 FTS5 rebuild 命令（按原文重分词 → 中文检索落空）', () => {
    for (const { rel, code } of scannedSources()) {
      expect(code, `${rel} 里出现 FTS5 'rebuild' 命令。${TWO_FACTS}`).not.toMatch(FTS_REBUILD);
      expect(code, `${rel} 里出现字符串字面量 'rebuild'（FTS5 命令）。${TWO_FACTS}`).not.toMatch(FTS_REBUILD_LITERAL);
    }
  });

  it('禁止对索引表的普通 DELETE（删不掉 jieba 词项 → 旧词残留）', () => {
    for (const { rel, code } of scannedSources()) {
      expect(code, `${rel} 里出现裸 DELETE FROM memories_fts。${TWO_FACTS}`).not.toMatch(FTS_PLAIN_DELETE);
    }
  });

  it('对索引表的每一条 INSERT 都是记忆仓库里的两种允许形态之一（插入助手 / delete 命令），各恰好一处', () => {
    const totals = { insert: 0, delete: 0 };
    for (const { rel, code } of scannedSources()) {
      const any = count(code, FTS_ANY_INSERT);
      const insertRows = count(code, FTS_INSERT_ROW);
      const deleteCommands = count(code, FTS_DELETE_COMMAND);
      // 每条 INSERT 都是允许形态——没被允许的形态抓住的（例如改成写原文、写成别的命令）在这里红
      expect(
        { any, allowed: insertRows + deleteCommands },
        `${rel}：对 memories_fts 的 INSERT 有 ${any} 处，其中 ${insertRows + deleteCommands} 处是允许形态。${TWO_FACTS}`,
      ).toEqual({ any, allowed: any });
      // 允许形态只许住在记忆仓库的私有助手里
      expect(
        { file: rel, insertRows, deleteCommands },
        `${rel}：索引行的写入只许在 ${REPO_FILE} 的插入助手 / delete 助手里。${TWO_FACTS}`,
      ).toEqual(rel === REPO_FILE ? { file: rel, insertRows, deleteCommands } : { file: rel, insertRows: 0, deleteCommands: 0 });
      totals.insert += insertRows;
      totals.delete += deleteCommands;
    }
    // 两处助手各恰好一个（多出一份就是有人另起了写入点）
    expect(totals, '插入助手与 delete 助手各应恰好一处（共用才不会让写入形状漂移）').toEqual({ insert: 1, delete: 1 });
  });
});
