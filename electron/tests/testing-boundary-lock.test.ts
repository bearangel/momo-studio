// electron/tests/testing-boundary-lock.test.ts
//
// 测试边界锁（设计 2026-12-25 附录 F；附录 G 补齐）：electron/tests/ 下不以 .test.ts 结尾的 .ts 文件是测试专用辅助模块
//（夹具 / 桩 / 假实现，以及 setupFiles 引用的测试装置；`.js` / `.cjs` 夹具脚本同理）——位置本身就是边界，不要求后缀（渲染层的辅助模块贴在
// 产品源码旁边，才靠 .testing.ts 后缀区分）。这里从产品代码一侧把守：electron/src 下的全部 .ts 文件都不得 import 进
// tests/，也不得引用 vitest；相对路径字符串字面量解析进 `tests/` 同禁（覆盖 fork / spawn 等）。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ELECTRON_ROOT = path.resolve(__dirname, '..');
const SRC_ROOT = path.join(ELECTRON_ROOT, 'src');
const TESTS_ROOT = path.join(ELECTRON_ROOT, 'tests');

/** 递归收集 dir 下全部 .ts 文件（绝对路径） */
function collectFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(abs, out);
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(abs);
  }
  return out;
}

/** 以 / 分隔的相对路径（Windows 上 path.sep 是反斜杠，统一成 / 好比对） */
function slashRel(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/');
}

/** 静态 import（含不带 from 的副作用 import）、动态 import()、require（含 require.resolve）三种形态的说明符。
 *  按文本匹配、不是语法级保证。不认：模板串说明符、经 createRequire 起出来且不叫 require 的函数、
 *  由变量或拼接得到的路径、/// <reference>、from / import 关键字后直接跟引号的压缩写法（import(…) 与 require(…)
 *  的括号前后有没有空格都认）；绝对路径说明符取得到，但判据（resolvesIntoTests）只认相对路径。
 *  会误报：注释或字符串里原样写了一句带引号的 import / from / require（方向安全——产品代码里不该留这种注释）。 */
const SPECIFIER_RE = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\s*(?:\.\s*resolve\s*)?\(\s*)['"]([^'"]+)['"]/g;

function specifiersOf(src: string): string[] {
  const out: string[] = [];
  for (let m = SPECIFIER_RE.exec(src); m !== null; m = SPECIFIER_RE.exec(src)) out.push(m[1]!);
  return out;
}

/** 相对路径字符串字面量（含单 / 双引号与无反引号模板串；用于 fork / spawn / path.join 等以字符串传路径的形态）。
 *  按文本匹配；已知盲区：拼接/变量拼出的路径、故意改成绝对路径的写法；注释里带引号的相对路径会命中（方向安全）。 */
const RELATIVE_PATH_LITERAL_RE = /(['"`])(\.\.?\/[^'"`\n]*)\1/g;

function relativePathLiteralsOf(src: string): string[] {
  const out: string[] = [];
  for (let m = RELATIVE_PATH_LITERAL_RE.exec(src); m !== null; m = RELATIVE_PATH_LITERAL_RE.exec(src)) {
    out.push(m[2]!);
  }
  return out;
}

function isVitestRef(specifier: string): boolean {
  return specifier === 'vitest' || specifier.startsWith('vitest/') || specifier.startsWith('@vitest/');
}

/** 相对说明符按所在文件目录解析后是否落在 tests/ 下；包名不是 */
function resolvesIntoTests(file: string, specifier: string): boolean {
  if (!specifier.startsWith('.')) return false;
  const rel = path.relative(TESTS_ROOT, path.resolve(path.dirname(file), specifier));
  return rel === '' || (!(rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)));
}

describe('测试边界锁：electron/src 不得引用测试专用模块', () => {
  it('匹配器：静态 import（含不带 from 的副作用 import）、动态 import()、require 三种形态都取到说明符；注释里不带关键字的路径不算', () => {
    expect(specifiersOf("import x from './a';\nexport * from '../b';")).toEqual(['./a', '../b']);
    expect(specifiersOf("import './e';")).toEqual(['./e']);
    // 注释里原样写了带引号的 import 也会被取到——已知的误报，方向安全
    expect(specifiersOf("// 旧写法：import '../../tests/x';")).toEqual(['../../tests/x']);
    expect(specifiersOf("const m = await import('../../c');")).toEqual(['../../c']);
    expect(specifiersOf('const d = require("../../../d");')).toEqual(['../../../d']);
    expect(specifiersOf('// 见 tests/setup/user-data-isolation.ts')).toEqual([]);
    expect(specifiersOf("const p = require.resolve('../../tests/x');")).toEqual(['../../tests/x']);
    expect(relativePathLiteralsOf("fork('../../tests/agent/fake-llm-sse');")).toEqual([
      '../../tests/agent/fake-llm-sse',
    ]);
    expect(relativePathLiteralsOf('spawn(process.execPath, [`../../tests/x.ts`]);')).toEqual([
      '../../tests/x.ts',
    ]);
  });

  it('判据：相对说明符解析后落在 tests/ 下才算；包名、指向 src 的、名字像 tests 的兄弟目录都不算', () => {
    const file = path.join(SRC_ROOT, 'main', 'x.ts');
    expect(resolvesIntoTests(file, '../../tests/agent/fake-llm-sse')).toBe(true);
    expect(resolvesIntoTests(file, '../../tests/setup/./user-data-isolation')).toBe(true);
    expect(resolvesIntoTests(file, '../../tests-helpers/a')).toBe(false);
    expect(resolvesIntoTests(file, '../../tests/../src/main/y')).toBe(false);
    expect(resolvesIntoTests(file, '../../tests/..helpers/a')).toBe(true);
    expect(resolvesIntoTests(file, './y')).toBe(false);
    expect(resolvesIntoTests(file, 'vitest')).toBe(false);
    expect(isVitestRef('vitest')).toBe(true);
    expect(isVitestRef('vitest/coverage')).toBe(true);
    expect(isVitestRef('@vitest/runner')).toBe(true);
    expect(isVitestRef('@vitestfoo')).toBe(false);
  });

  it('扫描器不空转：根取对了，tests/ 下的辅助模块扫得到', () => {
    const srcFiles = collectFiles(SRC_ROOT);
    expect(srcFiles.map((file) => slashRel(SRC_ROOT, file))).toContain('main/index.ts');
    // 再钉一个两层深的文件——递归若失效，深一层的文件扫不到而上一句照过
    expect(srcFiles.map((file) => slashRel(SRC_ROOT, file))).toContain('main/agent/runtime-entry.ts');
    // 再钉一个三层深的文件（附录 G 补齐）——同上
    expect(srcFiles.map((file) => slashRel(SRC_ROOT, file))).toContain(
      'main/oauth/protocol/authorize.ts',
    );
    // 不以 .test.ts 结尾的 .ts 文件就是辅助模块
    const helperFiles = collectFiles(TESTS_ROOT).filter((file) => !file.endsWith('.test.ts'));
    expect(helperFiles.length).toBeGreaterThanOrEqual(10);
    expect(helperFiles.map((file) => slashRel(TESTS_ROOT, file))).toContain('agent/fake-llm-sse.ts');
  });

  it('electron/src 全量扫描：零 import 进 tests/、零引用 vitest', () => {
    const offenders: string[] = [];
    for (const file of collectFiles(SRC_ROOT)) {
      for (const specifier of specifiersOf(fs.readFileSync(file, 'utf8'))) {
        if (resolvesIntoTests(file, specifier) || isVitestRef(specifier)) {
          offenders.push(`${slashRel(SRC_ROOT, file)} -> ${specifier}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('electron/src 全量扫描：零相对路径字面量落进 tests/', () => {
    const offenders: string[] = [];
    for (const file of collectFiles(SRC_ROOT)) {
      for (const literal of relativePathLiteralsOf(fs.readFileSync(file, 'utf8'))) {
        if (resolvesIntoTests(file, literal)) {
          offenders.push(`${slashRel(SRC_ROOT, file)} -> ${literal}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
