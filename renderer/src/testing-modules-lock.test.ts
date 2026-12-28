// renderer/src/testing-modules-lock.test.ts
//
// 测试专用辅助模块（*.testing.ts / *.testing.tsx——只被测试引用、自己不是测试文件）的约定锁
//（AGENTS.md「单元测试文件存放规范」；设计 2026-12-25 附录 E）。扫 renderer/src 全量，断言产品代码
// 零引用 *.testing 模块——静态 import、副作用 import、export … from、动态 import() 四种形态都算。
// 匹配器自带正反样本（防它自己失灵），另有两句「至少」断言（防扫描器空转）。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** 引用 *.testing 模块的四种形态；说明符以 .testing 结尾（可带 .ts / .tsx / .js 扩展名） */
const TESTING_IMPORT_RE =
  /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"]([^'"]+\.testing(?:\.tsx?|\.js)?)['"]/;

/** 匹配到时返回说明符，否则 null */
function testingImportIn(text: string): string | null {
  const m = TESTING_IMPORT_RE.exec(text);
  return m === null ? null : m[1]!;
}

// 本文件就在 renderer/src 下：用 path 模块取它所在的目录，Windows 上也成立（不用正则切文件名）
const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = `${dir}${name}`;
    if (name === 'node_modules' || name === 'dist') continue;
    if (statSync(full).isDirectory()) {
      out.push(...collectSourceFiles(`${full}/`));
    } else if (/\.(ts|tsx)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

interface SourceFile {
  rel: string;
  text: string;
}

/** 惰性读盘：首次调用时扫描 renderer/src 并读取全部文本，之后复用缓存（describe 收集阶段不碰文件系统） */
let cachedSources: SourceFile[] | null = null;

function loadSources(): SourceFile[] {
  if (cachedSources !== null) return cachedSources;
  // 目录内一律用 / 拼接，rel 以 / 分隔、不带开头的 /
  cachedSources = collectSourceFiles(`${SRC_ROOT}/`).map((full) => ({
    rel: full.slice(SRC_ROOT.length + 1),
    text: readFileSync(full, 'utf-8'),
  }));
  return cachedSources;
}

describe('测试专用辅助模块（*.testing）只被测试引用', () => {
  it('匹配器：四种引用形态都命中；不带 .testing 后缀的说明符不命中', () => {
    for (const line of [
      `import { bigArrayCallsDuring } from './stores/big-array-calls.testing';`,
      `import x from '@/lib/foo.testing';`,
      `import './fixtures.testing';`,
      `export * from '../a.testing'`,
      `const m = await import('./lazy.testing');`,
      `const m = await import('../x.testing.ts');`,
      `const m = require('../y.testing.js');`,
      `import {\n  bigArrayCallsDuring,\n} from\n  './stores/big-array-calls.testing';`,
      // 注释里原样写了一句带引号的 import 也会命中——已知的误报，方向安全（产品代码里不该留这种注释）
      `// 旧写法：import x from './a.testing'`,
    ]) {
      expect(testingImportIn(line), line).not.toBeNull();
    }
    for (const line of [
      `import { useSessionStore } from './session.store';`,
      `import { bigArrayCallsDuring } from './big-array-calls.test';`,
      `import helper from './testing';`,
      `import helper from './testing.utils';`,
      `import helper from './x.testing-helper';`,
      `import { it } from 'vitest';`,
      `// 见 stores/big-array-calls.testing.ts`,
    ]) {
      expect(testingImportIn(line), line).toBeNull();
    }
  });

  it('扫描器不空转：renderer/src 里至少有一个 *.testing 模块，且至少一个别的测试文件引用这类模块', () => {
    const sources = loadSources();
    const testingModules = sources.filter((f) => /\.testing\.tsx?$/.test(f.rel));
    const testFiles = sources.filter((f) => /\.test\.tsx?$/.test(f.rel));
    expect(testingModules.length).toBeGreaterThan(0);
    // 钉住根：扫的就是 renderer/src 本身（本文件在其中）——根取错了这一句先红
    expect(sources.map((f) => f.rel)).toContain('testing-modules-lock.test.ts');
    // 不数锁文件自己——它的样本字符串也会匹配
    const importers = testFiles.filter(
      (f) => f.rel !== 'testing-modules-lock.test.ts' && testingImportIn(f.text) !== null,
    );
    expect(importers.length).toBeGreaterThanOrEqual(1);
  });

  it('产品代码（非 *.test.*、非 *.testing.*）零引用 *.testing 模块', () => {
    const sources = loadSources();
    const productFiles = sources.filter(
      (f) => !/\.test\.tsx?$/.test(f.rel) && !/\.testing\.tsx?$/.test(f.rel),
    );
    const offenders = productFiles.filter((f) => testingImportIn(f.text) !== null).map((f) => f.rel);
    expect(offenders).toEqual([]);
  });
});
