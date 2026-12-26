// renderer/src/testing-modules-lock.test.ts
//
// 测试专用辅助模块（*.testing.ts / *.testing.tsx——只被测试引用、自己不是测试文件）的约定锁
//（AGENTS.md「单元测试文件存放规范」；设计 2026-12-25 附录 E）。扫 renderer/src 全量，断言产品代码
// 零引用 *.testing 模块——静态 import、副作用 import、export … from、动态 import() 四种形态都算。
// 匹配器自带正反样本（防它自己失灵），另有两句「至少」断言（防扫描器空转）。
import { readdirSync, readFileSync, statSync } from 'node:fs';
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

// vite 会转换 `new URL(字符串, import.meta.url)` 形态——这里走 fileURLToPath 手工取目录（同 retirement.test.ts）
const SRC_ROOT = `${fileURLToPath(import.meta.url).replace(/[^/]+$/, '')}`;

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

describe('测试专用辅助模块（*.testing）只被测试引用', () => {
  const sources = collectSourceFiles(SRC_ROOT).map((full) => ({
    rel: full.slice(SRC_ROOT.length),
    text: readFileSync(full, 'utf-8'),
  }));
  const testingModules = sources.filter((f) => /\.testing\.tsx?$/.test(f.rel));
  const testFiles = sources.filter((f) => /\.test\.tsx?$/.test(f.rel));
  const productFiles = sources.filter(
    (f) => !/\.test\.tsx?$/.test(f.rel) && !/\.testing\.tsx?$/.test(f.rel),
  );

  it('匹配器：四种引用形态都命中；不带 .testing 后缀的说明符不命中', () => {
    for (const line of [
      `import { bigArrayCallsDuring } from './stores/big-array-calls.testing';`,
      `import x from '@/lib/foo.testing';`,
      `import './fixtures.testing';`,
      `export * from '../a.testing'`,
      `const m = await import('./lazy.testing');`,
      `const m = await import('../x.testing.ts');`,
      `const m = require('../y.testing.js');`,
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

  it('扫描器不空转：renderer/src 里至少有一个 *.testing 模块，且至少两个别的测试文件引用这类模块', () => {
    expect(testingModules.length).toBeGreaterThan(0);
    // 不数锁文件自己——它的样本字符串也会匹配
    const importers = testFiles.filter(
      (f) => f.rel !== 'testing-modules-lock.test.ts' && testingImportIn(f.text) !== null,
    );
    expect(importers.length).toBeGreaterThanOrEqual(2);
  });

  it('产品代码（非 *.test.*、非 *.testing.*）零引用 *.testing 模块', () => {
    const offenders = productFiles.filter((f) => testingImportIn(f.text) !== null).map((f) => f.rel);
    expect(offenders).toEqual([]);
  });
});
