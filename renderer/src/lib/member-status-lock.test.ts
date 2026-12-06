// renderer/src/lib/member-status-lock.test.ts
//
// 生产代码裸读 `.lastRunning` 允许清单（源码读取型回归锁；spec 2026-12-05-plugin-master-switch-agents
// R2「渲染层判在线 / 不可用一律经 lib/member-status.ts」）。
//
// 背景：插件停用后其智能体成员被挂起，但保留 lastRunning = true（那是用户的在线意图，重新启用后
// 原样恢复）——所以 lastRunning 不再等于「在线」。被挂起的成员带 unavailableReason，只有
// lib/member-status.ts 的 helper 综合两个字段判定；生产代码再裸读 `.lastRunning` 就是在线态判定的
// 第二份实现。
//
// 做法：递归读 renderer/src 下全部生产代码（.ts / .tsx；排除 *.test.ts(x) 与 test-setup.ts），剔除
// 注释后统计 `.lastRunning` 的出现位置，断言「文件 → 命中数」**恰好**等于下方允许清单：
//   - 新增裸读（清单外的文件出现、或清单内的文件多出一次）→ 红
//   - 清单过期（清单内的文件已改走 helper、或文件已不存在）→ 也红，提醒同步改清单
// 允许清单起初等于现状（Task 10 不改任何组件），之后按任务逐个清零：Task 13 清零
// components/agent/MembersPanel.tsx、components/agent/MemberEditDialog.tsx、
// components/im/CollabSessionDialog.tsx 三处，Task 14 清零 components/im/MembersPanel.tsx、
// components/im/MentionInput.tsx 两处——**清单现已为空**。
//
// 注释剔除的口径比先例（electron/tests/agent/runner-lookup-lock.test.ts 的「按行跳过 // 开头的行」）
// 宽：行注释、块注释、代码行尾的注释都剔——JSDoc 里写 `m.lastRunning`、或改走 helper 之后留在行尾的
// `// 原来读 m.lastRunning` 都不是读取。字符串 / 模板串 / 正则字面量 / JSX 文本里的 // 与 /* 不是注释：
// 这些 token 的边界取自 TypeScript 词法分析（createSourceFile 的叶子 token），不手写扫描器——手写的
// 话在 URL / glob 字符串、结尾转义斜杠的正则、含网址的 JSX 文本上会把真代码当注释吞掉（漏报，锁悄悄
// 变绿）。反过来，字符串 / 正则里的同形文本（如 'm.lastRunning'）照计：宁可多报，交给改清单的人判断。
// 只解析含 lastRunning 字样的文件——其余文件不可能命中。
//
// 已知不覆盖的读法（本锁只认 `.lastRunning` 这一种形状）：解构 `const { lastRunning } = m` 与下标
// `m['lastRunning']`。
//
// 仓库先例：electron/tests/agent/runner-lookup-lock.test.ts（允许清单 + 逐文件计数）；
// renderer/src/retirement.test.ts（fileURLToPath 取 src 根后递归扫描）。
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import ts from 'typescript';

/** renderer/src 根（本文件在 src/lib 下） */
const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 裸读的形状：属性访问 `.lastRunning`（含可选链 `m?.lastRunning`）；`\b` 排除 .lastRunningX 这类别的字段 */
const BARE_READ = /\.lastRunning\b/g;

/**
 * 允许清单：文件（相对 renderer/src 的 posix 路径）→ 该文件里允许的裸读次数。
 *
 * **清单为空：生产代码不得裸读 `.lastRunning`，新增读取点必须经 `lib/member-status.ts`**
 * （memberStatus / isMemberOnline / availableMembers / sessionMembersReadOnly）。往清单里
 * 加回条目等于承认第二份在线态实现——R2 不接受。
 * 结构保留（「文件 → 次数」+ 逐文件计数）：新增裸读照样被下面的断言拦下并点名行号；
 * 将来若真有必须直读的字段级场景，改清单前先改设计。
 */
const ALLOWED: Readonly<Record<string, number>> = {};

/** 整文件不计：ipc/types.d.ts 是字段声明本身；lib/member-status.ts 是在线判定的唯一入口，它必须读 */
const EXEMPT_FILES: ReadonlySet<string> = new Set(['ipc/types.d.ts', 'lib/member-status.ts']);

/** 测试文件判定，与 vitest.config.ts 的收集口径一致：src 下的 .test.ts / .test.tsx + setupFiles 的 test-setup.ts */
function isTestFile(name: string): boolean {
  return name.endsWith('.test.ts') || name.endsWith('.test.tsx') || name === 'test-setup.ts';
}

/** 递归收集 renderer/src 下全部 .ts / .tsx 源文件（绝对路径） */
function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) collectSourceFiles(abs, out);
    else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) out.push(abs);
  }
  return out;
}

/** 字符串类 token：它们的内部不参与注释识别（`//` 与 `/*` 在里面只是普通字符） */
const OPAQUE_TOKEN_KINDS: ReadonlySet<ts.SyntaxKind> = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
  ts.SyntaxKind.RegularExpressionLiteral,
  ts.SyntaxKind.JsxText,
]);

/**
 * 把源码里的注释（行注释、块注释，含代码行尾的注释）替换成空格——换行保留，行号不变。
 *
 * 分两步：先用 TypeScript 词法分析取出字符串类 token 的区间（区间里的斜杠星号不是注释），再线性
 * 扫一遍——区间之外遇到行注释或块注释的起始记号必是注释起点，扫到它的结束为止（未闭合的块注释
 * 延续到文件尾，与 TypeScript 词法一致）。
 *
 * 不手写字符串 / 正则 / JSX 文本的识别：手写扫描器在 URL / glob 字符串、结尾转义斜杠的正则、
 * 含网址的 JSX 文本上会把真代码当注释吞掉——那是漏报（锁悄悄变绿），比多报危险。
 */
function stripComments(source: string, fileName: string): string {
  const scriptKind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, scriptKind);
  const opaque: Array<[number, number]> = [];
  const visit = (node: ts.Node): void => {
    if (OPAQUE_TOKEN_KINDS.has(node.kind)) {
      opaque.push([node.getStart(file), node.getEnd()]);
      return;
    }
    node.forEachChild(visit);
  };
  // AST 按源码顺序遍历，区间天然有序
  visit(file);

  // 按 UTF-16 码元拆开（split('')），与上面 token 区间、扫描下标同一个口径——不能用 [...source]：
  // 展开是按码点的，星体字符（emoji 等）占 2 个码元却只算 1 个，抹注释时会整体错位
  const chars = source.split('');
  let i = 0;
  let next = 0;
  while (i < source.length) {
    const token = opaque[next];
    if (token !== undefined && token[0] === i) {
      i = token[1];
      next += 1;
      continue;
    }
    let end = -1;
    if (source.startsWith('//', i)) {
      const eol = source.indexOf('\n', i);
      end = eol === -1 ? source.length : eol;
    } else if (source.startsWith('/*', i)) {
      const close = source.indexOf('*/', i + 2);
      end = close === -1 ? source.length : close + 2;
    }
    if (end === -1) {
      i += 1;
      continue;
    }
    for (let p = i; p < end; p += 1) {
      if (chars[p] !== '\n') chars[p] = ' ';
    }
    i = end;
  }
  return chars.join('');
}

/** 一处命中：行号 + 该行原文 + 该行里的裸读次数 */
interface Hit {
  lineNo: number;
  line: string;
  count: number;
}

/** 扫描单文件：剔除注释后逐行数 `.lastRunning` */
function scanFile(absPath: string): Hit[] {
  const text = readFileSync(absPath, 'utf-8');
  // 不含 lastRunning 字样的文件不可能命中——省掉解析
  if (!text.includes('lastRunning')) return [];
  const originalLines = text.split('\n');
  const hits: Hit[] = [];
  stripComments(text, path.basename(absPath))
    .split('\n')
    .forEach((line, i) => {
      const count = [...line.matchAll(BARE_READ)].length;
      if (count > 0) hits.push({ lineNo: i + 1, line: originalLines[i] ?? '', count });
    });
  return hits;
}

describe('生产代码裸读 .lastRunning 允许清单（源码读取型回归锁，R2）', () => {
  it('生产代码裸读 .lastRunning 的位置恰等于允许清单', () => {
    const files = collectSourceFiles(SRC_ROOT).filter((abs) => !isTestFile(path.basename(abs)));
    // 扫描面健全性：renderer/src 的生产代码确实被覆盖（几百个文件的量级）
    expect(files.length).toBeGreaterThan(300);

    const violations: string[] = [];
    const scanned = new Set<string>();
    for (const abs of files) {
      const rel = path.relative(SRC_ROOT, abs).split(path.sep).join('/');
      if (EXEMPT_FILES.has(rel)) continue;
      scanned.add(rel);
      const hits = scanFile(abs);
      const actual = hits.reduce((sum, h) => sum + h.count, 0);
      const allowed = ALLOWED[rel];
      if (allowed === undefined) {
        // 不在允许清单的文件：裸读一律 0 次
        for (const h of hits) {
          violations.push(`${rel}:${h.lineNo} 裸读 .lastRunning（不在允许清单）→ ${h.line.trim()}`);
        }
      } else if (actual !== allowed) {
        const where = hits.map((h) => h.lineNo).join(' / ') || '无';
        violations.push(`${rel}: 允许 ${allowed} 处，实际 ${actual} 处（行号 ${where}）`);
      }
    }
    for (const rel of Object.keys(ALLOWED)) {
      if (!scanned.has(rel)) violations.push(`${rel}: 允许清单登记了不存在的文件`);
    }
    expect(
      violations,
      '新增裸读请改走 lib/member-status.ts（memberStatus / isMemberOnline / availableMembers）；清单过期请同步改本文件的 ALLOWED',
    ).toEqual([]);
  });
});

describe('注释剔除口径（stripComments 自测——虚拟文件，不落盘）', () => {
  /** 片段里被当作代码的 `.lastRunning` 个数 */
  const count = (source: string, fileName = 'snippet.tsx'): number =>
    [...stripComments(source, fileName).matchAll(BARE_READ)].length;

  it.each([
    {
      name: '整行 // 注释里的不算；其后的真读取算 1 次',
      source: '// 说明：m.lastRunning 是旧读法\nconst a = m.lastRunning;\n',
      expected: 1,
    },
    {
      name: '代码行尾的 // 注释里的不算（代码本身没有读取 → 0）',
      source: 'const ok = isMemberOnline(m); // 取代原来的 m.lastRunning\n',
      expected: 0,
    },
    {
      name: '代码行尾有注释、同一行前面另有真读取 → 只算前面那 1 次',
      source: 'const a = m.lastRunning; // was member.lastRunning\n',
      expected: 1,
    },
    {
      name: '跨行 JSDoc 块注释里的不算',
      source:
        '/**\n * 等价于 m.lastRunning && m.unavailableReason == null\n */\nexport const x = 1;\n',
      expected: 0,
    },
    {
      name: '行内块注释里的不算、同一行的真读取照算',
      source: 'const a = m /* 原来读 m.lastRunning */.lastRunning;\n',
      expected: 1,
    },
    {
      name: '字符串里的 // 不是注释（URL），同一行后面的真读取不漏',
      source: "const u = 'http://x/y'; const r = m.lastRunning;\n",
      expected: 1,
    },
    {
      name: '字符串里的 /* 不是注释（glob），不吞后面的代码',
      source:
        "const glob = 'plugin:<id>/*';\nconst r = m.lastRunning;\n/* 之后还有一个真块注释 m.lastRunning */\n",
      expected: 1,
    },
    {
      name: '正则字面量里的转义斜杠不是注释，同一行后面的真读取不漏',
      source: 'const re = /\\/\\//; const r = m.lastRunning;\n',
      expected: 1,
    },
    {
      name: 'JSX 文本里的网址不是注释（撇号也不碍事），同一行后面的真读取不漏',
      source: "const view = <p>it's at http://x</p>; const r = m.lastRunning;\n",
      expected: 1,
    },
    {
      // 星体字符（emoji 等）占 2 个 UTF-16 码元、却是 1 个码点：注释区间与扫描下标都是码元下标，
      // 抹注释时若按码点展开就会整体错位——注释抹不掉、注释之后的真代码反而被抹掉（漏报）
      name: '星体字符（emoji）在前：行内块注释后紧跟的读取照算——下标按 UTF-16 码元计，不能按码点',
      source:
        "const icon = '🤖🦸😀🎯';\nconst view = <aside>{/* 成员在线态 */}{m.lastRunning ? '在线' : '离线'}</aside>;\n",
      expected: 1,
    },
    {
      name: '星体字符（emoji）在前：行注释里的不算，下一行开头的读取照算',
      source: "const icon = '🤖🦸😀🎯';\n// 说明\nm.lastRunning;\n",
      expected: 1,
    },
    {
      name: '模板串 ${} 表达式里的读取是真代码；模板文本里的 :// 不是注释',
      source: 'const s = `${m.lastRunning /* 行内注释 m.lastRunning */}://${m.lastRunning}`;\n',
      expected: 2,
    },
    {
      name: '别的字段（.lastRunningAt）不计',
      source: 'const a = m.lastRunningAt;\n',
      expected: 0,
    },
    {
      name: '未闭合的块注释延续到文件尾',
      source: '/* 未闭合\nconst r = m.lastRunning;\n',
      expected: 0,
    },
    {
      name: '空文件',
      source: '',
      expected: 0,
    },
  ])('$name', ({ source, expected }) => {
    expect(count(source)).toBe(expected);
  });
});
